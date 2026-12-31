package com.heliasar.overseer;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.math.BigInteger;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.Principal;
import java.security.PrivateKey;
import java.security.cert.X509Certificate;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.RSAKeyGenParameterSpec;
import java.util.Base64;
import javax.net.ssl.KeyManager;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509ExtendedKeyManager;
import javax.net.ssl.X509TrustManager;

/** The key a watch remembers this phone by. It stays in the Android keystore, so pairing is done once. */
final class AdbIdentity {
    private static final String ALIAS = "watch-adb";
    private static final int KEY_BYTES = 256;
    private final PrivateKey key;
    private final X509Certificate certificate;

    private AdbIdentity(PrivateKey key, X509Certificate certificate) {
        this.key = key;
        this.certificate = certificate;
    }

    static synchronized AdbIdentity load() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (!store.containsAlias(ALIAS)) {
            KeyPairGenerator generator =
                KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_RSA, "AndroidKeyStore");
            generator.initialize(new KeyGenParameterSpec.Builder(ALIAS,
                KeyProperties.PURPOSE_SIGN | KeyProperties.PURPOSE_DECRYPT)
                .setAlgorithmParameterSpec(
                    new RSAKeyGenParameterSpec(KEY_BYTES * 8, RSAKeyGenParameterSpec.F4))
                .setDigests(KeyProperties.DIGEST_NONE, KeyProperties.DIGEST_SHA256,
                    KeyProperties.DIGEST_SHA384, KeyProperties.DIGEST_SHA512)
                .setSignaturePaddings(KeyProperties.SIGNATURE_PADDING_RSA_PSS,
                    KeyProperties.SIGNATURE_PADDING_RSA_PKCS1)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build());
            generator.generateKeyPair();
        }
        return new AdbIdentity((PrivateKey) store.getKey(ALIAS, null),
            (X509Certificate) store.getCertificate(ALIAS));
    }

    SSLContext tls() throws Exception {
        SSLContext context = SSLContext.getInstance("TLSv1.3");
        context.init(new KeyManager[] {new X509ExtendedKeyManager() {
            @Override public String chooseClientAlias(String[] types, Principal[] issuers, Socket socket) {
                return ALIAS;
            }
            @Override public X509Certificate[] getCertificateChain(String alias) {
                return new X509Certificate[] {certificate};
            }
            @Override public PrivateKey getPrivateKey(String alias) { return key; }
            @Override public String[] getClientAliases(String type, Principal[] issuers) {
                return new String[] {ALIAS};
            }
            @Override public String[] getServerAliases(String type, Principal[] issuers) { return null; }
            @Override public String chooseServerAlias(String type, Principal[] issuers, Socket socket) {
                return null;
            }
        }}, new TrustManager[] {new X509TrustManager() {
            // adbd has a certificate of its own making. The code proves the watch when pairing.
            @Override public void checkClientTrusted(X509Certificate[] chain, String type) {}
            @Override public void checkServerTrusted(X509Certificate[] chain, String type) {}
            @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
        }}, null);
        return context;
    }

    /** What `adb` keeps in adbkey.pub: the key with two values precomputed, and a name. */
    byte[] publicKey() {
        return publicKey((RSAPublicKey) certificate.getPublicKey());
    }

    static byte[] publicKey(RSAPublicKey key) {
        BigInteger word = BigInteger.ONE.shiftLeft(32);
        BigInteger modulus = key.getModulus();
        ByteBuffer out = ByteBuffer.allocate(12 + 2 * KEY_BYTES).order(ByteOrder.LITTLE_ENDIAN);
        out.putInt(KEY_BYTES / 4);
        out.putInt(word.subtract(modulus.mod(word).modInverse(word)).intValue());
        putNumber(out, modulus);
        putNumber(out, BigInteger.ONE.shiftLeft(2 * KEY_BYTES * 8).mod(modulus));
        out.putInt(key.getPublicExponent().intValue());
        return (Base64.getEncoder().encodeToString(out.array()) + " Overseer\0")
            .getBytes(StandardCharsets.UTF_8);
    }

    private static void putNumber(ByteBuffer out, BigInteger number) {
        byte[] big = number.toByteArray();
        for (int i = 0; i < KEY_BYTES; i++) out.put(i < big.length ? big[big.length - 1 - i] : 0);
    }
}
