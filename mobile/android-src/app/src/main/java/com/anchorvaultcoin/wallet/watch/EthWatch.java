package com.anchorvaultcoin.wallet.watch;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Аварийный адрес сейфа Ethereum, пока приложение закрыто. Вор, укравший только кошелёк, ключей сейфа не имеет и
 * заберёт деньги одним способом: назначит СВОЙ аварийный адрес и через 7 дней выведет на него. Сторож спрашивает
 * сеть, начата ли смена и тот ли адрес стоит, который человек признал своим. Ключей и подписей здесь нет.
 */
public final class EthWatch {
    static final String CONTRACT = "0xac362d7bfce7a4475873c37a0a96f2ce5c00e929";
    static final List<String> NODES = Arrays.asList(
        "https://ethereum-rpc.publicnode.com", "https://eth.drpc.org", "https://gateway.tenderly.co/public/mainnet",
        "https://eth-mainnet.public.blastapi.io", "https://ethereum-json-rpc.stakely.io", "https://1rpc.io/eth");
    /** globalEmergency(address) и globalEmergencyChange(address). */
    static final String EM = "0x2fc81261", CHANGE = "0x666a3dcf", NONE = "0x0000000000000000000000000000000000000000";
    static final long BUDGET_MS = 45_000;

    /** Чей кошелёк проверять и что человек признал своим: em — действующий адрес, next — смена, которую начал он сам. */
    public static final class Guard {
        public final String user, em, next;
        public final int vaults;

        public Guard(String user, String em, String next, int vaults) {
            this.user = addr(user, false); this.em = addr(em, true); this.next = addr(next, true);
            if (vaults < 1 || vaults > 1000) throw new IllegalArgumentException("неверные данные");
            this.vaults = vaults;
        }
        private static String addr(String a, boolean empty) {
            String s = a == null ? "" : a.toLowerCase(java.util.Locale.ROOT);
            if ((empty && s.isEmpty()) || s.matches("0x[0-9a-f]{40}")) return s;
            throw new IllegalArgumentException("неверные данные");
        }
        String write() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("user", user); m.put("em", em); m.put("next", next); m.put("vaults", (long) vaults);
            return MiniJson.write(m);
        }
        static Guard read(String text) {
            Map<?, ?> m = (Map<?, ?>) MiniJson.parse(text);
            return new Guard((String) m.get("user"), (String) m.get("em"), (String) m.get("next"), ((Number) m.get("vaults")).intValue());
        }
    }

    /** По возрастанию опасности: узлы спорят — верим старшему. */
    public enum Kind { OK, PLAN, DONE }

    public static final class Found {
        public final Kind kind; public final String to; public final long at;
        Found(Kind kind, String to, long at) { this.kind = kind; this.to = to; this.at = at; }
        /** Одна и та же смена — один и тот же ключ: напоминание не повторяется каждые 15 минут. */
        public String key() { return kind + ":" + to + ":" + at; }
    }

    interface Poster { String post(String url, String body) throws Exception; }

    public static Found check(Guard g) throws Exception { return check(g, NODES, EthWatch::post, BUDGET_MS); }

    /**
     * Двух одинаковых ответов достаточно: один узел не скроет смену и не выдумает её. Согласия нет — верим самому
     * тревожному ответу: лишнее предупреждение дешевле пропущенной кражи. Не ответил никто — ошибка, а не «всё спокойно».
     */
    static Found check(Guard g, List<String> nodes, Poster p, long budgetMs) throws Exception {
        final long until = System.nanoTime() + budgetMs * 1_000_000L;
        Set<String> seen = new HashSet<>();
        Found worst = null;
        for (String n : nodes) {
            if (System.nanoTime() - until > 0) break;
            Found f;
            try { f = read(g, p.post(n, ask(g.user))); } catch (Exception e) { continue; }
            if (!seen.add(f.key())) return f;
            if (worst == null || f.kind.compareTo(worst.kind) > 0) worst = f;
        }
        if (worst == null) throw new Exception("узлы Ethereum не отвечают");
        return worst;
    }

    static String ask(String user) {
        String arg = "000000000000000000000000" + user.substring(2);
        return "[{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_chainId\",\"params\":[]}," + call(2, EM + arg) + "," + call(3, CHANGE + arg) + "]";
    }
    private static String call(int id, String data) {
        return "{\"jsonrpc\":\"2.0\",\"id\":" + id + ",\"method\":\"eth_call\",\"params\":[{\"to\":\"" + CONTRACT + "\",\"data\":\"" + data + "\"},\"latest\"]}";
    }

    static Found read(Guard g, String reply) throws Exception {
        Object o = MiniJson.parseReply(reply);
        if (!(o instanceof List)) throw new Exception("не список");
        String[] r = new String[4];
        for (Object x : (List<?>) o) {
            Object id = ((Map<?, ?>) x).get("id"), v = ((Map<?, ?>) x).get("result");
            int i = id instanceof Number ? ((Number) id).intValue() : 0;
            if (i >= 1 && i <= 3 && v instanceof String) r[i] = ((String) v).toLowerCase(java.util.Locale.ROOT);
        }
        if (!"0x1".equals(r[1])) throw new Exception("другая сеть");
        if (r[2] == null || !r[2].matches("0x[0-9a-f]{64}") || r[3] == null || !r[3].matches("0x[0-9a-f]{128}")) throw new Exception("неполный ответ");
        String em = word(r[2], 0), to = word(r[3], 0);
        if (!NONE.equals(em) && !em.equals(g.em) && !em.equals(g.next)) return new Found(Kind.DONE, em, 0);
        if (!NONE.equals(to) && !to.equals(g.next)) return new Found(Kind.PLAN, to, Long.parseLong(r[3].substring(2 + 64 + 52), 16));
        return new Found(Kind.OK, "", 0);
    }
    private static String word(String hex, int i) { return "0x" + hex.substring(2 + i * 64 + 24, 2 + (i + 1) * 64); }

    private static String post(String url, String body) throws Exception {
        final HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        final long until = System.nanoTime() + Esplora.TOTAL_MS * 1_000_000L;
        return Esplora.within(Esplora.TOTAL_MS, c::disconnect, () -> {
            c.setInstanceFollowRedirects(false);          // перенаправление — ошибка, а не переход на чужой адрес
            c.setConnectTimeout(Esplora.TIMEOUT_MS); c.setReadTimeout(Esplora.TIMEOUT_MS);
            c.setRequestMethod("POST"); c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json");
            c.setRequestProperty("User-Agent", "AnchorVaultCoin-Watch");
            try {
                try (OutputStream o = c.getOutputStream()) { o.write(body.getBytes(StandardCharsets.US_ASCII)); }
                if (c.getResponseCode() != 200) throw new Exception("HTTP " + c.getResponseCode());
                return Esplora.read(c.getInputStream(), until);
            } finally { c.disconnect(); }
        });
    }
}
