package com.anchorvaultcoin.wallet.watch;

import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Кнопки уведомления «Это я» / «Отменить». Приёмник не экспортирован: чужое приложение его не вызовет. */
public final class WatchActionReceiver extends BroadcastReceiver {
    static final String OWNER = "com.anchorvaultcoin.wallet.watch.OWNER";
    static final String CANCEL = "com.anchorvaultcoin.wallet.watch.CANCEL";
    static final String EXTRA_ID = "id";
    static final String EXTRA_TRANS = "trans";

    @Override
    public void onReceive(Context ctx, Intent intent) {
        String id = intent.getStringExtra(EXTRA_ID), trans = intent.getStringExtra(EXTRA_TRANS);
        if (id == null || trans == null || !trans.matches("^[0-9a-f]{64}$")) return;
        WatchStore store = new WatchStore(ctx);
        WatchEngine.State st = store.state(id);
        if (OWNER.equals(intent.getAction())) {
            // На старых Android кнопку можно нажать с экрана блокировки: «Это я» только на разблокированном телефоне.
            android.app.KeyguardManager km = (android.app.KeyguardManager) ctx.getSystemService(Context.KEYGUARD_SERVICE);
            if (km != null && km.isDeviceLocked()) return;
            st.owner.add(trans); st.userCancel.remove(trans);
        }
        else if (CANCEL.equals(intent.getAction())) { st.userCancel.add(trans); st.owner.remove(trans); }
        else return;
        store.saveState(id, st);
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        nm.cancel(("av:" + id).hashCode());
        if (CANCEL.equals(intent.getAction())) {
            final PendingResult pr = goAsync();
            final Context app = ctx.getApplicationContext();
            new Thread(() -> { try { WatchRunner.runOnce(app); } finally { pr.finish(); } }).start();
        }
    }
}
