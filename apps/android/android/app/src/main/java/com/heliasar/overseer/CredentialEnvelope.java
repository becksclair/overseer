package com.heliasar.overseer;

import java.nio.ByteBuffer;

final class CredentialEnvelope {
    private static final int MIN_IV_BYTES = 12;
    private static final int MAX_IV_BYTES = 16;

    record Payload(byte[] iv, byte[] ciphertext) {}

    private CredentialEnvelope() {}

    static byte[] pack(byte[] iv, byte[] ciphertext) {
        validate(iv.length, ciphertext.length);
        return ByteBuffer.allocate(Integer.BYTES + iv.length + ciphertext.length)
            .putInt(iv.length)
            .put(iv)
            .put(ciphertext)
            .array();
    }

    static Payload unpack(byte[] encoded) {
        ByteBuffer packed = ByteBuffer.wrap(encoded);
        if (packed.remaining() < Integer.BYTES) {
            throw invalid();
        }
        int ivLength = packed.getInt();
        validate(ivLength, packed.remaining() - ivLength);
        byte[] iv = new byte[ivLength];
        packed.get(iv);
        byte[] ciphertext = new byte[packed.remaining()];
        packed.get(ciphertext);
        return new Payload(iv, ciphertext);
    }

    private static void validate(int ivLength, int ciphertextLength) {
        if (ivLength < MIN_IV_BYTES || ivLength > MAX_IV_BYTES || ciphertextLength <= 0) {
            throw invalid();
        }
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("Invalid encrypted credential");
    }
}
