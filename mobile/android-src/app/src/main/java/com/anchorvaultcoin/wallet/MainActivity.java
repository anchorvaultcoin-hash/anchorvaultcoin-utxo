package com.anchorvaultcoin.wallet;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;
import com.anchorvaultcoin.securewallet.IdentityCheck;
import com.anchorvaultcoin.securewallet.SecureWalletPlugin;
import com.anchorvaultcoin.wallet.update.AppUpdater;
import com.anchorvaultcoin.wallet.update.VersionGate;
import com.anchorvaultcoin.wallet.watch.WatchJobService;
import com.anchorvaultcoin.wallet.watch.WatchtowerPlugin;

public class MainActivity extends BridgeActivity {
    /** Включилось ли скрытие чужих окон поверх кошелька (Android 12+) — «Проверка телефона» показывает факт, а не версию. */
    public static volatile boolean overlayHidden = false;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Падение — текстом на экран пульта при следующем запуске (раздел сторожа).
        final Thread.UncaughtExceptionHandler prev = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((th, ex) -> {
            try { new com.anchorvaultcoin.wallet.watch.WatchStore(getApplicationContext()).setCrash(th.getName() + " | " + com.anchorvaultcoin.wallet.watch.WatchStore.brief(ex)); } catch (Throwable ignored) { }
            if (th != null && th.getName() != null && th.getName().startsWith("av-")) return;   // фоновый сторож не должен закрывать приложение
            if (prev != null) prev.uncaughtException(th, ex);
        });
        registerPlugin(SecureWalletPlugin.class);
        registerPlugin(WatchtowerPlugin.class);
        registerPlugin(com.anchorvaultcoin.wallet.watch.VaultBoxPlugin.class);
        registerPlugin(com.anchorvaultcoin.wallet.watch.BackupPlugin.class);
        registerPlugin(com.anchorvaultcoin.wallet.security.SecurityPlugin.class);
        super.onCreate(savedInstanceState);
        // Служебные адреса Capacitor закрыты: через них любая страница интернета открылась бы от имени кошелька.
        getBridge().setWebViewClient(new com.anchorvaultcoin.wallet.security.PageGuard(getBridge()));
        // Android 12+: окна других приложений поверх кошелька скрываются (защита от поддельных
        // окон поверх кнопок и фраз). Системные окна это не затрагивает.
        try { if (android.os.Build.VERSION.SDK_INT >= 31) { getWindow().setHideOverlayWindows(true); overlayHidden = true; } } catch (Throwable ignored) { overlayHidden = false; }
        try {
            getBridge().addWebViewListener(new com.getcapacitor.WebViewListener() {
                @Override
                public boolean onRenderProcessGone(android.webkit.WebView view, android.webkit.RenderProcessGoneDetail detail) {
                    try {
                        boolean crashed = android.os.Build.VERSION.SDK_INT >= 26 && detail != null && detail.didCrash();
                        new com.anchorvaultcoin.wallet.watch.WatchStore(getApplicationContext()).setCrash(
                            "WebView: процесс страницы завершён (" + (crashed ? "упал" : "убит системой, вероятно нехватка памяти") + ")");
                    } catch (Throwable ignored) { }
                    return false;
                }
            });
        } catch (Throwable ignored) { }
        try { if (new com.anchorvaultcoin.wallet.watch.WatchStore(this).guarded() > 0) WatchJobService.schedule(this); } catch (Throwable ignored) { }
        getOnBackPressedDispatcher().addCallback(this, new androidx.activity.OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() { back(); }
        });
        enter();
    }

    // ── кнопка «Назад» ──────────────────────────────────────────────────────
    // Что закрыть, знает страница (avBack): верхнее окно, меню, раздел. Некуда — приложение сворачивается, а не закрывается:
    // раньше одно нажатие на Android до 12 стирало недописанную фразу и останавливало сторожа.
    private void back() {
        android.webkit.WebView page = getBridge() == null ? null : getBridge().getWebView();
        if (lock != null || page == null) { moveTaskToBack(true); return; }
        page.evaluateJavascript("window.avBack?window.avBack():false", v -> {
            if ("true".equals(v)) return;
            String say = null;
            try { Object o = new org.json.JSONTokener(v == null ? "" : v).nextValue(); if (o instanceof String) say = (String) o; } catch (org.json.JSONException ignored) { }
            if (say != null && say.length() > 0) android.widget.Toast.makeText(this, say, android.widget.Toast.LENGTH_LONG).show(); else moveTaskToBack(true);
        });
    }

    // ── вход ────────────────────────────────────────────────────────────────
    // Пока личность не подтверждена, поверх страницы лежит непрозрачный замок: раньше любая ошибка
    // окна входа (истекло время, заблокирован датчик, окно закрыла система) просто открывала приложение.
    // После пяти минут в фоне вход спрашивается снова.
    private static final long RELOCK_MS = 5L * 60 * 1000;
    private android.view.View lock;
    private long hiddenAt = 0;

    @Override
    public void onResume() {
        super.onResume();
        long away = hiddenAt == 0 ? 0 : android.os.SystemClock.elapsedRealtime() - hiddenAt;
        hiddenAt = 0;
        if (lock == null ? away > RELOCK_MS : !IdentityCheck.open()) enter();
        // возврат из настроек «установка неизвестных приложений» — продолжить установку обновления
        if (lock == null) AppUpdater.onResume(this);
    }

    @Override
    public void onStop() {
        super.onStop();
        if (hiddenAt == 0) hiddenAt = android.os.SystemClock.elapsedRealtime();
    }

    private void showLock() {
        if (lock != null) return;
        android.widget.FrameLayout box = new android.widget.FrameLayout(this);
        box.setBackgroundColor(0xFF0B0D11); box.setClickable(true); box.setFocusable(true);
        android.widget.Button b = new android.widget.Button(this);
        b.setText(VersionGate.tr("Войти", "Unlock", "解锁"));
        b.setOnClickListener(v -> enter());
        box.addView(b, new android.widget.FrameLayout.LayoutParams(android.view.ViewGroup.LayoutParams.WRAP_CONTENT, android.view.ViewGroup.LayoutParams.WRAP_CONTENT, android.view.Gravity.CENTER));
        addContentView(box, new android.view.ViewGroup.LayoutParams(android.view.ViewGroup.LayoutParams.MATCH_PARENT, android.view.ViewGroup.LayoutParams.MATCH_PARENT));
        lock = box;
    }

    private void unlock() {
        if (lock != null) { android.view.ViewParent p = lock.getParent(); if (p instanceof android.view.ViewGroup) ((android.view.ViewGroup) p).removeView(lock); lock = null; }
        // проверка обновления — только после входа, чтобы не перекрывать окно входа
        AppUpdater.schedule(this);
    }

    /** То же окно, что перед подписью (IdentityCheck). Спросить нечем — на телефоне нет ни отпечатка, ни кода — пускаем. */
    private void enter() {
        showLock();
        IdentityCheck.ask(this, "AnchorVaultCoin", VersionGate.tr("Подтвердите личность для входа", "Confirm it is you to enter", "请验证身份以进入"), null, new IdentityCheck.Done() {
            @Override public void yes(boolean asked) { unlock(); }
            // Любая ошибка оставляет замок: войти можно кнопкой на нём или вернувшись в приложение.
            // Человек закрыл окно сам — приложение сворачивается: открытое в нём остаётся под замком, как было.
            @Override public void no(boolean byPerson, String why) { if (byPerson) moveTaskToBack(true); }
        });
    }
}
