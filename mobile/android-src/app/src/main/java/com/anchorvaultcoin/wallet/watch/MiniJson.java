package com.anchorvaultcoin.wallet.watch;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Небольшой строгий разбор и запись JSON без зависимостей.
 * Нужен потому, что org.json в JVM-тестах Android — заглушка, а тащить
 * библиотеку ради строки сторожа (объекты, массивы, строки, целые, null) незачем.
 * Значения: Map, List, String, Long, Boolean, null. Дробных чисел нет — в строке
 * сторожа их не бывает, и встретить их — признак чужой строки. Ответы открытых служб (parseReply) — другое дело:
 * там дробные числа бывают (Double).
 */
final class MiniJson {
    private final String s;
    private int i;
    private int depth;
    private static final int MAX_DEPTH = 16;
    private boolean loose;

    private MiniJson(String s) { this.s = s; }

    static Object parse(String text) { return parse(text, false); }
    static Object parseReply(String text) { return parse(text, true); }
    private static Object parse(String text, boolean loose) {
        if (text == null) throw new IllegalArgumentException("пусто");
        MiniJson p = new MiniJson(text);
        p.loose = loose;
        p.ws();
        Object v = p.value();
        p.ws();
        if (p.i != p.s.length()) throw new IllegalArgumentException("лишние символы после JSON");
        return v;
    }

    private void ws() { while (i < s.length() && " \t\r\n".indexOf(s.charAt(i)) >= 0) i++; }

    private Object value() {
        if (i >= s.length()) throw new IllegalArgumentException("неожиданный конец");
        char c = s.charAt(i);
        if (c == '{') return obj();
        if (c == '[') return arr();
        if (c == '"') return str();
        if (s.startsWith("null", i)) { i += 4; return null; }
        if (s.startsWith("true", i)) { i += 4; return Boolean.TRUE; }
        if (s.startsWith("false", i)) { i += 5; return Boolean.FALSE; }
        if (c == '-' || (c >= '0' && c <= '9')) return num();
        throw new IllegalArgumentException("неожиданный символ " + c);
    }

    private Map<String, Object> obj() {
        if (++depth > MAX_DEPTH) throw new IllegalArgumentException("слишком глубоко");
        Map<String, Object> m = new LinkedHashMap<>();
        i++; ws();
        if (i < s.length() && s.charAt(i) == '}') { i++; depth--; return m; }
        while (true) {
            ws();
            if (i >= s.length() || s.charAt(i) != '"') throw new IllegalArgumentException("ожидался ключ");
            String k = str();
            ws();
            if (i >= s.length() || s.charAt(i) != ':') throw new IllegalArgumentException("ожидалось ':'");
            i++; ws();
            if (m.containsKey(k)) throw new IllegalArgumentException("повтор ключа " + k);
            m.put(k, value());
            ws();
            if (i >= s.length()) throw new IllegalArgumentException("неожиданный конец");
            char c = s.charAt(i++);
            if (c == '}') { depth--; return m; }
            if (c != ',') throw new IllegalArgumentException("ожидалось ',' или '}'");
        }
    }

    private List<Object> arr() {
        if (++depth > MAX_DEPTH) throw new IllegalArgumentException("слишком глубоко");
        List<Object> l = new ArrayList<>();
        i++; ws();
        if (i < s.length() && s.charAt(i) == ']') { i++; depth--; return l; }
        while (true) {
            ws();
            l.add(value());
            ws();
            if (i >= s.length()) throw new IllegalArgumentException("неожиданный конец");
            char c = s.charAt(i++);
            if (c == ']') { depth--; return l; }
            if (c != ',') throw new IllegalArgumentException("ожидалось ',' или ']'");
        }
    }

    private String str() {
        StringBuilder b = new StringBuilder();
        i++;
        while (true) {
            if (i >= s.length()) throw new IllegalArgumentException("незакрытая строка");
            char c = s.charAt(i++);
            if (c == '"') return b.toString();
            if (c < 0x20) throw new IllegalArgumentException("управляющий символ в строке");
            if (c != '\\') { b.append(c); continue; }
            if (i >= s.length()) throw new IllegalArgumentException("незакрытая строка");
            char e = s.charAt(i++);
            switch (e) {
                case '"': b.append('"'); break;
                case '\\': b.append('\\'); break;
                case '/': b.append('/'); break;
                case 'b': b.append('\b'); break;
                case 'f': b.append('\f'); break;
                case 'n': b.append('\n'); break;
                case 'r': b.append('\r'); break;
                case 't': b.append('\t'); break;
                case 'u':
                    if (i + 4 > s.length()) throw new IllegalArgumentException("короткий \\u");
                    b.append((char) Integer.parseInt(s.substring(i, i + 4), 16));
                    i += 4; break;
                default: throw new IllegalArgumentException("неверная escape-последовательность");
            }
        }
    }

    private Number num() {
        int st = i;
        if (s.charAt(i) == '-') i++;
        while (i < s.length() && Character.isDigit(s.charAt(i))) i++;
        if (i < s.length() && ".eE".indexOf(s.charAt(i)) >= 0) {
            if (!loose) throw new IllegalArgumentException("дробные числа не ожидаются");
            while (i < s.length() && "0123456789.eE+-".indexOf(s.charAt(i)) >= 0) i++;
            if (i - st > 40) throw new IllegalArgumentException("неверное число");
            return Double.parseDouble(s.substring(st, i));
        }
        String t = s.substring(st, i);
        if (t.isEmpty() || t.equals("-") || t.length() > 18) throw new IllegalArgumentException("неверное число");
        return Long.parseLong(t);
    }

    // ── запись ──
    static String write(Object v) { StringBuilder b = new StringBuilder(); w(b, v); return b.toString(); }

    @SuppressWarnings("unchecked")
    private static void w(StringBuilder b, Object v) {
        if (v == null) { b.append("null"); return; }
        if (v instanceof String) { q(b, (String) v); return; }
        if (v instanceof Number || v instanceof Boolean) { b.append(v); return; }
        if (v instanceof Map) {
            b.append('{'); boolean first = true;
            for (Map.Entry<String, Object> e : ((Map<String, Object>) v).entrySet()) {
                if (!first) b.append(','); first = false;
                q(b, e.getKey()); b.append(':'); w(b, e.getValue());
            }
            b.append('}'); return;
        }
        if (v instanceof Iterable) {
            b.append('['); boolean first = true;
            for (Object o : (Iterable<Object>) v) { if (!first) b.append(','); first = false; w(b, o); }
            b.append(']'); return;
        }
        throw new IllegalArgumentException("неизвестный тип " + v.getClass());
    }

    private static void q(StringBuilder b, String s) {
        b.append('"');
        for (int k = 0; k < s.length(); k++) {
            char c = s.charAt(k);
            if (c == '"' || c == '\\') b.append('\\').append(c);
            else if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
            else b.append(c);
        }
        b.append('"');
    }
}
