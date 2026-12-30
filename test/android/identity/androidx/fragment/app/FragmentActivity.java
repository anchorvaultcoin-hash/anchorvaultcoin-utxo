package androidx.fragment.app;
public class FragmentActivity extends android.app.Activity {
    public final FragmentManager fm = new FragmentManager();
    public androidx.biometric.BiometricPrompt.AuthenticationCallback client;      // у библиотеки он один на экран
    public FragmentManager getSupportFragmentManager() { return fm; }
}
