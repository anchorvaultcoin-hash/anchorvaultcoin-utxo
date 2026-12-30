package com.anchorvaultcoin.securewallet;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.Context;
import android.os.Build;
import android.os.Looper;
import android.os.SystemClock;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricManager.Authenticators;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.fragment.app.FragmentActivity;

/**
 * «ЭТО ВЫ?» — одна проверка на всё приложение: при входе и перед каждой подписью.
 *
 * Палец или лицо, а не подошли — код блокировки телефона в том же окне. Правила:
 *   • подпись ставится только после «да»: отказ, ошибка датчика, пропавшее окно, уход с экрана — всё это «нет»;
 *   • на телефоне нет ни отпечатка, ни кода — спросить нечем. Пускаем, иначе человек остался бы без своих денег,
 *     но отвечаем asked=false: пульт посоветует поставить блокировку;
 *   • ключи к отпечатку не привязаны: смена пальца или кода телефона их не стирает;
 *   • окно всегда одно. Второй запрос при открытом окне получает отказ: иначе «да», сказанное об одной операции,
 *     досталось бы другой;
 *   • ответ приходит ровно один раз и в главном потоке.
 */
public final class IdentityCheck {
    private IdentityCheck() { }

    public interface Done {
        /** asked=false — спросить было нечем: на телефоне нет ни отпечатка, ни кода. */
        void yes(boolean asked);
        /** byPerson — человек сам закрыл окно. why: closed, busy, away, timeout, lockout, lost, error. */
        void no(boolean byPerson, String why);
    }

    private static final int CODE = Authenticators.DEVICE_CREDENTIAL;
    private static final int[] WAYS = { Authenticators.BIOMETRIC_STRONG | CODE, Authenticators.BIOMETRIC_WEAK | CODE, CODE };
    /** Столько окно Android может выходить на экран; раньше срока его отсутствие ничего не значит. */
    private static final long FRESH_MS = 3000;
    /** Библиотека убирает прежнее окно не сразу: новое, открытое раньше, осталось бы без ответа. */
    private static final long AGAIN_MS = 700;

    private static Activity shownIn;      // где открыто окно, которое ещё не ответило
    private static long shownAt;
    private static Runnable drop;         // закончить прежний запрос отказом

    /** Чем этот телефон может спросить: 0 — ничем. */
    public static int way(Context c) {
        for (int w : WAYS) if (can(c, w)) return w;
        // Старые Android про код блокировки так не отвечают: экран блокировки есть — спрашиваем.
        KeyguardManager km = (KeyguardManager) c.getSystemService(Context.KEYGUARD_SERVICE);
        return km != null && (Build.VERSION.SDK_INT >= 23 ? km.isDeviceSecure() : km.isKeyguardSecure()) ? WAYS[1] : 0;
    }

    private static boolean can(Context c, int way) {
        try { return BiometricManager.from(c).canAuthenticate(way) == BiometricManager.BIOMETRIC_SUCCESS; }
        catch (RuntimeException e) { return false; }
    }

    public static void ask(final Activity a, final String title, final String sub, final String text, final Done done) {
        if (a == null) { done.no(false, "away"); return; }
        if (Looper.myLooper() != Looper.getMainLooper()) { a.runOnUiThread(() -> ask(a, title, sub, text, done)); return; }
        final int way = way(a);
        if (way == 0) { done.yes(false); return; }
        if (!(a instanceof FragmentActivity)) { done.no(false, "error"); return; }
        if (shownIn != null) {
            if (alive()) { done.no(false, "busy"); return; }
            drop.run();                                                  // прежний запрос закрыт отказом, новый спросит сам
            later((FragmentActivity) a, way, title, sub, text, done);
            return;
        }
        show((FragmentActivity) a, way, title, sub, text, done);
    }

    /** Открыто ли окно проверки: пока оно есть, вход не спрашивают второй раз. */
    public static boolean open() { return shownIn != null; }

    /** Человек снова нажимает кнопки на экране: если окна проверки уже нет, его запрос закрывается отказом, а не ждёт вечно. */
    public static void sweep() { if (shownIn != null && !alive()) drop.run(); }

    /** Пока окно на экране, фокус у него. Фокус вернулся, а ответа нет — окно пропало (или пропал сам экран). */
    private static boolean alive() {
        return !shownIn.isDestroyed() && (SystemClock.elapsedRealtime() - shownAt < FRESH_MS || !shownIn.hasWindowFocus());
    }

    /** Пауза перед новым окном. Место за этим запросом занято: другой запрос вперёд него не пройдёт. */
    private static void later(final FragmentActivity a, final int way, final String title, final String sub, final String text, final Done done) {
        final boolean[] over = { false };
        shownIn = a; shownAt = SystemClock.elapsedRealtime();
        drop = () -> { if (close(over)) done.no(false, "lost"); };
        a.getWindow().getDecorView().postDelayed(() -> { if (close(over)) show(a, way, title, sub, text, done); }, AGAIN_MS);
    }

    private static void show(final FragmentActivity a, final int way, final String title, final String sub, final String text, final Done done) {
        // Экран уже убран: библиотека в этом случае молчит, и запрос остался бы без ответа навсегда.
        if (a.isFinishing() || a.isDestroyed() || a.getSupportFragmentManager().isStateSaved()) { done.no(false, "away"); return; }
        final boolean[] over = { false };
        final BiometricPrompt p = new BiometricPrompt(a, ContextCompat.getMainExecutor(a), new BiometricPrompt.AuthenticationCallback() {
            @Override
            public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult r) {
                super.onAuthenticationSucceeded(r);
                if (close(over)) done.yes(true);
            }
            @Override
            public void onAuthenticationError(int code, CharSequence err) {
                super.onAuthenticationError(code, err);
                if (!close(over)) return;
                // Датчик не работает — это не повод запирать человека: спрашиваем кодом телефона.
                if (broken(code) && way != CODE && can(a, CODE)) { later(a, CODE, title, sub, text, done); return; }
                done.no(code == BiometricPrompt.ERROR_USER_CANCELED || code == BiometricPrompt.ERROR_NEGATIVE_BUTTON, why(code));
            }
        });
        BiometricPrompt.PromptInfo.Builder b = new BiometricPrompt.PromptInfo.Builder().setTitle(title).setAllowedAuthenticators(way);
        if (sub != null && sub.length() > 0) b.setSubtitle(sub);
        if (text != null && text.length() > 0) b.setDescription(text);
        shownIn = a; shownAt = SystemClock.elapsedRealtime();
        drop = () -> { if (close(over)) { try { p.cancelAuthentication(); } catch (RuntimeException ignored) { } done.no(false, "lost"); } };
        try { p.authenticate(b.build()); }
        catch (RuntimeException e) { if (close(over)) done.no(false, "error"); }
    }

    /** Первый ответ закрывает запрос; поздний или повторный ничего не меняет. */
    private static boolean close(boolean[] over) {
        if (over[0]) return false;
        over[0] = true; shownIn = null; drop = null;
        return true;
    }

    private static boolean broken(int code) {
        switch (code) {
            case BiometricPrompt.ERROR_HW_UNAVAILABLE: case BiometricPrompt.ERROR_UNABLE_TO_PROCESS: case BiometricPrompt.ERROR_NO_SPACE:
            case BiometricPrompt.ERROR_VENDOR: case BiometricPrompt.ERROR_NO_BIOMETRICS: case BiometricPrompt.ERROR_HW_NOT_PRESENT:
            case BiometricPrompt.ERROR_SECURITY_UPDATE_REQUIRED: case BiometricPrompt.ERROR_LOCKOUT: case BiometricPrompt.ERROR_LOCKOUT_PERMANENT: return true;
            default: return false;
        }
    }

    private static String why(int code) {
        switch (code) {
            case BiometricPrompt.ERROR_USER_CANCELED: case BiometricPrompt.ERROR_NEGATIVE_BUTTON: return "closed";
            case BiometricPrompt.ERROR_CANCELED: return "away";           // окно закрыла система: приложение ушло с экрана
            case BiometricPrompt.ERROR_TIMEOUT: return "timeout";
            case BiometricPrompt.ERROR_LOCKOUT: case BiometricPrompt.ERROR_LOCKOUT_PERMANENT: return "lockout";
            default: return "error";
        }
    }
}
