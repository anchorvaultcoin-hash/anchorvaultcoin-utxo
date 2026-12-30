package com.anchorvaultcoin.wallet.update;

import android.content.Context;
import android.content.SharedPreferences;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Locale;

/**
 * Общая часть проверки выпусков для обеих сборок — с сайта и для магазинов: подписанный список, время
 * последней проверки и наименьшая действующая версия.
 *
 * Наименьшая версия хранится на телефоне и только растёт: старый список (тоже подписанный) неактуальную
 * версию снова действующей не сделает. Влияет она лишь на открытие НОВЫХ сейфов: вывод, отмена, резервный
 * вывод и сторож работают в любой версии — деньги от обновления не зависят.
 */
public final class VersionGate {

    private VersionGate() {}

    private static final String PREFS = "av_updater";
    private static final String KEY_LAST = "lastCheckMs";
    private static final String KEY_MIN = "minVersion";
    private static final long CHECK_INTERVAL_MS = 6L * 3600_000L;
    private static final int CONNECT_TIMEOUT_MS = 30_000;
    private static final int LIST_READ_TIMEOUT_MS = 30_000;
    private static final long LIST_TOTAL_MS = 30_000L;            // список и подпись — сотни байт

    // ---- версии ----

    /** Скачать список, проверить подпись, запомнить наименьшую действующую версию. */
    static ReleaseList.Status load(Context c) throws Exception {
        byte[] sums = fetchBytes(ReleaseList.BASE + "SHA256SUMS", ReleaseList.MAX_LIST);
        byte[] sig = fetchBytes(ReleaseList.BASE + "SHA256SUMS.sig", ReleaseList.MAX_SIG);
        ReleaseList.Status st = ReleaseList.status(sums, sig, ReleaseList.releasePubkey(), installed(c), ReleaseList.BASE);
        String have = min(c), now = ReleaseList.higher(have, st.min);
        if (now != null && !now.equals(have)) prefs(c).edit().putString(KEY_MIN, now).apply();
        return st;
    }

    /** Пора проверить: прошло шесть часов — или версия уже неактуальна, тогда при каждом запуске. */
    static boolean due(Context c) {
        long last = prefs(c).getLong(KEY_LAST, 0L), now = System.currentTimeMillis();
        return outdated(c) || last <= 0 || now < last || now - last >= CHECK_INTERVAL_MS;
    }

    static void markChecked(Context c) { prefs(c).edit().putLong(KEY_LAST, System.currentTimeMillis()).apply(); }

    /** Номер установленной версии «x.y.z»; null — непонятный. */
    public static String installed(Context c) {
        try { return ReleaseList.normalizeVersion(c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionName); }
        catch (Exception e) { return null; }
    }

    /** Наименьшая действующая версия, известная этому телефону; null — ограничения нет. */
    public static String min(Context c) {
        try { return ReleaseList.normalizeVersion(prefs(c).getString(KEY_MIN, null)); } catch (RuntimeException e) { return null; }
    }

    /** Установленная версия неактуальна: новые сейфы в ней не открываются. */
    public static boolean outdated(Context c) { return ReleaseList.isOlder(installed(c), min(c)); }

    private static SharedPreferences prefs(Context c) { return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE); }

    // ---- тексты ----

    /** Окна Android — на языке телефона: русский, китайский, для остальных — английский. */
    public static String tr(String ru, String en, String zh) {
        String l = Locale.getDefault().getLanguage();
        return "ru".equals(l) ? ru : "zh".equals(l) ? zh : en;
    }

    static String oldTitle() { return tr("Версия неактуальна", "This version is out of date", "此版本已过时"); }

    /** newer — номер новой версии или null, если он неизвестен. */
    static String oldMessage(Context c, String newer) {
        String v = String.valueOf(installed(c)), n = newer == null ? "" : newer + " ";
        return tr("Ваша версия " + v + " неактуальна и больше не работает. Вышла новая версия " + n + "— обновите приложение.",
                "Your version " + v + " is out of date and no longer works. A new version " + n + "is out — please update the app.",
                "您的版本 " + v + " 已过时，不再可用。新版本 " + n + "已发布——请更新应用。")
            + "\n\n" + tr("Открывать новые сейфы в ней нельзя. Вывод, отмена, аварийный вывод и сторож работают — деньги в сейфах доступны.",
                "It cannot open new vaults. Withdrawals, cancels, the emergency withdrawal and the watcher keep working — the money in your vaults is available.",
                "它不能开设新的保险库。提款、取消、紧急提款和守护程序仍然有效——保险库中的资金可用。");
    }

    // ---- сеть ----

    static HttpURLConnection open(String url, int readTimeoutMs) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setInstanceFollowRedirects(false);                 // перенаправления — ошибка
        c.setUseCaches(false);
        c.setConnectTimeout(CONNECT_TIMEOUT_MS);
        c.setReadTimeout(readTimeoutMs);
        c.setRequestProperty("Cache-Control", "no-cache");
        c.setRequestProperty("Accept-Encoding", "identity");
        int code = c.getResponseCode();
        if (code != HttpURLConnection.HTTP_OK) {
            c.disconnect();
            throw new IOException(url + ": HTTP " + code);
        }
        return c;
    }

    /** Content-Length; -1 — нет или испорчен. (getContentLengthLong() есть только с API 24.) */
    static long contentLength(HttpURLConnection c) {
        String v = c.getHeaderField("Content-Length");
        if (v == null) return -1;
        try { return Long.parseLong(v.trim()); } catch (NumberFormatException e) { return -1; }
    }

    static byte[] fetchBytes(String url, int max) throws IOException {
        HttpURLConnection c = open(url, LIST_READ_TIMEOUT_MS);
        try {
            long len = contentLength(c);
            if (len > max) throw new IOException(url + ": " + tr("слишком большой ответ", "the response is too large", "响应过大"));
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            final long t0 = System.nanoTime();
            try (InputStream in = c.getInputStream()) {
                for (int k; (k = in.read(buf)) > 0; ) {
                    out.write(buf, 0, k);
                    if (out.size() > max) throw new IOException(url + ": " + tr("слишком большой ответ", "the response is too large", "响应过大"));
                    // как на настольном (30 с на список): капающий по байту ответ не держит проверку вечно
                    if (System.nanoTime() - t0 > LIST_TOTAL_MS * 1_000_000L) throw new IOException(url + ": " + tr("ответ идёт слишком долго", "the response is taking too long", "响应时间过长"));
                }
            }
            return out.toByteArray();
        } finally {
            c.disconnect();
        }
    }
}
