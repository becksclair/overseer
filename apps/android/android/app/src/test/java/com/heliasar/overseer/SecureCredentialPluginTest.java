package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import org.junit.Test;

public class SecureCredentialPluginTest {
    @Test
    public void enforcesOpenAiSdpCharacterCeilingBeforeRequestConstruction() {
        assertTrue(SecureCredentialPlugin.isValidOpenAiSdp("v=0" + "x".repeat(999_997)));
        assertFalse(SecureCredentialPlugin.isValidOpenAiSdp("v=0" + "x".repeat(999_998)));
        assertFalse(SecureCredentialPlugin.isValidOpenAiSdp("not-sdp"));
    }

    @Test
    public void encodesSessionPathAndCursorComponents() {
        assertEquals("session%2Fid%20with%20space", SecureCredentialPlugin.encodePathComponent("session/id with space"));
    }

    @Test
    public void boundsDeclaredOpenAiResponseBeforeReading() {
        assertThrows(
            IOException.class,
            () -> SecureCredentialPlugin.readBoundedResponse(
                new ByteArrayInputStream("ignored".getBytes(StandardCharsets.UTF_8)),
                1_000_001,
                1_000_000
            )
        );
    }

    @Test
    public void acceptsResponseAtTheByteCeiling() throws Exception {
        assertEquals(
            "ok",
            SecureCredentialPlugin.readBoundedResponse(
                new ByteArrayInputStream("ok".getBytes(StandardCharsets.UTF_8)),
                2,
                2
            )
        );
    }

    @Test
    public void boundsChunkedOpenAiResponseAsItIsRead() {
        byte[] oversized = new byte[1_000_001];
        assertThrows(
            IOException.class,
            () -> SecureCredentialPlugin.readBoundedResponse(
                new ByteArrayInputStream(oversized),
                -1,
                1_000_000
            )
        );
    }
}
