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
                EthWatch.Guard eth = store.eth();
                try { WatchNotifier.ongoing(ctx, store.guarded()); } catch (Throwable t) { err = "значок: " + WatchStore.brief(t); }
                // Один на сеть за обход: молчащий сайт ждём один раз, а не на каждом сейфе (Android даёт обходу 10 минут).
                java.util.Map<String, Esplora> chains = new java.util.HashMap<>();
                for (WatchStore.Entry e : all) {
                    try {
                        Esplora chain = chains.get(e.plan.net);
                        if (chain == null) chains.put(e.plan.net, chain = new Esplora(e.plan.net));
                        WatchEngine.Event ev = WatchEngine.check(e.plan, e.state, chain, System.currentTimeMillis());
                        if (ev.kind == WatchEngine.Kind.ERROR) err = e.plan.coin() + ": " + ev.detail;
                        store.saveChecked(e.plan.id, e.state);
                        if (ev.notify) WatchNotifier.show(ctx, e.plan, ev, e.own);
                    } catch (Throwable t) { err = e.plan.coin() + ": " + WatchStore.brief(t); }
                }
                if (eth != null) try {
                    EthWatch.Found f = EthWatch.check(eth);
                    if (f.kind != EthWatch.Kind.OK && store.dueEth(f.key(), System.currentTimeMillis())) WatchNotifier.eth(ctx, f);
                } catch (Throwable t) { err = "ETH: " + WatchStore.brief(t); }
            } catch (Throwable t) { err = "обход: " + WatchStore.brief(t); }
            try { if (store != null) { long now = System.currentTimeMillis(); store.setLastRun(now, err); if (store.dueFailNotice(now)) WatchNotifier.blind(ctx, err); } } catch (Throwable ignored) { }
        }
    }
}
