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
            sent.add(raw); h.put(C, 0); return C;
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
}
