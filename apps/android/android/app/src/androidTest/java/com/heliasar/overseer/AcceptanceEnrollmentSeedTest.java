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
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class AcceptanceEnrollmentSeedTest {
    private static final String ALIAS = "overseer-enrollment-credential";
    private static final String STORE = "overseer-secure-credentials";
    private static final String VALUE = "encrypted-device-config";

    @Test
    public void seedsOnlyAnExplicitLifecycleAcceptanceRun() throws Exception {
        Bundle arguments = InstrumentationRegistry.getArguments();
        assumeTrue("1".equals(arguments.getString("overseerLifecycleAcceptance")));
        String origin = required(arguments, "origin");
        String deviceId = required(arguments, "deviceId");
        String displayName = required(arguments, "displayName");
        String credential = required(arguments, "credential");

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
