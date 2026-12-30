package com.anchorvaultcoin.wallet.watch;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Обозреватели блокчейна (Esplora API) — те же, что у настольного приложения; адреса зашиты здесь.
 * У Litecoin обозреватель один, поэтому к нему добавлены две открытые службы со своим интерфейсом —
 * BlockCypher и bitaps (desktop/lib/utxo_witness.js): ложь или молчание одного источника ничего не решает.
 * Против подделок и фишинга: только HTTPS, перенаправления запрещены (обозреватель не уведёт на чужой адрес),
 * каждый источник сначала проверяется по генезис-блоку — это действительно та сеть.
 * Высота — наибольшая, а от трёх ответов — вторая сверху; «транзакции нет» — по слову двух источников;
 * публикация отмены — во ВСЕ, содержательный отказ любого обозревателя не прячется.
 */
public final class Esplora implements WatchEngine.Chain {
    static final int TIMEOUT_MS = 15_000;
    private static final int MAX_BODY = 64 * 1024;
    /** Предел на ВЕСЬ запрос. Предел чтения считается от байта к байту: отдавая по байту, источник держал бы сторожа часами. */
    static final int TOTAL_MS = 25_000;
    private static final java.util.concurrent.ScheduledExecutorService CUTTER = java.util.concurrent.Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "av-net-limit"); t.setDaemon(true); return t; });
    /** Источники, которые в этом обходе уже выбрали предел: читать у них дальше не пробуем (отмену всё равно шлём всем). */
    private final Set<String> slow = ConcurrentHashMap.newKeySet();
    /**
     * Сколько обход потратил на каждый источник. Android даёт обходу 10 минут, а сайт, отвечающий чуть быстрее предела,
     * съел бы их один — и до последних сейфов очередь не дошла бы. Выбравший свою долю в этом обходе больше не читается.
     */
    private final Map<String, Long> spent = new ConcurrentHashMap<>();
    static final long BUDGET_MS = 45_000;

    interface Work<T> { T run() throws Exception; }
    /** Выполняет запрос и рвёт соединение, если он не уложился в срок. */
    static <T> T within(int ms, Runnable cut, Work<T> w) throws Exception {
        final java.util.concurrent.atomic.AtomicBoolean late = new java.util.concurrent.atomic.AtomicBoolean();
        java.util.concurrent.ScheduledFuture<?> f = CUTTER.schedule(() -> { late.set(true); try { cut.run(); } catch (Throwable ignored) { } }, ms, java.util.concurrent.TimeUnit.MILLISECONDS);
        try {
            T r = w.run();
            if (late.get()) throw new SlowException();
            return r;
        } catch (Exception e) { if (late.get() && !(e instanceof SlowException)) throw new SlowException(); throw e; }
        finally { f.cancel(false); }
    }
    static final class SlowException extends Exception { SlowException() { super("обозреватель отвечает слишком медленно"); } }
    private final List<String> sources;
    private final String genesis;
    private final Set<String> verified = ConcurrentHashMap.newKeySet();

    private final Getter getter; private final Poster poster; private final long budgetMs;
    private int tip = 0; private long tipAt = 0;

    public Esplora(String net) { this(net, Esplora::get, Esplora::post, BUDGET_MS); }
    /** Для проверок: свои запросы вместо настоящих. */
    Esplora(String net, Getter getter, Poster poster, long budgetMs) {
        this.sources = sourcesFor(net); this.genesis = genesisFor(net);
        this.getter = getter; this.poster = poster; this.budgetMs = budgetMs;
    }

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
        String g = firstBlock(src, getter.get(src + genesisPath(src), null));
        if (!genesis.equals(g)) throw new Exception(new URL(src).getHost() + ": это другая сеть");
        verified.add(src);
    }
    private String sourceOf(String url) throws Exception {
        for (String s : sources) if (url.startsWith(s + "/")) return s;
        throw new Exception("неизвестный адрес запроса");
    }
    /** Чтение только у проверенного по генезису источника. */
    private String checkedGet(String url, int[] code) throws Exception {
        String src = sourceOf(url);
        if (slow.contains(src)) throw new SlowException();
        long t0 = System.nanoTime();
        try { ensure(src); return getter.get(url, code); }
        catch (SlowException | java.net.SocketTimeoutException e) { slow.add(src); throw e; }
        finally {
            Long was = spent.get(src); long all = (was == null ? 0 : was) + (System.nanoTime() - t0) / 1_000_000L;
            spent.put(src, all); if (all > budgetMs) slow.add(src);
        }
    }

    public static List<String> sourcesFor(String net) {
        switch (net) {
            case "btc-mainnet": return Arrays.asList("https://mempool.bitaroo.net/api", "https://btcscan.org/api", "https://mempool.emzy.de/api", "https://blockstream.info/api", "https://mempool.space/api");
            case "btc-signet": return Arrays.asList("https://mempool.space/signet/api", "https://blockstream.info/signet/api");
            case "ltc-mainnet": return Arrays.asList("https://litecoinspace.org/api", CYPHER, BITAPS);
            case "ltc-testnet4": return Arrays.asList("https://litecoinspace.org/testnet/api");
            default: throw new IllegalArgumentException("неизвестная сеть " + net);
        }
    }

    // ── службы со своим интерфейсом: куда идти и как читать ответ ──
    static final String CYPHER = "https://api.blockcypher.com/v1/ltc", BITAPS = "https://api.bitaps.com/ltc/v1";

    static String genesisPath(String src) { return CYPHER.equals(src) ? "/main/blocks/0" : BITAPS.equals(src) ? "/blockchain/block/0" : "/block-height/0"; }
    static String tipPath(String src) { return CYPHER.equals(src) ? "/main" : BITAPS.equals(src) ? "/blockchain/block/last" : "/blocks/tip/height"; }
    static String txPath(String src, String txid) { return CYPHER.equals(src) ? "/main/txs/" + txid : BITAPS.equals(src) ? "/blockchain/transaction/" + txid : "/tx/" + txid + "/status"; }

    /** Ответ — объект; у bitaps он вложен в data. */
    @SuppressWarnings("unchecked")
    private static Map<String, Object> object(String src, String body) throws Exception {
        Object o = MiniJson.parseReply(body);
        if (BITAPS.equals(src) && o instanceof Map) o = ((Map<String, Object>) o).get("data");
        if (!(o instanceof Map)) throw new Exception("неверный ответ");
        return (Map<String, Object>) o;
    }
    static String firstBlock(String src, String body) throws Exception {
        String g = CYPHER.equals(src) || BITAPS.equals(src) ? String.valueOf(object(src, body).get("hash")) : body;
        return g.trim().toLowerCase(Locale.ROOT);
    }
    private static int tipIn(String src, String body) throws Exception {
        if (!CYPHER.equals(src) && !BITAPS.equals(src)) return Integer.parseInt(body.trim());
        return block(object(src, body).get("height"));
    }
    private static int block(Object h) throws Exception {
        if (!(h instanceof Long) || (Long) h <= 0 || (Long) h > Integer.MAX_VALUE) throw new Exception("нет высоты блока");
        return ((Long) h).intValue();
    }
    /** Блок транзакции по ответу источника; 0 — ждёт блока. Непонятный ответ — исключение («не знаю»), а не «нет». */
    private static int heightIn(String src, String txid, String body) throws Exception {
        Map<String, Object> m = object(src, body);
        if (CYPHER.equals(src)) {
            if (!txid.equals(m.get("hash"))) throw new Exception("ответ о другой транзакции");
            boolean waits = Long.valueOf(-1).equals(m.get("block_height"));
            if (waits && Boolean.TRUE.equals(m.get("double_spend"))) throw new Exception("транзакция спорная");
            return waits ? 0 : block(m.get("block_height"));
        }
        if (BITAPS.equals(src)) {
            if (!txid.equals(m.get("txId")) || !m.containsKey("blockHeight")) throw new Exception("ответ о другой транзакции");
            if (Boolean.FALSE.equals(m.get("valid"))) throw new Exception("транзакция спорная");
            return m.get("blockHeight") == null ? 0 : block(m.get("blockHeight"));
        }
        return Boolean.TRUE.equals(m.get("confirmed")) ? block(m.get("block_height")) : 0;
    }

    /** Высота одна на весь обход (не старше минуты): сейфов может быть много, а у открытых служб запросы считаны. */
    @Override public synchronized int tip() throws Exception {
        if (tip > 0 && System.nanoTime() - tipAt < 60_000_000_000L) return tip;
        tip = tipFrom(sources, this::checkedGet); tipAt = System.nanoTime();
        return tip;
    }

    /**
     * Высота. Отставший или подставной источник, занижающий её, не отложит отмену: берётся самый свежий ответ.
     * Но от трёх ответов — ВТОРОЙ сверху: иначе один источник, завысив высоту, заставил бы сторожа решить,
     * что срок вышел, и действовать, не дождавшись ответа человека.
     */
    static int tipFrom(List<String> sources, Getter g) throws Exception {
        Exception last = null; List<Integer> hs = new ArrayList<>();
        for (String s : sources) {
            try { int h = tipIn(s, g.get(s + tipPath(s), null)); if (h > 0) hs.add(h); }
            catch (Exception e) { last = e; }
        }
        if (hs.isEmpty()) throw last != null ? last : new Exception("обозреватели не отвечают");
        Collections.sort(hs, Collections.reverseOrder());
        return hs.get(hs.size() >= 3 ? 1 : 0);
    }

    @Override public Integer height(String txid) throws Exception { return heightFrom(sources, this::checkedGet, txid); }

    interface Getter { String get(String url, int[] codeOut) throws Exception; }

    @Override public Integer settled(String txid) throws Exception { return settledFrom(sources, this::checkedGet, txid); }

    /** Ответы всех обозревателей об одной транзакции. */
    private static final class Votes {
        final List<Integer> blocks = new ArrayList<>();   // высоты от тех, кто видит её в блоке, по возрастанию
        int mempool = 0, missing = 0;
        Exception last = null;
        int seen() { return blocks.size() + mempool; }
    }

    private static Votes ask(List<String> sources, Getter g, String txid) {
        Votes v = new Votes();
        for (String s : sources) {
            try {
                int[] code = new int[1];
                String body = g.get(s + txPath(s, txid), code);
                if (code[0] == 404) { v.missing++; continue; }
                int h = heightIn(s, txid, body);
                if (h > 0) v.blocks.add(h); else v.mempool++;
            } catch (Exception e) { v.last = e; }
        }
        Collections.sort(v.blocks);
        return v;
    }

    /**
     * Начат ли вывод: null — его не видит НИКТО, 0 — в мемпуле, иначе высота блока. Тревогу поднимает и один
     * обозреватель («самое опасное состояние побеждает»), но высоту один не диктует: завышенная отложила бы
     * отмену навсегда, заниженная — отменила бы вывод самого владельца раньше срока.
     */
    static Integer heightFrom(List<String> sources, Getter g, String txid) throws Exception {
        Votes v = ask(sources, g, txid);
        int n = v.blocks.size();
        if (n >= 3) return v.blocks.get(1);
        if (n == 2 || (n == 1 && v.mempool < 2)) return v.blocks.get(0);
        if (v.seen() > 0) return 0;
        // «Транзакции нет» — когда это сказали ДВА источника (в сети с одним — он один), а видеть её не видит никто.
        // Одного «нет» при молчании остальных мало — это «не знаю»: сторож сообщает об ошибке, а не о покое.
        // Но и ответа от всех требовать нельзя: обозреватель, недоступный из страны человека, держал бы сторожа
        // в вечной ошибке, и на настоящую потерю связи никто бы уже не посмотрел.
        if (v.missing >= Math.min(2, sources.size())) return null;
        throw v.last != null ? v.last : new Exception("обозреватели не отвечают");
    }

    /**
     * Уже ли в сети отмена (или аварийный перевод) — см. Chain.settled. Нужны ДВА обозревателя (в сети с одним — он один).
     *  - двое видят в блоке — готово; двое видят, но в блоке не оба — 0: отмена пересылается;
     *  - видит только один — считаем, что её нет, и защищаемся, даже если остальные молчат: иначе хватило бы одного
     *    лжеца и глушения остальных. Если он сказал правду, лишняя отмена безвредна, худшее — лишняя тревога;
     *  - не видит никто, хотя бы один ответил «нет» — её нет. Молчание остальных отмену НЕ задерживает:
     *    лишняя отправка безвредна, а ждать ответа всех значило бы не отменить вовремя.
     */
    static Integer settledFrom(List<String> sources, Getter g, String txid) throws Exception {
        Votes v = ask(sources, g, txid);
        int need = Math.min(2, sources.size());
        if (v.blocks.size() >= need) return v.blocks.get(0);
        if (v.seen() >= need) return 0;
        if (v.seen() > 0 || v.missing > 0) return null;
        throw v.last != null ? v.last : new Exception("обозреватели не отвечают");
    }

    @Override public String broadcast(String rawHex) throws Exception {
        // Всем, но сначала тем, кто отвечает: отмена не должна ждать, пока истекут сроки у молчащих.
        List<String> order = new ArrayList<>(sources);
        Collections.sort(order, (a, b) -> Boolean.compare(slow.contains(a), slow.contains(b)));
        return broadcastVia(order, (url, body) -> { ensure(sourceOf(url)); return poster.post(url, body); }, rawHex);
    }

    interface Poster { String post(String url, String body) throws Exception; }

    /**
     * Отправка через все обозреватели. Порядок важности ответов: содержательный отказ (конфликт трат, комиссия) —
     * его не прячет ни «принято», ни «уже знаю» другого обозревателя (сторож поднимет тревогу); затем «принято»;
     * затем «уже знаю»; затем сбой связи. Отказ службы со своим интерфейсом — это «не вышло у неё», а не отказ сети:
     * проверяет она своим кодом, и ложная тревога ничем не лучше пропущенной. bitaps публиковать не умеет.
     */
    static String broadcastVia(List<String> sources, Poster p, String rawHex) throws Exception {
        Exception last = null, dup = null, reject = null; String ok = null;
        for (String s : sources) {
            if (BITAPS.equals(s)) continue;
            boolean own = CYPHER.equals(s);
            try {
                if (own) p.post(s + "/main/txs/push", "{\"tx\":\"" + rawHex + "\"}"); else ok = p.post(s + "/tx", rawHex).trim();
                if (own && ok == null) ok = "ok";
            } catch (Exception e) {
                if (WatchEngine.isDuplicate(e)) dup = e;
                else if (!own && WatchEngine.isRejection(e)) reject = e;
                else last = e;
            }
        }
        if (reject != null) throw reject;
        if (ok != null) return ok;
        if (dup != null) throw dup;
        throw last != null ? last : new Exception("отмену не принял ни один обозреватель");
    }

    private static String get(String url, int[] codeOut) throws Exception {
        final HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        final long until = System.nanoTime() + TOTAL_MS * 1_000_000L;
        return within(TOTAL_MS, c::disconnect, () -> {
            c.setInstanceFollowRedirects(false);          // перенаправление — ошибка, а не переход на чужой адрес
            c.setConnectTimeout(TIMEOUT_MS); c.setReadTimeout(TIMEOUT_MS);
            c.setRequestProperty("User-Agent", "AnchorVaultCoin-Watch");
            try {
                int code = c.getResponseCode();
                if (codeOut != null) codeOut[0] = code;
                if (code == 404 && codeOut != null) return "";
                if (code != 200) throw new Exception("HTTP " + code + " от " + new URL(url).getHost());
                return read(c.getInputStream(), until);
            } finally { c.disconnect(); }
        });
    }

    private static String post(String url, String body) throws Exception {
        final HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        final long until = System.nanoTime() + TOTAL_MS * 1_000_000L;
        return within(TOTAL_MS, c::disconnect, () -> {
            c.setInstanceFollowRedirects(false);          // перенаправление — ошибка, а не переход на чужой адрес
            c.setConnectTimeout(TIMEOUT_MS); c.setReadTimeout(TIMEOUT_MS);
            c.setRequestMethod("POST"); c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "text/plain");
            c.setRequestProperty("User-Agent", "AnchorVaultCoin-Watch");
            try {
                try (OutputStream o = c.getOutputStream()) { o.write(body.getBytes(StandardCharsets.US_ASCII)); }
                int code = c.getResponseCode();
                if (code != 200 && code != 201) {
                    String err = c.getErrorStream() != null ? read(c.getErrorStream(), until) : "";
                    throw new Exception("HTTP " + code + ": " + err.substring(0, Math.min(200, err.length())));
                }
                return read(c.getInputStream(), until);
            } finally { c.disconnect(); }
        });
    }

    /** Предел проверяется и здесь: обрыв соединения из другого потока не везде мгновенный. */
    static String read(InputStream in, long until) throws Exception {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        byte[] buf = new byte[4096]; int n;
        while ((n = in.read(buf)) > 0) { if (System.nanoTime() - until > 0) throw new SlowException(); b.write(buf, 0, n); if (b.size() > MAX_BODY) throw new Exception("слишком большой ответ"); }
        return b.toString("UTF-8");
    }
}
