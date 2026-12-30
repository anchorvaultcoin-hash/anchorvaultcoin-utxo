package com.anchorvaultcoin.wallet.watch;

import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Кнопки уведомления «Это я» / «Отменить» / «Аварийный вывод». Приёмник не экспортирован: чужое приложение его не вызовет. */
public final class WatchActionReceiver extends BroadcastReceiver {
    static final String OWNER = "com.anchorvaultcoin.wallet.watch.OWNER";
    static final String CANCEL = "com.anchorvaultcoin.wallet.watch.CANCEL";
    static final String RESERVE = "com.anchorvaultcoin.wallet.watch.RESERVE";
    static final String EXTRA_ID = "id";
    static final String EXTRA_TRANS = "trans";

    @Override
    public void onReceive(Context ctx, Intent intent) {
        String id = intent.getStringExtra(EXTRA_ID), trans = intent.getStringExtra(EXTRA_TRANS);
        if (id == null || trans == null || !trans.matches("^[0-9a-f]{64}$")) return;
        WatchStore store = new WatchStore(ctx);
        boolean mine = OWNER.equals(intent.getAction()), reserve = RESERVE.equals(intent.getAction());
        if (mine || reserve) {
            // На старых Android кнопку можно нажать с экрана блокировки: эти две — только на разблокированном телефоне.
            android.app.KeyguardManager km = (android.app.KeyguardManager) ctx.getSystemService(Context.KEYGUARD_SERVICE);
            if (km != null && km.isDeviceLocked()) return;
        } else if (!CANCEL.equals(intent.getAction())) return;
        store.decide(id, trans, mine);
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        nm.cancel(("av:" + id).hashCode());
        if (!mine) {
            final PendingResult pr = goAsync();
            final Context app = ctx.getApplicationContext();
            new Thread(() -> { try { WatchRunner.runOnce(app); } finally { pr.finish(); } }).start();
        }
    }
}
