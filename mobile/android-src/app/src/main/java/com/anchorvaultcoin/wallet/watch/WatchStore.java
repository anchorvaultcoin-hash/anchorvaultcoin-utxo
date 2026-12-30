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

    /** Больше чужих строк не принимаем: их запросы заняли бы время, нужное своим сейфам. */
    private static final int MAX_PASTED = 40;

    public static final class Entry {
        public final WatchPlan plan;
        public final WatchEngine.State state;
        public final boolean own;                 // сейф открыт в приложении на этом телефоне (а не вставлен строкой)
        Entry(WatchPlan plan, WatchEngine.State state, boolean own) { this.plan = plan; this.state = state; this.own = own; }
    }

    public List<Entry> all() {
        synchronized (LOCK) {
            List<Entry> out = new ArrayList<>();
            int mine = 0;                          // свои сейфы — первыми: на них время обхода найдётся всегда
            for (String id : ids()) {
                String text = p.getString("plan." + id, null);
                if (text == null) continue;
                boolean own = p.getBoolean("own." + id, false);
                try {
                    WatchPlan plan = WatchPlan.parse(text);
                    Object st = null;
                    String s = p.getString("state." + id, null);
                    if (s != null) try { st = MiniJson.parse(s); } catch (Exception ignored) { }
                    out.add(own ? mine++ : out.size(), new Entry(plan, WatchEngine.fromJson(st), own));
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

    /**
     * own — план своего сейфа от приложения; иначе это строка, вставленная человеком. Вставленная не должна
     * ослабить охрану: подменить план уже известного сейфа ею нельзя (номер сейфа не секрет).
     */
    public WatchPlan add(String text, boolean own) {
        WatchPlan plan = WatchPlan.parse(text);
        synchronized (LOCK) {
            List<String> ids = ids();
            if (!own) {
                if (p.getBoolean("own." + plan.id, false)) throw new IllegalArgumentException("этот сейф открыт на этом телефоне и уже под охраной");
                if (plan.sendsReserve()) throw new IllegalArgumentException("неверный формат");
                WatchPlan old = null;
                try { old = WatchPlan.parse(p.getString("plan." + plan.id, null)); } catch (Exception ignored) { /* нет или испорчена */ }
                if (old != null && !old.sameVault(plan)) throw new IllegalArgumentException("под этим номером уже охраняется другой сейф — строка не принята");
                if (old == null && ids.size() >= MAX_PASTED) throw new IllegalArgumentException("под охраной уже слишком много сейфов");
            }
            if (!ids.contains(plan.id)) ids.add(plan.id);
            p.edit().putString("plan." + plan.id, plan.text).putBoolean("own." + plan.id, own).putString("ids", android.text.TextUtils.join(",", ids)).apply();
        }
        return plan;
    }

    public void remove(String id) {
        synchronized (LOCK) {
            List<String> ids = ids(); ids.remove(id);
            p.edit().remove("plan." + id).remove("own." + id).remove("state." + id).putString("ids", android.text.TextUtils.join(",", ids)).apply();
        }
    }

    /** Сейф Ethereum: чей аварийный адрес проверять. null — охранять нечего. */
    public EthWatch.Guard eth() {
        String s = p.getString("eth", "");
        if (s.isEmpty()) return null;
        try { return EthWatch.Guard.read(s); } catch (Exception e) { return null; }
    }
    /** Сколько сейфов под охраной: BTC и LTC — по строкам сторожа, Ethereum — со слов страницы. */
    public int guarded() { EthWatch.Guard g = eth(); return all().size() + (g == null ? 0 : g.vaults); }
    public void setEth(EthWatch.Guard g) { p.edit().putString("eth", g == null ? "" : g.write()).apply(); }
    /** О новой смене — сразу, об одной и той же напоминаем раз в 12 часов, пока человек не ответит в приложении. */
    public boolean dueEth(String key, long now) {
        synchronized (LOCK) {
            if (key.equals(p.getString("ethKey", "")) && now - p.getLong("ethTold", 0) < 12L * 60 * 60 * 1000) return false;
            p.edit().putString("ethKey", key).putLong("ethTold", now).apply();
            return true;
        }
    }

    /** Итог проверки. Решения человека, пришедшие за её время, не затираются; удалённый сейф не воскресает. */
    public void saveChecked(String id, WatchEngine.State st) {
        synchronized (LOCK) {
            if (!ids().contains(id)) return;
            p.edit().putString("state." + id, MiniJson.write(WatchEngine.toJson(WatchEngine.merged(st, state(id))))).apply();
        }
    }

    /** Решение человека: «Это я» или «Отменить». Пишется сразу и до возврата. */
    public void decide(String id, String trans, boolean mine) {
        synchronized (LOCK) {
            WatchEngine.State st = state(id);
            WatchEngine.decide(st, trans, mine);
            p.edit().putString("state." + id, MiniJson.write(WatchEngine.toJson(st))).commit();
        }
    }

    /** Вывод до сети не дошёл: приложение снимает своё разрешение. */
    public void disown(String id, String trans) {
        synchronized (LOCK) {
            WatchEngine.State st = state(id);
            WatchEngine.disown(st, trans);
            p.edit().putString("state." + id, MiniJson.write(WatchEngine.toJson(st))).commit();
        }
    }

    /** Вывод, разрешённый в приложении раньше: приложение напоминает о нём при каждом запуске. */
    public void adopt(String id, String trans) {
        synchronized (LOCK) {
            WatchEngine.State st = state(id);
            WatchEngine.adopt(st, trans);
            p.edit().putString("state." + id, MiniJson.write(WatchEngine.toJson(st))).commit();
        }
    }

    public WatchEngine.State state(String id) {
        synchronized (LOCK) {
            String s = p.getString("state." + id, null);
            try { return WatchEngine.fromJson(s == null ? null : MiniJson.parse(s)); } catch (Exception e) { return new WatchEngine.State(); }
        }
    }

    public void setLastRun(long when, String error) {
        synchronized (LOCK) {
            long since = error == null || error.isEmpty() ? 0 : failSince() > 0 ? failSince() : when;
            p.edit().putLong("lastRun", when).putString("lastError", error == null ? "" : error).putLong("failSince", since).apply();
        }
    }
    /** С какого времени проверки подряд не удаются; 0 — последняя удалась. */
    public long failSince() { return p.getLong("failSince", 0); }
    /** Проверка не удаётся дольше FAILING_MS: сеть бывает недоступна минутами, но не часами. */
    public boolean failing(long now) { return failSince() > 0 && now - failSince() > FAILING_MS; }
    /** Пора ли сказать об этом (не чаще двух раз в сутки). */
    public boolean dueFailNotice(long now) {
        synchronized (LOCK) {
            if (!failing(now) || now - p.getLong("failTold", 0) < 12L * 60 * 60 * 1000) return false;
            p.edit().putLong("failTold", now).apply();
            return true;
        }
    }
    static final long FAILING_MS = 2L * 60 * 60 * 1000;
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
        m.put("status", e.state.lastStatus); m.put("own", e.own); m.put("mine", new ArrayList<>(e.state.owner));
        return m;
    }
}
