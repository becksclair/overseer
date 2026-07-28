package com.heliasar.overseer;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;

@CapacitorPlugin(name = "SecureCredential")
public class SecureCredentialPlugin extends Plugin {
    private static final String DEBUG_BASE = "http://127.0.0.1:8787";
    private static final String ALIAS = "overseer-enrollment-credential";
    private static final String VALUE = "encrypted-credential";
    private static final String STORE = "overseer-secure-credentials";

    private static final class SettingsHttpException extends Exception {
        private final int status;
        private final JSObject response;

        private SettingsHttpException(int status, JSObject response) {
            super("Settings request failed with HTTP " + status);
            this.status = status;
            this.response = response;
        }
    }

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
        if (existing != null) {
            return existing;
        }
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

    private String credential() throws Exception {
        String encoded = preferences().getString(VALUE, null);
        if (encoded == null) {
            throw new IllegalStateException("Enrollment credential is absent");
        }
        ByteBuffer packed = ByteBuffer.wrap(Base64.decode(encoded, Base64.NO_WRAP));
        if (packed.remaining() < Integer.BYTES) {
            throw new IllegalArgumentException("Invalid encrypted credential");
        }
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
        if (existing == null) {
            throw new IllegalStateException("Credential key is absent");
        }
        cipher.init(Cipher.DECRYPT_MODE, existing, new GCMParameterSpec(128, iv));
        return new String(cipher.doFinal(ciphertext), StandardCharsets.UTF_8);
    }

    private JSONObject request(String path, String method, String body) throws Exception {
        if ((getContext().getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) == 0) {
            throw new IllegalStateException("Settings unavailable in release builds");
        }
        HttpURLConnection connection = (HttpURLConnection) new URL(DEBUG_BASE + path).openConnection();
        try {
            connection.setRequestMethod(method);
            connection.setConnectTimeout(2500);
            connection.setReadTimeout(5000);
            connection.setRequestProperty("Authorization", "Bearer " + credential());
            if (body != null) {
                connection.setRequestProperty("Content-Type", "application/json");
                connection.setDoOutput(true);
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(body.getBytes(StandardCharsets.UTF_8));
                }
            }
            int status = connection.getResponseCode();
            InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            StringBuilder text = new StringBuilder();
            if (stream != null) {
                try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(stream, StandardCharsets.UTF_8)
                )) {
                    String line;
                    while ((line = reader.readLine()) != null) {
                        text.append(line);
                    }
                }
            }
            JSONObject response = text.length() == 0 ? new JSONObject() : new JSONObject(text.toString());
            if (status >= 400) {
                throw new SettingsHttpException(status, JSObject.fromJSONObject(response));
            }
            return response;
        } finally {
            connection.disconnect();
        }
    }

    private void rejectSettings(PluginCall call, String message, Exception error) {
        if (error instanceof SettingsHttpException httpError) {
            call.reject(message, "HTTP_" + httpError.status, error, httpError.response);
            return;
        }
        call.reject(message, error);
    }

    @PluginMethod
    public void getSettingsCapabilities(PluginCall call) {
        try {
            call.resolve(JSObject.fromJSONObject(request("/v1/settings/capabilities", "GET", null)));
        } catch (Exception error) {
            rejectSettings(call, "Settings unavailable", error);
        }
    }

    @PluginMethod
    public void getDefaultSettings(PluginCall call) {
        try {
            call.resolve(JSObject.fromJSONObject(request("/v1/settings/defaults", "GET", null)));
        } catch (Exception error) {
            rejectSettings(call, "Settings unavailable", error);
        }
    }

    @PluginMethod
    public void patchDefaultSettings(PluginCall call) {
        Integer expectedRevision = call.getInt("expectedRevision");
        JSObject settings = call.getObject("settings");
        if (expectedRevision == null || expectedRevision < 1 || settings == null) {
            call.reject("expectedRevision and settings are required", "INVALID_ARGUMENT");
            return;
        }
        try {
            JSONObject body = new JSONObject();
            body.put("expectedRevision", expectedRevision);
            body.put("settings", new JSONObject(settings.toString()));
            call.resolve(
                JSObject.fromJSONObject(request("/v1/settings/defaults", "PATCH", body.toString()))
            );
        } catch (Exception error) {
            rejectSettings(call, "Settings update failed", error);
        }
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
            if (packed.remaining() < Integer.BYTES) {
                throw new IllegalArgumentException("Invalid encrypted credential");
            }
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
            if (existing == null) {
                throw new IllegalStateException("Credential key is absent");
            }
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
            if (store.containsAlias(ALIAS)) {
                store.deleteEntry(ALIAS);
            }
            JSObject result = new JSObject();
            result.put("revoked", !preferences().contains(VALUE) && !store.containsAlias(ALIAS));
            call.resolve(result);
        } catch (Exception error) {
            call.reject("Keystore revocation failed", error);
        }
    }
}
