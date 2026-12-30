package com.anchorvaultcoin.wallet.update;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.util.List;
import org.junit.Test;

public class ReleaseListTest {

    static final String H1 = "5d95365090e421392ff0c97f2b2b2800e39d50a1b7dadbf46ade07918836ad86";
    static final String H2 = "0d8a8c6510c0d45c06da8df65f649cba3bf4b98a41d9356151d85c1aac35e88c";
    static final String H3 = "aa34a9799a7e0a3d848c0cdafcee9cb8f2b7f48a78f59bdd14704ec6c28628c0";
    static final String H4 = "fdc94ba16075fc14433b20fe5e7bad22ef03c6cdd578d0b832cd3ef778cf7d1e";
    static final String B = "https://example.invalid/";

    private static byte[] b(String s) { return s.getBytes(StandardCharsets.UTF_8); }

    private static void rejects(String sums) {
        try {
            ReleaseList.parseSums(b(sums));
            fail("должен отвергнуть: " + sums.replace("\n", "\\n").replace("\r", "\\r"));
        } catch (ReleaseList.UpdateException e) {
            assertEquals("BAD_SUMS", e.code);
        }
    }

    @Test public void parsesGoodList() throws Exception {
        List<ReleaseList.Entry> e = ReleaseList.parseSums(b(LiveFixture.SUMS));
        assertEquals(6, e.size());
        assertEquals("AnchorVaultCoin-UTXO-1.3.0-win-x64.exe", e.get(0).name);
        assertEquals(H1, e.get(0).hash);
        // без завершающего перевода строки — тоже годится (как на настольном)
        assertEquals(1, ReleaseList.parseSums(b(H1 + "  a.apk")).size());
    }

    @Test public void rejectsCrlf() { rejects(H1 + "  a.apk\r\n" + H2 + "  b.apk\r\n"); }
    @Test public void rejectsEmpty() { rejects(""); rejects("\n"); }
    @Test public void rejectsBlankLineInside() { rejects(H1 + "  a.apk\n\n" + H2 + "  b.apk\n"); }
    @Test public void rejectsBadHex() {
        rejects(H1.substring(0, 63) + "g  a.apk\n");
        rejects(H1.substring(0, 62) + "  a.apk\n");
        rejects(H1 + "0  a.apk\n");
    }
    /** Настольный принимает только нижний регистр — здесь так же. */
    @Test public void rejectsUppercaseHex() { rejects(H1.toUpperCase() + "  a.apk\n"); }
    @Test public void rejectsWrongSeparator() {
        rejects(H1 + " a.apk\n");
        rejects(H1 + "\ta.apk\n");
        rejects(H1 + "  \n");
    }
    @Test public void rejectsUnsafeNames() {
        rejects(H1 + "  ../a.apk\n");
        rejects(H1 + "  a/b.apk\n");
        rejects(H1 + "  a\\b.apk\n");
        rejects(H1 + "  a..apk\n");
        rejects(H1 + "  a\u0001.apk\n");
        rejects(H1 + "  a\u007f.apk\n");
        StringBuilder longName = new StringBuilder();
        for (int i = 0; i < 256; i++) longName.append('a');
        rejects(H1 + "  " + longName + "\n");
    }
    /** Как на настольном (/^…(.+)$/ в JS): разделители строк U+2028/U+2029 в имени — отказ. */
    @Test public void rejectsUnicodeLineSeparators() {
        rejects(H1 + "  a\u2028.apk\n");
        rejects(H1 + "  a\u2029.apk\n");
    }
    /** Пробел в имени настольный принимает — здесь так же (иначе разошлись бы на общем списке). */
    @Test public void acceptsSpaceInNameLikeDesktop() throws Exception {
        List<ReleaseList.Entry> e = ReleaseList.parseSums(b(H1 + "  a b.zip\n" + H2 + "   lead.zip\n"));
        assertEquals("a b.zip", e.get(0).name);
        assertEquals(" lead.zip", e.get(1).name);
    }
    @Test public void rejectsDuplicates() { rejects(H1 + "  a.apk\n" + H2 + "  a.apk\n"); }
    @Test public void rejectsInvalidUtf8() throws Exception {
        byte[] bad = b(H1 + "  a.apk\n");
        bad[66] = (byte) 0xff;
        try { ReleaseList.parseSums(bad); fail(); } catch (ReleaseList.UpdateException e) { assertEquals("BAD_SUMS", e.code); }
    }

    @Test public void versionCompare() {
        assertEquals(0, ReleaseList.compareVersions("1.0", "1.0.0"));
        assertEquals(0, ReleaseList.compareVersions("1", "1.0.0"));
        assertEquals(1, ReleaseList.compareVersions("1.10.0", "1.9.9"));
        assertEquals(-1, ReleaseList.compareVersions("1.9.9", "1.10.0"));
        assertEquals(1, ReleaseList.compareVersions("1.1.0", "1.0"));
        assertEquals(1, ReleaseList.compareVersions("2.0.0", "1.99.99"));
        assertEquals(1, ReleaseList.compareVersions("1.0.10", "1.0.9"));
        assertEquals("1.0.0", ReleaseList.normalizeVersion("1.0"));
        assertNull(ReleaseList.normalizeVersion("1.0-beta"));
        assertNull(ReleaseList.normalizeVersion("1.0.0.0"));
        assertNull(ReleaseList.normalizeVersion(""));
        assertNull(ReleaseList.normalizeVersion(null));
    }

    @Test public void picksNewestAndroidIgnoringDesktop() throws Exception {
        String sums = H1 + "  AnchorVaultCoin-Android-1.9.9.apk\n"
                + H2 + "  AnchorVaultCoin-Android-1.10.0.apk\n"
                + H3 + "  AnchorVaultCoin-Android-1.2.0.apk\n"
                + H4 + "  anchorvaultcoin-utxo_9.9.9_amd64.deb\n"
                + H4.replace('f', 'e') + "  AnchorVaultCoin-Android-9.9.9.apk.zip\n"
                + H4.replace('f', 'd') + "  anchorvaultcoin-android-9.9.9.apk\n";
        ReleaseList.Update u = ReleaseList.newestAndroid(ReleaseList.parseSums(b(sums)), B);
        assertNotNull(u);
        assertEquals("1.10.0", u.version);
        assertEquals(H2, u.hash);
        assertEquals(B + "AnchorVaultCoin-Android-1.10.0.apk", u.url);
    }

    @Test public void noAndroidInLiveList() throws Exception {
        assertNull(ReleaseList.newestAndroid(ReleaseList.parseSums(b(LiveFixture.SUMS)), B));
        // настоящий список с настоящей подписью: проходит, но файла Android в нём пока нет
        assertNull(ReleaseList.check(b(LiveFixture.SUMS), b(LiveFixture.SIG + "\n"),
                ReleaseList.releasePubkey(), "1.0", ReleaseList.BASE));
    }

    // ---- check(): подпись → список → строго новее ----

    private static KeyPair kp() throws Exception { return KeyPairGenerator.getInstance("Ed25519").generateKeyPair(); }

    private static byte[] sigFile(KeyPair k, byte[] sums) throws Exception {
        return b(ReleaseList.toHex(TestKeys.sign(k, sums)) + "\n");
    }

    @Test public void checkOffersOnlyStrictlyNewer() throws Exception {
        KeyPair k = kp();
        byte[] pk = TestKeys.rawPublic(k);
        byte[] sums = b(H4 + "  anchorvaultcoin-utxo_1.3.1_amd64.deb\n" + H2 + "  AnchorVaultCoin-Android-1.1.0.apk\n");
        byte[] sig = sigFile(k, sums);
        ReleaseList.Update u = ReleaseList.check(sums, sig, pk, "1.0", B);
        assertNotNull(u);
        assertEquals("1.1.0", u.version);
        assertEquals("AnchorVaultCoin-Android-1.1.0.apk", u.name);
        assertNull(ReleaseList.check(sums, sig, pk, "1.1.0", B));   // та же версия — нет
        assertNull(ReleaseList.check(sums, sig, pk, "1.2", B));     // старее — нет (откат невозможен)
        assertNull(ReleaseList.check(sums, sig, pk, "weird", B));   // непонятная установленная — нет
    }

    @Test public void checkAcceptsUppercaseSigHexAndNoNewline() throws Exception {
        KeyPair k = kp();
        byte[] sums = b(H2 + "  AnchorVaultCoin-Android-1.1.0.apk\n");
        byte[] sig = b(ReleaseList.toHex(TestKeys.sign(k, sums)).toUpperCase());
        assertNotNull(ReleaseList.check(sums, sig, TestKeys.rawPublic(k), "1.0", B));
    }

    private static void badSig(byte[] sums, byte[] sig, byte[] pk) {
        try { ReleaseList.check(sums, sig, pk, "1.0", B); fail(); }
        catch (ReleaseList.UpdateException e) { assertEquals("BAD_SIG", e.code); }
    }

    @Test public void checkRejectsBadSignature() throws Exception {
        KeyPair k = kp();
        byte[] pk = TestKeys.rawPublic(k);
        byte[] sums = b(H2 + "  AnchorVaultCoin-Android-1.1.0.apk\n");
        byte[] sig = sigFile(k, sums);
        // список изменён после подписи (подменён хеш)
        badSig(b(H3 + "  AnchorVaultCoin-Android-1.1.0.apk\n"), sig, pk);
        // подписано другим ключом
        badSig(sums, sigFile(kp(), sums), pk);
        // подпись Creator не подходит к этому списку
        badSig(sums, sig, ReleaseList.releasePubkey());
        // мусор вместо подписи
        badSig(sums, b("zz"), pk);
        badSig(sums, b(""), pk);
        badSig(sums, b(ReleaseList.toHex(TestKeys.sign(k, sums)) + "00"), pk);
    }

    /** Подпись проверяется ДО разбора: испорченный, но подписанный список отвергается как BAD_SUMS. */
    @Test public void checkSignedButMalformed() throws Exception {
        KeyPair k = kp();
        byte[] sums = b(H2 + "  ../AnchorVaultCoin-Android-1.1.0.apk\n");
        try { ReleaseList.check(sums, sigFile(k, sums), TestKeys.rawPublic(k), "1.0", B); fail(); }
        catch (ReleaseList.UpdateException e) { assertEquals("BAD_SUMS", e.code); }
    }

    @Test public void checkSizeCaps() throws Exception {
        byte[] big = new byte[ReleaseList.MAX_LIST + 1];
        try { ReleaseList.check(big, b("00"), new byte[32], "1.0", B); fail(); }
        catch (ReleaseList.UpdateException e) { assertEquals("TOO_BIG", e.code); }
        try { ReleaseList.check(b("x"), new byte[ReleaseList.MAX_SIG + 1], new byte[32], "1.0", B); fail(); }
        catch (ReleaseList.UpdateException e) { assertEquals("TOO_BIG", e.code); }
    }

    @Test public void pubkeyConstant() {
        assertEquals(32, ReleaseList.releasePubkey().length);
        assertTrue(Ed25519.decode(ReleaseList.releasePubkey()) != null);
    }

    // ---- наименьшая действующая версия ----

    @Test public void statusReadsMinimumFromSignedList() throws Exception {
        KeyPair k = kp();
        byte[] pk = TestKeys.rawPublic(k);
        byte[] sums = b(H2 + "  AnchorVaultCoin-Android-1.4.0.apk\n" + H1 + "  MIN-VERSION-android-1.4.0.txt\n"
                + H3 + "  MIN-VERSION-desktop-9.9.9.txt\n");
        byte[] sig = sigFile(k, sums);
        ReleaseList.Status old = ReleaseList.status(sums, sig, pk, "1.3.0", B);
        assertEquals("1.4.0", old.min);
        assertEquals("1.4.0", old.update.version);
        ReleaseList.Status same = ReleaseList.status(sums, sig, pk, "1.4.0", B);   // новее нет, но минимум известен
        assertEquals("1.4.0", same.min);
        assertNull(same.update);
        // список без такой строки — ограничения нет; настольная строка телефона не касается
        byte[] plain = b(H2 + "  AnchorVaultCoin-Android-1.4.0.apk\n" + H3 + "  MIN-VERSION-desktop-9.9.9.txt\n");
        assertNull(ReleaseList.status(plain, sigFile(k, plain), pk, "1.3.0", B).min);
        // чужая подпись — ни обновления, ни запрета
        try { ReleaseList.status(sums, sigFile(kp(), sums), pk, "1.3.0", B); fail(); }
        catch (ReleaseList.UpdateException e) { assertEquals("BAD_SIG", e.code); }
    }

    @Test public void minimumNamesAreExact() throws Exception {
        String sums = H1 + "  MIN-VERSION-android-1.4.txt\n" + H2 + "  min-version-android-9.0.0.txt\n"
                + H3 + "  MIN-VERSION-android-9.0.0.txt.apk\n" + H4 + "  xMIN-VERSION-android-9.0.0.txt\n";
        assertNull(ReleaseList.minAndroid(ReleaseList.parseSums(b(sums))));
        String two = H1 + "  MIN-VERSION-android-1.9.0.txt\n" + H2 + "  MIN-VERSION-android-1.10.0.txt\n";
        assertEquals("1.10.0", ReleaseList.minAndroid(ReleaseList.parseSums(b(two))));
    }

    @Test public void minimumOnlyGrowsAndBlocksOnlyOlder() {
        assertEquals("1.4.0", ReleaseList.higher(null, "1.4.0"));
        assertEquals("1.4.0", ReleaseList.higher("1.4.0", null));
        assertEquals("1.4.0", ReleaseList.higher("1.4.0", "1.3.9"));   // старый список запрет не снимает
        assertEquals("1.10.0", ReleaseList.higher("1.9.0", "1.10.0"));
        assertEquals("1.4.0", ReleaseList.higher("мусор", "1.4"));
        assertNull(ReleaseList.higher(null, "мусор"));
        assertTrue(ReleaseList.isOlder("1.3.0", "1.4.0"));
        assertTrue(!ReleaseList.isOlder("1.4.0", "1.4.0"));
        assertTrue(!ReleaseList.isOlder("1.5.0", "1.4.0"));
        assertTrue(!ReleaseList.isOlder(null, "1.4.0"));               // нет данных — нет запрета
        assertTrue(!ReleaseList.isOlder("1.3.0", null));
    }
}
