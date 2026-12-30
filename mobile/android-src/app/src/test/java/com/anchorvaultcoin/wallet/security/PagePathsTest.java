package com.anchorvaultcoin.wallet.security;

import static org.junit.Assert.*;
import org.junit.Test;

public class PagePathsTest {
    @Test public void служебныеАдресаCapacitorЗакрыты() {
        for (String p : new String[] { "/_capacitor_http_interceptor_", "/_capacitor_https_interceptor_", "/_capacitor_https_interceptor_/x", "/_capacitor_file_/sdcard/a.html", "/_capacitor_content_/a" })
            assertTrue(p, PagePaths.closed(p));
    }
    @Test public void страницаПультаОткрывается() {
        for (String p : new String[] { null, "", "/", "/index.html", "/ethers.min.js", "/setup_signer_worker.js", "/walletconnect-provider.min.js" })
            assertFalse(String.valueOf(p), PagePaths.closed(p));
    }
}
