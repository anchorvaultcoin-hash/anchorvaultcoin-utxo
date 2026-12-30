package com.anchorvaultcoin.wallet.watch;

import android.Manifest;
import android.app.ActivityManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.Map;

/**
 * Мост страницы пульта к сторожу: добавить строку сторожа, список сейфов,
 * состояние защиты (для красной плашки) и кнопки включения.
 * Ключей и фраз этот мост не принимает и не отдаёт.
 */
@CapacitorPlugin(name = "Watchtower")
public class WatchtowerPlugin extends Plugin {

    @PluginMethod
    public void add(PluginCall call) {
        try {
            WatchPlan plan = new WatchStore(getContext()).add(call.getString("text", ""), Boolean.TRUE.equals(call.getBoolean("own", false)));
            WatchJobService.schedule(getContext());
            final Context app = getContext().getApplicationContext();
            new Thread(() -> { try { WatchRunner.runOnce(app); } catch (Throwable t) { try { new WatchStore(app).setCrash("av-watch | " + WatchStore.brief(t)); } catch (Throwable ignored) { } } }, "av-watch").start();
            JSObject r = new JSObject(); r.put("id", plan.id); r.put("coin", plan.coin()); r.put("mainnet", plan.mainnet());
            call.resolve(r);
        } catch (Throwable e) { call.reject(e instanceof IllegalArgumentException ? e.getMessage() : WatchStore.brief(e)); }
    }

    /** Сейф Ethereum: чей аварийный адрес проверять в фоне и что человек признал своим. Пустой ответ — охранять нечего. */
    @PluginMethod
    public void eth(PluginCall call) {
        try {
            String user = call.getString("user", "");
            WatchStore store = new WatchStore(getContext());
            store.setEth(user == null || user.isEmpty() ? null : new EthWatch.Guard(user, call.getString("em", ""), call.getString("next", ""), call.getInt("vaults", 0)));
            if (store.eth() != null) WatchJobService.schedule(getContext());
            try { WatchNotifier.ongoing(getContext(), store.guarded()); } catch (Throwable ignored) { /* значок обновит ближайший обход */ }
            call.resolve();
        } catch (Throwable e) { call.reject(e instanceof IllegalArgumentException ? e.getMessage() : WatchStore.brief(e)); }
    }

    @PluginMethod
    public void list(PluginCall call) {
        try {
            WatchStore store = new WatchStore(getContext());
            JSArray arr = new JSArray();
            for (WatchStore.Entry e : store.all()) {
                JSObject o = new JSObject();
                for (Map.Entry<String, Object> kv : store.summary(e).entrySet())
                    o.put(kv.getKey(), kv.getValue() instanceof java.util.List ? new JSArray((java.util.List<?>) kv.getValue()) : kv.getValue());
                arr.put(o);
            }
            JSObject r = new JSObject(); r.put("vaults", arr); call.resolve(r);
        } catch (Throwable e) { call.reject(WatchStore.brief(e)); }
    }

    @PluginMethod
    public void remove(PluginCall call) {
        String id = call.getString("id", "");
        if (!id.matches("^[0-9a-f]{16}$")) { call.reject("неверный номер сейфа"); return; }
        try {
            WatchStore st = new WatchStore(getContext());
            st.remove(id);
            try { WatchNotifier.ongoing(getContext(), st.guarded()); } catch (Throwable ignored) { }
            call.resolve();
        } catch (Throwable e) { call.reject(WatchStore.brief(e)); }
    }

    /** Что мешает сторожу работать. ok=false — страница показывает красную плашку. */
    @PluginMethod
    public void status(PluginCall call) {
        Context ctx = getContext();
        WatchStore store = new WatchStore(ctx);
        java.util.List<String> corrupt = store.corruptIds();
        boolean any = store.guarded() > 0 || !corrupt.isEmpty();
        if (any) WatchJobService.schedule(ctx);
        boolean scheduled = WatchJobService.isScheduled(ctx);
        boolean battery = true;
        if (Build.VERSION.SDK_INT >= 23) {
            PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
            battery = pm != null && pm.isIgnoringBatteryOptimizations(ctx.getPackageName());
        }
        boolean restricted = false;
        if (Build.VERSION.SDK_INT >= 28) {
            ActivityManager am = (ActivityManager) ctx.getSystemService(Context.ACTIVITY_SERVICE);
            restricted = am != null && am.isBackgroundRestricted();
        }
        boolean notif = true;
        if (Build.VERSION.SDK_INT >= 33)
            notif = ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
        long last = store.lastRun();
        boolean stale = any && last > 0 && System.currentTimeMillis() - last > 3L * 60 * 60 * 1000;
        JSObject r = new JSObject();
        r.put("vaults", any); r.put("scheduled", scheduled); r.put("battery", battery);
        r.put("restricted", restricted); r.put("notifications", notif);
        r.put("lastRun", last); r.put("lastError", store.lastError()); r.put("stale", stale); r.put("crash", store.crash());
        JSArray bad = new JSArray(); for (String id : corrupt) bad.put(id);
        r.put("corrupt", bad);
        boolean failing = any && store.failing(System.currentTimeMillis());
        r.put("failing", failing);
        r.put("ok", !any || (scheduled && battery && !restricted && notif && !stale && !failing && corrupt.isEmpty()));
        call.resolve(r);
    }

    /** Кнопка «Включить»: по очереди снимает то, что мешает. */
    @PluginMethod
    public void fix(PluginCall call) {
        try { fixInner(call); }
        catch (Throwable t) {
            try { new WatchStore(getContext()).setCrash("fix | " + WatchStore.brief(t)); } catch (Throwable ignored) { }
            try { call.resolve(); } catch (Throwable ignored) { }
        }
    }

    private void fixInner(PluginCall call) {
        Context ctx = getContext();
        WatchJobService.schedule(ctx);
        if (Build.VERSION.SDK_INT >= 33 && ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            getActivity().requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 4502);
            call.resolve(); return;
        }
        if (Build.VERSION.SDK_INT >= 23) {
            PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
            if (pm != null && !pm.isIgnoringBatteryOptimizations(ctx.getPackageName())) {
                try {
                    Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + ctx.getPackageName()));
                    getActivity().startActivity(i);
                    call.resolve(); return;
                } catch (Exception ignored) { /* ниже — общие настройки приложения */ }
            }
        }
        Intent s = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + ctx.getPackageName()));
        getActivity().startActivity(s);
        call.resolve();
    }

    /** Свой вывод, начатый в приложении: сторож не спрашивает «Это вы?» и не отменяет его. keep — напоминание о старом разрешении,
     *  mine:false — вывод до сети не дошёл, разрешение снимается. */
    @PluginMethod
    public void owner(PluginCall call) {
        String id = call.getString("id", ""), trans = call.getString("trans", "");
        if (!id.matches("^[0-9a-f]{16}$") || !trans.matches("^[0-9a-f]{64}$")) { call.reject("неверные данные"); return; }
        try {
            WatchStore store = new WatchStore(getContext());
            if (Boolean.TRUE.equals(call.getBoolean("keep", false))) store.adopt(id, trans);
            else if (Boolean.FALSE.equals(call.getBoolean("mine", true))) store.disown(id, trans);
            else store.decide(id, trans, true);
            call.resolve();
        } catch (Throwable e) { call.reject(WatchStore.brief(e)); }
    }

    @PluginMethod
    public void runNow(PluginCall call) {
        final Context app = getContext().getApplicationContext();
        new Thread(() -> { try { WatchRunner.runOnce(app); } catch (Throwable t) { try { new WatchStore(app).setCrash("av-watch | " + WatchStore.brief(t)); } catch (Throwable ignored) { } } finally { try { call.resolve(); } catch (Throwable ignored) { } } }, "av-watch").start();
    }
}
