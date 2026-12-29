package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;
import java.util.List;
import org.junit.Test;

public final class OwnerSpeechDetectorTest {
    private static byte[] tone(int rate, int hz, int amplitude) {
        ByteBuffer pcm = ByteBuffer.allocate(rate / 50).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < rate / 100; i++)
            pcm.putShort((short) (amplitude * Math.sin(2 * Math.PI * hz * i / rate)));
        return pcm.array();
    }

    @Test public void backdatesBothEdgesAndObservesSilenceWithoutChangingCapture() {
        for (int rate : new int[]{16000, 44100, 48000}) {
            OwnerSpeechDetector detector = new OwnerSpeechDetector();
            List<OwnerSpeech> events = new ArrayList<>();
            byte[] quiet = new byte[rate / 50], voice = tone(rate, 700, 500);
            for (int now = 10; now <= 3000; now += 10) {
                byte[] frame = now > 200 && now <= 1400 ? voice : quiet;
                ByteBuffer input = ByteBuffer.wrap(frame).asReadOnlyBuffer();
                input.position(2);
                OwnerSpeech event = detector.capture(input, frame.length, rate, now);
                assertEquals(2, input.position());
                if (event != null) events.add(event);
            }
            assertEquals(List.of(new OwnerSpeech("quiet", 10, 10), new OwnerSpeech("start", 200, 260),
                    new OwnerSpeech("speaking", 1260, 1260), new OwnerSpeech("end", 1400, 1900),
                    new OwnerSpeech("quiet", 2900, 2900)), events);
            assertNull(detector.capture(ByteBuffer.allocate(2), voice.length, rate, 4000));
        }
    }

    @Test public void rejectsDelayedPlayoutButHearsAnotherVoiceOverIt() {
        OwnerSpeechDetector detector = new OwnerSpeechDetector();
        byte[] render = tone(48000, 700, 4000);
        byte[] echo = tone(48000, 700, 1000);
        byte[] near = tone(48000, 300, 2400);
        ByteBuffer mix = ByteBuffer.wrap(near).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer far = ByteBuffer.wrap(echo).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < near.length; i += 2)
            mix.putShort(i, (short) (mix.getShort(i) + far.getShort(i)));

        List<OwnerSpeech> edges = new ArrayList<>();
        for (int now = 10; now <= 4000; now += 10) {
            detector.playout(render, 48000, now);
            ByteBuffer input = now <= 120 ? ByteBuffer.allocate(960) : now > 2000 && now <= 2600 ? mix : far;
            OwnerSpeech event = detector.capture(input, 960, 48000, now);
            if (event != null && ("start".equals(event.phase()) || "end".equals(event.phase()))) edges.add(event);
        }
        assertEquals(List.of(new OwnerSpeech("start", 2000, 2060), new OwnerSpeech("end", 2600, 3100)), edges);
    }

    @Test public void frameContainsOnlyTheControlFenceAndObservation() {
        var frame = OwnerSpeechCapture.frame("session", 3, new OwnerSpeech("end", 600, 1100));
        assertEquals(6, frame.length());
        assertEquals("client.owner-speech", frame.optString("type"));
        assertEquals("session", frame.optString("sessionId"));
        assertEquals(3, frame.optInt("connectionEpoch"));
        assertEquals("end", frame.optString("phase"));
        assertEquals(600, frame.optLong("atMs"));
        assertEquals(1100, frame.optLong("detectedAtMs"));
    }
}
