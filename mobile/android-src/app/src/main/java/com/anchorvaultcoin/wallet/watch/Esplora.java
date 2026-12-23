package com.anchorvaultcoin.wallet.watch;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Обозреватели блокчейна (Esplora API) — те же, что у настольного приложения; адреса зашиты здесь.
 * Против подделок и фишинга: только HTTPS, перенаправления запрещены (обозреватель не уведёт на чужой адрес),
 * каждый источник сначала проверяется по генезис-блоку — это действительно та сеть.
 * Высота — наибольшая из ответивших; «транзакции нет» — только если ВСЕ ответили 404;
 * публикация отмены — во ВСЕ, содержательный отказ любого из них не прячется.
 */
public final class Esplora implements WatchEngine.Chain {
    private static final int TIMEOUT_MS = 15_000;
    private static final int MAX_BODY = 64 * 1024;
    private final List<String> sources;
    private final String genesis;
    private final Set<String> verified = ConcurrentHashMap.newKeySet();

    public Esplora(String net) { this.sources = sourcesFor(net); this.genesis = genesisFor(net); }

    /** Генезис-блок сети (как в desktop/lib/vendor/networks.js): по нему видно, что обозреватель — та сеть. */
    public static String genesisFor(String net) {
        switch (net) {
            case "btc-mainnet": return "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";
            case "btc-signet": return "00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6";
            case "ltc-mainnet": return "12a765e31ffd4059bada1e25190f6e98c99d9714d334efa41a195a7e7e04bfe2";
            case "ltc-testnet4": return "4966625a4b2851d9fdee139e56211a0d88575f59ed816ff5e6a63deb4e3e29a0";
            default: throw new IllegalArgumentException("неизвестная сеть " + net);
        }
    }

    /** Источник проверяется по генезису один раз; другая сеть — ошибка (этот источник не засчитывается). */
    private void ensure(String src) throws Exception {
        if (verified.contains(src)) return;
        String g = get(src + "/block-height/0", null).trim().toLowerCase(Locale.ROOT);
        if (!genesis.equals(g)) throw new Exception(new URL(src).getHost() + ": это другая сеть");
        verified.add(src);
    }
    private String sourceOf(String url) throws Exception {
        for (String s : sources) if (url.startsWith(s + "/")) return s;
        throw new Exception("неизвестный адрес запроса");
    }
    /** Чтение только у проверенного по генезису источника. */
    private final Getter checkedGet = (url, code) -> { ensure(sourceOf(url)); return get(url, code); };

    public static List<String> sourcesFor(String net) {
        switch (net) {
            case "btc-mainnet": return Arrays.asList("https://mempool.bitaroo.net/api", "https://btcscan.org/api", "https://mempool.emzy.de/api", "https://blockstream.info/api", "https://mempool.space/api");
            case "btc-signet": return Arrays.asList("https://mempool.space/signet/api", "https://blockstream.info/signet/api");
            case "ltc-mainnet": return Arrays.asList("https://litecoinspace.org/api");
            case "ltc-testnet4": return Arrays.asList("https://litecoinspace.org/testnet/api");
            default: throw new IllegalArgumentException("неизвестная сеть " + net);
        }
    }

    @Override public int tip() throws Exception { return tipFrom(sources, checkedGet); }

    /**
     * Высота — НАИБОЛЬШАЯ из ответивших (как у настольного сторожа). Отставший или подставной источник,
     * занижающий высоту, не отложит отмену: счёт блоков идёт по самому свежему ответу.
     */
    static int tipFrom(List<String> sources, Getter g) throws Exception {
        Exception last = null; int best = -1;
        for (String s : sources) {
            try {
                int h = Integer.parseInt(g.get(s + "/blocks/tip/height", null).trim());
                if (h > 0 && h > best) best = h;
            } catch (Exception e) { last = e; }
        }
        if (best > 0) return best;
        throw last != null ? last : new Exception("обозреватели не отвечают");
    }

    @Override @SuppressWarnings("unchecked")
    public Integer height(String txid) throws Exception { return heightFrom(sources, checkedGet, txid); }

    interface Getter { String get(String url, int[] codeOut) throws Exception; }

    /** Где транзакция: null — ответившие обозреватели её не видят, 0 — в мемпуле, иначе высота блока. */
    static Integer heightFrom(List<String> sources, Getter g, String txid) throws Exception {
        Exception last = null;
        boolean missing = false;
        for (String s : sources) {
            try {
                int[] code = new int[1];
                String body = g.get(s + "/tx/" + txid + "/status", code);
                // 404 одного обозревателя — ещё не «транзакции нет»: другой может её уже видеть.
                if (code[0] == 404) { missing = true; continue; }
                Object o = MiniJson.parse(body);
                if (!(o instanceof Map)) throw new Exception("неверный ответ");
                Map<String, Object> m = (Map<String, Object>) o;
                if (Boolean.TRUE.equals(m.get("confirmed"))) {
                    Object h = m.get("block_height");
                    if (h instanceof Long && (Long) h > 0) return ((Long) h).intValue();
                    throw new Exception("нет высоты блока");
                }
                return 0;
            } catch (Exception e) { last = e; }
        }
        // «Транзакции нет» — только если ВСЕ обозреватели ответили 404. Если хоть один не ответил, это не «нет»,
        // а «не знаю»: сторож сообщает об ошибке, а не о покое (иначе молчащий источник прячет переход вора).
        if (missing && last == null) return null;
        throw last != null ? last : new Exception("обозреватели не отвечают");
    }

    @Override public String broadcast(String rawHex) throws Exception {
        return broadcastVia(sources, (url, body) -> { ensure(sourceOf(url)); return post(url, body); }, rawHex);
    }

    interface Poster { String post(String url, String body) throws Exception; }

    /**
     * Отправка через все обозреватели. Порядок важности ответов: содержательный отказ (конфликт трат, комиссия) —
     * его не прячет ни «принято», ни «уже знаю» другого обозревателя (сторож поднимет тревогу); затем «принято»;
     * затем «уже знаю»; затем сбой связи.
     */
    static String broadcastVia(List<String> sources, Poster p, String rawHex) throws Exception {
        Exception last = null, dup = null, reject = null; String ok = null;
        for (String s : sources) {
            try { ok = p.post(s + "/tx", rawHex).trim(); }
            catch (Exception e) {
                if (WatchEngine.isDuplicate(e)) dup = e;
                else if (WatchEngine.isRejection(e)) reject = e;
                else last = e;
            }
        }
        if (reject != null) throw reject;
        if (ok != null) return ok;
        if (dup != null) throw dup;
        throw last != null ? last : new Exception("отмену не принял ни один обозреватель");
    }

    private static String get(String url, int[] codeOut) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setInstanceFollowRedirects(false);              // перенаправление — ошибка, а не переход на чужой адрес
        c.setConnectTimeout(TIMEOUT_MS); c.setReadTimeout(TIMEOUT_MS);
        c.setRequestProperty("User-Agent", "AnchorVaultCoin-Watch");
        try {
            int code = c.getResponseCode();
            if (codeOut != null) codeOut[0] = code;
            if (code == 404 && codeOut != null) return "";
            if (code != 200) throw new Exception("HTTP " + code + " от " + new URL(url).getHost());
            return read(c.getInputStream());
        } finally { c.disconnect(); }
    }

    private static String post(String url, String body) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setInstanceFollowRedirects(false);              // перенаправление — ошибка, а не переход на чужой адрес
        c.setConnectTimeout(TIMEOUT_MS); c.setReadTimeout(TIMEOUT_MS);
        c.setRequestMethod("POST"); c.setDoOutput(true);
        c.setRequestProperty("Content-Type", "text/plain");
        c.setRequestProperty("User-Agent", "AnchorVaultCoin-Watch");
        try {
            try (OutputStream o = c.getOutputStream()) { o.write(body.getBytes(StandardCharsets.US_ASCII)); }
            int code = c.getResponseCode();
            if (code != 200) {
                String err = c.getErrorStream() != null ? read(c.getErrorStream()) : "";
                throw new Exception("HTTP " + code + ": " + err.substring(0, Math.min(200, err.length())));
            }
            return read(c.getInputStream());
        } finally { c.disconnect(); }
    }

    private static String read(InputStream in) throws Exception {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        byte[] buf = new byte[4096]; int n;
        while ((n = in.read(buf)) > 0) { b.write(buf, 0, n); if (b.size() > MAX_BODY) throw new Exception("слишком большой ответ"); }
        return b.toString("UTF-8");
    }
}
