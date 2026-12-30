package com.anchorvaultcoin.wallet.watch;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.DataInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Хранилище сейфов BTC/LTC на телефоне: кошелёк BTC/LTC, ключи и паспорта сейфов.
 * Файл в закрытой папке приложения, зашифрован AES-256-GCM ключом из Android Keystore
 * (ключ не покидает аппаратное хранилище и не попадает в резервные копии).
 */
@CapacitorPlugin(name = "VaultBox")
public class VaultBoxPlugin extends Plugin {
    private static final String ALIAS = "av_vault_box_v1";
    private static final String FILE = "vault_box.bin";
    private static final Object LOCK = new Object();

    private SecretKey key() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (ks.containsAlias(ALIAS)) return ((KeyStore.SecretKeyEntry) ks.getEntry(ALIAS, null)).getSecretKey();
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        kg.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256).build());
        return kg.generateKey();
    }

    /** Files.readAllBytes есть только с Android 8: на прежних записанное хранилище после перезапуска не открылось бы. */
    private static byte[] read(File f) throws IOException {
        byte[] all = new byte[(int) f.length()];
        try (DataInputStream in = new DataInputStream(new FileInputStream(f))) { in.readFully(all); }
        return all;
    }

    @PluginMethod
    public void load(PluginCall call) {
        synchronized (LOCK) {
            try {
                File f = new File(getContext().getFilesDir(), FILE);
                JSObject r = new JSObject();
                if (!f.exists()) { r.put("data", ""); call.resolve(r); return; }
                byte[] all = read(f);
                if (all.length < 13 || all[0] != 1) { call.reject("хранилище сейфов повреждено"); return; }
                byte[] iv = java.util.Arrays.copyOfRange(all, 1, 13);
                Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
                c.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, iv));
                byte[] plain = c.doFinal(all, 13, all.length - 13);
                r.put("data", new String(plain, StandardCharsets.UTF_8));
                call.resolve(r);
            } catch (Throwable e) { call.reject("не удалось открыть хранилище сейфов: " + e.getMessage()); }
        }
    }

    @PluginMethod
    public void save(PluginCall call) {
        String data = call.getString("data");
        if (data == null || data.length() > 8_000_000) { call.reject("неверные данные"); return; }
        synchronized (LOCK) {
            try {
                Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
                c.init(Cipher.ENCRYPT_MODE, key());
                byte[] iv = c.getIV();
                byte[] enc = c.doFinal(data.getBytes(StandardCharsets.UTF_8));
                File dir = getContext().getFilesDir();
                File tmp = new File(dir, FILE + ".tmp");
                try (FileOutputStream o = new FileOutputStream(tmp)) {
                    o.write(1); o.write(iv); o.write(enc); o.getFD().sync();
                }
                if (!tmp.renameTo(new File(dir, FILE))) throw new Exception("не удалось заменить файл");
                call.resolve();
            } catch (Throwable e) { call.reject("не удалось сохранить хранилище сейфов: " + e.getMessage()); }
        }
    }
}
