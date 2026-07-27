package com.heliasar.overseer;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

@CapacitorPlugin(name = "SecureCredential")
public class SecureCredentialPlugin extends Plugin {
    private static final String ALIAS = "overseer-enrollment-credential";
    private static final String VALUE = "encrypted-credential";
    private static final String STORE = "overseer-secure-credentials";

    private SharedPreferences preferences() {
        return getContext().getSharedPreferences(STORE, Context.MODE_PRIVATE);
    }

    private SecretKey existingKey() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(ALIAS)) {
            return ((KeyStore.SecretKeyEntry) store.getEntry(ALIAS, null)).getSecretKey();
        }
        return null;
    }

    private SecretKey key() throws Exception {
        SecretKey existing = existingKey();
        if (existing != null) return existing;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(
            ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
         .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
         .setKeySize(256)
         .build());
        return generator.generateKey();
    }

    @PluginMethod
    public void storeCredential(PluginCall call) {
        String credential = call.getString("credential");
        if (credential == null || credential.isEmpty()) {
            call.reject("Credential is required");
            return;
        }
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key());
            byte[] ciphertext = cipher.doFinal(credential.getBytes(StandardCharsets.UTF_8));
            ByteBuffer packed = ByteBuffer.allocate(4 + cipher.getIV().length + ciphertext.length);
            packed.putInt(cipher.getIV().length).put(cipher.getIV()).put(ciphertext);
            boolean stored = preferences().edit()
                .putString(VALUE, Base64.encodeToString(packed.array(), Base64.NO_WRAP))
                .commit();
            JSObject result = new JSObject();
            result.put("stored", stored);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("Keystore write failed", error);
        }
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject result = new JSObject();
        String encoded = preferences().getString(VALUE, null);
        result.put("present", encoded != null);
        if (encoded == null) {
            result.put("decryptable", false);
            call.resolve(result);
            return;
        }
        try {
            ByteBuffer packed = ByteBuffer.wrap(Base64.decode(encoded, Base64.NO_WRAP));
            int ivLength = packed.getInt();
            if (ivLength < 12 || ivLength > 16 || packed.remaining() <= ivLength) {
                throw new IllegalArgumentException("Invalid encrypted credential");
            }
            byte[] iv = new byte[ivLength];
            packed.get(iv);
            byte[] ciphertext = new byte[packed.remaining()];
            packed.get(ciphertext);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            SecretKey existing = existingKey();
            if (existing == null) throw new IllegalStateException("Credential key is absent");
            cipher.init(Cipher.DECRYPT_MODE, existing, new GCMParameterSpec(128, iv));
            result.put("decryptable", cipher.doFinal(ciphertext).length > 0);
            call.resolve(result);
        } catch (Exception error) {
            result.put("decryptable", false);
            call.resolve(result);
        }
    }

    @PluginMethod
    public void revoke(PluginCall call) {
        try {
            boolean removed = preferences().edit().remove(VALUE).commit();
            if (!removed && preferences().contains(VALUE)) {
                JSObject result = new JSObject();
                result.put("revoked", false);
                call.resolve(result);
                return;
            }
            KeyStore store = KeyStore.getInstance("AndroidKeyStore");
            store.load(null);
            if (store.containsAlias(ALIAS)) store.deleteEntry(ALIAS);
            JSObject result = new JSObject();
            result.put("revoked", !preferences().contains(VALUE) && !store.containsAlias(ALIAS));
            call.resolve(result);
        } catch (Exception error) {
            call.reject("Keystore revocation failed", error);
        }
    }
}
