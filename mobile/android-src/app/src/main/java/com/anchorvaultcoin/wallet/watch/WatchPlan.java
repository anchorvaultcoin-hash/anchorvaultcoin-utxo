package com.anchorvaultcoin.wallet.watch;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Строка сторожа из настольного приложения: «AVWATCH1.&lt;base64url JSON&gt;.&lt;16 hex sha256&gt;».
 * Внутри — txid переходов сейфа и готовые заранее подписанные отмены. Ключей нет:
 * по строке нельзя ни вывести деньги, ни начать вывод — только опубликовать отмену.
 * У сейфов, открытых на этом же телефоне, для последнего уровня (отмены там нет) есть ещё и
 * готовый перевод на аварийный адрес владельца — reserveRaw.
 */
public final class WatchPlan {
    public static final Set<String> NETS = Collections.unmodifiableSet(new HashSet<>(Arrays.asList(
        "btc-mainnet", "btc-signet", "ltc-mainnet", "ltc-testnet4")));
    private static final Pattern TXID = Pattern.compile("^[0-9a-f]{64}$");
    private static final Pattern HEX = Pattern.compile("^([0-9a-f]{2})+$");
    private static final Pattern ID = Pattern.compile("^[0-9a-f]{16}$");
    private static final int MAX_TEXT = 40_000;
    private static final int MAX_LEVELS = 12;       // у сейфа их три; длинная строка заняла бы весь обход чужими запросами
    private static final int MAX_RAW = 20_000;

    public static final class Level {
        public final int i;
        public final String fromTxid;
        public final int fromVout;
        public final String transTxid;
        public final String cancelRaw;   // null — последний уровень, заранее подписанной отмены нет
        public final String cancelTxid;
        public final String reserveTxid; // null — аварийного перевода на этом уровне нет
        public final String reserveRaw;  // null — сторожу его отправлять нельзя (сейф с компьютера или без согласия)
        Level(int i, String fromTxid, int fromVout, String transTxid, String cancelRaw, String cancelTxid) {
            this(i, fromTxid, fromVout, transTxid, cancelRaw, cancelTxid, null, null);
        }
        Level(int i, String fromTxid, int fromVout, String transTxid, String cancelRaw, String cancelTxid, String reserveTxid) {
            this(i, fromTxid, fromVout, transTxid, cancelRaw, cancelTxid, reserveTxid, null);
        }
        Level(int i, String fromTxid, int fromVout, String transTxid, String cancelRaw, String cancelTxid, String reserveTxid, String reserveRaw) {
            this.i = i; this.fromTxid = fromTxid; this.fromVout = fromVout;
            this.transTxid = transTxid; this.cancelRaw = cancelRaw; this.cancelTxid = cancelTxid;
            this.reserveTxid = reserveTxid; this.reserveRaw = reserveRaw;
        }
    }

    public final String text;
    public final String id;
    public final String net;
    public final String level;
    public final int n;
    public final String address;
    public final List<Level> levels;

    private WatchPlan(String text, String id, String net, String level, int n, String address, List<Level> levels) {
        this.text = text; this.id = id; this.net = net; this.level = level; this.n = n; this.address = address; this.levels = levels;
    }

    public String coin() { return net.startsWith("ltc") ? "LTC" : "BTC"; }
    public boolean mainnet() { return net.endsWith("mainnet"); }

    @SuppressWarnings("unchecked")
    public static WatchPlan parse(String raw) {
        if (raw == null) throw new IllegalArgumentException("пустая строка сторожа");
        String text = raw.replaceAll("\\s+", "");
        if (text.length() > MAX_TEXT) throw new IllegalArgumentException("строка сторожа слишком длинная");
        String[] parts = text.split("\\.");
        if (parts.length != 3 || !parts[0].equals("AVWATCH1")) throw new IllegalArgumentException("это не строка сторожа AnchorVaultCoin");
        byte[] jsonBytes = base64url(parts[1]);
        String sum = hex(sha256(jsonBytes)).substring(0, 16);
        if (!sum.equals(parts[2])) throw new IllegalArgumentException("контрольная сумма не сходится — строка повреждена или скопирована не целиком");
        Object o = MiniJson.parse(new String(jsonBytes, StandardCharsets.UTF_8));
        if (!(o instanceof Map)) throw new IllegalArgumentException("неверный формат");
        Map<String, Object> m = (Map<String, Object>) o;
        if (!Long.valueOf(1).equals(m.get("v"))) throw new IllegalArgumentException("незнакомая версия строки сторожа");
        String id = str(m, "id"); if (!ID.matcher(id).matches()) throw new IllegalArgumentException("неверный номер сейфа");
        String net = str(m, "net"); if (!NETS.contains(net)) throw new IllegalArgumentException("неизвестная сеть: " + net);
        String level = str(m, "level");
        long n = num(m, "N"); if (n < 1 || n > 100_000) throw new IllegalArgumentException("неверное время ожидания");
        String address = str(m, "address"); if (address.length() < 20 || address.length() > 100) throw new IllegalArgumentException("неверный адрес сейфа");
        Object lv = m.get("levels");
        if (!(lv instanceof List) || ((List<?>) lv).isEmpty() || ((List<?>) lv).size() > MAX_LEVELS) throw new IllegalArgumentException("неверный список уровней");
        List<Level> levels = new ArrayList<>();
        int idx = 0;
        for (Object x : (List<Object>) lv) {
            if (!(x instanceof Map)) throw new IllegalArgumentException("неверный уровень");
            Map<String, Object> L = (Map<String, Object>) x;
            if (num(L, "i") != idx) throw new IllegalArgumentException("уровни не по порядку");
            String from = txid(L, "fromTxid");
            long vout = num(L, "fromVout"); if (vout < 0 || vout > 10_000) throw new IllegalArgumentException("неверный выход");
            String trans = txid(L, "transTxid");
            Object cr = L.get("cancelRaw"), ct = L.get("cancelTxid");
            String cancelRaw = null, cancelTxid = null;
            if (cr != null || ct != null) {
                if (!(cr instanceof String) || !HEX.matcher((String) cr).matches() || ((String) cr).length() > MAX_RAW)
                    throw new IllegalArgumentException("неверная отмена на уровне " + idx);
                cancelRaw = (String) cr;
                cancelTxid = txid(L, "cancelTxid");
            }
            String reserveTxid = L.get("reserveTxid") != null ? txid(L, "reserveTxid") : null;
            Object rr = L.get("reserveRaw");
            if (rr != null && (reserveTxid == null || !(rr instanceof String) || !HEX.matcher((String) rr).matches() || ((String) rr).length() > MAX_RAW))
                throw new IllegalArgumentException("неверный аварийный перевод на уровне " + idx);
            levels.add(new Level(idx, from, (int) vout, trans, cancelRaw, cancelTxid, reserveTxid, (String) rr));
            idx++;
        }
        return new WatchPlan(text, id, net, level, (int) n, address, Collections.unmodifiableList(levels));
    }

    /** Тот же сейф: переходы и отмены подписаны при его создании и другими быть не могут. */
    public boolean sameVault(WatchPlan o) {
        if (!id.equals(o.id) || !net.equals(o.net) || n != o.n || levels.size() != o.levels.size()) return false;
        for (int k = 0; k < levels.size(); k++) {
            Level a = levels.get(k), b = o.levels.get(k);
            if (!a.fromTxid.equals(b.fromTxid) || a.fromVout != b.fromVout || !a.transTxid.equals(b.transTxid) || !java.util.Objects.equals(a.cancelTxid, b.cancelTxid)) return false;
        }
        return true;
    }
    /** Есть ли в плане готовый перевод на аварийный адрес. */
    public boolean sendsReserve() { for (Level L : levels) if (L.reserveRaw != null) return true; return false; }

    /** Вывод из FORTRESS подтверждает только запасная фраза — в приложении, а не кнопка в уведомлении. */
    public boolean needsRevault() { return "FORTRESS".equals(level); }

    /** Примерное время, за которое сеть найдёт столько блоков, минут. */
    public int minutes(int blocks) { return (int) Math.ceil(blocks * (net.startsWith("ltc") ? 2.5 : 10.0)); }

    private static String str(Map<String, Object> m, String k) {
        Object v = m.get(k);
        if (!(v instanceof String)) throw new IllegalArgumentException("нет поля " + k);
        return (String) v;
    }
    private static long num(Map<String, Object> m, String k) {
        Object v = m.get(k);
        if (!(v instanceof Long)) throw new IllegalArgumentException("нет числа " + k);
        return (Long) v;
    }
    private static String txid(Map<String, Object> m, String k) {
        String t = str(m, k);
        if (!TXID.matcher(t).matches()) throw new IllegalArgumentException("неверный txid в поле " + k);
        return t;
    }

    static byte[] sha256(byte[] b) {
        try { return MessageDigest.getInstance("SHA-256").digest(b); }
        catch (Exception e) { throw new IllegalStateException(e); }
    }
    static String hex(byte[] b) {
        StringBuilder s = new StringBuilder();
        for (byte x : b) s.append(String.format("%02x", x & 0xff));
        return s.toString();
    }
    static byte[] base64url(String s) {
        final String A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        if (s.isEmpty() || s.length() % 4 == 1) throw new IllegalArgumentException("неверный base64url");
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        int buf = 0, bits = 0;
        for (int k = 0; k < s.length(); k++) {
            int v = A.indexOf(s.charAt(k));
            if (v < 0) throw new IllegalArgumentException("неверный символ base64url");
            buf = (buf << 6) | v; bits += 6;
            if (bits >= 8) { bits -= 8; out.write((buf >> bits) & 0xff); }
        }
        if ((buf & ((1 << bits) - 1)) != 0) throw new IllegalArgumentException("неканонический base64url");
        return out.toByteArray();
    }
}
