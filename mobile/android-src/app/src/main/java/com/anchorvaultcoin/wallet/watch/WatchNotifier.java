package com.anchorvaultcoin.wallet.watch;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import java.util.Locale;

/** Уведомления сторожа: «Это вы?», «Вывод отменён», тревоги. На языке телефона (RU/EN/ZH). */
public final class WatchNotifier {
    static final String CHANNEL = "av_watch";
    static final String CHANNEL_ON = "av_watch_on";
    static final int ON_ID = 4503;

    static String lang() {
        String l = Locale.getDefault().getLanguage();
        return "ru".equals(l) || "uk".equals(l) || "be".equals(l) ? "ru" : "zh".equals(l) ? "zh" : "en";
    }

    static String tr(String key, Object... a) {
        String l = lang();
        String s;
        switch (key) {
            case "channel_on": s = l.equals("ru") ? "Сторож работает (значок)" : l.equals("zh") ? "守护运行中（图标）" : "Watcher running (icon)"; break;
            case "on_title": s = l.equals("ru") ? "Сторож AnchorVaultCoin работает" : l.equals("zh") ? "AnchorVaultCoin 守护运行中" : "AnchorVaultCoin watcher is on"; break;
            case "on_body": s = l.equals("ru") ? "Под охраной сейфов: %d. Проверка каждые 15 минут." : l.equals("zh") ? "受守护的保险库：%d。每 15 分钟检查一次。" : "Vaults guarded: %d. Checked every 15 minutes."; break;
            case "channel": s = l.equals("ru") ? "Сторож сейфов" : l.equals("zh") ? "保险库守护" : "Vault watcher"; break;
            case "ask_title": s = l.equals("ru") ? "Начат вывод из сейфа %s — это вы?" : l.equals("zh") ? "%s 保险库已发起提款——是您吗？" : "A withdrawal from your %s vault started — was it you?"; break;
            case "ask_body": s = l.equals("ru") ? "Если не вы — нажмите «Отменить». Без ответа сторож отменит вывод сам примерно через %d блоков."
                    : l.equals("zh") ? "如果不是您，请点“取消”。若无回应，守护程序约 %d 个区块后将自动取消提款。"
                    : "If it wasn't you, tap Cancel. Without an answer the watcher cancels it itself in about %d blocks."; break;
            case "btn_me": s = l.equals("ru") ? "Это я" : l.equals("zh") ? "是我" : "It was me"; break;
            case "btn_cancel": s = l.equals("ru") ? "Отменить" : l.equals("zh") ? "取消" : "Cancel"; break;
            case "sent_title": s = l.equals("ru") ? "Вывод из сейфа %s отменён" : l.equals("zh") ? "%s 保险库提款已取消" : "Withdrawal from your %s vault cancelled"; break;
            case "sent_body": s = l.equals("ru") ? "Сторож опубликовал заранее подписанную отмену — деньги возвращаются в сейф."
                    : l.equals("zh") ? "守护程序已发布预签名的取消交易——资金正在退回保险库。"
                    : "The watcher published the pre-signed cancellation — the money is returning to the vault."; break;
            case "fail_title": s = l.equals("ru") ? "Не удалось отменить вывод из сейфа %s" : l.equals("zh") ? "无法取消 %s 保险库的提款" : "Could not cancel the withdrawal from your %s vault"; break;
            case "fail_body": s = l.equals("ru") ? "Сеть не приняла отмену: %s. Сторож повторит попытку. Откройте настольное приложение."
                    : l.equals("zh") ? "网络未接受取消交易：%s。守护程序将重试。请打开桌面应用。"
                    : "The network did not accept the cancellation: %s. The watcher will retry. Open the desktop app."; break;
            case "term_title": s = l.equals("ru") ? "Тревога: вывод с последнего уровня сейфа %s" : l.equals("zh") ? "警报：%s 保险库最后一级正在提款" : "Alert: withdrawal from the last level of your %s vault"; break;
            case "term_body": s = l.equals("ru") ? "Заранее подписанной отмены на этом уровне нет. Если это не вы — достаньте фразу revault и верните деньги в настольном приложении."
                    : l.equals("zh") ? "这一级没有预签名的取消交易。如果不是您，请取出 revault 助记词，在桌面应用中把资金转回。"
                    : "There is no pre-signed cancellation at this level. If it wasn't you, get your revault phrase and return the money in the desktop app."; break;
            default: s = key;
        }
        return String.format(Locale.ROOT, s, a);
    }

    static void ensureChannel(Context ctx) {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationManager nm = ctx.getSystemService(NotificationManager.class);
            NotificationChannel ch = new NotificationChannel(CHANNEL, tr("channel"), NotificationManager.IMPORTANCE_HIGH);
            nm.createNotificationChannel(ch);
        }
    }

    /** Постоянный значок-якорь в строке состояния, пока есть сейфы под охраной. */
    public static void ongoing(Context ctx, int vaults) {
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (vaults <= 0) { nm.cancel(ON_ID); return; }
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ON, tr("channel_on"), NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(ctx, CHANNEL_ON) : new Notification.Builder(ctx);
        b.setSmallIcon(com.anchorvaultcoin.wallet.R.drawable.ic_stat_anchor).setOngoing(true).setOnlyAlertOnce(true)
         .setContentTitle(tr("on_title")).setContentText(tr("on_body", vaults)).setShowWhen(false);
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_LOW);
        Intent open = ctx.getPackageManager().getLaunchIntentForPackage(ctx.getPackageName());
        if (open != null) b.setContentIntent(PendingIntent.getActivity(ctx, 1, open, flags()));
        try { nm.notify(ON_ID, b.build()); } catch (SecurityException ignored) { }
    }

    public static void show(Context ctx, WatchPlan plan, WatchEngine.Event ev) {
        ensureChannel(ctx);
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(ctx, CHANNEL) : new Notification.Builder(ctx);
        b.setSmallIcon(com.anchorvaultcoin.wallet.R.drawable.ic_stat_anchor).setAutoCancel(true);
        if (Build.VERSION.SDK_INT >= 21) b.setVisibility(Notification.VISIBILITY_PRIVATE);
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_HIGH);
        Intent open = ctx.getPackageManager().getLaunchIntentForPackage(ctx.getPackageName());
        if (open != null) b.setContentIntent(PendingIntent.getActivity(ctx, 0, open, flags()));
        String coin = plan.coin() + (plan.mainnet() ? "" : " (test)");
        switch (ev.kind) {
            case ASK:
                b.setContentTitle(tr("ask_title", coin)).setStyle(new Notification.BigTextStyle().bigText(tr("ask_body", ev.blocksLeft)));
                // «Это я» глушит сторожа на этот вывод — только на разблокированном телефоне
                // (чек-лист Cloudflare: pending-action и user-presence). «Отменить» безвредна — без разблокировки.
                Notification.Action.Builder me = new Notification.Action.Builder(0, tr("btn_me"), action(ctx, WatchActionReceiver.OWNER, plan.id, ev.transTxid));
                if (Build.VERSION.SDK_INT >= 31) me.setAuthenticationRequired(true);
                b.addAction(me.build());
                b.addAction(new Notification.Action.Builder(0, tr("btn_cancel"), action(ctx, WatchActionReceiver.CANCEL, plan.id, ev.transTxid)).build());
                break;
            case CANCEL_SENT:
                b.setContentTitle(tr("sent_title", coin)).setStyle(new Notification.BigTextStyle().bigText(tr("sent_body"))); break;
            case CANCEL_FAILED:
                b.setContentTitle(tr("fail_title", coin)).setStyle(new Notification.BigTextStyle().bigText(tr("fail_body", ev.detail))); break;
            case TERMINAL:
                b.setContentTitle(tr("term_title", coin)).setStyle(new Notification.BigTextStyle().bigText(tr("term_body"))); break;
            default: return;
        }
        try { nm.notify(("av:" + plan.id).hashCode(), b.build()); } catch (SecurityException ignored) { /* уведомления запрещены — видно в плашке */ }
    }

    private static PendingIntent action(Context ctx, String act, String id, String trans) {
        Intent i = new Intent(ctx, WatchActionReceiver.class).setAction(act)
            .putExtra(WatchActionReceiver.EXTRA_ID, id).putExtra(WatchActionReceiver.EXTRA_TRANS, trans);
        return PendingIntent.getBroadcast(ctx, (act + id + trans).hashCode(), i, flags());
    }

    static int flags() {
        return PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
    }
}
