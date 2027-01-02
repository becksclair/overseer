package com.heliasar.overseer;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.nio.ByteBuffer;
import org.json.JSONObject;
import org.junit.Test;

public class PhotoRequestTest {
    private static PhotoRequest read(String action) throws Exception {
        return PhotoRequest.parse(new JSONObject(action));
    }

    @Test public void takesWhatTheComputerAsksFor() throws Exception {
        PhotoRequest asked = read("""
            {"kind":"take_photo","upload":"u","camera":"front","zoom":0.6,"shots":4,"countdownSeconds":0,
             "people":2,"settleSeconds":3,"waitSeconds":60}""");
        assertEquals("u", asked.upload());
        assertEquals("user", asked.facing());
        assertEquals(0.6, asked.zoom(), 0);
        assertEquals(4, asked.shots());
        assertEquals(0, asked.countdownSeconds());
        assertEquals(Integer.valueOf(2), asked.people());
        assertEquals(60, asked.waitSeconds());
    }

    @Test public void leavesTheLensAndTheCountdownToOneThatSaysNothing() throws Exception {
        PhotoRequest asked = read("{\"kind\":\"take_photo\",\"upload\":\"u\"}");
        assertNull(asked.facing());
        assertNull(asked.zoom());
        assertNull(asked.people());
        assertEquals(5, asked.shots());
        assertEquals(3, asked.countdownSeconds());
        assertTrue(read("{\"kind\":\"use_camera\",\"upload\":\"u\",\"camera\":\"off\"}").off());
        assertNull(read("{\"kind\":\"stop_photo\"}").upload());
    }

    @Test public void finishesOnlyAPartThatIsInThePicture() throws Exception {
        String file = "{\"kind\":\"finish_photo\",\"upload\":\"u\",\"file\":\"phone-file:device/12/abcdefghijkl\",\"crop\":";
        PhotoRequest asked = read(file + "{\"left\":0.1,\"top\":0.2,\"width\":0.9,\"height\":0.5},\"straighten\":-3}");
        assertEquals(12, asked.file().id());
        assertEquals(0.7, asked.crop().yMax(), 1e-9);
        assertEquals(-3, asked.straighten(), 0);
        assertThrows(IllegalArgumentException.class,
            () -> read(file + "{\"left\":0.5,\"top\":0,\"width\":0.6,\"height\":1}}"));
        assertThrows(IllegalArgumentException.class,
            () -> read(file + "{\"left\":0.5,\"top\":0,\"width\":0,\"height\":1}}"));
    }

    @Test public void aPictureEndsWhereItsBytesDo() {
        byte[] padded = {(byte) 0xff, (byte) 0xd8, 7, 0, (byte) 0xff, (byte) 0xd9, 0, 0, 0};
        assertArrayEquals(new byte[] {(byte) 0xff, (byte) 0xd8, 7, 0, (byte) 0xff, (byte) 0xd9},
            LiveCameraSession.withoutPadding(ByteBuffer.wrap(padded)));
        byte[] exact = {(byte) 0xff, (byte) 0xd8, (byte) 0xff, (byte) 0xd9};
        assertArrayEquals(exact, LiveCameraSession.withoutPadding(ByteBuffer.wrap(exact)));
    }
}
