package android.os;
public class Looper {
    private static final Looper MAIN = new Looper(), OTHER = new Looper();
    public static boolean onMain = true; public static int moved;
    public static Looper myLooper() { return onMain ? MAIN : OTHER; }
    public static Looper getMainLooper() { return MAIN; }
    public static void main(Runnable r) { boolean was = onMain; onMain = true; moved++; try { r.run(); } finally { onMain = was; } }
}
