package com.heliasar.overseer;

import static org.junit.Assert.*;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;
import java.util.List;
import org.junit.Test;

public final class OwnerSpeechDetectorTest {
    private static ByteBuffer tone(int rate, int amplitude) {
        ByteBuffer pcm = ByteBuffer.allocate(rate / 100 * Float.BYTES).order(ByteOrder.nativeOrder());
        for (int i = 0; i < rate / 100; i++)
            pcm.putFloat((float) (amplitude * Math.sin(2 * Math.PI * 700 * i / rate)));
        pcm.position(2);
        return pcm.asReadOnlyBuffer();
    }

    @Test public void backdatesBothEdgesAndObservesSilenceWithoutChangingCapture() {
        for (int rate : new int[]{16000, 32000, 48000}) {
            OwnerSpeechDetector detector = new OwnerSpeechDetector();
            List<OwnerSpeech> events = new ArrayList<>();
            var quiet = tone(rate, 0);
            var voice = tone(rate, 500);
            for (int now = 10; now <= 3000; now += 10) {
                ByteBuffer input = now > 200 && now <= 1400 ? voice : quiet;
                OwnerSpeech event = detector.capture(input, now, null);
                assertEquals(2, input.position());
                assertEquals(ByteOrder.BIG_ENDIAN, input.order());
                if (event != null) events.add(event);
            }
            assertEquals(List.of(new OwnerSpeech("quiet", 10, 10), new OwnerSpeech("start", 200, 260),
                    new OwnerSpeech("speaking", 1260, 1260), new OwnerSpeech("end", 1400, 1900),
                    new OwnerSpeech("quiet", 2900, 2900)), events);
        }
    }

    @Test public void muteInvalidatesQueuedEventsAndAProcessingFailureOnlyStopsTheObserver() {
        var events = new ArrayList<OwnerSpeech>();
        var callbacks = new ArrayList<Runnable>();
        var capture = new OwnerSpeechCapture(callbacks::add, () -> "platform", events::add);
        capture.initialize(16000, 1);
        capture.enabled(true, null);
        capture.process(1, 160, tone(16000, 500));
        capture.enabled(false, null);
        callbacks.forEach(Runnable::run);
        callbacks.clear();
        capture.enabled(true, null);
        capture.process(1, 160, tone(16000, 0));
        callbacks.forEach(Runnable::run);
        callbacks.clear();
        capture.process(1, 160, ByteBuffer.allocate(1));
        capture.enabled(true, null);
        capture.process(1, 160, tone(16000, 0));
        callbacks.forEach(Runnable::run);
        assertEquals(List.of("stopped", "quiet", "stopped"), events.stream().map(OwnerSpeech::phase).toList());
        assertEquals("platform", OwnerSpeechCapture.frame("session", 1, events.get(1)).optString("echoCancellation"));
    }

    @Test public void focusLossKeepsTheLastRouteAndOnlyNewRoutesOrResumesQueryCancellation() {
        var events = new ArrayList<OwnerSpeech>();
        var modes = List.of("platform", "software", "platform").iterator();
        var capture = new OwnerSpeechCapture(Runnable::run, modes::next, events::add);
        capture.enabled(true, null);
        capture.deliver(new OwnerSpeech("quiet", 10, 10, "earpiece"));
        capture.enabled(true, null);
        capture.deliver(new OwnerSpeech("quiet", 1010, 1010, "earpiece"));
        capture.deliver(new OwnerSpeech("start", 1200, 1260, "loudspeaker"));
        capture.enabled(false, null);
        capture.enabled(true, null);
        capture.deliver(new OwnerSpeech("quiet", 1400, 1400, "loudspeaker"));
        assertEquals(List.of("platform", "platform", "software", "software", "platform"),
            events.stream().map(OwnerSpeech::echoCancellation).toList());
        assertEquals("stopped", events.get(3).phase());
        assertEquals("loudspeaker", events.get(3).route());
    }

    @Test public void aRouteSwitchImmediatelyReportsTheActivePortWithoutDeviceIdentifiers() {
        var detector = new OwnerSpeechDetector();
        var input = tone(48000, 0);
        String ear = CallAudioRouting.speechRoute(android.media.AudioDeviceInfo.TYPE_BUILTIN_EARPIECE);
        String speaker = CallAudioRouting.speechRoute(android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER);
        assertEquals(new OwnerSpeech("quiet", 10, 10, "earpiece"), detector.capture(input, 10, ear));
        assertNull(detector.capture(input, 20, ear));
        var event = detector.capture(input, 30, speaker);
        assertEquals(new OwnerSpeech("quiet", 30, 30, "loudspeaker"), event);
        var frame = OwnerSpeechCapture.frame("session", 3, event);
        assertEquals(7, frame.length());
        assertEquals("loudspeaker", frame.optString("route"));
        assertEquals("wired", CallAudioRouting.speechRoute(android.media.AudioDeviceInfo.TYPE_USB_HEADSET));
        assertEquals("bluetooth", CallAudioRouting.speechRoute(android.media.AudioDeviceInfo.TYPE_BLE_HEADSET));
        assertEquals("unknown", CallAudioRouting.speechRoute(-1));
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
