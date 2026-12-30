package androidx.biometric;
import androidx.fragment.app.FragmentActivity;
import java.util.concurrent.Executor;
/** Подделка ведёт себя как настоящая библиотека: ответ получает последний, кто создал окно на этом экране; убранный экран — молчание. */
public class BiometricPrompt {
    public static final int ERROR_HW_UNAVAILABLE = 1, ERROR_UNABLE_TO_PROCESS = 2, ERROR_TIMEOUT = 3, ERROR_NO_SPACE = 4, ERROR_CANCELED = 5, ERROR_LOCKOUT = 7,
        ERROR_VENDOR = 8, ERROR_LOCKOUT_PERMANENT = 9, ERROR_USER_CANCELED = 10, ERROR_NO_BIOMETRICS = 11, ERROR_HW_NOT_PRESENT = 12, ERROR_NEGATIVE_BUTTON = 13,
        ERROR_NO_DEVICE_CREDENTIAL = 14, ERROR_SECURITY_UPDATE_REQUIRED = 15;
    public static class AuthenticationResult { }
    public abstract static class AuthenticationCallback {
        public void onAuthenticationError(int code, CharSequence err) { }
        public void onAuthenticationSucceeded(AuthenticationResult r) { }
        public void onAuthenticationFailed() { }
    }
    public static class PromptInfo {
        public String title, sub, text; public int way;
        public static class Builder {
            private final PromptInfo p = new PromptInfo();
            public Builder setTitle(CharSequence s) { p.title = String.valueOf(s); return this; }
            public Builder setSubtitle(CharSequence s) { p.sub = String.valueOf(s); return this; }
            public Builder setDescription(CharSequence s) { p.text = String.valueOf(s); return this; }
            public Builder setAllowedAuthenticators(int w) { p.way = w; return this; }
            public PromptInfo build() { if (p.title == null || p.title.isEmpty()) throw new IllegalArgumentException("Title must be set and non-empty."); return p; }
        }
    }
    public static int opened, cancelled; public static PromptInfo last; public static FragmentActivity on; public static boolean breaks;
    private final FragmentActivity a;
    public BiometricPrompt(FragmentActivity a, Executor e, AuthenticationCallback c) { this.a = a; a.client = c; }
    public void authenticate(PromptInfo p) {
        if (breaks) throw new IllegalStateException("окно не открылось");
        if (a.fm.saved) return;
        opened++; last = p; on = a; a.focus = false;
    }
    public void cancelAuthentication() { cancelled++; }
    public static void yes() { on.focus = true; on.client.onAuthenticationSucceeded(new AuthenticationResult()); }
    public static void fail(int code) { on.focus = true; on.client.onAuthenticationError(code, "ошибка"); }
}
