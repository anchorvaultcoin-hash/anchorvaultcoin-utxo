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
 *  - на последнем уровне отмены нет — только тревога.
 */
public final class WatchEngine {

    public interface Chain {
        int tip() throws Exception;
        /** null — сеть такой транзакции не знает; иначе высота блока или 0, если в мемпуле. */
        Integer height(String txid) throws Exception;
        String broadcast(String rawHex) throws Exception;
    }

    /** Состояние одного сейфа между проверками. */
    public static final class State {
        public final Set<String> owner = new HashSet<>();       // переходы, которые владелец признал своими
        public final Set<String> userCancel = new HashSet<>();  // переходы, которые велено отменить
        public final Set<String> sent = new HashSet<>();        // отмены, уже отправленные в сеть
        public final Map<String, Long> asked = new HashMap<>(); // когда последний раз спрашивали
        public String lastStatus = "";
    }

    public enum Kind { IDLE, ASK, OWNER, CANCEL_SENT, CANCEL_FAILED, TERMINAL, ERROR }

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

    public static int deadline(int n) { return Math.max(1, n / 2); }

    public static Event check(WatchPlan plan, State st, Chain chain, long now) {
        try {
            int tip = chain.tip();
            int pending = -1;                      // уровень, чья отмена пока только в мемпуле
            for (WatchPlan.Level L : plan.levels) {
                Integer th = chain.height(L.transTxid);
                if (th == null) {
                    if (pending >= 0) { st.lastStatus = "cancel-pending:" + pending; return new Event(Kind.IDLE, L.i, null, 0, 0, false, "отмена ждёт подтверждения"); }
                    st.lastStatus = "idle:" + L.i; return new Event(Kind.IDLE, L.i, null, 0, 0, false, null);
                }
                if (L.cancelTxid != null) {
                    Integer ch = chain.height(L.cancelTxid);
                    if (ch != null) {
                        // Отмена уже в сети. Пока она только в мемпуле, уровень не закрыт окончательно: узлы могли её
                        // выбросить — пересылаем при каждом запуске (повтор безвреден). Следующий уровень всё равно
                        // смотрим: вор мог опубликовать и его переход вслед за отменой.
                        st.asked.remove("dup:" + L.cancelTxid);
                        if (ch == 0) { pending = L.i; if (L.cancelRaw != null) { try { chain.broadcast(L.cancelRaw); } catch (Exception ignored) { } } }
                        continue;
                    }
                }
                // Деньги уже ушли резервным переводом на резервный адрес человека: отменять нечего, тревоги нет.
                if (L.reserveTxid != null && chain.height(L.reserveTxid) != null) { st.lastStatus = "reserve:" + L.i; return new Event(Kind.IDLE, L.i, L.transTxid, 0, 0, false, "резервный вывод"); }
                int conf = th > 0 ? Math.max(0, tip - th + 1) : 0;
                int left = Math.max(0, plan.n - conf);
                if (st.owner.contains(L.transTxid)) {
                    st.lastStatus = "owner:" + L.i;
                    return new Event(Kind.OWNER, L.i, L.transTxid, conf, left, false, null);
                }
                if (L.cancelRaw == null) {
                    boolean nt = due(st, L.transTxid, now, TERMINAL_EVERY_MS);
                    st.lastStatus = "terminal:" + L.i;
                    return new Event(Kind.TERMINAL, L.i, L.transTxid, conf, left, nt, null);
                }
                if (st.userCancel.contains(L.transTxid) || conf >= deadline(plan.n)) {
                    try {
                        chain.broadcast(L.cancelRaw);
                        boolean first = st.sent.add(L.cancelTxid);
                        st.lastStatus = "cancel:" + L.i;
                        return new Event(Kind.CANCEL_SENT, L.i, L.transTxid, conf, left, first, null);
                    } catch (Exception e) {
                        // Узел ответил «уже знаю эту транзакцию» (обозреватель ещё не показал отмену) — это не сбой.
                        // Любой другой отказ — сеть, низкая комиссия, конфликт с чужой тратой — сбой с тревогой,
                        // даже если отмену раньше уже отправляли: её нет в сети, а время идёт.
                        if (isDuplicate(e)) {
                            // Индекс обозревателя отстаёт от узла на секунды — это норма. Но если и через DUP_GRACE_MS
                            // отмены в сети не видно, «уже знаю» ничего не доказывает: тревога.
                            String k = "dup:" + L.cancelTxid;
                            Long since = st.asked.get(k);
                            if (since == null) { since = now; st.asked.put(k, now); }
                            if (now - since <= DUP_GRACE_MS) {
                                boolean first = st.sent.add(L.cancelTxid);
                                st.lastStatus = "cancel:" + L.i;
                                return new Event(Kind.CANCEL_SENT, L.i, L.transTxid, conf, left, first, null);
                            }
                            st.lastStatus = "cancel-failed:" + L.i;
                            return new Event(Kind.CANCEL_FAILED, L.i, L.transTxid, conf, left, due(st, "fail:" + L.cancelTxid, now, FAIL_EVERY_MS),
                                "узлы отвечают «уже знаю», но отмены в сети не видно: " + e.getMessage());
                        }
                        st.lastStatus = "cancel-failed:" + L.i;
                        return new Event(Kind.CANCEL_FAILED, L.i, L.transTxid, conf, left, due(st, "fail:" + L.cancelTxid, now, FAIL_EVERY_MS), String.valueOf(e.getMessage()));
                    }
                }
                boolean nt = due(st, L.transTxid, now, ASK_EVERY_MS);
                st.lastStatus = "ask:" + L.i;
                return new Event(Kind.ASK, L.i, L.transTxid, conf, Math.max(0, deadline(plan.n) - conf), nt, null);
            }
            st.lastStatus = "done";
            return new Event(Kind.IDLE, plan.levels.size() - 1, null, 0, 0, false, "все уровни пройдены");
        } catch (Exception e) {
            return new Event(Kind.ERROR, -1, null, 0, 0, false, String.valueOf(e.getMessage()));
        }
    }

    /** Ответ узла «эта транзакция уже есть» (в мемпуле или в блоке): повтор безвреден, это не сбой. */
    static boolean isDuplicate(Exception e) {
        String m = String.valueOf(e == null ? null : e.getMessage()).toLowerCase(java.util.Locale.ROOT);
        if (!m.startsWith("http 400")) return false;            // только ответ узла о самой транзакции, не сбой связи
        return m.contains("txn-already-known") || m.contains("txn-already-in-mempool")
            || m.contains("transaction already in block chain")
            || m.contains("transaction outputs already in utxo set");  // Bitcoin Core 25+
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
