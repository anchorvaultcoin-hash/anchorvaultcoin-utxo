package com.anchorvaultcoin.wallet.watch;

import android.content.Context;

/** Один обход всех сейфов: решения движка, уведомления, сохранение состояния. Ничто здесь не роняет приложение. */
public final class WatchRunner {
    private static final Object RUN_LOCK = new Object();

    public static void runOnce(Context ctx) {
        synchronized (RUN_LOCK) {
            WatchStore store = null;
            String err = null;
            try {
                store = new WatchStore(ctx);
                java.util.List<WatchStore.Entry> all = store.all();
                try { WatchNotifier.ongoing(ctx, all.size()); } catch (Throwable t) { err = "значок: " + WatchStore.brief(t); }
                for (WatchStore.Entry e : all) {
                    try {
                        WatchEngine.Event ev = WatchEngine.check(e.plan, e.state, new Esplora(e.plan.net), System.currentTimeMillis());
                        if (ev.kind == WatchEngine.Kind.ERROR) err = e.plan.coin() + ": " + ev.detail;
                        store.saveState(e.plan.id, e.state);
                        if (ev.notify) WatchNotifier.show(ctx, e.plan, ev);
                    } catch (Throwable t) { err = e.plan.coin() + ": " + WatchStore.brief(t); }
                }
            } catch (Throwable t) { err = "обход: " + WatchStore.brief(t); }
            try { if (store != null) store.setLastRun(System.currentTimeMillis(), err); } catch (Throwable ignored) { }
        }
    }
}
