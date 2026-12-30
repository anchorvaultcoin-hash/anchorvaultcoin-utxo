package com.anchorvaultcoin.wallet.security;

import android.app.Activity;
import android.app.KeyguardManager;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.view.WindowManager;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.anchorvaultcoin.securewallet.IdentityCheck;
import com.anchorvaultcoin.securewallet.SignWords;
import com.anchorvaultcoin.wallet.update.AppUpdater;
import com.anchorvaultcoin.wallet.update.VersionGate;
import java.io.File;
import java.security.MessageDigest;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/**
 * Проверка телефона: то, через что обычно крадут фразы и деньги с телефона —
 * подменённая копия приложения, телефон без блокировки, root, службы специальных
 * возможностей (видят экран и нажимают кнопки), администраторы устройства,
 * сторонняя клавиатура, отладка по USB, старое обновление безопасности.
 *
 * Это НЕ антивирус: базы вирусов здесь нет. Вирусы ищет Google Play Protect — кнопка открывает
 * его; на телефоне без Google — настройки безопасности. Подходит любому телефону, без привязки к
 * производителю. Ничего не отправляется в сеть.
 */
@CapacitorPlugin(name = "DeviceSecurity")
public class SecurityPlugin extends Plugin {
    /** Пакет сборки для магазинов приложений: её обновляет сам магазин. */
    static final String STORE_PACKAGE = "com.anchorvaultcoin.app";

    /**
     * Отпечаток (SHA-256) сертификата, которым подписан выпуск с таким пакетом: у сборки с сайта и у сборки
     * для магазинов ключи разные. Чужой пакет — пустая строка: такая копия не наша.
     */
    static String releaseCert(String pkg) {
        if (STORE_PACKAGE.equals(pkg)) return "9444d086a6014a2414f76a84d103efc65b69a2bd55a26dc1e7d96ad3d8087836";
        if ("com.anchorvaultcoin.wallet".equals(pkg) || "com.anchorvaultcoin.wallet.test".equals(pkg))
            return "ca12f4453ca6c0927dae262dba373b9d8c5ff8b948a6611b2ddb8dff1cfd591f";
        return "";
    }

    private static final String[] SU_PATHS = {
        "/system/bin/su", "/system/xbin/su", "/sbin/su", "/system/su", "/su/bin/su", "/data/local/xbin/su",
        "/data/local/bin/su", "/data/local/su", "/system/sd/xbin/su", "/system/bin/failsafe/su",
        "/system/app/Superuser.apk", "/system/app/SuperSU.apk", "/sbin/.magisk", "/data/adb/magisk" };
    private static final String[] ROOT_APPS = {
        "com.topjohnwu.magisk", "eu.chainfire.supersu", "com.koushikdutta.superuser", "com.noshufou.android.su", "me.weishu.kernelsu" };
    private static final String GMS = "com.google.android.gms", PLAY_STORE = "com.android.vending";

    /** «Это вы?» перед подписью BTC/LTC. Перед подписями Ethereum то же окно открывает само хранилище ключей. */
    @PluginMethod
    public void identity(final PluginCall call) {
        IdentityCheck.ask(getActivity(), SignWords.title(call.getString("lang")), call.getString("what"), call.getString("text"), new IdentityCheck.Done() {
            @Override public void yes(boolean asked) { JSObject r = new JSObject(); r.put("asked", asked); call.resolve(r); }
            @Override public void no(boolean byPerson, String why) { call.reject(why, byPerson ? "CANCELLED" : "IDENTITY"); }
        });
    }

    /** Операции BTC/LTC идут по одной: окно проверки пропало — та, что его ждёт, не должна запереть следующую (отмену вывода). */
    @PluginMethod
    public void sweep(PluginCall call) { getActivity().runOnUiThread(IdentityCheck::sweep); call.resolve(); }

    @PluginMethod
    public void scan(PluginCall call) {
        try {
            Context c = getContext();
            PackageManager pm = c.getPackageManager();
            ContentResolver cr = c.getContentResolver();
            JSObject r = new JSObject();
            r.put("sdk", Build.VERSION.SDK_INT);
            r.put("patch", Build.VERSION.SDK_INT >= 23 ? String.valueOf(Build.VERSION.SECURITY_PATCH) : "");

            KeyguardManager km = (KeyguardManager) c.getSystemService(Context.KEYGUARD_SERVICE);
            r.put("lock", km != null && (Build.VERSION.SDK_INT >= 23 ? km.isDeviceSecure() : km.isKeyguardSecure()));

            JSArray root = new JSArray();
            for (String p : SU_PATHS) { try { if (new File(p).exists()) root.put(p); } catch (Throwable ignored) { } }
            for (String p : ROOT_APPS) if (installed(pm, p)) root.put(p);
            if (Build.TAGS != null && Build.TAGS.contains("test-keys")) root.put("test-keys");
            r.put("root", root);

            r.put("adb", globalInt(cr, Settings.Global.ADB_ENABLED) == 1);
            r.put("a11y", apps(c, pm, packagesOf(secureStr(cr, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES))));

            Set<String> adm = new LinkedHashSet<>();
            try {
                DevicePolicyManager dpm = (DevicePolicyManager) c.getSystemService(Context.DEVICE_POLICY_SERVICE);
                List<ComponentName> list = dpm != null ? dpm.getActiveAdmins() : null;
                if (list != null) for (ComponentName cn : list) if (cn != null) adm.add(cn.getPackageName());
            } catch (Throwable ignored) { }
            r.put("admins", apps(c, pm, adm));

            JSArray ime = apps(c, pm, packagesOf(secureStr(cr, Settings.Secure.DEFAULT_INPUT_METHOD)));
            r.put("ime", ime.length() > 0 ? ime.getJSONObject(0) : null);

            r.put("sig", signature(c, pm));
            r.put("overlay", com.anchorvaultcoin.wallet.MainActivity.overlayHidden);   // скрытие чужих окон действительно включилось (MainActivity)
            r.put("play", installed(pm, GMS) || installed(pm, PLAY_STORE));
            call.resolve(r);
        } catch (Throwable e) {
            call.reject("проверка телефона не удалась: " + e.getMessage());
        }
    }

    /** Открыть нужный экран настроек или Google Play Protect (без Google — настройки безопасности). */
    @PluginMethod
    public void open(PluginCall call) {
        String what = call.getString("what", ""), pkg = call.getString("pkg", "");
        Activity a = getActivity();
        if (a == null) { call.reject("нет окна приложения"); return; }
        PackageManager pm = a.getPackageManager();
        boolean ok;
        switch (what) {
            case "a11y": ok = start(a, new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)); break;
            case "dev": ok = start(a, new Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)); break;
            case "ime": ok = start(a, new Intent(Settings.ACTION_INPUT_METHOD_SETTINGS)); break;
            case "lock": ok = start(a, new Intent(DevicePolicyManager.ACTION_SET_NEW_PASSWORD)); break;
            case "app":
                ok = pkg != null && pkg.matches("^[A-Za-z0-9_.]{1,200}$")
                    && start(a, new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + pkg)));
                break;
            case "play": {
                Intent v = new Intent().setClassName(GMS, "com.google.android.gms.security.settings.VerifyAppsSettingsActivity");
                Intent store = pm.getLaunchIntentForPackage(PLAY_STORE);
                ok = start(a, v) || (store != null && start(a, store));
                break;
            }
            default: ok = false;
        }
        if (!ok) ok = start(a, new Intent(Settings.ACTION_SECURITY_SETTINGS));
        if (ok) call.resolve(); else call.reject("не удалось открыть настройки");
    }

    /** Запрет снимков и записи экрана, пока на экране фразы (основная сеть). */
    @PluginMethod
    public void secure(PluginCall call) {
        final boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
        final Activity a = getActivity();
        if (a == null) { call.reject("нет окна приложения"); return; }
        a.runOnUiThread(() -> {
            try {
                if (on) a.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
                else a.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
                call.resolve();
            } catch (Throwable e) { call.reject("не удалось защитить экран: " + e.getMessage()); }
        });
    }

    /** Номер установленной версии — для «Настроек приложения». */
    @PluginMethod
    public void appInfo(PluginCall call) {
        try {
            Context c = getContext();
            PackageInfo pi = c.getPackageManager().getPackageInfo(c.getPackageName(), 0);
            JSObject r = new JSObject();
            r.put("version", pi.versionName);
            r.put("code", Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode);
            r.put("store", STORE_PACKAGE.equals(c.getPackageName()));   // обновляет магазин, своей кнопки нет
            r.put("outdated", VersionGate.outdated(c));                 // новые сейфы в такой версии не открываются
            call.resolve(r);
        } catch (Throwable e) { call.reject("нет данных о версии"); }
    }

    /** «Проверить обновление»: подписанный список выпусков сверяется сейчас, а не раз в 6 часов. */
    @PluginMethod
    public void checkUpdate(PluginCall call) {
        final Activity a = getActivity();
        if (a == null) { call.reject("нет окна приложения"); return; }
        a.runOnUiThread(() -> AppUpdater.checkNow(a, (status, version) -> {
            JSObject r = new JSObject();
            r.put("status", status);
            r.put("version", version == null ? "" : version);
            call.resolve(r);
        }));
    }

    private static boolean start(Activity a, Intent i) {
        try { a.startActivity(i); return true; } catch (Throwable e) { return false; }
    }

    private static int globalInt(ContentResolver cr, String name) {
        try { return Settings.Global.getInt(cr, name, 0); } catch (Throwable e) { return 0; }
    }

    private static String secureStr(ContentResolver cr, String name) {
        try { return Settings.Secure.getString(cr, name); } catch (Throwable e) { return null; }
    }

    /** «пакет/класс:пакет/класс» → имена пакетов. */
    static Set<String> packagesOf(String s) {
        Set<String> out = new LinkedHashSet<>();
        if (s == null || s.isEmpty()) return out;
        for (String part : s.split(":")) {
            ComponentName cn = ComponentName.unflattenFromString(part.trim());
            if (cn != null && !cn.getPackageName().isEmpty()) out.add(cn.getPackageName());
        }
        return out;
    }

    private static boolean installed(PackageManager pm, String pkg) {
        try { pm.getPackageInfo(pkg, 0); return true; } catch (Throwable e) { return false; }
    }

    /** Приложения списком: имя, пакет и встроено ли оно в систему (предустановлено производителем). */
    private static JSArray apps(Context c, PackageManager pm, Set<String> pkgs) {
        JSArray out = new JSArray();
        for (String p : pkgs) {
            if (p.equals(c.getPackageName())) continue;
            JSObject o = new JSObject();
            o.put("pkg", p);
            boolean sys = false, known = true;
            String name = p;
            try {
                ApplicationInfo ai = pm.getApplicationInfo(p, 0);
                sys = (ai.flags & (ApplicationInfo.FLAG_SYSTEM | ApplicationInfo.FLAG_UPDATED_SYSTEM_APP)) != 0;
                name = String.valueOf(pm.getApplicationLabel(ai));
            } catch (Throwable e) { known = false; }
            o.put("name", name);
            o.put("sys", sys);
            o.put("known", known);
            out.put(o);
        }
        return out;
    }

    @SuppressWarnings("deprecation")
    private static JSObject signature(Context c, PackageManager pm) {
        JSObject o = new JSObject();
        String first = "", want = releaseCert(c.getPackageName());
        boolean ok = false;
        try {
            Signature[] sigs;
            if (Build.VERSION.SDK_INT >= 28) {
                PackageInfo pi = pm.getPackageInfo(c.getPackageName(), PackageManager.GET_SIGNING_CERTIFICATES);
                sigs = pi.signingInfo != null ? pi.signingInfo.getApkContentsSigners() : null;
            } else {
                PackageInfo pi = pm.getPackageInfo(c.getPackageName(), PackageManager.GET_SIGNATURES);
                sigs = pi.signatures;
            }
            if (sigs != null) {
                for (Signature s : sigs) {
                    String h = sha256(s.toByteArray());
                    if (first.isEmpty()) first = h;
                    if (want.equals(h)) ok = true;
                }
            }
        } catch (Throwable e) { o.put("error", String.valueOf(e.getMessage())); }
        o.put("sha256", ok ? want : first);
        o.put("ok", ok);
        return o;
    }

    static String sha256(byte[] b) throws Exception {
        byte[] d = MessageDigest.getInstance("SHA-256").digest(b);
        StringBuilder sb = new StringBuilder();
        for (byte x : d) sb.append(String.format("%02x", x & 0xff));
        return sb.toString();
    }
}
