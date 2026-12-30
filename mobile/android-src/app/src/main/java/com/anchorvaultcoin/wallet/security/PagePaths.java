package com.anchorvaultcoin.wallet.security;

/** Какие адреса внутри приложения не открываются никогда. Отдельно от Android: проверяется обычным тестом. */
public final class PagePaths {
    private PagePaths() { }

    /** Служебные адреса Capacitor. path — раскодированный путь (Uri.getPath()), ровно как его видит сам Capacitor. */
    public static boolean closed(String path) { return path != null && path.startsWith("/_capacitor_"); }
}
