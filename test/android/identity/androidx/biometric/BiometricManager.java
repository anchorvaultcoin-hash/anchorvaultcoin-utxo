package androidx.biometric;
import java.util.HashSet;
import java.util.Set;
public class BiometricManager {
    public interface Authenticators { int BIOMETRIC_STRONG = 0x000F, BIOMETRIC_WEAK = 0x00FF, DEVICE_CREDENTIAL = 1 << 15; }
    public static final int BIOMETRIC_SUCCESS = 0;
    public static final Set<Integer> able = new HashSet<>(); public static boolean throwing;
    public static BiometricManager from(android.content.Context c) { return new BiometricManager(); }
    public int canAuthenticate(int way) { if (throwing) throw new IllegalStateException("сломано"); return able.contains(way) ? BIOMETRIC_SUCCESS : 12; }
}
