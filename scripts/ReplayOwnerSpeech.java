package com.heliasar.overseer;

import java.io.BufferedInputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;

/** Replays 48 kHz mono PCM16LE after echo cancellation. See docs/testing/owner-speech.md. */
public final class ReplayOwnerSpeech {
    public static void main(String[] args) throws Exception {
        if (args.length != 1) throw new IllegalArgumentException("Expected processed-microphone.pcm");
        try (var mic = new BufferedInputStream(Files.newInputStream(Path.of(args[0])))) {
            var detector = new OwnerSpeechDetector();
            byte[] capture = new byte[960];
            var input = ByteBuffer.wrap(capture).order(ByteOrder.LITTLE_ENDIAN);
            var processed = ByteBuffer.allocateDirect(480 * Float.BYTES).order(ByteOrder.nativeOrder());
            System.out.println("phase,atMs,detectedAtMs");
            for (long now = 10; ; now += 10) {
                int read = mic.readNBytes(capture, 0, capture.length);
                if (read == 0) break;
                Arrays.fill(capture, read, capture.length, (byte) 0);
                for (int i = 0; i < 480; i++) processed.putFloat(4 * i, input.getShort(2 * i));
                var event = detector.capture(processed, now, null);
                if (event != null) System.out.println(event.phase() + "," + event.atMs() + "," + event.detectedAtMs());
            }
        }
    }
}
