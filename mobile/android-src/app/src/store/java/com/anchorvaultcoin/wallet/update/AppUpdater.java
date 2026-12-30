package com.anchorvaultcoin.wallet.update;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import java.lang.ref.WeakReference;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Сборка для магазинов приложений: сама себя она не обновляет — новые версии ставит магазин, файлов не
 * скачивает и разрешения на установку не просит. Но если версия стала неактуальной (так говорит подписанный
 * список выпусков), человек видит это и здесь.
 */
public final class AppUpdater {

    private AppUpdater() {}

    private static final long START_DELAY_MS = 20_000L;
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final AtomicBoolean scheduled = new AtomicBoolean(false);
    private static volatile WeakReference<Activity> current = new WeakReference<>(null);

    public interface Result { void done(String status, String version); }

    /** Из MainActivity, после входа: один раз за запуск, не чаще раза в 6 часов (неактуальная — при каждом). */
    public static void schedule(Activity activity) {
        current = new WeakReference<>(activity);
        if (!scheduled.compareAndSet(false, true)) return;
        final Context app = activity.getApplicationContext();
        MAIN.postDelayed(() -> {
            if (!VersionGate.due(app)) return;
            new Thread(() -> {
                try { VersionGate.load(app); VersionGate.markChecked(app); } catch (Exception ignored) { /* сеть — в другой раз */ }
                if (VersionGate.outdated(app)) MAIN.post(() -> tell(current.get()));
            }, "av-update").start();
        }, START_DELAY_MS);
    }

    public static void onResume(Activity activity) { current = new WeakReference<>(activity); }

    /** Кнопки «Проверить обновление» в этой сборке нет; ответ — на случай прямого вызова. */
    public static void checkNow(Activity activity, Result cb) { cb.done("error", null); }

    private static void tell(Activity a) {
        if (a == null || a.isFinishing() || a.isDestroyed()) return;
        final Intent store = storeIntent(a);
        AlertDialog.Builder b = new AlertDialog.Builder(a, android.R.style.Theme_DeviceDefault_Dialog_Alert)
                .setTitle(VersionGate.oldTitle())
                .setMessage(VersionGate.oldMessage(a, null) + "\n\n"
                        + VersionGate.tr("Новая версия — в магазине, откуда вы ставили приложение.",
                                "The new version is in the store where you installed the app.",
                                "新版本可在您安装本应用的应用商店中获取。"));
        if (store == null) b.setPositiveButton("OK", null);
        else b.setPositiveButton(VersionGate.tr("Открыть магазин", "Open the store", "打开应用商店"), (d, w) -> {
                try { a.startActivity(store); } catch (RuntimeException ignored) { /* магазин удалён */ }
            }).setNegativeButton(VersionGate.tr("Позже", "Later", "稍后"), null);
        b.show();
    }

    /** Магазин, из которого поставлено приложение; null — неизвестно (поставили файлом). */
    @SuppressWarnings("deprecation")
    private static Intent storeIntent(Activity a) {
        try {
            String who = Build.VERSION.SDK_INT >= 30
                    ? a.getPackageManager().getInstallSourceInfo(a.getPackageName()).getInstallingPackageName()
                    : a.getPackageManager().getInstallerPackageName(a.getPackageName());
            return who == null ? null : a.getPackageManager().getLaunchIntentForPackage(who);
        } catch (Exception e) { return null; }
    }
}
