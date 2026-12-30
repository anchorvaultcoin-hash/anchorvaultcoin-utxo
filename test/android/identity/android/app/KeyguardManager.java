package android.app;
public class KeyguardManager {
    public static boolean secure; public static int oldAsk, newAsk;
    public boolean isDeviceSecure() { newAsk++; return secure; }
    public boolean isKeyguardSecure() { oldAsk++; return secure; }
}
