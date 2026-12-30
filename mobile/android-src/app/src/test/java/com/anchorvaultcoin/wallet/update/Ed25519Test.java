package com.anchorvaultcoin.wallet.update;

import static com.anchorvaultcoin.wallet.update.ReleaseList.hexToBytes;
import static com.anchorvaultcoin.wallet.update.ReleaseList.toHex;
import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.SecureRandom;
import java.util.Arrays;
import org.junit.Test;

public class Ed25519Test {

    // RFC 8032, раздел 7.1 (перепроверены через node crypto.sign — подпись детерминирована)
    static final String PK1 = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
    static final String SIG1 = "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b";
    static final String PK2 = "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c";
    static final String MSG2 = "72";
    static final String SIG2 = "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00";
    static final String PK3 = "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025";
    static final String MSG3 = "af82";
    static final String SIG3 = "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a";

    // сгенерировано node: generateKeyPairSync('ed25519') + crypto.sign(null, msg, key)
    static final String NODE_PK = "ddf04ee7fd01c92b05f000eaa4cdc80751cd00298d52669852d064834cec87bd";
    static final String NODE_MSG = "416e63686f725661756c74436f696e206e6f646520766563746f722031373935353035313834343239";
    static final String NODE_SIG = "a4db4c4fc9e82c29379faffa7aeb7c14ad876a8e407d91e6c7a6cc7b1836e7ed629e5a8899fb27d9a207797596344f021c3a7b327cfd90f6a4565073bdc95b02";

    private static boolean v(String pk, String msg, String sig) {
        return Ed25519.verify(hexToBytes(pk), hexToBytes(msg), hexToBytes(sig));
    }

    @Test public void basePointEncoding() {
        assertEquals("5866666666666666666666666666666666666666666666666666666666666666",
                toHex(Ed25519.encode(Ed25519.BASE)));
    }

    @Test public void rfc8032Test1() { assertTrue(v(PK1, "", SIG1)); }
    @Test public void rfc8032Test2() { assertTrue(v(PK2, MSG2, SIG2)); }
    @Test public void rfc8032Test3() { assertTrue(v(PK3, MSG3, SIG3)); }
    @Test public void nodeVector() { assertTrue(v(NODE_PK, NODE_MSG, NODE_SIG)); }

    @Test public void tamperedMessage() {
        assertFalse(v(PK2, "73", SIG2));
        assertFalse(v(PK3, "af8200", SIG3));
        assertFalse(v(NODE_PK, NODE_MSG + "00", NODE_SIG));
    }

    @Test public void wrongKey() {
        assertFalse(v(PK1, MSG2, SIG2));
        assertFalse(v(PK3, NODE_MSG, NODE_SIG));
    }

    @Test public void tamperedSignature() {
        byte[] sig = hexToBytes(SIG2);
        for (int i : new int[]{0, 17, 31, 32, 50, 63}) {
            byte[] s = sig.clone();
            s[i] ^= 0x01;
            assertFalse("byte " + i, Ed25519.verify(hexToBytes(PK2), hexToBytes(MSG2), s));
        }
    }

    @Test public void wrongLengths() {
        assertFalse(Ed25519.verify(hexToBytes(PK1), new byte[0], Arrays.copyOf(hexToBytes(SIG1), 63)));
        assertFalse(Ed25519.verify(Arrays.copyOf(hexToBytes(PK1), 31), new byte[0], hexToBytes(SIG1)));
        assertFalse(Ed25519.verify(null, new byte[0], hexToBytes(SIG1)));
    }

    /** S + L — та же подпись по модулю L; RFC 8032 требует отказ (S >= L). */
    @Test public void sNotReducedRejected() {
        byte[] sig = hexToBytes(SIG1);
        BigInteger s = Ed25519.leToInt(Arrays.copyOfRange(sig, 32, 64));
        for (BigInteger bad : new BigInteger[]{s.add(Ed25519.L), Ed25519.L}) {
            byte[] le = new byte[32];
            byte[] be = bad.toByteArray();
            for (int i = 0; i < 32 && i < be.length; i++) le[i] = be[be.length - 1 - i];
            assertEquals(0, bad.shiftRight(256).signum());
            byte[] t = sig.clone();
            System.arraycopy(le, 0, t, 32, 32);
            assertFalse(Ed25519.verify(hexToBytes(PK1), new byte[0], t));
        }
    }

    @Test public void invalidPoints() {
        // y = 2: (y^2-1)/(d*y^2+1) — не квадрат (проверено отдельно на Python), точки нет
        byte[] notOnCurve = new byte[32];
        notOnCurve[0] = 2;
        assertEquals(null, Ed25519.decode(notOnCurve));
        // y = p (неканонический y >= p)
        byte[] yp = hexToBytes("edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f");
        assertEquals(null, Ed25519.decode(yp));
        // y = p + 1 ≡ 1 (mod p): без проверки y < p это была бы нейтральная точка — отказ
        byte[] yp1 = hexToBytes("eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f");
        assertEquals(null, Ed25519.decode(yp1));
        assertFalse(Ed25519.verify(yp1, new byte[0], hexToBytes(SIG1)));
        // y = 1 → x = 0, знак 1 недопустим
        byte[] x0s1 = new byte[32];
        x0s1[0] = 1;
        x0s1[31] = (byte) 0x80;
        assertEquals(null, Ed25519.decode(x0s1));
        // ключ — некорректная точка: отказ
        assertFalse(Ed25519.verify(notOnCurve, new byte[0], hexToBytes(SIG1)));
        assertFalse(Ed25519.verify(yp, new byte[0], hexToBytes(SIG1)));
        // R — некорректная точка: отказ
        byte[] sig = hexToBytes(SIG1);
        System.arraycopy(notOnCurve, 0, sig, 0, 32);
        assertFalse(Ed25519.verify(hexToBytes(PK1), new byte[0], sig));
        // декодирование/кодирование корректных точек — без изменений
        assertArrayEquals(hexToBytes(PK1), Ed25519.encode(Ed25519.decode(hexToBytes(PK1))));
        assertArrayEquals(hexToBytes(PK3), Ed25519.encode(Ed25519.decode(hexToBytes(PK3))));
    }

    /** Перекрёстная проверка с Ed25519 из JDK (на JVM тестов есть с Java 15). */
    @Test public void crossCheckWithJdk() throws Exception {
        SecureRandom rnd = new SecureRandom();
        for (int n = 0; n < 20; n++) {
            KeyPair kp = KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
            byte[] pk = TestKeys.rawPublic(kp);
            byte[] msg = new byte[rnd.nextInt(300)];
            rnd.nextBytes(msg);
            byte[] sig = TestKeys.sign(kp, msg);
            assertTrue(Ed25519.verify(pk, msg, sig));
            byte[] bad = msg.length == 0 ? new byte[]{1} : msg.clone();
            if (msg.length > 0) bad[rnd.nextInt(bad.length)] ^= 0x40;
            assertFalse(Ed25519.verify(pk, bad, sig));
        }
    }

    @Test public void liveReleaseListSignedByCreator() {
        byte[] sums = LiveFixture.SUMS.getBytes(StandardCharsets.UTF_8);
        assertTrue(Ed25519.verify(ReleaseList.releasePubkey(), sums, hexToBytes(LiveFixture.SIG)));
        sums[0] ^= 1;
        assertFalse(Ed25519.verify(ReleaseList.releasePubkey(), sums, hexToBytes(LiveFixture.SIG)));
    }
}
