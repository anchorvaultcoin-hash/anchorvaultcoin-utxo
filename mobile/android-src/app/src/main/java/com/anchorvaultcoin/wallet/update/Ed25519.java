package com.anchorvaultcoin.wallet.update;

import java.math.BigInteger;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;

/**
 * Проверка подписи Ed25519 (RFC 8032, раздел 5.1.7: чистый Ed25519, без prehash и контекста).
 * Только проверка — секретных данных здесь нет, поэтому постоянное время не требуется.
 * Своя реализация, потому что у Android до API 33 нет Ed25519 в платформе (minSdk 22),
 * а тянуть BouncyCastle ради одной проверки не хотим.
 *
 * Правила (как в RFC 8032):
 *  - подпись ровно 64 байта, ключ ровно 32;
 *  - S (вторая половина подписи) должна быть < L, иначе отказ (неканоническая подпись);
 *  - точки R и A декодируются с полной проверкой: y < p, x^2 существует, x=0 при знаке 1 — отказ;
 *  - проверка без кофактора: кодировка [S]B должна совпасть с кодировкой R + [k]A,
 *    где k = SHA-512(R || A || M) mod L.
 */
public final class Ed25519 {

    private Ed25519() {}

    static final BigInteger P = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19));
    static final BigInteger L = BigInteger.ONE.shiftLeft(252)
            .add(new BigInteger("27742317777372353535851937790883648493"));
    private static final BigInteger TWO = BigInteger.valueOf(2);
    // d = -121665 / 121666 mod p
    static final BigInteger D = BigInteger.valueOf(-121665)
            .multiply(BigInteger.valueOf(121666).modInverse(P)).mod(P);
    private static final BigInteger D2 = D.multiply(TWO).mod(P);
    // sqrt(-1) mod p = 2^((p-1)/4)
    private static final BigInteger SQRT_M1 = TWO.modPow(P.subtract(BigInteger.ONE).shiftRight(2), P);
    private static final BigInteger EXP_P58 = P.subtract(BigInteger.valueOf(5)).shiftRight(3); // (p-5)/8

    /** Точка в расширенных координатах (X:Y:Z:T), x = X/Z, y = Y/Z, x*y = T/Z. */
    static final class Point {
        final BigInteger x, y, z, t;
        Point(BigInteger x, BigInteger y, BigInteger z, BigInteger t) { this.x = x; this.y = y; this.z = z; this.t = t; }
    }

    static final Point IDENTITY = new Point(BigInteger.ZERO, BigInteger.ONE, BigInteger.ONE, BigInteger.ZERO);
    static final Point BASE;
    static {
        // B: y = 4/5, x — чётный корень
        BigInteger by = BigInteger.valueOf(4).multiply(BigInteger.valueOf(5).modInverse(P)).mod(P);
        BigInteger bx = recoverX(by, 0);
        if (bx == null) throw new IllegalStateException("Ed25519: base point");
        BASE = new Point(bx, by, BigInteger.ONE, bx.multiply(by).mod(P));
    }

    /** Сложение (RFC 8032, 5.1.4) — полная формула, годится и для удвоения. */
    static Point add(Point a, Point b) {
        BigInteger A = a.y.subtract(a.x).multiply(b.y.subtract(b.x)).mod(P);
        BigInteger B = a.y.add(a.x).multiply(b.y.add(b.x)).mod(P);
        BigInteger C = a.t.multiply(D2).multiply(b.t).mod(P);
        BigInteger Dd = a.z.multiply(TWO).multiply(b.z).mod(P);
        BigInteger E = B.subtract(A), F = Dd.subtract(C), G = Dd.add(C), H = B.add(A);
        return new Point(E.multiply(F).mod(P), G.multiply(H).mod(P), F.multiply(G).mod(P), E.multiply(H).mod(P));
    }

    static Point mul(BigInteger s, Point q) {
        Point r = IDENTITY;
        for (int i = s.bitLength() - 1; i >= 0; i--) {
            r = add(r, r);
            if (s.testBit(i)) r = add(r, q);
        }
        return r;
    }

    /** x по y и знаку (RFC 8032, 5.1.3, шаги 2–4); null — точки нет. */
    private static BigInteger recoverX(BigInteger y, int sign) {
        BigInteger y2 = y.multiply(y).mod(P);
        BigInteger u = y2.subtract(BigInteger.ONE).mod(P);
        BigInteger v = D.multiply(y2).add(BigInteger.ONE).mod(P);
        BigInteger v3 = v.modPow(BigInteger.valueOf(3), P);
        BigInteger v7 = v3.multiply(v3).multiply(v).mod(P);
        BigInteger x = u.multiply(v3).multiply(u.multiply(v7).mod(P).modPow(EXP_P58, P)).mod(P);
        BigInteger vx2 = v.multiply(x).multiply(x).mod(P);
        if (vx2.equals(u)) {
            // x найден
        } else if (vx2.equals(u.negate().mod(P))) {
            x = x.multiply(SQRT_M1).mod(P);
        } else {
            return null;
        }
        if (x.signum() == 0 && sign == 1) return null;
        if (x.testBit(0) != (sign == 1)) x = P.subtract(x);
        return x;
    }

    /** Декодирование точки (RFC 8032, 5.1.3); null — некорректная кодировка. */
    static Point decode(byte[] enc) {
        if (enc == null || enc.length != 32) return null;
        byte[] b = enc.clone();
        int sign = (b[31] & 0x80) >>> 7;
        b[31] &= 0x7f;
        BigInteger y = leToInt(b);
        if (y.compareTo(P) >= 0) return null;   // неканонический y (y >= p) — отказ
        BigInteger x = recoverX(y, sign);
        if (x == null) return null;
        return new Point(x, y, BigInteger.ONE, x.multiply(y).mod(P));
    }

    static byte[] encode(Point q) {
        BigInteger zi = q.z.modInverse(P);
        BigInteger x = q.x.multiply(zi).mod(P);
        BigInteger y = q.y.multiply(zi).mod(P);
        byte[] out = intToLe32(y);
        if (x.testBit(0)) out[31] |= (byte) 0x80;
        return out;
    }

    static BigInteger leToInt(byte[] le) {
        byte[] be = new byte[le.length + 1];                // ведущий 0 — число неотрицательное
        for (int i = 0; i < le.length; i++) be[be.length - 1 - i] = le[i];
        return new BigInteger(be);
    }

    private static byte[] intToLe32(BigInteger v) {
        byte[] be = v.toByteArray();
        byte[] le = new byte[32];
        // v < p < 2^255: в be не больше 32 значащих байт (плюс, возможно, ведущий 0)
        for (int i = 0; i < 32 && i < be.length; i++) le[i] = be[be.length - 1 - i];
        return le;
    }

    /**
     * true — подпись верна для этого сообщения и ключа. Любая ошибка формата — false (не исключение).
     */
    public static boolean verify(byte[] publicKey, byte[] message, byte[] signature) {
        if (publicKey == null || message == null || signature == null) return false;
        if (publicKey.length != 32 || signature.length != 64) return false;
        byte[] rBytes = Arrays.copyOfRange(signature, 0, 32);
        byte[] sBytes = Arrays.copyOfRange(signature, 32, 64);
        BigInteger s = leToInt(sBytes);
        if (s.compareTo(L) >= 0) return false;  // S >= L — отказ (неканоническая подпись)
        Point r = decode(rBytes);
        if (r == null) return false;
        Point a = decode(publicKey);
        if (a == null) return false;
        byte[] h;
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-512");
            md.update(rBytes);
            md.update(publicKey);
            md.update(message);
            h = md.digest();
        } catch (NoSuchAlgorithmException e) {
            return false;
        }
        BigInteger k = leToInt(h).mod(L);
        byte[] left = encode(mul(s, BASE));
        byte[] right = encode(add(r, mul(k, a)));
        return MessageDigest.isEqual(left, right);
    }
}
