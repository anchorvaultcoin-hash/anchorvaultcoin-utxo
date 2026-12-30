package com.anchorvaultcoin.wallet.watch;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * Копия сейфов BTC/LTC — один файл, зашифрованный в странице ключом из фразы кошелька
 * (здесь он не расшифровывается и не читается). Файл кладётся в «Загрузки/AnchorVaultCoin»:
 * он переживает удаление приложения. Отправить его можно через «Поделиться»,
 * вернуть — выбором файла.
 */
@CapacitorPlugin(name = "VaultBackup")
public class BackupPlugin extends Plugin {
    private static final String FOLDER = "AnchorVaultCoin";
    private static final int MAX = 20_000_000;

    private static boolean okName(String n) { return n != null && n.matches("^[A-Za-z0-9._-]{1,80}$"); }

    @PluginMethod
    public void save(PluginCall call) {
        try {
            String data = call.getString("data", ""), name = call.getString("name", "");
            if (data.isEmpty() || data.length() > MAX || !okName(name)) { call.reject("неверные данные"); return; }
            byte[] bytes = data.getBytes(StandardCharsets.UTF_8);
            // Сначала — копия в папке приложения, целиком и заменой файла: если запись в «Загрузки» ниже
            // оборвётся на середине, целая копия уже есть, и при следующем запуске файл перепишется.
            File f = new File(getContext().getFilesDir(), name), tmp = new File(getContext().getFilesDir(), name + ".tmp");
            try (FileOutputStream o = new FileOutputStream(tmp)) { o.write(bytes); o.getFD().sync(); }
            if (!tmp.renameTo(f)) throw new Exception("не удалось заменить копию");
            String where = "";
            if (Build.VERSION.SDK_INT >= 29) {
                ContentResolver cr = getContext().getContentResolver();
                Uri coll = MediaStore.Downloads.EXTERNAL_CONTENT_URI;
                String rel = "Download/" + FOLDER + "/";
                Uri uri = null;
                try (Cursor c = cr.query(coll, new String[]{ MediaStore.Downloads._ID },
                        MediaStore.Downloads.DISPLAY_NAME + "=? AND " + MediaStore.Downloads.RELATIVE_PATH + "=?",
                        new String[]{ name, rel }, null)) {
                    if (c != null && c.moveToFirst()) uri = ContentUris.withAppendedId(coll, c.getLong(0));
                }
                if (uri == null) {
                    ContentValues v = new ContentValues();
                    v.put(MediaStore.Downloads.DISPLAY_NAME, name);
                    v.put(MediaStore.Downloads.MIME_TYPE, "application/octet-stream");
                    v.put(MediaStore.Downloads.RELATIVE_PATH, rel);
                    uri = cr.insert(coll, v);
                }
                if (uri != null) {
                    try (OutputStream o = cr.openOutputStream(uri, "wt")) { if (o == null) throw new Exception("нет доступа к «Загрузкам»"); o.write(bytes); }
                    if (!same(cr, uri, bytes)) throw new Exception("копия в «Загрузках» записалась не полностью");
                    where = rel + name;
                }
            }
            JSObject r = new JSObject(); r.put("downloads", where); call.resolve(r);
        } catch (Throwable e) { call.reject(WatchStore.brief(e)); }
    }

    /** Файл читается обратно: «записано» — только если байты совпали. */
    private static boolean same(ContentResolver cr, Uri uri, byte[] want) throws Exception {
        try (InputStream in = cr.openInputStream(uri)) {
            if (in == null) return false;
            byte[] buf = new byte[65536]; int n, at = 0;
            while ((n = in.read(buf)) > 0) { if (at + n > want.length) return false; for (int i = 0; i < n; i++) if (buf[i] != want[at + i]) return false; at += n; }
            return at == want.length;
        }
    }

    @PluginMethod
    public void share(PluginCall call) {
        try {
            String data = call.getString("data", ""), name = call.getString("name", ""), title = call.getString("title", "AnchorVaultCoin");
            if (data.isEmpty() || data.length() > MAX || !okName(name)) { call.reject("неверные данные"); return; }
            File dir = new File(getContext().getCacheDir(), "share");
            if (!dir.exists() && !dir.mkdirs()) throw new Exception("нет папки для отправки");
            File f = new File(dir, name);
            try (FileOutputStream o = new FileOutputStream(f)) { o.write(data.getBytes(StandardCharsets.UTF_8)); }
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
            Intent i = new Intent(Intent.ACTION_SEND);
            i.setType("application/octet-stream");
            i.putExtra(Intent.EXTRA_STREAM, uri);
            i.putExtra(Intent.EXTRA_SUBJECT, name);
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent ch = Intent.createChooser(i, title);
            ch.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            getActivity().startActivity(ch);
            call.resolve();
        } catch (Throwable e) { call.reject(WatchStore.brief(e)); }
    }

    @PluginMethod
    public void pick(PluginCall call) {
        try {
            Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            i.addCategory(Intent.CATEGORY_OPENABLE);
            i.setType("*/*");
            startActivityForResult(call, i, "picked");
        } catch (Throwable e) { call.reject(WatchStore.brief(e)); }
    }

    @ActivityCallback
    private void picked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        try {
            Intent d = result.getData();
            if (result.getResultCode() != Activity.RESULT_OK || d == null || d.getData() == null) { call.reject("файл не выбран"); return; }
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            try (InputStream in = getContext().getContentResolver().openInputStream(d.getData())) {
                if (in == null) throw new Exception("файл не открылся");
                byte[] buf = new byte[65536]; int n; long total = 0;
                while ((n = in.read(buf)) > 0) { total += n; if (total > MAX) throw new Exception("файл слишком большой"); bo.write(buf, 0, n); }
            }
            JSObject r = new JSObject(); r.put("data", new String(bo.toByteArray(), StandardCharsets.UTF_8)); call.resolve(r);
        } catch (Throwable e) { call.reject(WatchStore.brief(e)); }
    }
}
