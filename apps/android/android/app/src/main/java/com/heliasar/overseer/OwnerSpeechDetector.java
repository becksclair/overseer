package com.heliasar.overseer;

import java.nio.ByteBuffer;
import java.util.Arrays;

/** A read-only observer of the ADM's 10 ms mono frames. Keeps band levels, never PCM. */
final class OwnerSpeechDetector {
    private static final int FRAME_MS = 10;
    private static final int ONSET_FRAMES = 6;
    private static final int HANGOVER_MS = 500;
    private static final int BANDS = 20;
    // 300 ms covers the output buffer, acoustic path and capture delay without requiring
    // synchronized input/output clocks. The two lowest bins are below 400 Hz.
    private static final int HISTORY = 30;
    private static final int BASS = 2;
    private final Spectrum speaker = new Spectrum();
    private final Spectrum microphone = new Spectrum();
    private final double[][] playout = new double[HISTORY][BANDS];
    private final double[] reference = new double[BANDS];
    private int next;
    private long lastPlayout;
    private double lowGain = 2, highGain = 2;
    private double floor = 40;
    private int onset;
    private long first;
    private long last;
    private boolean speaking;
    private long lastReport = -OwnerSpeech.INTERVAL_MS;

    void playout(byte[] pcm, int rate, long now) {
        if (!frame(pcm.length, rate)) return;
        speaker.measure(null, pcm, pcm.length);
        synchronized (playout) {
            System.arraycopy(speaker.level, 0, playout[next], 0, BANDS);
            next = (next + 1) % HISTORY;
            lastPlayout = now;
        }
    }

    private static boolean frame(int bytes, int rate) {
        return rate >= 8000 && bytes == (rate / 100) * 2;
    }

    // The capture tap is upstream of software AEC. Subtract a conservative envelope of
    // recent playout in each band so a different voice can still start during playout.
    private double unexplained(long now) {
        synchronized (playout) {
            for (int i = 0; i < BANDS; i++) {
                double peak = 0;
                if (now - lastPlayout < HISTORY * FRAME_MS)
                    for (double[] frame : playout) peak = Math.max(peak, frame[i]);
                reference[i] = peak;
            }
        }
        // Small speakers attenuate bass much more than the rest of the voice.
        lowGain = trackGain(lowGain, 0, BASS);
        highGain = trackGain(highGain, BASS, BANDS);
        double mic = 0, residual = 0;
        for (int i = 0; i < BANDS; i++) {
            mic += microphone.level[i];
            double gain = i < BASS ? lowGain : highGain;
            double echo = reference[i] * Math.max(0.005, gain) * (speaking ? 1.9 : 3.4);
            residual += Math.max(0, microphone.level[i] - echo);
        }
        return residual > mic * (speaking ? 0.21 : 0.34) ? residual : 0;
    }

    private double trackGain(double gain, int from, int to) {
        double mic = 0, render = 0;
        for (int i = from; i < to; i++) {
            mic += microphone.level[i];
            render += reference[i];
        }
        // Skip nearly silent playout. Learn leakage slowly during double talk so the
        // owner's own level doesn't immediately raise the echo estimate.
        if (render < 150) return gain;
        double ratio = mic / render;
        return gain + (ratio - gain) * (speaking ? 0.001 : ratio < gain ? 0.015 : 0.02);
    }

    OwnerSpeech capture(ByteBuffer pcm, int bytes, int rate, long now) {
        if (!frame(bytes, rate) || bytes > pcm.limit()) return null;
        microphone.measure(pcm, null, bytes);
        double level = unexplained(now);
        floor += (level - floor) * (level < floor ? 0.1 : 0.002);
        boolean active = level > Math.max(40, floor) * (speaking ? 2 : 4);
        OwnerSpeech event = null;
        if (active) {
            last = now;
            if (!speaking) {
                if (onset == 0) first = now - FRAME_MS;
                if (++onset == ONSET_FRAMES) {
                    speaking = true;
                    event = new OwnerSpeech("start", first, now);
                }
            }
        } else if (speaking) {
            if (now - last >= HANGOVER_MS) {
                speaking = false;
                onset = 0;
                event = new OwnerSpeech("end", last, now);
            }
        } else if (onset > 0) onset--;
        if (event == null && now - lastReport >= OwnerSpeech.INTERVAL_MS)
            event = OwnerSpeech.snapshot(speaking, now);
        if (event != null) lastReport = now;
        return event;
    }

    // Average each frame down to 8 kHz, then use Goertzel filters at 100, 300, ...,
    // 3900 Hz. No buffer position changes, FFT library, audio history or per-frame allocations.
    private static final class Spectrum {
        private final double[] audio = new double[80];
        private final double[] level = new double[BANDS];
        private static final double[] COEFFICIENTS = new double[BANDS];
        static {
            for (int i = 0; i < BANDS; i++)
                COEFFICIENTS[i] = 2 * Math.cos(2 * Math.PI * (i * 2 + 1) / 80);
        }

        void measure(ByteBuffer buffer, byte[] bytes, int length) {
            int from = 0;
            for (int i = 0; i < audio.length; i++) {
                int to = ((i + 1) * length / (2 * audio.length)) * 2;
                double sum = 0;
                for (int j = from; j < to; j += 2)
                    sum += bytes != null ? (bytes[j + 1] << 8) | (bytes[j] & 255)
                        : (buffer.get(j + 1) << 8) | (buffer.get(j) & 255);
                audio[i] = sum * 2 / (to - from);
                from = to;
            }
            for (int i = 0; i < BANDS; i++) {
                double a = 0, b = 0, c = COEFFICIENTS[i];
                for (double x : audio) {
                    double y = x + c * a - b;
                    b = a;
                    a = y;
                }
                level[i] = Math.sqrt(a * a + b * b - c * a * b) / 40;
            }
            Arrays.fill(audio, 0);
        }
    }
}
