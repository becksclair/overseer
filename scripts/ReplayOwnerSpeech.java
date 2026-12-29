package com.heliasar.overseer;

import java.io.BufferedInputStream;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;

/** Replays synchronous 48 kHz mono PCM16LE tracks without opening a device. See docs/testing/owner-speech.md. */
public final class ReplayOwnerSpeech {
    public static void main(String[] args) throws Exception {
        if (args.length < 1 || args.length > 2)
            throw new IllegalArgumentException("Expected microphone.pcm [playout.pcm]");
        try (var mic = new BufferedInputStream(Files.newInputStream(Path.of(args[0])));
             var render = args.length == 2 ? new BufferedInputStream(Files.newInputStream(Path.of(args[1])))
                 : InputStream.nullInputStream()) {
            var detector = new OwnerSpeechDetector();
            byte[] capture = new byte[960], speaker = new byte[960];
            var input = ByteBuffer.wrap(capture);
            System.out.println("phase,atMs,detectedAtMs");
            for (long now = 10; ; now += 10) {
                int read = mic.readNBytes(capture, 0, capture.length);
                if (read == 0) break;
                Arrays.fill(capture, read, capture.length, (byte) 0);
                int played = render.readNBytes(speaker, 0, speaker.length);
                Arrays.fill(speaker, played, speaker.length, (byte) 0);
                detector.playout(speaker, 48000, now);
                var event = detector.capture(input, capture.length, 48000, now);
                if (event != null) System.out.println(event.phase() + "," + event.atMs() + "," + event.detectedAtMs());
            }
        }
    }
}
