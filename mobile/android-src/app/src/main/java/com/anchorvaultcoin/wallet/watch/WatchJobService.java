package com.anchorvaultcoin.wallet.watch;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;

/**
 * Системный планировщик Android будит сторожа раз в 15 минут — и когда
 * приложение закрыто, и после перезагрузки (setPersisted). Своего фонового
 * процесса и постоянного значка нет.
 */
public final class WatchJobService extends JobService {
    static final int JOB_ID = 4501;
    static final long PERIOD_MS = 15L * 60 * 1000;

    @Override
    public boolean onStartJob(final JobParameters params) {
        new Thread(() -> {
            try { WatchRunner.runOnce(getApplicationContext()); }
            catch (Throwable t) { try { new WatchStore(getApplicationContext()).setCrash("av-job | " + WatchStore.brief(t)); } catch (Throwable ignored) { } }
            finally { try { jobFinished(params, false); } catch (Throwable ignored) { } }
        }, "av-job").start();
        return true;
    }

    @Override public boolean onStopJob(JobParameters params) { return true; }

    public static void schedule(Context ctx) {
        JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (js == null) return;
        if (isScheduled(ctx)) return;
        JobInfo job = new JobInfo.Builder(JOB_ID, new ComponentName(ctx, WatchJobService.class))
            .setPeriodic(PERIOD_MS)
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setPersisted(true)
            .build();
        js.schedule(job);
    }

    public static boolean isScheduled(Context ctx) {
        JobScheduler js = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (js == null) return false;
        for (JobInfo j : js.getAllPendingJobs()) if (j.getId() == JOB_ID) return true;
        return false;
    }
}
