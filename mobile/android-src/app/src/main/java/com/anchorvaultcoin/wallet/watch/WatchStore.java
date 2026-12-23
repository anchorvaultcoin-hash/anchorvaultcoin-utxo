package com.anchorvaultcoin.wallet.watch;

import android.content.Context;
import android.content.SharedPreferences;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Строки сторожа и состояние по сейфам — в закрытых настройках приложения.
 * Секретов здесь нет (строка сторожа их не содержит), но файл всё равно
 * личный: allowBackup=false, другим приложениям недоступен.
 */
public final class WatchStore {
    private static final String PREFS = "av_watch";
    private static final Object LOCK = new Object();
    private final SharedPreferences p;

    public WatchStore(Context ctx) { p = ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE); }

    public static final class Entry {
        public final WatchPlan plan;
        public final WatchEngine.State state;
        Entry(WatchPlan plan, WatchEngine.State state) { this.plan = plan; this.state = state; }
    }

    public List<Entry> all() {
        synchronized (LOCK) {
            List<Entry> out = new ArrayList<>();
            for (String id : ids()) {
                String text = p.getString("plan." + id, null);
                if (text == null) continue;
                try {
                    WatchPlan plan = WatchPlan.parse(text);
                    Object st = null;
                    String s = p.getString("state." + id, null);
                    if (s != null) try { st = MiniJson.parse(s); } catch (Exception ignored) { }
                    out.add(new Entry(plan, WatchEngine.fromJson(st)));
                } catch (Exception ignored) { /* испорченная запись — пропускаем */ }
            }
            return out;
        }
    }

    /** Записи, которые не читаются (испорчены): их нельзя молча пропускать — сторож их не охраняет. */
    public List<String> corruptIds() {
        synchronized (LOCK) {
            List<String> out = new ArrayList<>();
            for (String id : ids()) {
                String text = p.getString("plan." + id, null);
                if (text == null) continue;
                try { WatchPlan.parse(text); } catch (Exception e) { out.add(id); }
            }
            return out;
        }
    }

    public WatchPlan add(String text) {
        WatchPlan plan = WatchPlan.parse(text);
        synchronized (LOCK) {
            List<String> ids = ids();
            if (!ids.contains(plan.id)) ids.add(plan.id);
            p.edit().putString("plan." + plan.id, plan.text).putString("ids", android.text.TextUtils.join(",", ids)).apply();
        }
        return plan;
    }

    public void remove(String id) {
        synchronized (LOCK) {
            List<String> ids = ids(); ids.remove(id);
            p.edit().remove("plan." + id).remove("state." + id).putString("ids", android.text.TextUtils.join(",", ids)).apply();
        }
    }

    public void saveState(String id, WatchEngine.State st) {
        synchronized (LOCK) { p.edit().putString("state." + id, MiniJson.write(WatchEngine.toJson(st))).apply(); }
    }

    public WatchEngine.State state(String id) {
        synchronized (LOCK) {
            String s = p.getString("state." + id, null);
            try { return WatchEngine.fromJson(s == null ? null : MiniJson.parse(s)); } catch (Exception e) { return new WatchEngine.State(); }
        }
    }

    public void setLastRun(long when, String error) {
        p.edit().putLong("lastRun", when).putString("lastError", error == null ? "" : error).apply();
    }
    /** Короткий текст ошибки со строкой, где она случилась — для экрана пульта. */
    public static String brief(Throwable t) {
        StringBuilder b = new StringBuilder(t.getClass().getSimpleName()).append(": ").append(t.getMessage());
        StackTraceElement[] st = t.getStackTrace();
        for (int i = 0; i < Math.min(4, st.length); i++) b.append(" @").append(st[i].getClassName().replaceAll(".*\\.", "")).append(':').append(st[i].getLineNumber());
        if (t.getCause() != null && t.getCause() != t) b.append(" ← ").append(t.getCause());
        return b.toString();
    }
    public void setCrash(String s) { p.edit().putString("crash", s).commit(); }
    public String crash() { return p.getString("crash", ""); }
    public long lastRun() { return p.getLong("lastRun", 0); }
    public String lastError() { return p.getString("lastError", ""); }

    private List<String> ids() {
        List<String> l = new ArrayList<>();
        String s = p.getString("ids", "");
        for (String x : s.split(",")) if (!x.isEmpty()) l.add(x);
        return l;
    }

    public Map<String, Object> summary(Entry e) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", e.plan.id); m.put("net", e.plan.net); m.put("coin", e.plan.coin()); m.put("mainnet", e.plan.mainnet());
        m.put("level", e.plan.level); m.put("N", e.plan.n); m.put("address", e.plan.address);
        m.put("status", e.state.lastStatus);
        return m;
    }
}
