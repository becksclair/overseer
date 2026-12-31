package com.heliasar.overseer;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.security.GeneralSecurityException;
import java.security.KeyPairGenerator;
import java.security.interfaces.RSAPublicKey;
import java.util.Base64;
import java.util.HexFormat;
import org.junit.Test;

public class AdbPairingTest {
    private static final HexFormat HEX = HexFormat.of();
    private static final String THEIRS =
        "935b1acf74250b982e9dffb6fef05e31ed383bb80c43b790da02dbf16909ce31";

    private static Spake2 spake() throws Exception {
        byte[] random = new byte[64];
        for (int i = 0; i < random.length; i++) random[i] = (byte) i;
        return new Spake2("adb pair client\0".getBytes(), "adb pair server\0".getBytes(),
            "123456".getBytes(), random);
    }

    /** Android's own adbd paired with the code that gave these values. */
    @Test public void computesWhatAndroidExpects() throws Exception {
        Spake2 spake = spake();
        assertEquals("e76f501aa675e61c7e6ae406c6675313981cade10f931023098660c6d3439a97",
            HEX.formatHex(spake.message));

        byte[] key = AdbPairing.encryptionKey(spake.key(HEX.parseHex(THEIRS)));
        assertEquals("0a1d0d9bf35c0759a75c770bd5f64a4a", HEX.formatHex(key));
    }

    @Test public void refusesAnAnswerThatIsNoPoint() throws Exception {
        Spake2 spake = spake();
        assertThrows(GeneralSecurityException.class, () -> spake.key(new byte[31]));
    }

    @Test public void writesTheKeyAsAdbReadsIt() throws Exception {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("RSA");
        generator.initialize(2048);
        RSAPublicKey key = (RSAPublicKey) generator.generateKeyPair().getPublic();

        String text = new String(AdbIdentity.publicKey(key));
        assertEquals(" Overseer\0", text.substring(text.indexOf(' ')));
        ByteBuffer read = ByteBuffer.wrap(Base64.getDecoder().decode(text.split(" ")[0]))
            .order(ByteOrder.LITTLE_ENDIAN);
        assertEquals(524, read.remaining());
        assertEquals(64, read.getInt());
        // The negative inverse of the lowest word.
        assertEquals(-1, read.getInt() * key.getModulus().intValue());

        byte[] modulus = new byte[256];
        read.get(modulus);
        for (int i = 0; i < 128; i++) {
            byte swapped = modulus[i];
            modulus[i] = modulus[255 - i];
            modulus[255 - i] = swapped;
        }
        assertArrayEquals(key.getModulus().toByteArray(), ByteBuffer.allocate(257).put((byte) 0).put(modulus).array());
        assertEquals(65537, read.getInt(520));
    }
}
