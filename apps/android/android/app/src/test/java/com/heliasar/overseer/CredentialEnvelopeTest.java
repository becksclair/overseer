package com.heliasar.overseer;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertThrows;

import java.nio.ByteBuffer;
import org.junit.Test;

public class CredentialEnvelopeTest {
    @Test
    public void roundTripsMinimumLengthIv() {
        assertRoundTrip(new byte[12], new byte[] { 1, 2, 3 });
    }

    @Test
    public void roundTripsMaximumLengthIv() {
        assertRoundTrip(new byte[16], new byte[] { 4 });
    }

    @Test
    public void rejectsMissingLengthPrefix() {
        assertInvalid(new byte[Integer.BYTES - 1]);
    }

    @Test
    public void rejectsIvOutsideAllowedRange() {
        assertInvalid(envelope(11, 1));
        assertInvalid(envelope(17, 1));
    }

    @Test
    public void rejectsTruncatedIv() {
        assertInvalid(ByteBuffer.allocate(Integer.BYTES + 11).putInt(12).array());
    }

    @Test
    public void rejectsEmptyCiphertext() {
        assertInvalid(envelope(12, 0));
    }

    private static void assertRoundTrip(byte[] iv, byte[] ciphertext) {
        CredentialEnvelope.Payload payload = CredentialEnvelope.unpack(
            CredentialEnvelope.pack(iv, ciphertext)
        );
        assertArrayEquals(iv, payload.iv());
        assertArrayEquals(ciphertext, payload.ciphertext());
    }

    private static void assertInvalid(byte[] encoded) {
        assertThrows(IllegalArgumentException.class, () -> CredentialEnvelope.unpack(encoded));
    }

    private static byte[] envelope(int ivLength, int ciphertextLength) {
        return ByteBuffer.allocate(Integer.BYTES + Math.max(ivLength, 0) + ciphertextLength)
            .putInt(ivLength)
            .array();
    }
}
