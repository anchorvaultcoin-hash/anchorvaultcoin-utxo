package android.app;
import android.content.Context;
import android.view.Window;
/** Подделка для проверки IdentityCheck: экран, который можно «закрыть», «увести в фон» и лишить фокуса. */
public class Activity extends Context {
    public boolean finishing, destroyed, focus = true;
    private final Window window = new Window();
    public final void runOnUiThread(Runnable r) { android.os.Looper.main(r); }
    public Window getWindow() { return window; }
    public boolean hasWindowFocus() { return focus; }
    public boolean isFinishing() { return finishing; }
    public boolean isDestroyed() { return destroyed; }
}
