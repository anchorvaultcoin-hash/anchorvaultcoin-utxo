package com.anchorvaultcoin.wallet.update;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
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
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.lang.ref.WeakReference;
import java.net.HttpURLConnection;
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
    private static final int APK_READ_TIMEOUT_MS = 2 * 60_000;   // обрыв по простою, не по общему времени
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

    /** Итог ручной проверки: "latest" (новее нет), "update" (есть новее), "old" (неактуальна, а файла нет), "busy", "error". */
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
            String err = null;
            try {
                cleanUpdatesDir(app);
                u = VersionGate.load(app).update;
                VersionGate.markChecked(app);
            } catch (Exception e) {
                err = e.getClass().getSimpleName();
            }
            final ReleaseList.Update upd = u;
            final String inst = VersionGate.installed(app), fail = err;
            MAIN.post(() -> {
                if (fail != null) { busy.set(false); cb.done("error", fail); return; }
                if (upd == null) { busy.set(false); cb.done(VersionGate.outdated(app) ? "old" : "latest", inst); return; }
                cb.done("update", upd.version);
                Activity a = front(ref);
                if (a == null) { busy.set(false); return; }
                later.remove(upd.version);       // спросили сами — окно показываем, даже если раньше было «Позже»
                ask(a, upd, inst);
            });
        });
    }

    private static String tr(String ru, String en, String zh) { return VersionGate.tr(ru, en, zh); }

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

    private static void startCheck(Activity activity) {
        final Context app = activity.getApplicationContext();
        if (!VersionGate.due(app)) return;
        if (!busy.compareAndSet(false, true)) return;
        final WeakReference<Activity> ref = new WeakReference<>(activity);
        IO.execute(() -> {
            ReleaseList.Update u = null;
            try {
                cleanUpdatesDir(app);
                u = VersionGate.load(app).update;
                if (u == null) VersionGate.markChecked(app);   // проверено, новее нет
            } catch (Exception ignored) {
                // сеть, подпись, формат — молча; попробуем при следующем запуске
            }
            final ReleaseList.Update upd = u;
            final String inst = VersionGate.installed(app);
            MAIN.post(() -> {
                Activity a = front(ref);
                if (a == null || (upd != null && later.contains(upd.version))) { busy.set(false); return; }
                if (upd != null) { ask(a, upd, inst); return; }
                busy.set(false);
                // Списка сейчас нет, но раньше он уже сказал: эта версия неактуальна.
                if (VersionGate.outdated(app)) info(a, VersionGate.oldTitle(), VersionGate.oldMessage(app, null) + "\n\nhttps://anchorvaultcoin.com");
            });
        });
    }

    private static String title() { return tr("Обновление AnchorVaultCoin", "AnchorVaultCoin update", "AnchorVaultCoin 更新"); }
    private static String noInstall() { return tr("Обновление не установлено", "The update was not installed", "更新未安装"); }
    private static String laterBtn() { return tr("Позже", "Later", "稍后"); }

    private static void ask(Activity a, ReleaseList.Update u, String installed) {
        boolean old = VersionGate.outdated(a);
        AlertDialog d = builder(a)
                .setTitle(old ? VersionGate.oldTitle() : title())
                .setMessage((old ? VersionGate.oldMessage(a, u.version)
                                 : tr("Доступна версия " + u.version + " (у вас " + installed + ").",
                                      "Version " + u.version + " is available (you have " + installed + ").",
                                      "新版本 " + u.version + " 可用（您的版本为 " + installed + "）。")) + "\n\n"
                        + tr("Список файлов выпуска подписан ключом Creator — подпись проверена. "
                                + "Файл скачается с GitHub и перед установкой будет сверен по контрольной сумме. "
                                + "Ключи и фразы при обновлении не затрагиваются.",
                             "The list of release files is signed with the Creator's key, and the signature has been checked. "
                                + "The file is downloaded from GitHub and verified by its checksum before installation. "
                                + "Your keys and phrases are not touched by the update.",
                             "发布文件列表已由 Creator 的密钥签名，签名已验证。文件将从 GitHub 下载，安装前会核对校验和。更新不会触及您的密钥和助记词。"))
                .setCancelable(false)
                .setPositiveButton(tr("Обновить", "Update", "更新"), (dlg, w) -> download(a, u))
                .setNegativeButton(laterBtn(), (dlg, w) -> {
                    later.add(u.version);
                    VersionGate.markChecked(a.getApplicationContext());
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
        label.setText(tr("Скачивание ", "Downloading ", "正在下载 ") + u.name + "…");
        final ProgressBar bar = new ProgressBar(a, null, android.R.attr.progressBarStyleHorizontal);
        bar.setMax(1000);
        bar.setIndeterminate(true);
        box.addView(label);
        box.addView(bar);
        final AlertDialog progress = builder(a)
                .setTitle(title())
                .setView(box)
                .setCancelable(false)
                .setNegativeButton(tr("Отмена", "Cancel", "取消"), (dlg, w) -> {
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
                    if (error != null) info(act, tr("Обновление не скачано", "The update was not downloaded", "更新未下载"), error);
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

    private static IOException tooBig() { return new IOException(tr("файл обновления слишком большой", "the update file is too large", "更新文件过大")); }

    interface Progress { void on(long done, long total); }

    /** Скачивание с потоковой сверкой SHA-256. При любой ошибке файла нет. */
    static File downloadVerified(ReleaseList.Update u, File dir, AtomicBoolean cancelled,
                                 HttpURLConnection[] connOut, Progress progress) throws IOException {
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException(tr("нет папки для обновления", "there is no folder for the update", "没有用于更新的文件夹"));
        cleanDir(dir);                                       // остатки прошлых попыток
        File part = new File(dir, u.name + ".part");
        File fin = new File(dir, u.name);
        boolean ok = false;
        HttpURLConnection c = VersionGate.open(u.url, APK_READ_TIMEOUT_MS);
        connOut[0] = c;
        try (FileOutputStream out = new FileOutputStream(part)) {
            long total = VersionGate.contentLength(c);
            if (total > ReleaseList.MAX_APK) throw tooBig();
            MessageDigest md = sha256();
            byte[] buf = new byte[64 * 1024];
            long n = 0;
            try (InputStream in = c.getInputStream()) {
                for (int k; (k = in.read(buf)) > 0; ) {
                    if (cancelled.get()) throw new IOException("cancelled");
                    n += k;
                    if (n > ReleaseList.MAX_APK) throw tooBig();
                    md.update(buf, 0, k);
                    out.write(buf, 0, k);
                    if (progress != null) progress.on(n, total);
                }
            }
            if (cancelled.get()) throw new IOException("cancelled");
            out.getFD().sync();
            if (!ReleaseList.toHex(md.digest()).equals(u.hash)) {
                throw new IOException(tr("скачанный файл не совпадает с подписанным списком — подмена или обрыв, установка отменена",
                        "the downloaded file does not match the signed list — it was replaced or cut off, installation cancelled",
                        "下载的文件与已签名列表不符——可能被替换或下载中断，安装已取消"));
            }
            ok = true;
        } finally {
            c.disconnect();
            if (!ok) { part.delete(); fin.delete(); }
        }
        if (!part.renameTo(fin)) { part.delete(); throw new IOException(tr("не удалось сохранить файл обновления", "could not save the update file", "无法保存更新文件")); }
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
                    err = tr("Файл обновления изменился на диске — установка отменена.", "The update file changed on disk — installation cancelled.", "更新文件在磁盘上发生变化——安装已取消。");
                } else {
                    err = checkApkIdentity(app, p.file, p.update.version);
                }
            } catch (Exception e) {
                err = tr("Не удалось проверить файл обновления: ", "Could not check the update file: ", "无法检查更新文件：") + e.getMessage();
            }
            if (err != null) p.file.delete();
            final String error = err;
            MAIN.post(() -> {
                Activity act = front(ref);
                if (error != null) {
                    busy.set(false);
                    info(act, noInstall(), error);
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
                            .setTitle(tr("Нужно разрешение", "Permission needed", "需要权限"))
                            .setMessage(tr("Чтобы установить обновление, разрешите AnchorVaultCoin устанавливать приложения "
                                    + "(«Установка неизвестных приложений»). После этого вернитесь в приложение — "
                                    + "установка продолжится.",
                                    "To install the update, allow AnchorVaultCoin to install apps (“Install unknown apps”). "
                                    + "Then return to the app — the installation will continue.",
                                    "要安装更新，请允许 AnchorVaultCoin 安装应用（“安装未知应用”）。然后返回应用——安装将继续。"))
                            .setPositiveButton(tr("Открыть настройки", "Open settings", "打开设置"), (dlg, w) -> {
                                pending = p;
                                busy.set(false);
                                try {
                                    act.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                            Uri.parse("package:" + act.getPackageName())));
                                } catch (ActivityNotFoundException e) {
                                    pending = null;
                                    info(act, noInstall(), tr("Не удалось открыть настройки.", "Could not open the settings.", "无法打开设置。"));
                                }
                            })
                            .setNegativeButton(laterBtn(), (dlg, w) -> {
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
        if (arch == null) return tr("Файл обновления — не приложение Android.", "The update file is not an Android app.", "更新文件不是 Android 应用。");
        if (!c.getPackageName().equals(arch.packageName)) return tr("Файл обновления — другое приложение.", "The update file is a different app.", "更新文件是另一个应用。");
        String av = ReleaseList.normalizeVersion(arch.versionName);
        if (av == null || !av.equals(version)) return tr("Версия внутри файла не совпадает с подписанным списком.", "The version inside the file does not match the signed list.", "文件内的版本与已签名列表不符。");
        Set<String> a = certs(arch);
        if (a.isEmpty() && Build.VERSION.SDK_INT >= 28) a = certs(archiveInfo(pm, apk, legacySignatures()));
        Set<String> b = certs(pm.getPackageInfo(c.getPackageName(), signerFlag()));
        if (b.isEmpty() && Build.VERSION.SDK_INT >= 28) b = certs(pm.getPackageInfo(c.getPackageName(), legacySignatures()));
        if (a.isEmpty() || !a.equals(b)) return tr("Файл обновления подписан другим ключом, чем установленное приложение — установка отменена.",
                "The update file is signed with a different key than the installed app — installation cancelled.", "更新文件的签名密钥与已安装应用不同——安装已取消。");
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
            info(a, noInstall(), tr("Не удалось открыть установщик: ", "Could not open the installer: ", "无法打开安装程序：") + e.getMessage());
        }
    }

    // ---- файлы ----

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
}
