package com.anchorvaultcoin.wallet.watch;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Решения сторожа — без Android, чтобы проверяться обычными JUnit-тестами.
 *
 * Правило. Вывод начинается заранее подписанным переходом (transTxid уровня).
 * Телефон не знает, начал ли его владелец на компьютере, поэтому:
 *  - увидел переход — спрашивает «Это вы?» (уведомление с кнопками «Это я» / «Отменить»);
 *  - «Это я» — молчит до конца этого вывода;
 *  - «Отменить» — сразу публикует заранее подписанную отмену;
 *  - ответа нет, а прошла половина ожидания (N/2 подтверждений) — отменяет сам.
 *    Отмена безвредна: деньги возвращаются в сейф следующего уровня.
 *  - на последнем уровне отмены нет — тревога. Если сейф открыт на этом телефоне и у него есть готовый
 *    перевод на аварийный адрес, без ответа через половину ожидания сторож отправляет деньги туда:
 *    иначе их забрал бы вор. Не раньше чем через полчаса после первой тревоги — человек успевает сказать «Это я»
 *    (если до конца срока осталось меньше двух часов — раньше);
 *  - отмена (или перевод на резерв) ждёт блока, а от срока осталась четверть — зовёт человека открыть приложение:
 *    оно доплатит комиссию сети. У сторожа ключей нет, сам он доплатить не может.
 */
public final class WatchEngine {

    public interface Chain {
        int tip() throws Exception;
        /** null — сеть такой транзакции не знает; иначе высота блока или 0, если в мемпуле. */
        Integer height(String txid) throws Exception;
        String broadcast(String rawHex) throws Exception;
        /**
         * Можно ли считать, что транзакция, после которой сторож УСПОКАИВАЕТСЯ (отмена, аварийный перевод), уже в сети.
         * Слова одного обозревателя мало: соврав, он отключил бы защиту. null — считать, что её нет;
         * 0 — есть, но не окончательно (отмену стоит переслать); иначе высота блока.
         */
        default Integer settled(String txid) throws Exception { return height(txid); }
    }

    /** Состояние одного сейфа между проверками. */
    public static final class State {
        public final Set<String> owner = new HashSet<>();       // переходы, которые владелец признал своими
        public final Set<String> userCancel = new HashSet<>();  // переходы, которые велено отменить
        public final Set<String> sent = new HashSet<>();        // отмены, уже отправленные в сеть
        public final Map<String, Long> asked = new HashMap<>(); // когда последний раз спрашивали
        public String lastStatus = "";
    }

    public enum Kind { IDLE, ASK, OWNER, CANCEL_SENT, CANCEL_FAILED, TERMINAL, RESERVE_SENT, RESERVE_FAILED, STUCK, ERROR }

    public static final class Event {
        public final Kind kind;
        public final int level;
        public final String transTxid;
        public final int confirmations;
        public final int blocksLeft;
        public final boolean notify;
        public final String detail;
        Event(Kind kind, int level, String transTxid, int confirmations, int blocksLeft, boolean notify, String detail) {
            this.kind = kind; this.level = level; this.transTxid = transTxid; this.confirmations = confirmations;
            this.blocksLeft = blocksLeft; this.notify = notify; this.detail = detail;
        }
    }

    static final long ASK_EVERY_MS = 3L * 60 * 60 * 1000;      // напоминать раз в 3 часа
    static final long TERMINAL_EVERY_MS = 6L * 60 * 60 * 1000;
    static final long DUP_GRACE_MS = 20L * 60 * 1000;           // «уже знаю», а отмены не видно дольше — тревога
    static final long FAIL_EVERY_MS = 30L * 60 * 1000;          // тревога «отмена не ушла» звенит не чаще (статус виден всегда)
    static final long RESERVE_GRACE_MS = 30L * 60 * 1000;       // от первой тревоги до перевода на аварийный адрес — не меньше

    static final long STUCK_EVERY_MS = 60L * 60 * 1000;         // «отмена не попадает в блок» — не чаще раза в час

    public static int deadline(int n) { return Math.max(1, n / 2); }
    /** С какого подтверждения перехода ждать молча уже нельзя: осталась четверть срока. */
    static int lateFor(int n) { return Math.max(1, n - n / 4); }

    public static Event check(WatchPlan plan, State st, Chain chain, long now) {
        try {
            int tip = chain.tip();
            int pending = -1;                      // уровень, чья отмена пока только в мемпуле
            int idle = -1;                         // уровень, вывода с которого не видно
            WatchPlan.Level stuck = null; int stuckConf = 0;   // отмена ждёт блока, а срок на исходе
            for (WatchPlan.Level L : plan.levels) {
                Integer th;
                try { th = chain.height(L.transTxid); }
                catch (Exception e) { if (idle < 0) throw e; continue; }
                // Перехода не видно. Дальше всё равно смотрим: обозреватель, скрывший один переход, не должен
                // скрыть этим и вывод с более глубокого уровня.
                if (th == null) { if (idle < 0) idle = L.i; continue; }
                idle = -1;
                int conf = th > 0 ? Math.max(0, tip - th + 1) : 0;
                int left = Math.max(0, plan.n - conf);
                if (L.cancelTxid != null) {
                    Integer ch = chain.settled(L.cancelTxid);
                    if (ch != null) {
                        // Отмена уже в сети. Пока она только в мемпуле, уровень не закрыт окончательно: узлы могли её
                        // выбросить — пересылаем при каждом запуске (повтор безвреден). Следующий уровень всё равно
                        // смотрим: вор мог опубликовать и его переход вслед за отменой.
                        st.asked.remove("dup:" + L.cancelTxid);
                        if (ch == 0) {
                            pending = L.i;
                            if (L.cancelRaw != null) { try { chain.broadcast(L.cancelRaw); } catch (Exception ignored) { } }
                            if (conf >= lateFor(plan.n)) { stuck = L; stuckConf = conf; }
                        }
                        continue;
                    }
                }
                // Деньги уже ушли аварийным переводом на аварийный адрес человека: отменять нечего, тревоги нет.
                Integer rh = L.reserveTxid != null ? chain.settled(L.reserveTxid) : null;
                if (rh != null) {
                    st.lastStatus = "reserve:" + L.i;
                    if (rh == 0 && L.reserveRaw != null) { try { chain.broadcast(L.reserveRaw); } catch (Exception ignored) { } }
                    if (rh == 0 && conf >= lateFor(plan.n)) return stuck(st, L, L.reserveTxid, conf, left, now);
                    return new Event(Kind.IDLE, L.i, L.transTxid, 0, 0, false, "аварийный вывод");
                }
                if (st.owner.contains(L.transTxid)) {
                    st.lastStatus = "owner:" + L.i;
                    return new Event(Kind.OWNER, L.i, L.transTxid, conf, left, false, null);
                }
                boolean asked = st.userCancel.contains(L.transTxid), late = conf >= deadline(plan.n);
                if (L.cancelRaw == null) {
                    if (L.reserveRaw != null) {
                        Long seen = st.asked.get("seen:" + L.transTxid);
                        if (seen == null || seen > now) { seen = now; st.asked.put("seen:" + L.transTxid, now); }
                        long grace = Math.min(RESERVE_GRACE_MS, plan.minutes(left) * 60_000L / 4);
                        if (asked || (late && now - seen >= grace)) return publish(st, chain, L, true, conf, left, now);
                    }
                    boolean nt = due(st, L.transTxid, now, TERMINAL_EVERY_MS);
                    st.lastStatus = "terminal:" + L.i;
                    return new Event(Kind.TERMINAL, L.i, L.transTxid, conf, L.reserveRaw == null ? left : Math.max(0, deadline(plan.n) - conf), nt, L.reserveRaw == null ? null : "reserve");
                }
                if (asked || late) return publish(st, chain, L, false, conf, left, now);
                boolean nt = due(st, L.transTxid, now, ASK_EVERY_MS);
                st.lastStatus = "ask:" + L.i;
                return new Event(Kind.ASK, L.i, L.transTxid, conf, Math.max(0, deadline(plan.n) - conf), nt, null);
            }
            if (stuck != null) { st.lastStatus = "cancel-pending:" + stuck.i; return stuck(st, stuck, stuck.cancelTxid, stuckConf, Math.max(0, plan.n - stuckConf), now); }
            if (idle >= 0) {
                if (pending >= 0) { st.lastStatus = "cancel-pending:" + pending; return new Event(Kind.IDLE, idle, null, 0, 0, false, "отмена ждёт подтверждения"); }
                st.lastStatus = "idle:" + idle; return new Event(Kind.IDLE, idle, null, 0, 0, false, null);
            }
            st.lastStatus = "done";
            return new Event(Kind.IDLE, plan.levels.size() - 1, null, 0, 0, false, "все уровни пройдены");
        } catch (Exception e) {
            return new Event(Kind.ERROR, -1, null, 0, 0, false, String.valueOf(e.getMessage()));
        }
    }

    private static Event stuck(State st, WatchPlan.Level L, String txid, int conf, int left, long now) {
        return new Event(Kind.STUCK, L.i, L.transTxid, conf, left, due(st, "stuck:" + txid, now, STUCK_EVERY_MS), null);
    }

    /** Отправить заранее подписанную отмену или (на последнем уровне) перевод на аварийный адрес. */
    private static Event publish(State st, Chain chain, WatchPlan.Level L, boolean reserve, int conf, int left, long now) {
        String raw = reserve ? L.reserveRaw : L.cancelRaw, txid = reserve ? L.reserveTxid : L.cancelTxid;
        String word = reserve ? "reserve-sent:" : "cancel:", bad = reserve ? "reserve-failed:" : "cancel-failed:";
        Kind sent = reserve ? Kind.RESERVE_SENT : Kind.CANCEL_SENT, failed = reserve ? Kind.RESERVE_FAILED : Kind.CANCEL_FAILED;
        String why;
        try {
            chain.broadcast(raw);
            boolean first = st.sent.add(txid);
            st.lastStatus = word + L.i;
            return new Event(sent, L.i, L.transTxid, conf, left, first, null);
        } catch (Exception e) {
            // Узел ответил «уже знаю эту транзакцию» (обозреватель ещё не показал отмену) — это не сбой.
            // Любой другой отказ — сеть, низкая комиссия, конфликт с чужой тратой — сбой с тревогой,
            // даже если отмену раньше уже отправляли: её нет в сети, а время идёт.
            why = String.valueOf(e.getMessage());
            if (isDuplicate(e)) {
                // Индекс обозревателя отстаёт от узла на секунды — это норма. Но если и через DUP_GRACE_MS
                // отмены в сети не видно, «уже знаю» ничего не доказывает: тревога.
                String k = "dup:" + txid;
                Long since = st.asked.get(k);
                if (since == null) { since = now; st.asked.put(k, now); }
                if (now - since <= DUP_GRACE_MS) {
                    boolean first = st.sent.add(txid);
                    st.lastStatus = word + L.i;
                    return new Event(sent, L.i, L.transTxid, conf, left, first, null);
                }
                why = "узлы отвечают «уже знаю», но транзакции в сети не видно: " + why;
            }
        }
        st.lastStatus = bad + L.i;
        return new Event(failed, L.i, L.transTxid, conf, left, due(st, "fail:" + txid, now, FAIL_EVERY_MS), why);
    }

    /** Ответ узла «эта транзакция уже есть» (в мемпуле или в блоке): повтор безвреден, это не сбой. */
    static boolean isDuplicate(Exception e) {
        String m = String.valueOf(e == null ? null : e.getMessage()).toLowerCase(java.util.Locale.ROOT);
        if (!m.startsWith("http 400")) return false;            // только ответ узла о самой транзакции, не сбой связи
        return m.contains("txn-already-known") || m.contains("txn-already-in-mempool")
            || m.contains("transaction already in block chain")
            || m.contains("transaction outputs already in utxo set")  // Bitcoin Core 25+
            || (m.contains("transaction with hash") && m.contains("already exists"));  // BlockCypher
    }

    /** Содержательный отказ узла (конфликт трат, низкая комиссия и т. п.): ответ HTTP 400, но не «уже знаю». */
    static boolean isRejection(Exception e) {
        String m = String.valueOf(e == null ? null : e.getMessage()).toLowerCase(java.util.Locale.ROOT);
        return m.startsWith("http 400") && !isDuplicate(e);
    }

    private static boolean due(State st, String key, long now, long every) {
        Long last = st.asked.get(key);
        if (last != null && now - last < every) return false;
        st.asked.put(key, now);
        return true;
    }

    /**
     * Решение человека («Это я» / «Отменить») могло прийти, пока шла долгая проверка со СТАРЫМ состоянием.
     * Проверка решений не принимает, поэтому при записи её итога решения берутся из сохранённого.
     */
    static State merged(State checked, State saved) {
        State s = fromJson(toJson(checked));
        s.owner.clear(); s.owner.addAll(saved.owner);
        s.userCancel.clear(); s.userCancel.addAll(saved.userCancel);
        return s;
    }
    /** Разрешение, подписанное в приложении раньше: оно не отменяет более позднего решения «Отменить». */
    static void adopt(State st, String trans) { if (!st.userCancel.contains(trans)) st.owner.add(trans); }
    /** Вывод до сети не дошёл: разрешения больше нет, но и отменой это не считается — такой вывод снова спросит «Это вы?». */
    static void disown(State st, String trans) { st.owner.remove(trans); }
    static void decide(State st, String trans, boolean mine) {
        if (mine) { st.owner.add(trans); st.userCancel.remove(trans); } else { st.userCancel.add(trans); st.owner.remove(trans); }
    }

    // ── сериализация состояния ──
    public static Map<String, Object> toJson(State s) {
        Map<String, Object> m = new HashMap<>();
        m.put("owner", new ArrayList<>(s.owner));
        m.put("userCancel", new ArrayList<>(s.userCancel));
        m.put("sent", new ArrayList<>(s.sent));
        m.put("asked", new HashMap<String, Object>(s.asked));
        m.put("lastStatus", s.lastStatus);
        return m;
    }

    @SuppressWarnings("unchecked")
    public static State fromJson(Object o) {
        State s = new State();
        if (!(o instanceof Map)) return s;
        Map<String, Object> m = (Map<String, Object>) o;
        addAll(s.owner, m.get("owner")); addAll(s.userCancel, m.get("userCancel")); addAll(s.sent, m.get("sent"));
        Object a = m.get("asked");
        if (a instanceof Map) for (Map.Entry<String, Object> e : ((Map<String, Object>) a).entrySet())
            if (e.getValue() instanceof Long) s.asked.put(e.getKey(), (Long) e.getValue());
        if (m.get("lastStatus") instanceof String) s.lastStatus = (String) m.get("lastStatus");
        return s;
    }
    private static void addAll(Set<String> to, Object l) {
        if (l instanceof List) for (Object x : (List<?>) l) if (x instanceof String) to.add((String) x);
    }

    static List<Event> none() { return new ArrayList<>(); }
}
