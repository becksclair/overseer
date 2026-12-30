package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Random;
import org.junit.Test;

public class PhoneLineHeardKeysTest {
    private static final int RATE = PhoneLineInBandDtmfSynthesizer.DEFAULT_SAMPLE_RATE;
    private static final String ALL = "1234567890*#";

    private final List<PhoneLineHeardKeys.Key> heard = new ArrayList<>();
    private final PhoneLineHeardKeys keys = new PhoneLineHeardKeys(RATE, heard::add);

    private static byte[] tones(String digits, int toneMs, int pauseMs) {
        var out = new ByteArrayOutputStream();
        PhoneLineInBandDtmfSynthesizer.synthesizeSequenceFrames(digits, RATE, toneMs, pauseMs)
            .forEach(out::writeBytes);
        return out.toByteArray();
    }

    /** Pieces of an odd size, as a pipe may give them. */
    private String hear(byte[] pcm) {
        for (int at = 0; at < pcm.length; at += 961) {
            byte[] piece = Arrays.copyOfRange(pcm, at, Math.min(pcm.length, at + 961));
            keys.accept(piece, piece.length);
        }
        var text = new StringBuilder();
        heard.forEach(key -> text.append(key.key()));
        return text.toString();
    }

    /** Scales what is there and lays noise over it. */
    private static byte[] degrade(byte[] pcm, double gain, double noise) {
        var random = new Random(7);
        for (int i = 0; i < pcm.length; i += 2) {
            int sample = (short) ((pcm[i + 1] << 8) | (pcm[i] & 0xFF));
            int changed = (int) (sample * gain + random.nextGaussian() * noise);
            pcm[i] = (byte) changed;
            pcm[i + 1] = (byte) (changed >> 8);
        }
        return pcm;
    }

    @Test
    public void hearsEveryKeyOnceWithItsTimeAndLength() {
        assertEquals(ALL, hear(tones(ALL, 100, 100)));
        assertEquals(PhoneLineInBandDtmfSynthesizer.LEAD_SILENCE_MS, heard.get(0).startMs(), 20);
        for (var key : heard) assertEquals(100, key.durationMs(), 30);
    }

    @Test
    public void hearsTheSameKeyTwiceAndTheShortestPauseBetweenKeys() {
        assertEquals("1155##", hear(tones("1155##", 100, 50)));
    }

    @Test
    public void hearsKeysThatAreQuietAndNoisy() {
        assertEquals(ALL, hear(degrade(tones(ALL, 100, 100), 0.05, 100)));
    }

    @Test
    public void takesNeitherNoiseNorOneToneForAKey() {
        assertEquals("", hear(degrade(new byte[RATE * 4], 1, 3_000)));

        byte[] oneTone = new byte[RATE * 2];
        for (int i = 0; i < RATE; i++) {
            int sample = (int) (10_000 * Math.sin(2 * Math.PI * 770 * i / RATE));
            oneTone[2 * i] = (byte) sample;
            oneTone[2 * i + 1] = (byte) (sample >> 8);
        }
        assertEquals("", hear(oneTone));
        assertTrue(heard.isEmpty());
    }
}
