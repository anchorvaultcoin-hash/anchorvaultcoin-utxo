package com.anchorvaultcoin.wallet.update;

import java.math.BigInteger;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Подписанный список файлов выпуска (тот же, что у настольного пульта: ветка desktop-downloads).
 * Без зависимостей от Android — проверяется JUnit на JVM.
 * Правила повторяют desktop/lib/updater.js:
 *  1. подпись Ed25519 ключом Creator над ТОЧНЫМИ байтами SHA256SUMS — до неё списку не верим;
 *  2. формат sha256sum: "<64 hex в нижнем регистре><2 пробела><имя>\n", имена безопасные, без повторов;
 *  3. из файлов Android берётся самый новый; предлагается только СТРОГО новее установленного;
 *  4. строка «MIN-VERSION-android-x.y.z.txt» — наименьшая версия, в которой ещё открывают новые сейфы.
 */
public final class ReleaseList {

    private ReleaseList() {}

    public static final String BASE =
            "https://raw.githubusercontent.com/anchorvaultcoin-hash/anchor-vault-frontend/desktop-downloads/";
    /** Открытый ключ выпуска Creator (Ed25519, 32 байта) — тот же, что docs/RELEASE_PUBKEY.txt. */
    public static final String RELEASE_PUBKEY_HEX =
            "f881f543afc1644374f15460045400ca9ce9fb3f58861c6ad0212449295b4782";

    public static final int MAX_LIST = 64 * 1024;
    public static final int MAX_SIG = 1024;
    public static final long MAX_APK = 200L * 1024 * 1024;

    public static final Pattern ANDROID_RE =
            Pattern.compile("^AnchorVaultCoin-Android-([0-9]+\\.[0-9]+\\.[0-9]+)\\.apk$");
    public static final Pattern MIN_RE =
            Pattern.compile("^MIN-VERSION-android-([0-9]+\\.[0-9]+\\.[0-9]+)\\.txt$");
    private static final Pattern SIG_RE = Pattern.compile("^[0-9a-fA-F]{128}$");
    private static final Pattern VER_RE = Pattern.compile("^[0-9]+(\\.[0-9]+){0,2}$");

    public static final class Entry {
        public final String hash, name;
        Entry(String hash, String name) { this.hash = hash; this.name = name; }
    }

    public static final class Update {
        public final String version, name, hash, url;
        Update(String version, String name, String hash, String url) {
            this.version = version; this.name = name; this.hash = hash; this.url = url;
        }
    }

    /** Что сказал подписанный список: есть ли новее (или null) и какая версия ещё действует (или null). */
    public static final class Status {
        public final Update update;
        public final String min;
        Status(Update update, String min) { this.update = update; this.min = min; }
    }

    public static final class UpdateException extends Exception {
        public final String code;
        public UpdateException(String code, String msg) { super(msg); this.code = code; }
    }

    public static byte[] releasePubkey() { return hexToBytes(RELEASE_PUBKEY_HEX); }

    static boolean safeName(String n) {
        if (n.isEmpty() || n.length() > 255 || n.contains("..")) return false;
        for (int i = 0; i < n.length(); i++) {
            char c = n.charAt(i);
            if (c == '/' || c == '\\' || c < 0x20 || c == 0x7f
                    || c == 0x2028 || c == 0x2029) return false;   // как /^…(.+)$/ в JS: разделители строк
        }
        return true;
    }

    private static boolean isLowerHex(String s) {
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
        }
        return true;
    }

    /** Разбор SHA256SUMS. Любая неувязка — исключение: весь список отвергается. */
    public static List<Entry> parseSums(byte[] buf) throws UpdateException {
        String text;
        try {
            text = StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(buf)).toString();
        } catch (CharacterCodingException e) {
            throw new UpdateException("BAD_SUMS", "список выпуска — не UTF-8");
        }
        List<String> lines = new ArrayList<>(Arrays.asList(text.split("\n", -1)));
        if (!lines.isEmpty() && lines.get(lines.size() - 1).isEmpty()) lines.remove(lines.size() - 1);
        if (lines.isEmpty()) throw new UpdateException("BAD_SUMS", "список выпуска пуст");
        List<Entry> out = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        for (String line : lines) {
            // "<64 hex><2 пробела><имя>"; CR в конце строки (CRLF) — управляющий символ в имени → отказ
            boolean ok = line.length() > 66
                    && isLowerHex(line.substring(0, 64))
                    && line.charAt(64) == ' ' && line.charAt(65) == ' ';
            String name = ok ? line.substring(66) : "";
            if (!ok || !safeName(name) || !seen.add(name)) {
                throw new UpdateException("BAD_SUMS", "список выпуска не в формате sha256sum");
            }
            out.add(new Entry(line.substring(0, 64), name));
        }
        return out;
    }

    /** "1.0" → "1.0.0"; не версия — null. */
    public static String normalizeVersion(String v) {
        if (v == null) return null;
        v = v.trim();
        if (!VER_RE.matcher(v).matches()) return null;
        String[] p = v.split("\\.");
        StringBuilder sb = new StringBuilder(p[0]);
        for (int i = 1; i < 3; i++) sb.append('.').append(i < p.length ? p[i] : "0");
        return sb.toString();
    }

    /** Численное сравнение x.y.z (неполные версии дополняются нулями). */
    public static int compareVersions(String a, String b) {
        String na = normalizeVersion(a), nb = normalizeVersion(b);
        if (na == null || nb == null) throw new IllegalArgumentException("не версия: " + a + " / " + b);
        String[] x = na.split("\\."), y = nb.split("\\.");
        for (int i = 0; i < 3; i++) {
            int c = new BigInteger(x[i]).compareTo(new BigInteger(y[i]));
            if (c != 0) return c > 0 ? 1 : -1;
        }
        return 0;
    }

    /** Самый новый файл Android в списке; null — его нет. */
    public static Update newestAndroid(List<Entry> entries, String base) {
        Entry best = null;
        String bestVer = null;
        for (Entry e : entries) {
            Matcher m = ANDROID_RE.matcher(e.name);
            if (m.matches() && (bestVer == null || compareVersions(m.group(1), bestVer) > 0)) {
                best = e;
                bestVer = m.group(1);
            }
        }
        if (best == null) return null;
        // имя прошло ANDROID_RE: только [A-Za-z0-9.-], кодировать в URL нечего
        return new Update(bestVer, best.name, best.hash, base + best.name);
    }

    /** Наименьшая действующая версия из списка; null — такой строки нет. Из нескольких берётся большая. */
    static String minAndroid(List<Entry> entries) {
        String min = null;
        for (Entry e : entries) {
            Matcher m = MIN_RE.matcher(e.name);
            if (m.matches()) min = higher(min, m.group(1));
        }
        return min;
    }

    /** Большая из двух версий; непонятная запись не считается. */
    public static String higher(String a, String b) {
        String x = normalizeVersion(a), y = normalizeVersion(b);
        if (x == null) return y;
        if (y == null) return x;
        return compareVersions(x, y) >= 0 ? x : y;
    }

    /** Установленная версия старше наименьшей действующей. Нет данных — нет и запрета. */
    public static boolean isOlder(String installed, String min) {
        String x = normalizeVersion(installed), y = normalizeVersion(min);
        return x != null && y != null && compareVersions(x, y) < 0;
    }

    /** Проверка подписи над точными байтами списка. */
    public static void verifySignature(byte[] sums, byte[] sigFile, byte[] pubkey) throws UpdateException {
        String sigText = new String(sigFile, StandardCharsets.UTF_8).trim();
        if (!SIG_RE.matcher(sigText).matches()) throw new UpdateException("BAD_SIG", "подпись выпуска испорчена");
        if (!Ed25519.verify(pubkey, sums, hexToBytes(sigText.toLowerCase(Locale.ROOT)))) {
            throw new UpdateException("BAD_SIG", "подпись выпуска не сходится с ключом Creator — обновление отвергнуто");
        }
    }

    /**
     * Весь разбор: подпись → список → самый новый Android → строго новее установленного.
     * Возвращает обновление или null (нет новее / нет файла Android / версия установленного непонятна).
     */
    public static Update check(byte[] sums, byte[] sigFile, byte[] pubkey, String installedVersion, String base)
            throws UpdateException {
        return status(sums, sigFile, pubkey, installedVersion, base).update;
    }

    /** То же и наименьшая действующая версия. Любая неувязка подписи или списка — исключение. */
    public static Status status(byte[] sums, byte[] sigFile, byte[] pubkey, String installedVersion, String base)
            throws UpdateException {
        if (sums.length > MAX_LIST || sigFile.length > MAX_SIG) throw new UpdateException("TOO_BIG", "слишком большой ответ");
        verifySignature(sums, sigFile, pubkey);
        List<Entry> entries = parseSums(sums);
        Update u = newestAndroid(entries, base);
        String inst = normalizeVersion(installedVersion);
        boolean newer = u != null && inst != null && compareVersions(u.version, inst) > 0;
        return new Status(newer ? u : null, minAndroid(entries));
    }

    public static byte[] hexToBytes(String hex) {
        if (hex.length() % 2 != 0) throw new IllegalArgumentException("hex");
        byte[] out = new byte[hex.length() / 2];
        for (int i = 0; i < out.length; i++) {
            int hi = Character.digit(hex.charAt(2 * i), 16), lo = Character.digit(hex.charAt(2 * i + 1), 16);
            if (hi < 0 || lo < 0) throw new IllegalArgumentException("hex");
            out[i] = (byte) ((hi << 4) | lo);
        }
        return out;
    }

    public static String toHex(byte[] b) {
        StringBuilder sb = new StringBuilder(b.length * 2);
        for (byte x : b) sb.append(Character.forDigit((x >> 4) & 0xf, 16)).append(Character.forDigit(x & 0xf, 16));
        return sb.toString();
    }
}
