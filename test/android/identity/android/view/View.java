package android.view;
import java.util.ArrayList;
public class View {
    private static final class Job { final Runnable r; final long at; Job(Runnable r, long at) { this.r = r; this.at = at; } }
    private static final ArrayList<Job> JOBS = new ArrayList<>();
    public boolean postDelayed(Runnable r, long ms) { JOBS.add(new Job(r, android.os.SystemClock.now + ms)); return true; }
    /** Прошло столько-то миллисекунд: отложенное выполняется. */
    public static void pass(long ms) { android.os.SystemClock.now += ms; for (Job j : new ArrayList<>(JOBS)) if (j.at <= android.os.SystemClock.now) { JOBS.remove(j); j.r.run(); } }
}
