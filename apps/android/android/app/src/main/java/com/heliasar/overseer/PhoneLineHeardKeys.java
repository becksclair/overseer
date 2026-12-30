package com.heliasar.overseer;

import java.util.function.Consumer;

/**
 * Recognizes key tones in what the other end of a call sends, to prove that keys pressed on another
 * phone arrive here. Diagnostics only: nothing in the call depends on it, and it keeps no audio.
 *
 * Keys can be PINs, so a session creates one only while {@link #LOG_TAG} is set to DEBUG over adb.
 */
final class PhoneLineHeardKeys {
    static final String LOG_TAG = "OverseerHeardKeys";

    static final int STEP_MS = 10;
    /** Long enough to tell 697 Hz from 770 Hz, short enough to fall into the pause between two keys. */
    private static final int WINDOW_STEPS = 3;
    /** About 60 ms of tone. Senders must give 65 ms (ETSI ES 201 235-2). */
    private static final int MIN_STEPS = 4;
    /** A gap this short is damage inside one press. Two presses are at least 50 ms apart. */
    private static final int MAX_GAP_STEPS = 2;

    private static final double[] LOW_HZ = { 697, 770, 852, 941 };
    private static final double[] HIGH_HZ = { 1209, 1336, 1477, 1633 };
    private static final String KEYS = "123A456B789C*0#D";

    /** Quieter than about -50 dBFS is no key. */
    private static final double MIN_MEAN_SQUARE = 1e-5;
    /** Speech spreads over many frequencies, a key has nearly all of its power in two. */
    private static final double MIN_PAIR_SHARE = 0.7;
    private static final double MAX_TWIST_DB = 10;

    /** {@code levelDbfs} is the loudest the key was, {@code twistDb} by how much its high tone led then. */
    record Key(char key, long startMs, long durationMs, double levelDbfs, double twistDb) {}

    private record Reading(char key, double levelDbfs, double twistDb) {}

    private final int sampleRate;
    private final Consumer<Key> onKey;
    private final double[] window;
    private final int stepSamples;
    private int filled;
    private int lowByte = -1;
    private long steps;

    private Reading loudest;
    private long firstStep;
    private long lastStep;
    private int heardSteps;

    PhoneLineHeardKeys(int sampleRate, Consumer<Key> onKey) {
        this.sampleRate = sampleRate;
        this.onKey = onKey;
        stepSamples = sampleRate * STEP_MS / 1000;
        window = new double[stepSamples * WINDOW_STEPS];
    }

    /** Takes the next mono PCM16 LE audio, in pieces of any size. */
    void accept(byte[] pcm16Le, int length) {
        for (int i = 0; i < length; i++) {
            if (lowByte < 0) {
                lowByte = pcm16Le[i] & 0xFF;
                continue;
            }
            window[filled++] = (short) ((pcm16Le[i] << 8) | lowByte) / 32_768.0;
            lowByte = -1;
            if (filled < window.length) continue;
            step(read());
            System.arraycopy(window, stepSamples, window, 0, window.length - stepSamples);
            filled = window.length - stepSamples;
        }
    }

    private void report() {
        if (loudest != null && heardSteps >= MIN_STEPS) {
            onKey.accept(new Key(
                loudest.key(),
                firstStep * STEP_MS,
                (lastStep - firstStep + 1) * STEP_MS,
                loudest.levelDbfs(),
                loudest.twistDb()
            ));
        }
        loudest = null;
    }

    private void step(Reading reading) {
        long now = steps++;
        boolean isSameKey = reading != null && loudest != null && reading.key() == loudest.key();
        if (loudest != null && !isSameKey && (reading != null || now - lastStep > MAX_GAP_STEPS)) report();
        if (reading == null) return;

        if (loudest == null) {
            firstStep = now;
            heardSteps = 0;
        }
        if (loudest == null || reading.levelDbfs() > loudest.levelDbfs()) loudest = reading;
        lastStep = now;
        heardSteps++;
    }

    private Reading read() {
        double sum = 0;
        for (double sample : window) sum += sample * sample;
        double meanSquare = sum / window.length;
        if (meanSquare < MIN_MEAN_SQUARE) return null;

        double[] low = powers(LOW_HZ);
        double[] high = powers(HIGH_HZ);
        int row = strongest(low);
        int column = strongest(high);
        double twistDb = 10 * Math.log10(high[column] / low[row]);
        if (low[row] + high[column] < MIN_PAIR_SHARE * meanSquare) return null;
        if (!(Math.abs(twistDb) <= MAX_TWIST_DB)) return null;
        return new Reading(KEYS.charAt(row * 4 + column), 10 * Math.log10(meanSquare), twistDb);
    }

    /** Mean square of each frequency in the window (Goertzel). */
    private double[] powers(double[] frequencies) {
        double[] powers = new double[frequencies.length];
        for (int i = 0; i < powers.length; i++) {
            double coefficient = 2 * Math.cos(2 * Math.PI * frequencies[i] / sampleRate);
            double previous = 0;
            double beforeThat = 0;
            for (double sample : window) {
                double next = sample + coefficient * previous - beforeThat;
                beforeThat = previous;
                previous = next;
            }
            double magnitudeSquared =
                previous * previous + beforeThat * beforeThat - coefficient * previous * beforeThat;
            powers[i] = 2 * magnitudeSquared / ((double) window.length * window.length);
        }
        return powers;
    }

    private static int strongest(double[] powers) {
        int best = 0;
        for (int i = 1; i < powers.length; i++) if (powers[i] > powers[best]) best = i;
        return best;
    }
}
