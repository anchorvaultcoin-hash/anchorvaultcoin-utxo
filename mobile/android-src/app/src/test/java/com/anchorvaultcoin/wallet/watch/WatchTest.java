package com.anchorvaultcoin.wallet.watch;

import static org.junit.Assert.*;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.Test;

public class WatchTest {
    static final String PLAN = "AVWATCH1.eyJ2IjoxLCJpZCI6IjAxMjM0NTY3ODlhYmNkZWYiLCJuZXQiOiJidGMtc2lnbmV0IiwibGV2ZWwiOiJTQUZFIiwiTiI6MTQ0LCJhZGRyZXNzIjoidGIxcGV4YW1wbGVhZGRyZXNzMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMCIsImxldmVscyI6W3siaSI6MCwiZnJvbVR4aWQiOiJmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmIiwiZnJvbVZvdXQiOjAsInRyYW5zVHhpZCI6ImFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWEiLCJjYW5jZWxSYXciOiIwMjAwYWFiYiIsImNhbmNlbFR4aWQiOiJjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjIn0seyJpIjoxLCJmcm9tVHhpZCI6ImNjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2MiLCJmcm9tVm91dCI6MCwidHJhbnNUeGlkIjoiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYiIsImNhbmNlbFJhdyI6bnVsbCwiY2FuY2VsVHhpZCI6bnVsbH1dfQ.f3d3e31151b11ad2";
    static final String T = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    static final String T2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    static final String C = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

    static final class Fake implements WatchEngine.Chain {
        int tip = 1000;
        final Map<String, Integer> h = new HashMap<>();
        final List<String> sent = new ArrayList<>();
        boolean failBroadcast = false;
        String failMsg = "rejected";
        public int tip() { return tip; }
        public Integer height(String txid) { return h.get(txid); }
        public String broadcast(String raw) throws Exception {
            if (failBroadcast) throw new Exception(failMsg);
            sent.add(raw); if (raw.equals("0200aabb")) h.put(C, 0); return C;
        }
    }

    @Test public void parsesRealFormat() {
        WatchPlan p = WatchPlan.parse(PLAN);
        assertEquals("btc-signet", p.net); assertEquals(144, p.n); assertEquals(2, p.levels.size());
        assertEquals("0200aabb", p.levels.get(0).cancelRaw); assertNull(p.levels.get(1).cancelRaw);
        assertEquals("BTC", p.coin()); assertFalse(p.mainnet());
        assertNotNull(WatchPlan.parse(PLAN.substring(0, 50) + "\n " + PLAN.substring(50)));   // переносы строк при копировании
    }

    @Test public void rejectsDamaged() {
        String[] bad = { "", "AVWATCH2" + PLAN.substring(8), PLAN.substring(0, PLAN.length() - 1) + "0",
            PLAN.replace(".f3d3", ".0000"), PLAN.substring(0, 40) + "x" + PLAN.substring(41), "hello" };
        for (String b : bad) {
            try { WatchPlan.parse(b); fail("принята испорченная строка: " + b); } catch (IllegalArgumentException ok) { }
        }
    }

    @Test public void idleWhenNoWithdrawal() {
        Fake f = new Fake(); WatchEngine.State st = new WatchEngine.State();
        WatchEngine.Event e = WatchEngine.check(WatchPlan.parse(PLAN), st, f, 0);
        assertEquals(WatchEngine.Kind.IDLE, e.kind); assertFalse(e.notify); assertTrue(f.sent.isEmpty());
    }

    @Test public void asksThenRemindsEvery3h() {
        Fake f = new Fake(); f.h.put(T, 0); WatchEngine.State st = new WatchEngine.State(); WatchPlan p = WatchPlan.parse(PLAN);
        WatchEngine.Event e = WatchEngine.check(p, st, f, 0);
        assertEquals(WatchEngine.Kind.ASK, e.kind); assertTrue(e.notify); assertTrue(f.sent.isEmpty());
        assertFalse(WatchEngine.check(p, st, f, 60_000).notify);
        assertTrue(WatchEngine.check(p, st, f, WatchEngine.ASK_EVERY_MS + 1).notify);
    }

    @Test public void ownerConfirmedIsLeftAlone() {
        Fake f = new Fake(); f.h.put(T, 990); WatchEngine.State st = new WatchEngine.State(); st.owner.add(T);
        WatchEngine.Event e = WatchEngine.check(WatchPlan.parse(PLAN), st, f, 0);
        assertEquals(WatchEngine.Kind.OWNER, e.kind); assertTrue(f.sent.isEmpty());
    }

    @Test public void userCancelBroadcastsAtOnce() {
        Fake f = new Fake(); f.h.put(T, 0); WatchEngine.State st = new WatchEngine.State(); st.userCancel.add(T);
        WatchEngine.Event e = WatchEngine.check(WatchPlan.parse(PLAN), st, f, 0);
        assertEquals(WatchEngine.Kind.CANCEL_SENT, e.kind); assertEquals(1, f.sent.size()); assertEquals("0200aabb", f.sent.get(0));
    }

    @Test public void autoCancelAtHalfTheWait() {
        Fake f = new Fake(); WatchPlan p = WatchPlan.parse(PLAN); WatchEngine.State st = new WatchEngine.State();
        f.h.put(T, f.tip - WatchEngine.deadline(p.n) + 2);   // ещё не половина
        assertEquals(WatchEngine.Kind.ASK, WatchEngine.check(p, st, f, 0).kind);
        f.h.put(T, f.tip - WatchEngine.deadline(p.n) + 1);   // ровно половина ожидания
        assertEquals(WatchEngine.Kind.CANCEL_SENT, WatchEngine.check(p, st, f, 1).kind);
        assertEquals(1, f.sent.size());
    }

    @Test public void cancelledLevelMovesOnToNext() {
        Fake f = new Fake(); f.h.put(T, 900); f.h.put(C, 905);
        WatchEngine.Event e = WatchEngine.check(WatchPlan.parse(PLAN), new WatchEngine.State(), f, 0);
        assertEquals(WatchEngine.Kind.IDLE, e.kind); assertEquals(1, e.level);
    }

    @Test public void mempoolCancelIsResentAndReportedAsPending() {
        Fake f = new Fake(); f.h.put(T, 900); f.h.put(C, 0);                 // отмена пока только в мемпуле
        WatchEngine.State st = new WatchEngine.State();
        WatchEngine.Event e = WatchEngine.check(WatchPlan.parse(PLAN), st, f, 0);
        assertEquals(WatchEngine.Kind.IDLE, e.kind); assertEquals(1, e.level);
        assertEquals("cancel-pending:0", st.lastStatus);                     // не «в покое», а «отмена ждёт подтверждения»
        assertEquals(1, f.sent.size());                                       // переслана заново (узлы могли её выбросить)
    }

    @Test public void confirmedCancelIsNotResent() {
        Fake f = new Fake(); f.h.put(T, 900); f.h.put(C, 905);
        WatchEngine.State st = new WatchEngine.State();
        WatchEngine.check(WatchPlan.parse(PLAN), st, f, 0);
        assertEquals("idle:1", st.lastStatus); assertEquals(0, f.sent.size());
    }

    @Test public void droppedCancelIsHandledAgain() {
        Fake f = new Fake(); f.h.put(T, 900);                                 // отмену выбросили: перехода не отменить без неё
        WatchEngine.State st = new WatchEngine.State(); st.userCancel.add(T);
        WatchEngine.Event e = WatchEngine.check(WatchPlan.parse(PLAN), st, f, 0);
        assertEquals(WatchEngine.Kind.CANCEL_SENT, e.kind); assertEquals(0, e.level); assertEquals(1, f.sent.size());
    }

    @Test public void explorer404DoesNotHideWhatAnotherSees() throws Exception {
        List<String> src = java.util.Arrays.asList("https://a", "https://b");
        Esplora.Getter first404 = (url, code) -> { if (url.startsWith("https://a")) { code[0] = 404; return "Transaction not found"; } code[0] = 200; return "{\"confirmed\":true,\"block_height\":777}"; };
        assertEquals(Integer.valueOf(777), Esplora.heightFrom(src, first404, T));
        Esplora.Getter mempool = (url, code) -> { if (url.startsWith("https://a")) { code[0] = 404; return ""; } code[0] = 200; return "{\"confirmed\":false}"; };
        assertEquals(Integer.valueOf(0), Esplora.heightFrom(src, mempool, T));
        Esplora.Getter both404 = (url, code) -> { code[0] = 404; return ""; };
        assertNull(Esplora.heightFrom(src, both404, T));
        Esplora.Getter errThen404 = (url, code) -> { if (url.startsWith("https://a")) throw new Exception("timeout"); code[0] = 404; return ""; };
        try { Esplora.heightFrom(src, errThen404, T); fail("один молчит, другой «404» — это «не знаю», а не «транзакции нет»"); } catch (Exception ok) { }
        Esplora.Getter allDown = (url, code) -> { throw new Exception("timeout"); };
        try { Esplora.heightFrom(src, allDown, T); fail("все обозреватели молчат — это ошибка, а не «транзакции нет»"); } catch (Exception ok) { }
    }

    /** Обозреватели для проверок: на каждый запрос о транзакции — свой ответ: "404", "err", "mem" или высота. */
    static Esplora.Getter net(Map<String, String[]> tx, int tip) {
        return (url, code) -> {
            int i = url.charAt(1) - '0';
            if (url.endsWith("/blocks/tip/height")) return String.valueOf(tip);
            String[] a = null;
            for (String k : tx.keySet()) if (url.contains("/tx/" + k + "/")) a = tx.get(k);
            String r = a == null ? "404" : a[i];
            if (r.equals("err")) throw new Exception("HTTP 503");
            if (r.equals("404")) { code[0] = 404; return ""; }
            return r.equals("mem") ? "{\"confirmed\":false}" : "{\"confirmed\":true,\"block_height\":" + r + "}";
        };
    }
    static final List<String> FIVE = java.util.Arrays.asList("s0", "s1", "s2", "s3", "s4");

    /** Настоящий разбор ответов + решения сторожа вместе. */
    static WatchEngine.Chain chainOf(Map<String, String[]> tx, int tip, List<String> sent) {
        Esplora.Getter g = net(tx, tip);
        return new WatchEngine.Chain() {
            public int tip() throws Exception { return Esplora.tipFrom(FIVE, g); }
            public Integer height(String t) throws Exception { return Esplora.heightFrom(FIVE, g, t); }
            public Integer settled(String t) throws Exception { return Esplora.settledFrom(FIVE, g, t); }
            public String broadcast(String raw) { sent.add(raw); return C; }
        };
    }

    @Test public void oneLiarCannotSuppressTheCancel() {
        for (String lie : new String[]{ "950", "mem" }) {
            Map<String, String[]> tx = new HashMap<>(); List<String> sent = new ArrayList<>();
            tx.put(T, new String[]{ "900", "900", "900", "900", "900" });
            tx.put(C, new String[]{ "404", "404", lie, "404", "404" });       // «отмена уже прошла» говорит только один
            WatchEngine.Event e = WatchEngine.check(WatchPlan.parse(PLAN), new WatchEngine.State(), chainOf(tx, 1000, sent), 0);
            assertEquals(WatchEngine.Kind.CANCEL_SENT, e.kind); assertEquals(1, sent.size());
        }
    }

    @Test public void silentExplorerDoesNotDelayTheCancel() {
        Map<String, String[]> tx = new HashMap<>(); List<String> sent = new ArrayList<>();
        tx.put(T, new String[]{ "900", "900", "900", "900", "err" });
        tx.put(C, new String[]{ "404", "404", "404", "404", "err" });
        WatchEngine.Event e = WatchEngine.check(WatchPlan.parse(PLAN), new WatchEngine.State(), chainOf(tx, 1000, sent), 0);
        assertEquals(WatchEngine.Kind.CANCEL_SENT, e.kind); assertEquals(1, sent.size());
    }

    @Test public void liarWhileOthersAreSilentStillGetsCancelResent() {
        Map<String, String[]> tx = new HashMap<>(); List<String> sent = new ArrayList<>();
        tx.put(T, new String[]{ "900", "err", "err", "err", "err" });
        tx.put(C, new String[]{ "950", "err", "err", "err", "err" });
        WatchEngine.check(WatchPlan.parse(PLAN), new WatchEngine.State(), chainOf(tx, 1000, sent), 0);
        assertEquals(1, sent.size());
    }

    /** Тот же план, но на первом уровне есть аварийный перевод (строка пересобирается с верной суммой). */
    static WatchPlan withReserve(String reserveTxid) throws Exception {
        String[] q = PLAN.split("\\.");
        String j = new String(java.util.Base64.getUrlDecoder().decode(q[1]), "UTF-8");
        j = j.replaceFirst("\"cancelTxid\":\"" + C + "\"", "\"cancelTxid\":\"" + C + "\",\"reserveTxid\":\"" + reserveTxid + "\"");
        byte[] b = j.getBytes("UTF-8"), h = java.security.MessageDigest.getInstance("SHA-256").digest(b);
        StringBuilder x = new StringBuilder(); for (byte v : h) x.append(String.format("%02x", v));
        WatchPlan p = WatchPlan.parse(q[0] + "." + java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(b) + "." + x.substring(0, q[2].length()));
        assertEquals(reserveTxid, p.levels.get(0).reserveTxid);
        return p;
    }

    @Test public void oneLiarCannotFakeTheReserveTransfer() throws Exception {
        final String R = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
        WatchPlan p = withReserve(R);
        for (String rest : new String[]{ "404", "err" }) {
            Map<String, String[]> tx = new HashMap<>(); List<String> sent = new ArrayList<>();
            tx.put(T, new String[]{ "900", "900", "900", "900", "900" });
            tx.put(R, new String[]{ rest, "950", rest, rest, rest });
            tx.put(C, new String[]{ "404", "404", "404", "404", "404" });
            WatchEngine.Event e = WatchEngine.check(p, new WatchEngine.State(), chainOf(tx, 1000, sent), 0);
            assertEquals(WatchEngine.Kind.CANCEL_SENT, e.kind); assertEquals(1, sent.size());
            tx.put(R, new String[]{ "950", "950", rest, rest, rest }); sent.clear();   // двое видят — правда
            assertEquals(WatchEngine.Kind.IDLE, WatchEngine.check(p, new WatchEngine.State(), chainOf(tx, 1000, sent), 0).kind);
            assertTrue(sent.isEmpty());
        }
    }

    @Test public void twoWitnessesAreEnoughAndHeightIsNotDictatedByOne() throws Exception {
        Map<String, String[]> tx = new HashMap<>();
        tx.put(C, new String[]{ "950", "404", "950", "err", "404" });
        assertEquals(Integer.valueOf(950), Esplora.settledFrom(FIVE, net(tx, 1000), C));
        tx.put(C, new String[]{ "950", "mem", "404", "404", "404" });
        assertEquals(Integer.valueOf(0), Esplora.settledFrom(FIVE, net(tx, 1000), C));   // в блоке — слово одного: переслать
        tx.put(C, new String[]{ "err", "err", "err", "err", "err" });
        try { Esplora.settledFrom(FIVE, net(tx, 1000), C); fail(); } catch (Exception ok) { }
        tx.put(T, new String[]{ "999999", "900", "900", "900", "900" });
        assertEquals(Integer.valueOf(900), Esplora.heightFrom(FIVE, net(tx, 1000), T));  // завышенная высота не откладывает отмену
        tx.put(T, new String[]{ "1", "900", "900", "900", "900" });
        assertEquals(Integer.valueOf(900), Esplora.heightFrom(FIVE, net(tx, 1000), T));  // заниженная не отменяет вывод владельца
        tx.put(T, new String[]{ "1", "mem", "mem", "mem", "mem" });
        assertEquals(Integer.valueOf(0), Esplora.heightFrom(FIVE, net(tx, 1000), T));
        tx.put(T, new String[]{ "404", "404", "404", "mem", "404" });
        assertEquals(Integer.valueOf(0), Esplora.heightFrom(FIVE, net(tx, 1000), T));    // тревогу поднимает и один
        List<String> one = java.util.Arrays.asList("s0");
        tx.put(C, new String[]{ "950" });
        assertEquals(Integer.valueOf(950), Esplora.settledFrom(one, net(tx, 1000), C));  // сеть с одним обозревателем
    }

    @Test public void terminalLevelOnlyAlerts() {
        Fake f = new Fake(); f.h.put(T, 900); f.h.put(C, 905); f.h.put(T2, 0);
        WatchEngine.State st = new WatchEngine.State();
        WatchEngine.Event e = WatchEngine.check(WatchPlan.parse(PLAN), st, f, 0);
        assertEquals(WatchEngine.Kind.TERMINAL, e.kind); assertTrue(e.notify); assertTrue(f.sent.isEmpty());
    }

    @Test public void failedBroadcastIsReported_duplicateIsNot() {
        Fake f = new Fake(); f.h.put(T, 0); f.failBroadcast = true; WatchEngine.State st = new WatchEngine.State(); st.userCancel.add(T);
        WatchEngine.Event e = WatchEngine.check(WatchPlan.parse(PLAN), st, f, 0);
        assertEquals(WatchEngine.Kind.CANCEL_FAILED, e.kind); assertTrue(e.notify);
        st.sent.add(C);                     // раньше отправляли, но сейчас отказ — не «уже знаю»: это сбой
        e = WatchEngine.check(WatchPlan.parse(PLAN), st, f, 1);
        assertEquals(WatchEngine.Kind.CANCEL_FAILED, e.kind); assertFalse(e.notify);   // сбой, но звонок не чаще раза в 30 минут
        e = WatchEngine.check(WatchPlan.parse(PLAN), st, f, WatchEngine.FAIL_EVERY_MS);
        assertEquals(WatchEngine.Kind.CANCEL_FAILED, e.kind); assertTrue(e.notify);    // через 30 минут — снова тревога
        f.failMsg = "HTTP 400: sendrawtransaction RPC error: {\"code\":-26,\"message\":\"txn-already-in-mempool\"}";
        e = WatchEngine.check(WatchPlan.parse(PLAN), st, f, WatchEngine.FAIL_EVERY_MS);
        assertEquals(WatchEngine.Kind.CANCEL_SENT, e.kind); assertFalse(e.notify);
        Fake g = new Fake(); g.h.put(T, 0); g.failBroadcast = true; g.failMsg = "HTTP 400: Transaction already in block chain";
        WatchEngine.State st2 = new WatchEngine.State(); st2.userCancel.add(T);
        e = WatchEngine.check(WatchPlan.parse(PLAN), st2, g, 0);
        assertEquals(WatchEngine.Kind.CANCEL_SENT, e.kind); assertTrue(e.notify); assertTrue(st2.sent.contains(C));
        assertTrue(WatchEngine.isDuplicate(new Exception("HTTP 400: sendrawtransaction RPC error: {\"code\":-27,\"message\":\"Transaction outputs already in utxo set\"}")));
        assertFalse(WatchEngine.isDuplicate(new Exception("HTTP 400: bad-txns-inputs-missingorspent")));
        assertFalse(WatchEngine.isDuplicate(new Exception("timeout: txn-already-known")));   // не ответ узла — не «уже знаю»
        assertTrue(WatchEngine.isRejection(new Exception("HTTP 400: txn-mempool-conflict")));
        assertFalse(WatchEngine.isRejection(new Exception("HTTP 503: busy")));
    }

    @Test public void duplicateWithoutVisibleCancelAlarmsAfterGrace() {
        Fake f = new Fake(); f.h.put(T, 0); f.failBroadcast = true; f.failMsg = "HTTP 400: sendrawtransaction RPC error: {\"code\":-26,\"message\":\"txn-already-in-mempool\"}";
        WatchEngine.State st = new WatchEngine.State(); st.userCancel.add(T);
        WatchEngine.Event e = WatchEngine.check(WatchPlan.parse(PLAN), st, f, 1_000L);
        assertEquals(WatchEngine.Kind.CANCEL_SENT, e.kind);                  // индекс обозревателя отстаёт — пока не тревога
        e = WatchEngine.check(WatchPlan.parse(PLAN), st, f, 1_000L + WatchEngine.DUP_GRACE_MS + 1);
        assertEquals(WatchEngine.Kind.CANCEL_FAILED, e.kind); assertTrue(e.notify);   // «уже знаю», а отмены так и нет
        e = WatchEngine.check(WatchPlan.parse(PLAN), st, f, 2_000L + WatchEngine.DUP_GRACE_MS);
        assertEquals(WatchEngine.Kind.CANCEL_FAILED, e.kind); assertFalse(e.notify);  // повтор сразу — без нового звонка
        f.h.put(C, 0);                                                        // отмену увидели — отметка сбрасывается
        e = WatchEngine.check(WatchPlan.parse(PLAN), st, f, 1_000L + 2 * WatchEngine.DUP_GRACE_MS);
        assertFalse(st.asked.containsKey("dup:" + C));
    }

    @Test public void tipIsTheHighestOfAllAnswers() throws Exception {
        java.util.List<String> src = java.util.Arrays.asList("a", "b");
        assertEquals(105, Esplora.tipFrom(src, (u, c) -> u.startsWith("a") ? "100" : "105"));     // отставший первый не занижает
        assertEquals(105, Esplora.tipFrom(src, (u, c) -> { if (u.startsWith("a")) throw new Exception("timeout"); return "105"; }));
        try { Esplora.tipFrom(src, (u, c) -> { throw new Exception("timeout"); }); fail(); } catch (Exception x) { assertEquals("timeout", x.getMessage()); }
        assertEquals("12a765e31ffd4059bada1e25190f6e98c99d9714d334efa41a195a7e7e04bfe2", Esplora.genesisFor("ltc-mainnet"));
        try { Esplora.genesisFor("eth-mainnet"); fail(); } catch (IllegalArgumentException x) { /* чужая сеть — отказ */ }
    }

    @Test public void broadcastRejectIsNotHiddenByOthers() throws Exception {
        java.util.List<String> src = java.util.Arrays.asList("a", "b", "c");
        final String dup = "HTTP 400: sendrawtransaction RPC error: {\"code\":-26,\"message\":\"txn-already-known\"}";
        final String conflict = "HTTP 400: sendrawtransaction RPC error: {\"code\":-25,\"message\":\"bad-txns-inputs-missingorspent\"}";
        // «уже знаю» + молчание → «уже знаю»
        try { Esplora.broadcastVia(src, (u, b) -> { if (u.startsWith("a")) throw new Exception(dup); throw new Exception("timeout"); }, "00"); fail(); }
        catch (Exception x) { assertTrue(WatchEngine.isDuplicate(x)); }
        // «уже знаю» + конфликт → конфликт (тревога)
        try { Esplora.broadcastVia(src, (u, b) -> { if (u.startsWith("a")) throw new Exception(dup); if (u.startsWith("b")) throw new Exception(conflict); throw new Exception("timeout"); }, "00"); fail(); }
        catch (Exception x) { assertTrue(WatchEngine.isRejection(x)); }
        // «принято» + конфликт → конфликт (тревога)
        try { Esplora.broadcastVia(src, (u, b) -> { if (u.startsWith("a")) return "txid"; throw new Exception(conflict); }, "00"); fail(); }
        catch (Exception x) { assertTrue(WatchEngine.isRejection(x)); }
        // «принято» + молчание → принято
        assertEquals("txid", Esplora.broadcastVia(src, (u, b) -> { if (u.startsWith("a")) return "txid"; throw new Exception("timeout"); }, "00"));
    }

    @Test public void stateRoundTrip() {
        WatchEngine.State st = new WatchEngine.State(); st.owner.add(T); st.sent.add(C); st.asked.put(T, 123L); st.lastStatus = "ask:0";
        WatchEngine.State back = WatchEngine.fromJson(MiniJson.parse(MiniJson.write(WatchEngine.toJson(st))));
        assertTrue(back.owner.contains(T)); assertTrue(back.sent.contains(C)); assertEquals(Long.valueOf(123), back.asked.get(T)); assertEquals("ask:0", back.lastStatus);
    }

    @Test public void miniJsonRejectsTricks() {
        String[] bad = { "{\"a\":1,\"a\":2}", "{\"a\":1.5}", "[1,]", "{\"a\":1} x", "\"\u0001\"" };
        for (String b : bad) { try { MiniJson.parse(b); fail(b); } catch (IllegalArgumentException ok) { } }
    }

    /** Обозреватель скрыл переход уровня 0 (говорит «нет такой»), а вывод идёт с уровня 1: сторож его видит. */
    @Test public void hiddenLevelDoesNotBlindDeeperOnes() {
        Fake f = new Fake(); f.h.put(T2, 990); WatchEngine.State st = new WatchEngine.State();
        WatchEngine.Event e = WatchEngine.check(WatchPlan.parse(PLAN), st, f, 0);
        assertEquals(WatchEngine.Kind.TERMINAL, e.kind); assertEquals(1, e.level); assertTrue(e.notify);
    }

    /** Кнопка нажата, пока шла проверка: решение человека не теряется, итог проверки тоже. */
    @Test public void decisionDuringCheckIsKept() {
        WatchEngine.State checked = new WatchEngine.State(), saved = new WatchEngine.State();
        checked.owner.add(T); checked.asked.put(T, 5L); checked.lastStatus = "ask:0";
        WatchEngine.decide(saved, T, false);
        WatchEngine.State m = WatchEngine.merged(checked, saved);
        assertTrue(m.userCancel.contains(T)); assertFalse(m.owner.contains(T));
        assertEquals("ask:0", m.lastStatus); assertEquals(Long.valueOf(5), m.asked.get(T));
    }

    // ── последний уровень: перевод на аварийный адрес ─────────────────────────
    static final String R2 = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    static final long HALF_HOUR = WatchEngine.RESERVE_GRACE_MS;

    /** Строка с изменённым содержимым и верной контрольной суммой. */
    static String edited(String from, String to) throws Exception {
        String[] q = PLAN.split("\\.");
        String j = new String(java.util.Base64.getUrlDecoder().decode(q[1]), "UTF-8");
        assertTrue(from, j.contains(from));
        byte[] b = j.replace(from, to).getBytes("UTF-8"), h = java.security.MessageDigest.getInstance("SHA-256").digest(b);
        StringBuilder x = new StringBuilder(); for (byte v : h) x.append(String.format("%02x", v));
        return q[0] + "." + java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(b) + "." + x.substring(0, q[2].length());
    }
    static final String TAIL = "\"cancelRaw\":null,\"cancelTxid\":null";
    static WatchPlan lastWithReserve() throws Exception {
        return WatchPlan.parse(edited(TAIL, TAIL + ",\"reserveTxid\":\"" + R2 + "\",\"reserveRaw\":\"0200beef\""));
    }
    /** Вор дошёл до последнего уровня; conf — сколько подтверждений у его перехода. */
    static Fake atLast(int conf) { Fake f = new Fake(); f.h.put(T, 800); f.h.put(C, 805); f.h.put(T2, conf == 0 ? 0 : f.tip - conf + 1); return f; }

    @Test public void lastLevelMoneyGoesToReserveWhenNobodyAnswers() throws Exception {
        WatchPlan p = lastWithReserve(); WatchEngine.State st = new WatchEngine.State(); int half = WatchEngine.deadline(p.n);
        Fake f = atLast(half - 1);
        WatchEngine.Event e = WatchEngine.check(p, st, f, 1_000);
        assertEquals(WatchEngine.Kind.TERMINAL, e.kind); assertTrue(e.notify); assertEquals("reserve", e.detail); assertEquals(1, e.blocksLeft);
        assertEquals(WatchEngine.Kind.TERMINAL, WatchEngine.check(p, st, f, 1_000 + 10 * HALF_HOUR).kind);   // половина срока ещё не прошла — ждём, сколько бы ни прошло времени
        f.h.put(T2, f.tip - half + 1);
        e = WatchEngine.check(p, st, f, 2_000 + 10 * HALF_HOUR);
        assertEquals(WatchEngine.Kind.RESERVE_SENT, e.kind); assertTrue(e.notify); assertEquals(java.util.Arrays.asList("0200beef"), f.sent);
        assertEquals("reserve-sent:1", st.lastStatus);
        f.h.put(R2, 0);                                                       // перевод виден — тревоги больше нет, но он пересылается
        e = WatchEngine.check(p, st, f, 3_000 + 10 * HALF_HOUR);
        assertEquals(WatchEngine.Kind.IDLE, e.kind); assertEquals("reserve:1", st.lastStatus); assertEquals(2, f.sent.size());
        f.h.put(R2, f.tip);                                                   // в блоке — всё
        assertEquals(WatchEngine.Kind.IDLE, WatchEngine.check(p, st, f, 4_000 + 10 * HALF_HOUR).kind); assertEquals(2, f.sent.size());
    }

    @Test public void lateFirstLookGivesHalfAnHourToAnswer() throws Exception {
        WatchPlan p = lastWithReserve(); WatchEngine.State st = new WatchEngine.State(); int half = WatchEngine.deadline(p.n);
        Fake f = atLast(half);                                                // телефон был выключен: половина срока уже прошла
        assertEquals(WatchEngine.Kind.TERMINAL, WatchEngine.check(p, st, f, 5_000).kind);
        assertEquals(WatchEngine.Kind.TERMINAL, WatchEngine.check(p, st, f, 5_000 + HALF_HOUR - 1).kind);
        assertTrue(f.sent.isEmpty());
        assertEquals(WatchEngine.Kind.RESERVE_SENT, WatchEngine.check(p, st, f, 5_000 + HALF_HOUR).kind);
        // Срок вышел совсем: вор может забрать деньги в любую минуту — без отсрочки.
        Fake g = atLast(p.n);
        assertEquals(WatchEngine.Kind.RESERVE_SENT, WatchEngine.check(p, new WatchEngine.State(), g, 5_000).kind);
        // Часы телефона перевели назад — отсчёт отсрочки начинается заново, а не ждёт прежнего времени.
        WatchEngine.State back = new WatchEngine.State(); Fake k = atLast(half);
        WatchEngine.check(p, back, k, 9_000_000_000L); WatchEngine.check(p, back, k, 1_000);
        assertEquals(WatchEngine.Kind.RESERVE_SENT, WatchEngine.check(p, back, k, 1_000 + HALF_HOUR).kind);
    }

    @Test public void ownerAnswerStopsTheReserveAndTheButtonSendsIt() throws Exception {
        WatchPlan p = lastWithReserve();
        WatchEngine.State mine = new WatchEngine.State(); WatchEngine.decide(mine, T2, true); Fake f = atLast(p.n);
        assertEquals(WatchEngine.Kind.OWNER, WatchEngine.check(p, mine, f, 0).kind); assertTrue(f.sent.isEmpty());
        WatchEngine.State press = new WatchEngine.State(); WatchEngine.decide(press, T2, false); Fake g = atLast(0);
        assertEquals(WatchEngine.Kind.RESERVE_SENT, WatchEngine.check(p, press, g, 0).kind); assertEquals(1, g.sent.size());
        // «Аварийный вывод» относится к одному переходу: на другом уровне ничего не отправляется.
        WatchEngine.State other = new WatchEngine.State(); WatchEngine.decide(other, T, false); Fake k = atLast(0);
        assertEquals(WatchEngine.Kind.TERMINAL, WatchEngine.check(p, other, k, 0).kind); assertTrue(k.sent.isEmpty());
    }

    @Test public void refusedReserveIsAnAlarmAndIsRepeated() throws Exception {
        WatchPlan p = lastWithReserve(); WatchEngine.State st = new WatchEngine.State(); Fake f = atLast(p.n);
        f.failBroadcast = true; f.failMsg = "HTTP 400: min relay fee not met";
        WatchEngine.Event e = WatchEngine.check(p, st, f, 0);
        assertEquals(WatchEngine.Kind.RESERVE_FAILED, e.kind); assertTrue(e.notify); assertEquals("reserve-failed:1", st.lastStatus);
        f.failBroadcast = false;
        assertEquals(WatchEngine.Kind.RESERVE_SENT, WatchEngine.check(p, st, f, 1).kind);
    }

    @Test public void withoutPermissionLastLevelOnlyAlarms() throws Exception {
        // Сейф с компьютера или без согласия человека: перевода в плане нет — деньги никуда не отправляются.
        WatchPlan p = WatchPlan.parse(edited(TAIL, TAIL + ",\"reserveTxid\":\"" + R2 + "\"")); Fake f = atLast(p.n);
        WatchEngine.State st = new WatchEngine.State(); WatchEngine.decide(st, T2, false);
        WatchEngine.Event e = WatchEngine.check(p, st, f, 0);
        assertEquals(WatchEngine.Kind.TERMINAL, e.kind); assertNull(e.detail); assertTrue(f.sent.isEmpty()); assertFalse(p.sendsReserve());
    }

    @Test public void oneLiarCannotStopTheReserve() throws Exception {
        WatchPlan p = lastWithReserve(); Map<String, String[]> tx = new HashMap<>(); List<String> sent = new ArrayList<>();
        tx.put(T, new String[]{ "800", "800", "800", "800", "800" }); tx.put(C, new String[]{ "805", "805", "805", "805", "805" });
        tx.put(T2, new String[]{ "810", "810", "810", "810", "810" }); tx.put(R2, new String[]{ "404", "950", "404", "err", "404" });
        assertEquals(WatchEngine.Kind.RESERVE_SENT, WatchEngine.check(p, new WatchEngine.State(), chainOf(tx, 1000, sent), 0).kind);
        assertEquals(java.util.Arrays.asList("0200beef"), sent);
    }

    @Test public void cancelStuckInMempoolCallsTheOwner() {
        WatchPlan p = WatchPlan.parse(PLAN); int late = WatchEngine.lateFor(p.n);
        Fake f = new Fake(); f.h.put(T, f.tip - late + 2); f.h.put(C, 0); WatchEngine.State st = new WatchEngine.State();
        assertEquals(WatchEngine.Kind.IDLE, WatchEngine.check(p, st, f, 0).kind);                 // время ещё есть
        f.h.put(T, f.tip - late + 1);
        WatchEngine.Event e = WatchEngine.check(p, st, f, 1);
        assertEquals(WatchEngine.Kind.STUCK, e.kind); assertTrue(e.notify); assertEquals(0, e.level); assertEquals(p.n - late, e.blocksLeft);
        assertFalse(WatchEngine.check(p, st, f, 2).notify);
        assertTrue(WatchEngine.check(p, st, f, 1 + WatchEngine.STUCK_EVERY_MS).notify);
        f.h.put(T2, 0);                                                       // вор уже на следующем уровне — это важнее
        assertEquals(WatchEngine.Kind.TERMINAL, WatchEngine.check(p, st, f, 3).kind);
        f.h.remove(T2); f.h.put(C, f.tip);
        assertEquals(WatchEngine.Kind.IDLE, WatchEngine.check(p, st, f, 4).kind);
    }

    @Test public void stuckReserveCallsTheOwnerToo() throws Exception {
        WatchPlan p = lastWithReserve(); Fake f = atLast(WatchEngine.lateFor(p.n)); f.h.put(R2, 0);
        assertEquals(WatchEngine.Kind.STUCK, WatchEngine.check(p, new WatchEngine.State(), f, 0).kind);
    }

    @Test public void reserveFieldsAreChecked() throws Exception {
        String[] bad = { ",\"reserveRaw\":\"0200beef\"", ",\"reserveTxid\":\"" + R2 + "\",\"reserveRaw\":\"zz\"", ",\"reserveTxid\":\"" + R2 + "\",\"reserveRaw\":7", ",\"reserveTxid\":\"ab\",\"reserveRaw\":\"00\"" };
        for (String b : bad) { try { WatchPlan.parse(edited(TAIL, TAIL + b)); fail(b); } catch (IllegalArgumentException ok) { } }
        assertTrue(lastWithReserve().sendsReserve());
    }

    /** Номер сейфа не секрет: вставленной строкой с тем же номером нельзя подменить его план. */
    @Test public void sameVaultMeansSameTransitions() throws Exception {
        WatchPlan p = WatchPlan.parse(PLAN);
        assertTrue(p.sameVault(WatchPlan.parse(PLAN))); assertTrue(p.sameVault(lastWithReserve()));
        assertFalse(p.sameVault(WatchPlan.parse(edited(T2, R2))));
        assertFalse(p.sameVault(WatchPlan.parse(edited("\"N\":144", "\"N\":100000"))));
        assertFalse(p.sameVault(WatchPlan.parse(edited("\"cancelRaw\":\"0200aabb\",\"cancelTxid\":\"" + C + "\"", TAIL))));
        assertFalse(p.sameVault(WatchPlan.parse(edited("btc-signet", "btc-mainnet"))));
    }

    /** Вывод до сети не дошёл: разрешение снято и не возвращается ни итогом идущей проверки, ни перезапуском; «Отменить» остаётся в силе. */
    @Test public void withdrawalThatNeverLeftIsAskedAboutAgain() {
        WatchEngine.State st = new WatchEngine.State(); WatchEngine.decide(st, T, true); WatchEngine.decide(st, T2, true);
        WatchEngine.State checked = WatchEngine.fromJson(WatchEngine.toJson(st));
        WatchEngine.disown(st, T);
        assertFalse(st.owner.contains(T)); assertFalse(st.userCancel.contains(T)); assertTrue(st.owner.contains(T2));
        assertFalse(WatchEngine.merged(checked, st).owner.contains(T));
        assertFalse(WatchEngine.fromJson(WatchEngine.toJson(st)).owner.contains(T));
        WatchEngine.decide(st, T2, false); WatchEngine.disown(st, T2);
        assertTrue(st.userCancel.contains(T2)); assertFalse(st.owner.contains(T2));
    }

    @Test public void oldPermissionDoesNotOverrideCancel() {
        WatchEngine.State st = new WatchEngine.State(); WatchEngine.decide(st, T, false); WatchEngine.adopt(st, T);
        assertFalse(st.owner.contains(T)); assertTrue(st.userCancel.contains(T));
        WatchEngine.adopt(st, T2); assertTrue(st.owner.contains(T2));
    }

    @Test public void blocksBecomeMinutes() throws Exception {
        assertEquals(720, WatchPlan.parse(PLAN).minutes(72));
        assertEquals(3, WatchPlan.parse(edited("btc-signet", "ltc-mainnet")).minutes(1));
        assertTrue(WatchPlan.parse(edited("\"level\":\"SAFE\"", "\"level\":\"FORTRESS\"")).needsRevault()); assertFalse(WatchPlan.parse(PLAN).needsRevault());
    }

    /** Сервер отдаёт ответ по байту: запрос обрывается по общему пределу, а не ждёт конца. */
    @Test public void dripFeedIsCut() throws Exception {
        final java.net.ServerSocket srv = new java.net.ServerSocket(0, 1, java.net.InetAddress.getLoopbackAddress());
        Thread t = new Thread(() -> { try (java.net.Socket c = srv.accept()) {
            java.io.OutputStream o = c.getOutputStream(); o.write("HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n".getBytes()); o.flush();
            for (int i = 0; i < 1000; i++) { o.write('1'); o.flush(); Thread.sleep(50); } } catch (Exception ignored) { } });
        t.setDaemon(true); t.start();
        java.net.HttpURLConnection c = (java.net.HttpURLConnection) new java.net.URL("http", "127.0.0.1", srv.getLocalPort(), "/").openConnection(java.net.Proxy.NO_PROXY);
        c.setReadTimeout(2000); final long t0 = System.nanoTime();
        try { Esplora.within(600, c::disconnect, () -> Esplora.read(c.getInputStream(), t0 + 600_000_000L)); fail("должно оборваться"); }
        catch (Esplora.SlowException ok) { }
        assertTrue((System.nanoTime() - t0) / 1_000_000 < 5000); srv.close();
    }

    /** «Транзакции нет» — слово двух источников; молчащие остальные не держат сторожа в вечной ошибке. */
    @Test public void twoSayNoIsEnoughOneIsNot() throws Exception {
        Map<String, String[]> tx = new HashMap<>();
        tx.put(T, new String[]{ "err", "404", "err", "404", "err" });
        assertNull(Esplora.heightFrom(FIVE, net(tx, 1000), T));
        tx.put(T, new String[]{ "err", "404", "err", "mem", "404" });
        assertEquals(Integer.valueOf(0), Esplora.heightFrom(FIVE, net(tx, 1000), T));
        tx.put(T, new String[]{ "err", "404", "err", "err", "err" });
        try { Esplora.heightFrom(FIVE, net(tx, 1000), T); fail("одного «нет» при четырёх молчащих мало"); } catch (Exception ok) { }
        List<String> one = java.util.Arrays.asList("s0");
        tx.put(T, new String[]{ "404" });
        assertNull(Esplora.heightFrom(one, net(tx, 1000), T));
    }

    /** Высоту один источник не диктует: завысив её, он заставил бы действовать, не дождавшись ответа человека. */
    @Test public void oneSourceCannotInflateTheTip() throws Exception {
        assertEquals(1000, Esplora.tipFrom(FIVE, (u, c) -> u.startsWith("s2") ? "999999" : "1000"));
        assertEquals(1000, Esplora.tipFrom(FIVE, (u, c) -> u.startsWith("s2") ? "5" : "1000"));
        assertEquals(1000, Esplora.tipFrom(FIVE, (u, c) -> { if (u.compareTo("s2") < 0) throw new Exception("timeout"); return u.startsWith("s2") ? "999" : "1000"; }));
        assertEquals(1000, Esplora.tipFrom(FIVE.subList(0, 2), (u, c) -> u.startsWith("s0") ? "990" : "1000"));
        for (String bad : new String[]{ "", "-4", "0", "abc", "99999999999" })
            try { Esplora.tipFrom(FIVE, (u, c) -> bad); fail(bad); } catch (Exception ok) { }
    }

    // ── Litecoin: обозреватель и две службы со своим интерфейсом ──
    static final List<String> LTC = Esplora.sourcesFor("ltc-mainnet");
    static final String SPACE = LTC.get(0), CY = Esplora.CYPHER, BI = Esplora.BITAPS;
    /** По источнику: "404", "err", "mem" или высота — каждому на его языке. */
    static Esplora.Getter ltc(Map<String, String[]> tx, String[] tips) {
        return (url, code) -> {
            int i = url.startsWith(CY + "/") ? 1 : url.startsWith(BI + "/") ? 2 : 0;
            assertTrue(url, url.startsWith(LTC.get(i) + "/"));
            String id = null; for (String k : tx.keySet()) if (url.contains(k)) id = k;
            if (url.equals(SPACE + "/blocks/tip/height") || url.equals(CY + "/main") || url.equals(BI + "/blockchain/block/last")) {
                if (tips[i].equals("err")) throw new Exception("HTTP 429");
                return i == 0 ? tips[0] : i == 1 ? "{\"name\": \"LTC.main\", \"height\": " + tips[1] + ", \"high_fee\": 1.5e4}" : "{\"data\": {\"height\": " + tips[2] + "}, \"time\": 0.0017}";
            }
            String r = id == null ? "404" : tx.get(id)[i];
            if (r.equals("err")) throw new Exception("HTTP 429");
            if (r.equals("404")) { code[0] = 404; return "{}"; }
            code[0] = 200; boolean mem = r.equals("mem");
            if (i == 0) { assertEquals(SPACE + "/tx/" + id + "/status", url); return mem ? "{\"confirmed\":false}" : "{\"confirmed\":true,\"block_height\":" + r + "}"; }
            if (i == 1) { assertEquals(CY + "/main/txs/" + id, url); return "{\n  \"block_height\": " + (mem ? "-1" : r) + ",\n  \"hash\": \"" + id + "\", \"confidence\": 0.98, \"double_spend\": false}"; }
            assertEquals(BI + "/blockchain/transaction/" + id, url);
            return "{\"data\": {\"txId\": \"" + id + "\", \"blockHeight\": " + (mem ? "null" : r) + ", \"valid\": true, \"feeRate\": 2.25}, \"time\": 0.002}";
        };
    }
    static WatchEngine.Chain ltcChain(Map<String, String[]> tx, List<String> sent, String... tips) {
        Esplora.Getter g = ltc(tx, tips);
        return new WatchEngine.Chain() {
            public int tip() throws Exception { return Esplora.tipFrom(LTC, g); }
            public Integer height(String t) throws Exception { return Esplora.heightFrom(LTC, g, t); }
            public Integer settled(String t) throws Exception { return Esplora.settledFrom(LTC, g, t); }
            public String broadcast(String raw) { sent.add(raw); return C; }
        };
    }

    @Test public void litecoinHasThreeIndependentSources() throws Exception {
        assertEquals(3, LTC.size());
        java.util.Set<String> hosts = new java.util.HashSet<>(); for (String s : LTC) { assertTrue(s.startsWith("https://")); hosts.add(new java.net.URL(s).getHost()); }
        assertEquals(3, hosts.size());
        String g = Esplora.genesisFor("ltc-mainnet");
        assertEquals(g, Esplora.firstBlock(SPACE, g.toUpperCase() + "\n"));
        assertEquals(g, Esplora.firstBlock(CY, "{\"hash\": \"" + g + "\", \"height\": 0, \"fees\": 0}"));
        assertEquals(g, Esplora.firstBlock(BI, "{\"data\": {\"height\": 0, \"hash\": \"" + g + "\"}, \"time\": 0.0022}"));
        assertEquals("/block-height/0", Esplora.genesisPath(SPACE)); assertEquals("/main/blocks/0", Esplora.genesisPath(CY)); assertEquals("/blockchain/block/0", Esplora.genesisPath(BI));
    }

    @Test public void theftIsSeenWhenTheLitecoinExplorerIsDownOrLies() throws Exception {
        for (String space : new String[]{ "err", "404" }) {                       // не отвечает; врёт «ничего не было»
            Map<String, String[]> tx = new HashMap<>(); List<String> sent = new ArrayList<>();
            tx.put(T, new String[]{ space, "900", "900" }); tx.put(C, new String[]{ space, "404", "404" });
            WatchEngine.Event e = WatchEngine.check(WatchPlan.parse(PLAN), new WatchEngine.State(), ltcChain(tx, sent, space.equals("err") ? "err" : "1000", "1000", "1000"), 0);
            assertEquals(WatchEngine.Kind.CANCEL_SENT, e.kind); assertEquals(1, sent.size());
        }
        Map<String, String[]> quiet = new HashMap<>(); List<String> sent = new ArrayList<>();
        assertEquals(WatchEngine.Kind.IDLE, WatchEngine.check(WatchPlan.parse(PLAN), new WatchEngine.State(), ltcChain(quiet, sent, "1000", "err", "1000"), 0).kind);
        quiet.put(T, new String[]{ "404", "err", "404" });                        // BlockCypher исчерпал бесплатный предел — покой, а не ошибка
        assertEquals(WatchEngine.Kind.IDLE, WatchEngine.check(WatchPlan.parse(PLAN), new WatchEngine.State(), ltcChain(quiet, sent, "1000", "err", "1000"), 0).kind);
        assertTrue(sent.isEmpty());
    }

    /** Обход многих сейфов: молчащий сайт ждём один раз, медленный — не дольше его доли, высота — одна на всех. */
    @Test public void silentSourceIsWaitedOncePerRound() throws Exception {
        final Map<String, Integer> asked = new HashMap<>(); final List<String> posted = new ArrayList<>();
        final String silent = "mempool.bitaroo.net", lazy = "btcscan.org";
        Esplora.Getter g = (url, code) -> {
            String h = new java.net.URL(url).getHost(); asked.merge(h, 1, Integer::sum);
            if (h.equals(silent)) throw new java.net.SocketTimeoutException("timeout");
            if (h.equals(lazy)) Thread.sleep(30);
            if (url.endsWith("/block-height/0")) return Esplora.genesisFor("btc-mainnet");
            if (url.endsWith("/tip/height")) return "900000";
            code[0] = 404; return "";
        };
        Esplora.Poster p = (url, body) -> { posted.add(new java.net.URL(url).getHost()); return T; };
        Esplora e = new Esplora("btc-mainnet", g, p, 100);
        for (int i = 0; i < 12; i++) { assertEquals(900000, e.tip()); assertNull(e.height(T)); }
        assertEquals("молчащий — один раз за обход", Integer.valueOf(1), asked.get(silent));
        assertTrue("медленный читается, пока не выбрал свою долю: " + asked.get(lazy), asked.get(lazy) >= 3 && asked.get(lazy) <= 6);
        assertEquals("генезис и высота — по разу, остальное — сами сейфы", Integer.valueOf(14), asked.get("mempool.emzy.de"));
        e.broadcast("00");
        assertEquals("отмена уходит сначала тем, кто отвечает", "mempool.emzy.de", posted.get(0));
        assertTrue("и медленному тоже", posted.contains(lazy));
        assertEquals(4, posted.size());
    }

    @Test public void strangeAnswerIsNotNo() throws Exception {
        final String other = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
        String[] cy = { "{}", "[]", "null", "\"ok\"", "{\"hash\":\"" + other + "\",\"block_height\":900}", "{\"hash\":\"" + T + "\"}", "{\"hash\":\"" + T + "\",\"block_height\":-7}",
            "{\"hash\":\"" + T + "\",\"block_height\":900.5}", "{\"hash\":\"" + T + "\",\"block_height\":-1,\"double_spend\":true}", "<html>" };
        String[] bi = { "{}", "[]", "{\"data\":null}", "{\"data\":{}}", "{\"data\":{\"txId\":\"" + other + "\",\"blockHeight\":900}}", "{\"data\":{\"txId\":\"" + T + "\"}}",
            "{\"data\":{\"txId\":\"" + T + "\",\"blockHeight\":\"900\"}}", "{\"data\":{\"txId\":\"" + T + "\",\"blockHeight\":null,\"valid\":false}}" };
        for (String b : cy) try { Esplora.heightFrom(java.util.Arrays.asList(CY), (u, c) -> { c[0] = 200; return b; }, T); fail(b); } catch (Exception ok) { }
        for (String b : bi) try { Esplora.heightFrom(java.util.Arrays.asList(BI), (u, c) -> { c[0] = 200; return b; }, T); fail(b); } catch (Exception ok) { }
        try { MiniJson.parse("{\"a\":1.5}"); fail("в строке сторожа дробных чисел не бывает"); } catch (IllegalArgumentException ok) { }
    }

    // ── аварийный адрес Ethereum ──
    static final String ME = "0x" + "11".repeat(20), OLD = "0x" + "5e".repeat(20), THIEF = "0x" + "77".repeat(20), OWN = "0x" + "44".repeat(20), Z = EthWatch.NONE;
    static String w(String a) { return "000000000000000000000000" + a.substring(2); }
    static String node(String em, String to, long at) {
        return "[{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":\"0x" + w(to) + String.format("%064x", at) + "\"},{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":\"0x1\"},{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":\"0x" + w(em) + "\"}]";
    }
    static EthWatch.Found ask(EthWatch.Guard g, String... answers) throws Exception {
        List<String> nodes = new ArrayList<>(); for (int i = 0; i < answers.length; i++) nodes.add("" + i);
        return EthWatch.check(g, nodes, (u, b) -> { String a = answers[Integer.parseInt(u)]; if (a == null) throw new Exception("timeout"); return a; }, 60_000);
    }

    @Test public void ethSeesPlannedAndFinishedChange() throws Exception {
        EthWatch.Guard g = new EthWatch.Guard(ME, OLD.toUpperCase().replace("0X", "0x"), "", 1), mine = new EthWatch.Guard(ME, OLD, OWN, 2);
        String calm = node(OLD, Z, 0), theft = node(OLD, THIEF, 1_800_000_000L), done = node(THIEF, Z, 0);
        assertEquals(EthWatch.Kind.OK, ask(g, calm, calm).kind);
        EthWatch.Found f = ask(g, theft, theft);
        assertEquals(EthWatch.Kind.PLAN, f.kind); assertEquals(THIEF, f.to); assertEquals(1_800_000_000L, f.at);
        assertNotEquals("новая смена — новое предупреждение", f.key(), ask(g, node(OLD, THIEF, 1_800_000_001L)).key());
        assertEquals(EthWatch.Kind.DONE, ask(g, done, done).kind); assertEquals(THIEF, ask(g, done, done).to);
        assertEquals("смену начал сам человек", EthWatch.Kind.OK, ask(mine, node(OLD, OWN, 5), node(OLD, OWN, 5)).kind);
        assertEquals("и она состоялась", EthWatch.Kind.OK, ask(mine, node(OWN, Z, 0), node(OWN, Z, 0)).kind);
        assertEquals("вор заменил её своей", EthWatch.Kind.PLAN, ask(mine, theft, theft).kind);
        assertEquals("чужой адрес, который человек не признал", EthWatch.Kind.DONE, ask(new EthWatch.Guard(ME, "", "", 1), calm, calm).kind);
        assertEquals("адрес уже чужой, и назначен ещё один — важнее первое", EthWatch.Kind.DONE, ask(g, node(THIEF, OWN, 9), node(THIEF, OWN, 9)).kind);
        assertEquals("адрес не задан", EthWatch.Kind.OK, ask(g, node(Z, Z, 0), node(Z, Z, 0)).kind);
    }

    @Test public void ethOneNodeNeitherHidesNorInvents() throws Exception {
        EthWatch.Guard g = new EthWatch.Guard(ME, OLD, "", 1);
        String calm = node(OLD, Z, 0), theft = node(OLD, THIEF, 9), done = node(THIEF, Z, 0);
        assertEquals(EthWatch.Kind.PLAN, ask(g, calm, theft, theft).kind);
        assertEquals(EthWatch.Kind.OK, ask(g, theft, calm, calm).kind);
        assertEquals("согласия нет — верим тревожному", EthWatch.Kind.PLAN, ask(g, calm, theft).kind);
        assertEquals(EthWatch.Kind.DONE, ask(g, done, theft, calm).kind);
        assertEquals("ответил один", EthWatch.Kind.PLAN, ask(g, null, null, theft).kind);
        String[] odd = { "", "{}", "[]", "null", "<html>", "[1]", "{\"error\":\"limit\"}", calm.replace("\"0x1\"", "\"0xaa36a7\""), calm.replace("\"id\":2", "\"id\":9"),
            calm.replace("0x" + w(OLD), "0x"), calm.replace("0x" + w(Z), "0x" + w(Z).substring(2)), "[{\"id\":1,\"result\":\"0x1\"},{\"id\":2,\"error\":{\"code\":-32000}},{\"id\":3,\"result\":null}]" };
        for (String b : odd) {
            assertEquals("странный ответ не в счёт: " + b, EthWatch.Kind.PLAN, ask(g, b, theft, b, theft).kind);
            try { ask(g, b, null, b); fail("не ответил никто — это не «всё спокойно»: " + b); } catch (Exception e) { assertTrue(e.getMessage(), e.getMessage().contains("не отвеч")); }
        }
    }

    @Test public void ethAsksOnlyWhatItNeedsAndKeepsTime() throws Exception {
        List<String> urls = new ArrayList<>(), bodies = new ArrayList<>();
        EthWatch.check(new EthWatch.Guard(ME, OLD, "", 1), EthWatch.NODES, (u, b) -> { urls.add(u); bodies.add(b); return node(OLD, Z, 0); }, 60_000);
        assertEquals("двух согласных узлов достаточно", EthWatch.NODES.subList(0, 2), urls);
        List<?> q = (List<?>) MiniJson.parse(bodies.get(0));
        assertEquals("eth_chainId", ((Map<?, ?>) q.get(0)).get("method"));
        for (int i = 1; i < 3; i++) {
            Map<?, ?> call = (Map<?, ?>) q.get(i), p = (Map<?, ?>) ((List<?>) call.get("params")).get(0);
            assertEquals("eth_call", call.get("method")); assertEquals(EthWatch.CONTRACT, p.get("to")); assertEquals("latest", ((List<?>) call.get("params")).get(1));
            assertEquals((i == 1 ? EthWatch.EM : EthWatch.CHANGE) + w(ME), p.get("data"));
        }
        assertEquals(3, q.size());
        for (String n : EthWatch.NODES) assertTrue(n, n.startsWith("https://"));
        urls.clear();
        try { EthWatch.check(new EthWatch.Guard(ME, OLD, "", 1), EthWatch.NODES, (u, b) -> { urls.add(u); Thread.sleep(30); throw new Exception("timeout"); }, 50); fail("время вышло"); } catch (Exception e) { assertTrue(e.getMessage().contains("не отвеч")); }
        assertTrue("обход не затягивается: " + urls.size(), urls.size() <= 3);
    }

    @Test public void ethGuardIsKeptExactly() {
        EthWatch.Guard g = EthWatch.Guard.read(new EthWatch.Guard(ME, OLD, OWN, 3).write());
        assertEquals(ME, g.user); assertEquals(OLD, g.em); assertEquals(OWN, g.next); assertEquals(3, g.vaults);
        assertEquals("", EthWatch.Guard.read(new EthWatch.Guard(ME, "", null, 1).write()).em);
        String[][] bad = { { "", OLD, "" }, { null, OLD, "" }, { ME + "0", OLD, "" }, { ME, "0x12", "" }, { ME, OLD, "x" }, { ME + "\"", OLD, "" }, { ME, "0x" + "zz".repeat(20), "" } };
        for (String[] b : bad) try { new EthWatch.Guard(b[0], b[1], b[2], 1); fail(java.util.Arrays.toString(b)); } catch (IllegalArgumentException ok) { }
        for (int n : new int[] { 0, -1, 1001 }) try { new EthWatch.Guard(ME, OLD, "", n); fail("" + n); } catch (IllegalArgumentException ok) { }
    }

    @Test public void litecoinCancelIsPublishedByBothWaysAndNoFalseAlarm() throws Exception {
        List<String> got = new ArrayList<>();
        assertEquals("txid", Esplora.broadcastVia(LTC, (u, b) -> { got.add(u + " " + b); return u.startsWith(SPACE) ? "txid\n" : "{\"tx\":{}}"; }, "0200"));
        assertEquals(java.util.Arrays.asList(SPACE + "/tx 0200", CY + "/main/txs/push {\"tx\":\"0200\"}"), got);   // bitaps публиковать не умеет — его и не просим
        assertEquals("txid", Esplora.broadcastVia(LTC, (u, b) -> { if (u.startsWith(CY)) throw new Exception("HTTP 400: {\"error\": \"Error validating transaction: bad script\"}"); return "txid"; }, "0200"));
        assertNotNull(Esplora.broadcastVia(LTC, (u, b) -> { if (u.startsWith(SPACE)) throw new Exception("timeout"); return "{\"tx\":{}}"; }, "0200"));
        try { Esplora.broadcastVia(LTC, (u, b) -> { if (u.startsWith(SPACE)) throw new Exception("HTTP 400: txn-mempool-conflict"); return "{\"tx\":{}}"; }, "0200"); fail("отказ обозревателя виден"); }
        catch (Exception e) { assertTrue(WatchEngine.isRejection(e)); }
        try { Esplora.broadcastVia(LTC, (u, b) -> { throw new Exception(u.startsWith(SPACE) ? "timeout" : "HTTP 400: {\"error\": \"Error validating transaction: Transaction with hash ab already exists..\"}"); }, "0200"); fail(); }
        catch (Exception e) { assertTrue(WatchEngine.isDuplicate(e)); }
        try { Esplora.broadcastVia(LTC, (u, b) -> { throw new Exception("HTTP 429"); }, "0200"); fail("не принял никто — это ошибка"); } catch (Exception ok) { }
    }
}
