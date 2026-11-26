package com.heliasar.overseer;

import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

import android.content.Context;
import android.os.Bundle;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.UUID;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class AcceptanceEnrollmentSeedTest {
    private static final String ALIAS = "overseer-enrollment-credential";
    private static final String STORE = "overseer-secure-credentials";
    private static final String VALUE = "encrypted-device-config";
    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");

    @Test
    public void seedsOnlyAnExplicitLifecycleAcceptanceRun() throws Exception {
        Bundle arguments = InstrumentationRegistry.getArguments();
        assumeTrue("1".equals(arguments.getString("overseerLifecycleAcceptance")));
        String origin = required(arguments, "origin");
        String deviceId = required(arguments, "deviceId");
        String displayName = required(arguments, "displayName");
        String credential = required(arguments, "credential");

        store(origin, deviceId, displayName, credential);
    }

    @Test
    public void exchangesOneTimeArtifactWithoutExposingCredentialToTheRunner() throws Exception {
        Bundle arguments = InstrumentationRegistry.getArguments();
        assumeTrue("1".equals(arguments.getString("overseerTokenAcceptance")));
        String payloadEndpoint = required(arguments, "payloadEndpoint");
        if (!payloadEndpoint.matches("http://127\\.0\\.0\\.1:[1-9][0-9]{0,4}/enrollment"))
            throw new IllegalArgumentException("payloadEndpoint must be loopback");
        HttpURLConnection payloadRequest = (HttpURLConnection) new URL(payloadEndpoint).openConnection();
        payloadRequest.setConnectTimeout(5_000);
        payloadRequest.setReadTimeout(5_000);
        payloadRequest.setRequestMethod("GET");
        if (payloadRequest.getResponseCode() != 200)
            throw new IllegalStateException("One-time enrollment artifact is unavailable");
        String payload;
        try (BufferedReader reader = new BufferedReader(
            new InputStreamReader(payloadRequest.getInputStream(), StandardCharsets.UTF_8)
        )) {
            payload = reader.readLine();
            if (payload == null || reader.readLine() != null)
                throw new IllegalArgumentException("Invalid one-time enrollment artifact");
        } finally {
            payloadRequest.disconnect();
        }
        EnrollmentPayload.Value enrollment = EnrollmentPayload.parse(
            payload,
            System.currentTimeMillis()
        );
        String origin = enrollment.origin();
        // adb reverse connects this debug APK to a disposable daemon on the host loopback.
        if ("1".equals(arguments.getString("emulatorLoopback"))) {
            URL url = new URL(origin);
            if (!"127.0.0.1".equals(url.getHost()) || url.getPort() < 1)
                throw new IllegalArgumentException("Emulator test origin must be loopback");
            origin = "http://127.0.0.1:" + url.getPort() + "/";
        }
        String deviceId = UUID.randomUUID().toString();
        byte[] secret = new byte[32];
        new SecureRandom().nextBytes(secret);
        String credential = Base64.encodeToString(
            secret,
            Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING
        );
        JSONObject body = new JSONObject();
        body.put("ticket", enrollment.ticket());
        body.put("deviceId", deviceId);
        body.put("displayName", enrollment.displayName());
        body.put("credential", credential);
        Request request = new Request.Builder()
            .url(new URL(new URL(origin), "/v1/android/enroll"))
            .post(RequestBody.create(body.toString(), JSON))
            .build();
        OkHttpClient client = new OkHttpClient.Builder().retryOnConnectionFailure(false).build();
        try {
            try (Response response = client.newCall(request).execute()) {
                if (!response.isSuccessful())
                    throw new IllegalStateException("Enrollment exchange failed");
            }
        } finally {
            client.dispatcher().executorService().shutdownNow();
            client.connectionPool().evictAll();
        }
        store(origin, deviceId, enrollment.displayName(), credential);
    }

    private static void store(
        String origin,
        String deviceId,
        String displayName,
        String credential
    ) throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(ALIAS)) store.deleteEntry(ALIAS);
        KeyGenerator generator = KeyGenerator.getInstance(
            KeyProperties.KEY_ALGORITHM_AES,
            "AndroidKeyStore"
        );
        generator.init(new KeyGenParameterSpec.Builder(
            ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
         .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
         .setKeySize(256)
         .build());
        SecretKey key = generator.generateKey();

        JSONObject value = new JSONObject();
        value.put("origin", origin);
        value.put("deviceId", deviceId);
        value.put("displayName", displayName);
        value.put("credential", credential);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key);
        byte[] ciphertext = cipher.doFinal(value.toString().getBytes(StandardCharsets.UTF_8));
        String encoded = Base64.encodeToString(
            CredentialEnvelope.pack(cipher.getIV(), ciphertext),
            Base64.NO_WRAP
        );
        assertTrue(
            context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
                .edit()
                .putString(VALUE, encoded)
                .commit()
        );
    }

    private static String required(Bundle arguments, String key) {
        String value = arguments.getString(key);
        if (value == null || value.isBlank()) throw new IllegalArgumentException(key + " is required");
        return value;
    }
}
