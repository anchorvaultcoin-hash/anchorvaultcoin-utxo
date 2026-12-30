package com.anchorvaultcoin.wallet.security;

import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;
import java.io.ByteArrayInputStream;
import java.util.HashMap;

/**
 * Чужая страница не открывается от имени приложения.
 *
 * Capacitor 6 до 6.2.2 (CVE-2026-103922) сам приносит любую страницу интернета по адресу
 * /_capacitor_http(s)_interceptor_?u=… и отдаёт её как СВОЮ: без политики пульта и с доступом к мосту, за которым
 * лежат фразы и ключи. По /_capacitor_file_ и /_capacitor_content_ он так же отдаёт файлы телефона. Пульту всё это
 * не нужно, поэтому такие адреса закрыты: и переход на них, и любой запрос. Заслон остаётся и после обновления
 * Capacitor — через посредника любой скрипт страницы обошёл бы список разрешённых узлов.
 */
public class PageGuard extends BridgeWebViewClient {
    public PageGuard(Bridge bridge) { super(bridge); }

    private static boolean closed(Uri u) { return u != null && PagePaths.closed(u.getPath()); }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        if (closed(request.getUrl()))
            return new WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", new HashMap<>(), new ByteArrayInputStream(new byte[0]));
        return super.shouldInterceptRequest(view, request);
    }

    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        return closed(request.getUrl()) || super.shouldOverrideUrlLoading(view, request);
    }

    @Deprecated
    @Override
    public boolean shouldOverrideUrlLoading(WebView view, String url) {
        return closed(Uri.parse(url)) || super.shouldOverrideUrlLoading(view, url);
    }
}
