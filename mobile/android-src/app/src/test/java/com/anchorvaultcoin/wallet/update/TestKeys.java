package com.anchorvaultcoin.wallet.update;

import java.security.KeyPair;
import java.security.Signature;
import java.util.Arrays;

/** Ed25519 из JDK — только в тестах, чтобы подписывать проверочные списки. */
final class TestKeys {
    private TestKeys() {}

    /** X.509 SubjectPublicKeyInfo Ed25519 = 12 байт заголовка + 32 байта ключа. */
    static byte[] rawPublic(KeyPair kp) {
        byte[] spki = kp.getPublic().getEncoded();
        return Arrays.copyOfRange(spki, spki.length - 32, spki.length);
    }

    static byte[] sign(KeyPair kp, byte[] msg) throws Exception {
        Signature s = Signature.getInstance("Ed25519");
        s.initSign(kp.getPrivate());
        s.update(msg);
        return s.sign();
    }
}
