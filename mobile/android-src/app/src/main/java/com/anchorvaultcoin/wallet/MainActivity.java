package com.anchorvaultcoin.wallet;

import android.os.Bundle;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import com.anchorvaultcoin.securewallet.SecureWalletPlugin;
import com.anchorvaultcoin.wallet.update.AppUpdater;
import com.anchorvaultcoin.wallet.watch.WatchJobService;
import com.anchorvaultcoin.wallet.watch.WatchtowerPlugin;
import java.util.concurrent.Executor;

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
        try { if (!new com.anchorvaultcoin.wallet.watch.WatchStore(this).all().isEmpty()) WatchJobService.schedule(this); } catch (Throwable ignored) { }
        checkBiometricAndShow();
    }

    @Override
    public void onResume() {
        super.onResume();
        // возврат из настроек «установка неизвестных приложений» — продолжить установку обновления
        AppUpdater.onResume(this);
    }

    private void checkBiometricAndShow() {
        BiometricManager bm = BiometricManager.from(this);

        // Пробуем варианты от лучшего к худшему
        int[] options = {
            BiometricManager.Authenticators.BIOMETRIC_STRONG | BiometricManager.Authenticators.DEVICE_CREDENTIAL,
            BiometricManager.Authenticators.BIOMETRIC_WEAK | BiometricManager.Authenticators.DEVICE_CREDENTIAL,
            BiometricManager.Authenticators.DEVICE_CREDENTIAL
        };

        for (int auth : options) {
            if (bm.canAuthenticate(auth) == BiometricManager.BIOMETRIC_SUCCESS) {
                showPrompt(auth);
                return;
            }
        }
        // Ничего не доступно — открываем без проверки
        AppUpdater.schedule(this);
    }

    private void showPrompt(int authenticators) {
        Executor executor = ContextCompat.getMainExecutor(this);
        BiometricPrompt prompt = new BiometricPrompt(this, executor,
            new BiometricPrompt.AuthenticationCallback() {
                @Override
                public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult r) {
                    super.onAuthenticationSucceeded(r);
                    // проверка обновления — только после входа, чтобы не перекрывать окно входа
                    AppUpdater.schedule(MainActivity.this);
                }
                @Override
                public void onAuthenticationFailed() {
                    super.onAuthenticationFailed();
                }
                @Override
                public void onAuthenticationError(int code, CharSequence err) {
                    super.onAuthenticationError(code, err);
                    if (code == BiometricPrompt.ERROR_NEGATIVE_BUTTON ||
                        code == BiometricPrompt.ERROR_USER_CANCELED) {
                        finish();
                    } else {
                        AppUpdater.schedule(MainActivity.this);
                    }
                }
            });

        BiometricPrompt.PromptInfo.Builder builder = new BiometricPrompt.PromptInfo.Builder()
            .setTitle("AnchorVaultCoin")
            .setSubtitle("Подтвердите личность для входа")
            .setAllowedAuthenticators(authenticators);

        prompt.authenticate(builder.build());
    }
}
