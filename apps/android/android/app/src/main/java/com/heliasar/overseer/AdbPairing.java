package com.heliasar.overseer;

import android.net.ssl.SSLSockets;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import javax.net.ssl.SSLSocket;

/** Pairs with a device whose wireless debugging shows a code. The format is that of `adb pair`. */
final class AdbPairing {
    private static final int TIMEOUT = 15_000;
    private static final byte VERSION = 1;
    private static final byte SPAKE2_MESSAGE = 0;
    private static final byte PEER_INFO = 1;
    private static final int PEER_INFO_SIZE = 8192;

    /** The device answered and did not accept the digits. */
    static final class WrongCode extends IOException {
        WrongCode(Exception cause) { super("The code does not match", cause); }
    }

    private AdbPairing() {}

    static void pair(InetSocketAddress address, String code, AdbIdentity identity) throws Exception {
        try (Socket tcp = new Socket()) {
            tcp.connect(address, 5_000);
            tcp.setTcpNoDelay(true);
            try (SSLSocket tls = (SSLSocket) identity.tls().getSocketFactory()
                    .createSocket(tcp, address.getHostString(), address.getPort(), true)) {
                tls.setSoTimeout(TIMEOUT);
                tls.startHandshake();
                exchange(tls, code, identity.publicKey());
            }
        }
    }

    private static void exchange(SSLSocket tls, String code, byte[] publicKey) throws Exception {
        DataInputStream in = new DataInputStream(tls.getInputStream());
        DataOutputStream out = new DataOutputStream(tls.getOutputStream());
        // The digits count only on this very connection.
        byte[] binding = SSLSockets.exportKeyingMaterial(tls, "adb-label\0", null, 64);
        byte[] random = new byte[64];
        new SecureRandom().nextBytes(random);
        Spake2 spake = new Spake2(name("client"), name("server"),
            concat(code.getBytes(StandardCharsets.UTF_8), binding), random);

        send(out, SPAKE2_MESSAGE, spake.message);
        byte[] key = encryptionKey(spake.key(receive(in, SPAKE2_MESSAGE)));
        byte[] info = Arrays.copyOf(concat(new byte[] {0}, publicKey), PEER_INFO_SIZE);
        send(out, PEER_INFO, seal(Cipher.ENCRYPT_MODE, key, info));
        try {
            seal(Cipher.DECRYPT_MODE, key, receive(in, PEER_INFO));
        } catch (GeneralSecurityException | IOException refused) {
            // It hangs up on wrong digits, as it cannot read what they encrypted.
            throw new WrongCode(refused);
        }
    }

    private static byte[] name(String side) {
        return ("adb pair " + side + "\0").getBytes(StandardCharsets.UTF_8);
    }

    private static byte[] concat(byte[] first, byte[] second) {
        return ByteBuffer.allocate(first.length + second.length).put(first).put(second).array();
    }

    /** HKDF with SHA-256 and no salt. One block is enough. */
    static byte[] encryptionKey(byte[] material) throws GeneralSecurityException {
        byte[] info = "adb pairing_auth aes-128-gcm key".getBytes(StandardCharsets.UTF_8);
        return Arrays.copyOf(hmac(hmac(new byte[32], material), concat(info, new byte[] {1})), 16);
    }

    private static byte[] hmac(byte[] key, byte[] data) throws GeneralSecurityException {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(key, "HmacSHA256"));
        return mac.doFinal(data);
    }

    /** Each side counts its own messages for the nonce and sends only one. */
    private static byte[] seal(int mode, byte[] key, byte[] data) throws GeneralSecurityException {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(mode, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128,
            ByteBuffer.allocate(12).order(ByteOrder.LITTLE_ENDIAN).putLong(0).array()));
        return cipher.doFinal(data);
    }

    private static void send(DataOutputStream out, byte type, byte[] data) throws IOException {
        out.write(ByteBuffer.allocate(6 + data.length)
            .put(VERSION).put(type).putInt(data.length).put(data).array());
        out.flush();
    }

    private static byte[] receive(DataInputStream in, byte type) throws IOException {
        if (in.readByte() != VERSION || in.readByte() != type) throw new IOException("Unexpected pairing message");
        int size = in.readInt();
        if (size <= 0 || size > 2 * PEER_INFO_SIZE) throw new IOException("Unexpected pairing message size");
        byte[] data = new byte[size];
        in.readFully(data);
        return data;
    }
}
