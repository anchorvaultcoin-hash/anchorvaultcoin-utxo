package android.content;
public class Context {
    public static final String KEYGUARD_SERVICE = "keyguard";
    public Object getSystemService(String name) { return KEYGUARD_SERVICE.equals(name) ? new android.app.KeyguardManager() : null; }
}
