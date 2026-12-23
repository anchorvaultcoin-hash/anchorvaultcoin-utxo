package com.anchorvaultcoin.wallet.update;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import androidx.core.content.FileProvider;
import androidx.lifecycle.Lifecycle;
import androidx.lifecycle.LifecycleOwner;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.lang.ref.WeakReference;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Обновление приложения по одной кнопке. Вызывается только из MainActivity (нативно);
 * у страницы (WebView/JS) нет ни метода, ни плагина, чтобы запустить или повлиять на это.
 *
 * Порядок: подписанный список (ReleaseList.check) → вопрос «Обновить / Позже» →
 * скачивание APK с потоковой сверкой SHA-256 → повторная сверка перед установкой →
 * сверка сертификата подписи APK с установленным приложением → системный установщик.
 * Неверная подпись или испорченный список — молча, ничего не предлагается.
 */
public final class AppUpdater {

    private AppUpdater() {}

    private static final long START_DELAY_MS = 20_000L;
    private static final long CHECK_INTERVAL_MS = 6L * 3600_000L;
    private static final int CONNECT_TIMEOUT_MS = 30_000;
    private static final int LIST_READ_TIMEOUT_MS = 30_000;
    private static final long LIST_TOTAL_MS = 30_000L;            // список и подпись — сотни байт
    private static final int APK_READ_TIMEOUT_MS = 2 * 60_000;   // обрыв по простою, не по общему времени
    private static final String PREFS = "av_updater";
    private static final String KEY_LAST = "lastCheckMs";
    private static final String APK_MIME = "application/vnd.android.package-archive";

    private static final ExecutorService IO = Executors.newSingleThreadExecutor(r -> new Thread(r, "av-update"));   // поток обновлений не должен закрывать приложение (см. MainActivity)
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final AtomicBoolean busy = new AtomicBoolean(false);
    private static final AtomicBoolean scheduled = new AtomicBoolean(false);
    /** «Позже» — до следующего запуска приложения эту версию не предлагать. */
    private static final Set<String> later = new HashSet<>();
    /** Окно, в котором человек вошёл (после биометрии); диалоги — в нём. */
    private static volatile WeakReference<Activity> current = new WeakReference<>(null);
    /** Скачанный и проверенный файл, ждущий разрешения «установка из этого источника». */
    private static volatile Pending pending;

    private static final class Pending {
        final File file; final ReleaseList.Update update;
        Pending(File file, ReleaseList.Update update) { this.file = file; this.update = update; }
    }

    /** Из MainActivity: проверка через ~20 с, не чаще раза в 6 часов. */
    public static void schedule(Activity activity) {
        current = new WeakReference<>(activity);
        onResume(activity);                  // ждущая установка (окно пересоздано) — теперь, после входа
        if (!scheduled.compareAndSet(false, true)) return;
        MAIN.postDelayed(() -> {
            Activity a = current.get();
            if (alive(a)) startCheck(a);
            else scheduled.set(false);       // окно закрыли раньше — проверим при следующем входе
        }, START_DELAY_MS);
    }

    /**
     * Из MainActivity.onResume: человек вернулся (из настроек «установка неизвестных приложений»
     * или приложение было свёрнуто, пока шло скачивание). Файл снова сверяется перед установкой;
     * если разрешения всё ещё нет — снова объясняем, «Позже» снимает ожидание.
     */
    public static void onResume(Activity activity) {
        Pending p = pending;
        if (p == null || !alive(activity)) return;
        // только окно, где уже вошли (schedule): новое окно поверх окна входа установщик не открывает
        if (current.get() != activity) return;
        if (!busy.compareAndSet(false, true)) return;
        pending = null;
        verifyAndInstall(activity, p);
    }

    /** Итог ручной проверки: "latest" (версия установлена), "update" (есть новее), "busy", "error". */
    public interface Result { void done(String status, String version); }

    /**
     * Ручная проверка из пульта («Проверить обновление»): без шестичасовой паузы. Список и подпись
     * сверяются так же, как при автоматической; найдена новая версия — то же окно «Обновить».
     */
    public static void checkNow(Activity activity, Result cb) {
        current = new WeakReference<>(activity);
        if (!busy.compareAndSet(false, true)) { cb.done("busy", null); return; }
        final Context app = activity.getApplicationContext();
        final WeakReference<Activity> ref = new WeakReference<>(activity);
        IO.execute(() -> {
            ReleaseList.Update u = null;
            String installed = null, err = null;
            try {
                cleanUpdatesDir(app);
                installed = installedVersion(app);
                byte[] sums = fetchBytes(ReleaseList.BASE + "SHA256SUMS", ReleaseList.MAX_LIST);
                byte[] sig = fetchBytes(ReleaseList.BASE + "SHA256SUMS.sig", ReleaseList.MAX_SIG);
                u = ReleaseList.check(sums, sig, ReleaseList.releasePubkey(), installed, ReleaseList.BASE);
                markChecked(app);
            } catch (Exception e) {
                err = e.getClass().getSimpleName();
            }
            final ReleaseList.Update upd = u;
            final String inst = ReleaseList.normalizeVersion(installed), fail = err;
            MAIN.post(() -> {
                if (fail != null) { busy.set(false); cb.done("error", fail); return; }
                if (upd == null) { busy.set(false); cb.done("latest", inst); return; }
                cb.done("update", upd.version);
                Activity a = front(ref);
                if (a == null) { busy.set(false); return; }
                later.remove(upd.version);       // спросили сами — окно показываем, даже если раньше было «Позже»
                ask(a, upd, inst);
            });
        });
    }

    private static boolean alive(Activity a) {
        return a != null && !a.isFinishing() && !a.isDestroyed();
    }

    /** Живое окно для диалога: то, с которого начали, иначе текущее; null — показывать негде. */
    private static Activity front(WeakReference<Activity> ref) {
        Activity a = ref.get();
        if (alive(a)) return a;
        Activity b = current.get();
        return alive(b) ? b : null;
    }

    /** Окно на экране (установщик из фона Android 10+ не откроет). */
    private static boolean resumed(Activity a) {
        if (!(a instanceof LifecycleOwner)) return true;
        return ((LifecycleOwner) a).getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED);
    }

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static void markChecked(Context c) {
        prefs(c).edit().putLong(KEY_LAST, System.currentTimeMillis()).apply();
    }

    private static void startCheck(Activity activity) {
        final Context app = activity.getApplicationContext();
        long last = prefs(app).getLong(KEY_LAST, 0L);
        long now = System.currentTimeMillis();
        if (last > 0 && now >= last && now - last < CHECK_INTERVAL_MS) return;
        if (!busy.compareAndSet(false, true)) return;
        final WeakReference<Activity> ref = new WeakReference<>(activity);
        IO.execute(() -> {
            ReleaseList.Update u = null;
            String installed = null;
            try {
                cleanUpdatesDir(app);
                installed = installedVersion(app);
                byte[] sums = fetchBytes(ReleaseList.BASE + "SHA256SUMS", ReleaseList.MAX_LIST);
                byte[] sig = fetchBytes(ReleaseList.BASE + "SHA256SUMS.sig", ReleaseList.MAX_SIG);
                u = ReleaseList.check(sums, sig, ReleaseList.releasePubkey(), installed, ReleaseList.BASE);
                if (u == null) markChecked(app);             // проверено, новее нет
            } catch (Exception ignored) {
                // сеть, подпись, формат — молча; попробуем при следующем запуске
            }
            final ReleaseList.Update upd = u;
            final String inst = ReleaseList.normalizeVersion(installed);
            MAIN.post(() -> {
                Activity a = front(ref);
                if (upd == null || a == null || later.contains(upd.version)) { busy.set(false); return; }
                ask(a, upd, inst);
            });
        });
    }

    private static void ask(Activity a, ReleaseList.Update u, String installed) {
        AlertDialog d = builder(a)
                .setTitle("Обновление AnchorVaultCoin")
                .setMessage("Доступна версия " + u.version + " (у вас " + installed + ").\n\n"
                        + "Список файлов выпуска подписан ключом Creator — подпись проверена. "
                        + "Файл скачается с GitHub и перед установкой будет сверен по контрольной сумме. "
                        + "Ключи и фразы при обновлении не затрагиваются.")
                .setCancelable(false)
                .setPositiveButton("Обновить", (dlg, w) -> download(a, u))
                .setNegativeButton("Позже", (dlg, w) -> {
                    later.add(u.version);
                    markChecked(a.getApplicationContext());
                    busy.set(false);
                })
                .create();
        d.show();
    }

    private static AlertDialog.Builder builder(Activity a) {
        return new AlertDialog.Builder(a, android.R.style.Theme_DeviceDefault_Dialog_Alert);
    }

    private static void info(Activity a, String title, String msg) {
        if (!alive(a)) return;
        builder(a).setTitle(title).setMessage(msg).setPositiveButton("OK", null).show();
    }

    private static void download(Activity a, ReleaseList.Update u) {
        if (!alive(a)) { busy.set(false); return; }
        final AtomicBoolean cancelled = new AtomicBoolean(false);
        final HttpURLConnection[] conn = new HttpURLConnection[1];
        int pad = (int) (20 * a.getResources().getDisplayMetrics().density);
        LinearLayout box = new LinearLayout(a);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(pad, pad, pad, pad);
        final TextView label = new TextView(a);
        label.setText("Скачивание " + u.name + "…");
        final ProgressBar bar = new ProgressBar(a, null, android.R.attr.progressBarStyleHorizontal);
        bar.setMax(1000);
        bar.setIndeterminate(true);
        box.addView(label);
        box.addView(bar);
        final AlertDialog progress = builder(a)
                .setTitle("Обновление AnchorVaultCoin")
                .setView(box)
                .setCancelable(false)
                .setNegativeButton("Отмена", (dlg, w) -> {
                    cancelled.set(true);
                    HttpURLConnection c = conn[0];
                    if (c != null) disconnectAsync(c);
                })
                .create();
        progress.show();
        final WeakReference<Activity> ref = new WeakReference<>(a);
        final File dir = updatesDir(a.getApplicationContext());
        IO.execute(() -> {
            File fin = null;
            String err = null;
            try {
                final int[] lastPm = {-1};
                fin = downloadVerified(u, dir, cancelled, conn, (done, total) -> {
                    if (total <= 0) return;
                    final int pm = (int) Math.min(1000, done * 1000 / total);
                    if (pm == lastPm[0]) return;
                    lastPm[0] = pm;
                    MAIN.post(() -> { bar.setIndeterminate(false); bar.setProgress(pm); });
                });
            } catch (Exception e) {
                err = cancelled.get() ? null : String.valueOf(e.getMessage());
            }
            final File file = fin;
            final String error = err;
            MAIN.post(() -> {
                try { progress.dismiss(); } catch (RuntimeException ignored) { }
                Activity act = front(ref);
                if (file == null) {
                    busy.set(false);
                    if (error != null) info(act, "Обновление не скачано", error);
                    return;
                }
                if (act == null) { busy.set(false); return; }
                verifyAndInstall(act, new Pending(file, u));
            });
        });
    }

    private static void disconnectAsync(HttpURLConnection c) {
        // disconnect() может трогать сеть — не на UI-потоке
        new Thread(c::disconnect).start();
    }

    interface Progress { void on(long done, long total); }

    /** Скачивание с потоковой сверкой SHA-256. При любой ошибке файла нет. */
    static File downloadVerified(ReleaseList.Update u, File dir, AtomicBoolean cancelled,
                                 HttpURLConnection[] connOut, Progress progress) throws IOException {
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("нет папки для обновления");
        cleanDir(dir);                                       // остатки прошлых попыток
        File part = new File(dir, u.name + ".part");
        File fin = new File(dir, u.name);
        boolean ok = false;
        HttpURLConnection c = open(u.url, APK_READ_TIMEOUT_MS);
        connOut[0] = c;
        try (FileOutputStream out = new FileOutputStream(part)) {
            long total = contentLength(c);
            if (total > ReleaseList.MAX_APK) throw new IOException("файл обновления слишком большой");
            MessageDigest md = sha256();
            byte[] buf = new byte[64 * 1024];
            long n = 0;
            try (InputStream in = c.getInputStream()) {
                for (int k; (k = in.read(buf)) > 0; ) {
                    if (cancelled.get()) throw new IOException("отменено");
                    n += k;
                    if (n > ReleaseList.MAX_APK) throw new IOException("файл обновления слишком большой");
                    md.update(buf, 0, k);
                    out.write(buf, 0, k);
                    if (progress != null) progress.on(n, total);
                }
            }
            if (cancelled.get()) throw new IOException("отменено");
            out.getFD().sync();
            if (!ReleaseList.toHex(md.digest()).equals(u.hash)) {
                throw new IOException("скачанный файл не совпадает с подписанным списком — подмена или обрыв, установка отменена");
            }
            ok = true;
        } finally {
            c.disconnect();
            if (!ok) { part.delete(); fin.delete(); }
        }
        if (!part.renameTo(fin)) { part.delete(); throw new IOException("не удалось сохранить файл обновления"); }
        return fin;
    }

    /** Повторная сверка хеша и сертификата (фон) → разрешение на установку → установщик (UI). */
    private static void verifyAndInstall(Activity a, Pending p) {
        final WeakReference<Activity> ref = new WeakReference<>(a);
        final Context app = a.getApplicationContext();
        IO.execute(() -> {
            String err = null;
            try {
                if (!ReleaseList.toHex(hashFile(p.file)).equals(p.update.hash)) {
                    err = "Файл обновления изменился на диске — установка отменена.";
                } else {
                    err = checkApkIdentity(app, p.file, p.update.version);
                }
            } catch (Exception e) {
                err = "Не удалось проверить файл обновления: " + e.getMessage();
            }
            if (err != null) p.file.delete();
            final String error = err;
            MAIN.post(() -> {
                Activity act = front(ref);
                if (error != null) {
                    busy.set(false);
                    info(act, "Обновление не установлено", error);
                    return;
                }
                if (act == null) { busy.set(false); return; }
                if (!resumed(act)) {
                    // приложение свёрнуто — продолжим (с повторной сверкой) в onResume
                    pending = p;
                    busy.set(false);
                    return;
                }
                if (Build.VERSION.SDK_INT >= 26 && !act.getPackageManager().canRequestPackageInstalls()) {
                    // ожидание (pending) — только после «Открыть настройки», иначе onResume
                    // при открытом окне вопроса показал бы второе такое же
                    builder(act)
                            .setCancelable(false)
                            .setTitle("Нужно разрешение")
                            .setMessage("Чтобы установить обновление, разрешите AnchorVaultCoin устанавливать приложения "
                                    + "(«Установка неизвестных приложений»). После этого вернитесь в приложение — "
                                    + "установка продолжится.")
                            .setPositiveButton("Открыть настройки", (dlg, w) -> {
                                pending = p;
                                busy.set(false);
                                try {
                                    act.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                            Uri.parse("package:" + act.getPackageName())));
                                } catch (ActivityNotFoundException e) {
                                    pending = null;
                                    info(act, "Обновление не установлено", "Не удалось открыть настройки.");
                                }
                            })
                            .setNegativeButton("Позже", (dlg, w) -> {
                                later.add(p.update.version);
                                busy.set(false);
                            })
                            .show();
                    return;
                }
                launchInstaller(act, p.file);
                busy.set(false);
            });
        });
    }

    /** null — файл годится; иначе текст причины отказа. */
    private static String checkApkIdentity(Context c, File apk, String version) throws PackageManager.NameNotFoundException {
        PackageManager pm = c.getPackageManager();
        PackageInfo arch = archiveInfo(pm, apk, signerFlag());
        if (arch == null) return "Файл обновления — не приложение Android.";
        if (!c.getPackageName().equals(arch.packageName)) return "Файл обновления — другое приложение.";
        String av = ReleaseList.normalizeVersion(arch.versionName);
        if (av == null || !av.equals(version)) return "Версия внутри файла не совпадает с подписанным списком.";
        Set<String> a = certs(arch);
        if (a.isEmpty() && Build.VERSION.SDK_INT >= 28) a = certs(archiveInfo(pm, apk, legacySignatures()));
        Set<String> b = certs(pm.getPackageInfo(c.getPackageName(), signerFlag()));
        if (b.isEmpty() && Build.VERSION.SDK_INT >= 28) b = certs(pm.getPackageInfo(c.getPackageName(), legacySignatures()));
        if (a.isEmpty() || !a.equals(b)) return "Файл обновления подписан другим ключом, чем установленное приложение — установка отменена.";
        return null;
    }

    @SuppressWarnings("deprecation")
    private static int legacySignatures() { return PackageManager.GET_SIGNATURES; }

    private static int signerFlag() {
        return Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : legacySignatures();
    }

    private static PackageInfo archiveInfo(PackageManager pm, File apk, int flags) {
        return pm.getPackageArchiveInfo(apk.getAbsolutePath(), flags);
    }

    /** SHA-256 сертификатов, которыми подписан пакет сейчас (ротацию ключа не поддерживаем). */
    @SuppressWarnings("deprecation")
    private static Set<String> certs(PackageInfo pi) {
        Set<String> out = new HashSet<>();
        if (pi == null) return out;
        Signature[] sigs = null;
        if (Build.VERSION.SDK_INT >= 28 && pi.signingInfo != null) {
            SigningInfo si = pi.signingInfo;
            if (si.hasMultipleSigners()) {
                sigs = si.getApkContentsSigners();
            } else {
                Signature[] h = si.getSigningCertificateHistory();   // последним идёт текущий
                if (h != null && h.length > 0) sigs = new Signature[]{h[h.length - 1]};
            }
        } else if (pi.signatures != null) {
            sigs = pi.signatures;
        }
        if (sigs == null) return out;
        MessageDigest md = sha256();
        for (Signature s : sigs) out.add(ReleaseList.toHex(md.digest(s.toByteArray())));
        return out;
    }

    private static void launchInstaller(Activity a, File apk) {
        try {
            Intent i = new Intent(Intent.ACTION_VIEW);
            Uri uri;
            if (Build.VERSION.SDK_INT >= 24) {
                uri = FileProvider.getUriForFile(a, a.getPackageName() + ".fileprovider", apk);
            } else {
                // Установщик Android 5–6 не принимает content://; файл открываем на чтение
                // для установщика (папка кеша приложения на этих версиях проходима для других).
                apk.getParentFile().setExecutable(true, false);
                apk.setReadable(true, false);
                uri = Uri.fromFile(apk);
            }
            i.setDataAndType(uri, APK_MIME);
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            a.startActivity(i);
        } catch (RuntimeException e) {
            info(a, "Обновление не установлено", "Не удалось открыть установщик: " + e.getMessage());
        }
    }

    // ---- сеть и файлы ----

    private static HttpURLConnection open(String url, int readTimeoutMs) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setInstanceFollowRedirects(false);                 // перенаправления — ошибка
        c.setUseCaches(false);
        c.setConnectTimeout(CONNECT_TIMEOUT_MS);
        c.setReadTimeout(readTimeoutMs);
        c.setRequestProperty("Cache-Control", "no-cache");
        c.setRequestProperty("Accept-Encoding", "identity");
        int code = c.getResponseCode();
        if (code != HttpURLConnection.HTTP_OK) {
            c.disconnect();
            throw new IOException(url + ": HTTP " + code);
        }
        return c;
    }

    /** Content-Length; -1 — нет или испорчен. (getContentLengthLong() есть только с API 24.) */
    private static long contentLength(HttpURLConnection c) {
        String v = c.getHeaderField("Content-Length");
        if (v == null) return -1;
        try { return Long.parseLong(v.trim()); } catch (NumberFormatException e) { return -1; }
    }

    static byte[] fetchBytes(String url, int max) throws IOException {
        HttpURLConnection c = open(url, LIST_READ_TIMEOUT_MS);
        try {
            long len = contentLength(c);
            if (len > max) throw new IOException(url + ": слишком большой ответ");
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            final long t0 = System.nanoTime();
            try (InputStream in = c.getInputStream()) {
                for (int k; (k = in.read(buf)) > 0; ) {
                    out.write(buf, 0, k);
                    if (out.size() > max) throw new IOException(url + ": слишком большой ответ");
                    // как на настольном (30 с на список): капающий по байту ответ не держит проверку вечно
                    if (System.nanoTime() - t0 > LIST_TOTAL_MS * 1_000_000L) throw new IOException(url + ": ответ идёт слишком долго");
                }
            }
            return out.toByteArray();
        } finally {
            c.disconnect();
        }
    }

    private static MessageDigest sha256() {
        try { return MessageDigest.getInstance("SHA-256"); }
        catch (NoSuchAlgorithmException e) { throw new IllegalStateException(e); }
    }

    static byte[] hashFile(File f) throws IOException {
        MessageDigest md = sha256();
        byte[] buf = new byte[1 << 16];
        try (InputStream in = new FileInputStream(f)) {
            for (int k; (k = in.read(buf)) > 0; ) md.update(buf, 0, k);
        }
        return md.digest();
    }

    private static File updatesDir(Context c) { return new File(c.getCacheDir(), "updates"); }

    /** Остатки прошлых попыток удаляются перед новой. */
    private static void cleanUpdatesDir(Context c) { cleanDir(updatesDir(c)); }

    static void cleanDir(File dir) {
        File[] old = dir.listFiles();
        if (old == null) return;
        for (File f : old) f.delete();
    }

    private static String installedVersion(Context c) throws PackageManager.NameNotFoundException {
        return c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionName;
    }
}
