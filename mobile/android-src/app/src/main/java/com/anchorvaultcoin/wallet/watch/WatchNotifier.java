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
            case "ask_body": s = l.equals("ru") ? "Деньги ещё на месте. Если это не вы, нажмите «Отменить». Без ответа сторож отменит вывод сам примерно через %s."
                    : l.equals("zh") ? "资金仍在原处。如果不是您，请点“取消”。若无回应，守护程序约 %s后将自动取消提款。"
                    : "The money is still in place. If it wasn't you, tap “Cancel”. Without an answer the watcher will cancel the withdrawal itself in about %s."; break;
            // Вывод из FORTRESS, разрешённый в приложении, сюда не попадает: там его подтвердила запасная фраза.
            case "ask_body_f": s = l.equals("ru") ? "Вывод из FORTRESS начат без запасной фразы. Деньги ещё на месте, сторож отменит вывод сам примерно через %s. Чтобы отменить сразу, нажмите «Отменить»."
                    : l.equals("zh") ? "FORTRESS 提款未经备用助记词确认即已发起。资金仍在原处，守护程序约 %s后将自动取消。如需立即取消，请点“取消”。"
                    : "This FORTRESS withdrawal was started without the backup phrase. The money is still in place, and the watcher will cancel the withdrawal itself in about %s. To cancel right now, tap “Cancel”."; break;
            case "btn_me": s = l.equals("ru") ? "Это я" : l.equals("zh") ? "是我" : "It was me"; break;
            case "btn_cancel": s = l.equals("ru") ? "Отменить" : l.equals("zh") ? "取消" : "Cancel"; break;
            case "sent_title": s = l.equals("ru") ? "Вывод из сейфа %s отменён" : l.equals("zh") ? "%s 保险库提款已取消" : "Withdrawal from your %s vault cancelled"; break;
            case "sent_body": s = l.equals("ru") ? "Сторож отменил вывод: деньги возвращаются в сейф. Если вывод точно начинали не вы, откройте приложение, где открыт этот сейф, и нажмите «Аварийный вывод»."
                    : l.equals("zh") ? "守护程序已取消提款：资金正在退回保险库。如果确定不是您发起的，请打开存有该保险库的应用并点“紧急提款”。"
                    : "The watcher cancelled the withdrawal: the money is returning to the vault. If it was definitely not you who started it, open the app that holds this vault and press “Emergency withdrawal”."; break;
            case "fail_title": s = l.equals("ru") ? "Отмена вывода из сейфа %s пока не прошла" : l.equals("zh") ? "%s 保险库的取消尚未成功" : "The cancellation for your %s vault has not gone through yet"; break;
            case "fail_body": s = l.equals("ru") ? "Сеть пока не приняла отмену: %s. Деньги ещё на месте, сторож повторяет сам. Откройте приложение, где открыт этот сейф: если отмена не пройдёт, нажмите «Аварийный вывод»."
                    : l.equals("zh") ? "网络尚未接受取消交易：%s。资金仍在原处，守护程序会继续重试。请打开存有该保险库的应用：如果取消仍不成功，请点“紧急提款”。"
                    : "The network has not accepted the cancellation yet: %s. The money is still in place and the watcher keeps retrying. Open the app that holds this vault: if the cancellation does not go through, press “Emergency withdrawal”."; break;
            case "blind_title": s = l.equals("ru") ? "Сторож не может проверить сейфы" : l.equals("zh") ? "守护程序无法检查保险库" : "The watcher cannot check your vaults"; break;
            case "blind_body": s = l.equals("ru") ? "Проверка не удаётся уже несколько часов: %s. Деньги этот сбой не трогает: они хранятся в сети. Проверьте интернет и откройте приложение: без проверки сторож не увидит чужой вывод."
                    : l.equals("zh") ? "检查已连续数小时失败：%s。此故障不影响资金：资金保存在网络上。请检查网络并打开应用：无法检查时，守护程序发现不了他人提款。"
                    : "The check has been failing for several hours: %s. This failure does not touch the money: it is stored on the network. Check your internet and open the app: without checks the watcher cannot see someone else's withdrawal."; break;
            case "term_title": s = l.equals("ru") ? "Из сейфа %s выводят деньги: нужен ваш ответ" : l.equals("zh") ? "%s 保险库正在提款：需要您的回应" : "Money is leaving your %s vault: your answer is needed"; break;
            case "term_body": s = l.equals("ru") ? "Отменить вывод уже нельзя, но деньги ещё не ушли. Если это не вы, откройте приложение, где открыт этот сейф, и нажмите «Аварийный вывод» или верните деньги запасной фразой. Если это вы, ничего делать не нужно."
                    : l.equals("zh") ? "提款已无法取消，但资金尚未转出。如果不是您，请打开存有该保险库的应用并点“紧急提款”，或用备用助记词取回资金。如果是您本人，无需任何操作。"
                    : "The withdrawal can no longer be cancelled, but the money has not left yet. If it wasn't you, open the app that holds this vault and press “Emergency withdrawal”, or recover the money with your backup phrase. If it was you, there is nothing to do."; break;
            case "last_body": s = l.equals("ru") ? "Отменить вывод уже нельзя, но деньги ещё не ушли. Если это не вы, нажмите «Аварийный вывод»: деньги уйдут на ваш аварийный адрес (комиссия 10 %%). Без ответа сторож сделает это сам примерно через %s."
                    : l.equals("zh") ? "提款已无法取消，但资金尚未转出。如果不是您，请点“紧急提款”：资金将发送到您的紧急地址（手续费 10%%）。若无回应，守护程序约 %s后将自动执行。"
                    : "The withdrawal can no longer be cancelled, but the money has not left yet. If it wasn't you, tap “Emergency withdrawal”: the money goes to your emergency address (10%% fee). Without an answer the watcher does it itself in about %s."; break;
            case "last_me_f": s = l.equals("ru") ? " Если это вы, откройте приложение и подтвердите вывод запасной фразой."
                    : l.equals("zh") ? "如果是您本人，请打开应用并用备用助记词确认提款。"
                    : " If it was you, open the app and confirm the withdrawal with your backup phrase."; break;
            case "resfail_body": s = l.equals("ru") ? "Сеть пока не приняла перевод: %s. Деньги ещё на месте, сторож повторяет сам. Чтобы не ждать, откройте приложение и нажмите «Аварийный вывод»."
                    : l.equals("zh") ? "网络尚未接受转账：%s。资金仍在原处，守护程序会继续重试。如不想等待，请打开应用并点“紧急提款”。"
                    : "The network has not accepted the transfer yet: %s. The money is still in place and the watcher keeps retrying. To avoid waiting, open the app and press “Emergency withdrawal”."; break;
            case "stuck_title": s = l.equals("ru") ? "Откройте приложение: защите сейфа %s нужна доплата" : l.equals("zh") ? "请打开应用：%s 保险库的保护交易需要加付手续费" : "Open the app: the protection of your %s vault needs an extra fee"; break;
            case "stuck_body": s = l.equals("ru") ? "Сеть подорожала, защитная операция сторожа ждёт блока. Деньги ещё на месте, до конца срока около %s. Откройте приложение, где открыт этот сейф: оно доплатит комиссию сети."
                    : l.equals("zh") ? "网络手续费上涨，守护程序的保护交易正在等待打包。资金仍在原处，期限仅剩约 %s。请打开存有该保险库的应用：它会加付网络手续费。"
                    : "Network fees have risen, and the watcher's protective transaction is waiting for a block. The money is still in place, about %s is left. Open the app that holds this vault: it will add the network fee."; break;
            case "min": s = l.equals("ru") ? "%d мин" : l.equals("zh") ? "%d 分钟" : "%d min"; break;
            case "hours": s = l.equals("ru") ? "%d ч" : l.equals("zh") ? "%d 小时" : "%d h"; break;
            case "why_net": s = l.equals("zh") ? "区块浏览器无响应" : "block explorers do not respond"; break;
            case "why_none": s = l.equals("zh") ? "没有区块浏览器接受该交易" : "no block explorer accepted the transaction"; break;
            case "why_known": s = l.equals("zh") ? "区块浏览器称已收到该交易，但网络中看不到" : "explorers say they already have the transaction, but it is not visible"; break;
            case "why_other": s = l.equals("zh") ? "内部错误" : "internal error"; break;
            case "btn_reserve": s = l.equals("ru") ? "Аварийный вывод" : l.equals("zh") ? "紧急提款" : "Emergency withdrawal"; break;
            case "res_title": s = l.equals("ru") ? "Деньги сейфа %s отправлены на аварийный адрес" : l.equals("zh") ? "%s 保险库的资金已发送到紧急地址" : "Money of your %s vault sent to the emergency address"; break;
            case "res_body": s = l.equals("ru") ? "Отмены кончились, и сторож отправил деньги на ваш аварийный адрес. Откройте тот кошелёк и убедитесь, что они пришли."
                    : l.equals("zh") ? "取消次数已用尽，守护程序已将资金发送到您的紧急地址。请打开该钱包确认到账。"
                    : "The cancellations ran out, and the watcher sent the money to your emergency address. Open that wallet and make sure it has arrived."; break;
            case "resfail_title": s = l.equals("ru") ? "Деньги сейфа %s ещё не ушли на аварийный адрес" : l.equals("zh") ? "%s 保险库的资金尚未发送到紧急地址" : "The money of your %s vault has not reached the emergency address yet"; break;
            case "eth_plan_title": s = l.equals("ru") ? "Меняют аварийный адрес вашего сейфа Ethereum — это вы?" : l.equals("zh") ? "有人正在更改您的以太坊保险库紧急地址——是您吗？" : "The emergency address of your Ethereum vault is being changed — is it you?"; break;
            case "eth_plan_body": s = l.equals("ru") ? "Новый адрес: %s. Деньги пока на месте, но с %s их можно будет вывести на него без ключей сейфа. Если это не вы, в ваш кошелёк вошёл чужой. Откройте приложение: там по шагам, что делать."
                    : l.equals("zh") ? "新地址：%s。资金目前仍在原处，但自 %s 起，无需保险库密钥即可提取到该地址。如果不是您，说明有人进入了您的钱包。请打开应用：里面有分步说明。"
                    : "New address: %s. The money is still in place, but from %s it can be withdrawn there without the vault keys. If this is not you, someone else is in your wallet. Open the app: it shows step by step what to do."; break;
            case "eth_done_title": s = l.equals("ru") ? "Аварийный адрес вашего сейфа Ethereum сменили" : l.equals("zh") ? "您的以太坊保险库紧急地址已被更改" : "The emergency address of your Ethereum vault has been changed"; break;
            case "eth_done_body": s = l.equals("ru") ? "Теперь это %s. Деньги сейфа уже можно вывести на него без ключей сейфа. Если это не вы, в ваш кошелёк вошёл чужой, и ждать нельзя. Откройте приложение: там по шагам, что делать."
                    : l.equals("zh") ? "现在是 %s。无需保险库密钥即可将保险库资金提取到该地址。如果不是您，说明有人进入了您的钱包，不能再等。请打开应用：里面有分步说明。"
                    : "It is now %s. The vault money can already be withdrawn to it without the vault keys. If this is not you, someone else is in your wallet, and there is no time to wait. Open the app: it shows step by step what to do."; break;
            default: s = key;
        }
        return String.format(Locale.ROOT, s, a);
    }

    /** Блоки — в привычном времени. */
    static String span(int minutes) { return minutes < 60 ? tr("min", Math.max(10, minutes)) : tr("hours", Math.round(minutes / 60f)); }

    /** Причина сбоя — на языке телефона: внутри сторожа тексты русские. */
    static String why(String s) {
        String t = s == null ? "" : s;
        if (lang().equals("ru") || !t.matches("(?s).*[А-Яа-я].*")) return cut(t);
        if (t.contains("«уже знаю»")) return tr("why_known");
        if (t.contains("не принял")) return tr("why_none");
        if (t.contains("не отвеч") || t.contains("медленно") || t.contains("HTTP ") || t.contains("другая сеть")) return tr("why_net");
        return tr("why_other");
    }
    private static String cut(String s) { return s.length() > 120 ? s.substring(0, 120) + "…" : s; }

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

    /** Проверки не удаются часами: молчать об этом нельзя — человек думает, что сейф под охраной. */
    public static void blind(Context ctx, String why) { plain(ctx, "av:blind", 2, tr("blind_title"), tr("blind_body", why(why))); }

    /** Аварийный адрес Ethereum меняют или уже сменили. Адрес — целиком: похожие начало и конец подделывают. */
    public static void eth(Context ctx, EthWatch.Found f) {
        boolean plan = f.kind == EthWatch.Kind.PLAN;
        String when = java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.MEDIUM, java.text.DateFormat.SHORT).format(new java.util.Date(f.at * 1000));
        plain(ctx, "av:eth", 3, tr(plan ? "eth_plan_title" : "eth_done_title"), plan ? tr("eth_plan_body", f.to, when) : tr("eth_done_body", f.to));
    }

    private static void plain(Context ctx, String tag, int code, String title, String body) {
        ensureChannel(ctx);
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(ctx, CHANNEL) : new Notification.Builder(ctx);
        b.setSmallIcon(com.anchorvaultcoin.wallet.R.drawable.ic_stat_anchor).setAutoCancel(true).setContentTitle(title)
         .setStyle(new Notification.BigTextStyle().bigText(body));
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_HIGH);
        Intent open = ctx.getPackageManager().getLaunchIntentForPackage(ctx.getPackageName());
        if (open != null) b.setContentIntent(PendingIntent.getActivity(ctx, code, open, flags()));
        try { nm.notify(tag.hashCode(), b.build()); } catch (SecurityException ignored) { }
    }

    public static void show(Context ctx, WatchPlan plan, WatchEngine.Event ev, boolean own) {
        ensureChannel(ctx);
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(ctx, CHANNEL) : new Notification.Builder(ctx);
        b.setSmallIcon(com.anchorvaultcoin.wallet.R.drawable.ic_stat_anchor).setAutoCancel(true);
        if (Build.VERSION.SDK_INT >= 21) b.setVisibility(Notification.VISIBILITY_PRIVATE);
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_HIGH);
        Intent open = ctx.getPackageManager().getLaunchIntentForPackage(ctx.getPackageName());
        if (open != null) b.setContentIntent(PendingIntent.getActivity(ctx, 0, open, flags()));
        String coin = plan.coin() + (plan.mainnet() ? "" : " (test)");
        // Свой FORTRESS: «Это я» подтверждается только запасной фразой в приложении — кнопки в уведомлении нет.
        boolean paper = own && plan.needsRevault();
        switch (ev.kind) {
            case ASK:
                b.setContentTitle(tr("ask_title", coin)).setStyle(new Notification.BigTextStyle().bigText(tr(paper ? "ask_body_f" : "ask_body", span(plan.minutes(ev.blocksLeft)))));
                buttons(ctx, b, plan, ev, "btn_cancel", false, !paper);
                break;
            case CANCEL_SENT:
                b.setContentTitle(tr("sent_title", coin)).setStyle(new Notification.BigTextStyle().bigText(tr("sent_body"))); break;
            case CANCEL_FAILED:
                b.setContentTitle(tr("fail_title", coin)).setStyle(new Notification.BigTextStyle().bigText(tr("fail_body", why(ev.detail)))); break;
            case STUCK:
                b.setContentTitle(tr("stuck_title", coin)).setStyle(new Notification.BigTextStyle().bigText(tr("stuck_body", span(plan.minutes(ev.blocksLeft))))); break;
            case TERMINAL:
                b.setContentTitle(tr("term_title", coin));
                if (!"reserve".equals(ev.detail)) { b.setStyle(new Notification.BigTextStyle().bigText(tr("term_body"))); break; }
                b.setStyle(new Notification.BigTextStyle().bigText(tr("last_body", span(Math.max(30, plan.minutes(ev.blocksLeft)))) + (paper ? tr("last_me_f") : "")));
                // Обе кнопки — только на разблокированном телефоне: «Аварийный вывод» уводит деньги из сейфа и берёт комиссию.
                buttons(ctx, b, plan, ev, "btn_reserve", true, !paper);
                break;
            case RESERVE_SENT:
                b.setContentTitle(tr("res_title", coin)).setStyle(new Notification.BigTextStyle().bigText(tr("res_body"))); break;
            case RESERVE_FAILED:
                b.setContentTitle(tr("resfail_title", coin)).setStyle(new Notification.BigTextStyle().bigText(tr("resfail_body", why(ev.detail)))); break;
            default: return;
        }
        try { nm.notify(("av:" + plan.id).hashCode(), b.build()); } catch (SecurityException ignored) { /* уведомления запрещены — видно в плашке */ }
    }

    /** «Это я» глушит сторожа на этот вывод — только на разблокированном телефоне (чек-лист Cloudflare: pending-action
     *  и user-presence). «Отменить» безвредна — деньги вернутся в сейф, поэтому без разблокировки. */
    private static void buttons(Context ctx, Notification.Builder b, WatchPlan plan, WatchEngine.Event ev, String stop, boolean unlockToStop, boolean me) {
        Notification.Action.Builder yes = new Notification.Action.Builder(0, tr("btn_me"), action(ctx, WatchActionReceiver.OWNER, plan.id, ev.transTxid));
        Notification.Action.Builder no = new Notification.Action.Builder(0, tr(stop), action(ctx, unlockToStop ? WatchActionReceiver.RESERVE : WatchActionReceiver.CANCEL, plan.id, ev.transTxid));
        if (Build.VERSION.SDK_INT >= 31) { yes.setAuthenticationRequired(true); if (unlockToStop) no.setAuthenticationRequired(true); }
        if (me) b.addAction(yes.build());
        b.addAction(no.build());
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
