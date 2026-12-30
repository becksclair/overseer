package com.heliasar.overseer;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;

/**
 * Pure-Java ITU-T Q.23 in-band dual-tone DTMF synthesizer for 48 kHz mono PCM16 TX uplink injection.
 *
 * Used when Telecom gives no access to the call, so no {@code InCallService} can press its keys.
 *
 * Audio characteristics:
 * - Exact ITU-T Q.23 low/high frequency pairs for {@code 0-9}, {@code *}, {@code #} (plus {@code A-D}).
 * - Both tones equally loud, at about -7 dBm0 each. Speech codecs raise the high tone, and ITU-T Q.24
 *   receivers accept it at most 4 dB above the low one, so a boost here would leave that range.
 * - 100 ms per key. Receivers need 40 ms, senders must give 65 ms (ETSI ES 201 235-2). A longer tone
 *   gives a codec more time to break it, and a receiver then hears the same key twice.
 * - Silence before the first and after the last key, so that speech never touches a tone. The first
 *   silence is written ahead of time and keeps the player from running dry in the middle of a key.
 * - 4 ms raised-cosine attack and release envelopes to eliminate spectral clicks.
 * - Supports pause symbols ({@code ,}, {@code w}, {@code W} -> ~1000 ms silence) and immediate
 *   cancellation on hangup or owner Take Over.
 */
final class PhoneLineInBandDtmfSynthesizer {
    static final int DEFAULT_SAMPLE_RATE = PhoneLineNativeAudioEngine.DEFAULT_SAMPLE_RATE;
    static final int DEFAULT_TONE_DURATION_MS = 100;
    static final int DEFAULT_INTER_DIGIT_PAUSE_MS = 100;
    static final int WAIT_SYMBOL_PAUSE_MS = 1_000;
    static final int RAMP_MS = 4;
    static final int FRAME_MS = 10;
    static final int LEAD_SILENCE_MS = 100;
    static final int TAIL_SILENCE_MS = 60;

    static final double TONE_AMPLITUDE = 0.32;
    private static final double INT16_SCALE = 32_767.0;

    record FrequencyPair(double lowHz, double highHz) {}

    interface FrameConsumer {
        /**
         * Emits one 10 ms mono PCM16 LE frame (or smaller trailing frame).
         * Returning {@code false} cancels remaining synthesis immediately.
         */
        boolean acceptFrame(byte[] pcm16Le) throws InterruptedException;
    }

    private PhoneLineInBandDtmfSynthesizer() {}

    /** Returns the ITU-T Q.23 low/high frequency pair in Hz for a DTMF character, or {@code null}. */
    static FrequencyPair frequenciesFor(char ch) {
        return switch (Character.toUpperCase(ch)) {
            case '1' -> new FrequencyPair(697.0, 1209.0);
            case '2' -> new FrequencyPair(697.0, 1336.0);
            case '3' -> new FrequencyPair(697.0, 1477.0);
            case 'A' -> new FrequencyPair(697.0, 1633.0);
            case '4' -> new FrequencyPair(770.0, 1209.0);
            case '5' -> new FrequencyPair(770.0, 1336.0);
            case '6' -> new FrequencyPair(770.0, 1477.0);
            case 'B' -> new FrequencyPair(770.0, 1633.0);
            case '7' -> new FrequencyPair(852.0, 1209.0);
            case '8' -> new FrequencyPair(852.0, 1336.0);
            case '9' -> new FrequencyPair(852.0, 1477.0);
            case 'C' -> new FrequencyPair(852.0, 1633.0);
            case '*' -> new FrequencyPair(941.0, 1209.0);
            case '0' -> new FrequencyPair(941.0, 1336.0);
            case '#' -> new FrequencyPair(941.0, 1477.0);
            case 'D' -> new FrequencyPair(941.0, 1633.0);
            default -> null;
        };
    }

    static boolean isPauseChar(char ch) {
        return ch == ',' || ch == 'w' || ch == 'W';
    }

    static int clampToneDurationMs(int toneDurationMs) {
        if (toneDurationMs <= 0) return DEFAULT_TONE_DURATION_MS;
        return (int) PhoneLineDtmfPlayer.clampToneDurationMs(toneDurationMs);
    }

    static int clampInterDigitPauseMs(int pauseMs) {
        if (pauseMs <= 0) return DEFAULT_INTER_DIGIT_PAUSE_MS;
        return PhoneLineDtmfPlayer.clampPauseMs(pauseMs);
    }

    /**
     * Synthesizes a single DTMF digit into mono PCM16 samples with 4 ms raised-cosine attack/release
     * ramps.
     */
    static short[] synthesizeDigitPcm16(char digit, int sampleRate, int durationMs) {
        FrequencyPair pair = frequenciesFor(digit);
        if (pair == null) {
            throw new IllegalArgumentException("Unsupported DTMF digit: " + digit);
        }
        int rate = sampleRate > 0 ? sampleRate : DEFAULT_SAMPLE_RATE;
        int clampedMs = clampToneDurationMs(durationMs);
        int totalSamples = (int) Math.round((rate * (double) clampedMs) / 1000.0);
        if (totalSamples <= 0) return new short[0];

        int rampSamples = Math.min(totalSamples / 2, (int) Math.round((rate * (double) RAMP_MS) / 1000.0));
        double twoPiOverRate = (2.0 * Math.PI) / rate;
        double lowStep = twoPiOverRate * pair.lowHz();
        double highStep = twoPiOverRate * pair.highHz();

        short[] samples = new short[totalSamples];
        for (int n = 0; n < totalSamples; n++) {
            double env = 1.0;
            if (rampSamples > 0) {
                if (n < rampSamples) {
                    env = 0.5 * (1.0 - Math.cos(Math.PI * n / rampSamples));
                } else if (n >= totalSamples - rampSamples) {
                    int tail = totalSamples - 1 - n;
                    env = 0.5 * (1.0 - Math.cos(Math.PI * tail / rampSamples));
                }
            }
            double value =
                TONE_AMPLITUDE * (Math.sin(lowStep * n) + Math.sin(highStep * n)) * env;
            int quantized = (int) Math.round(value * INT16_SCALE);
            samples[n] = PhoneLineNativeAudioEngine.clampInt16(quantized);
        }
        return samples;
    }

    /** Synthesizes silence of the given duration in milliseconds at {@code sampleRate}. */
    static short[] synthesizeSilencePcm16(int sampleRate, int durationMs) {
        int rate = sampleRate > 0 ? sampleRate : DEFAULT_SAMPLE_RATE;
        if (durationMs <= 0) return new short[0];
        int totalSamples = (int) Math.round((rate * (double) durationMs) / 1000.0);
        return new short[Math.max(0, totalSamples)];
    }

    /**
     * Streams a full validated DTMF sequence as 10 ms mono PCM16 LE frames, honoring cancellation
     * before every digit and every 10 ms frame.
     */
    static PhoneLineDtmfPlayer.Result streamSequence(
        String digits,
        int sampleRate,
        int toneDurationMs,
        int pauseMs,
        BooleanSupplier isCancelled,
        FrameConsumer consumer
    ) {
        if (!PhoneLineNumberNormalizer.isValidDtmfSequence(digits)) {
            return PhoneLineDtmfPlayer.Result.failure(
                "",
                "Invalid DTMF digits: expected 1..32 characters from 0-9*#,wW"
            );
        }
        int rate = sampleRate > 0 ? sampleRate : DEFAULT_SAMPLE_RATE;
        int clampedToneMs = clampToneDurationMs(toneDurationMs);
        int clampedPauseMs = clampInterDigitPauseMs(pauseMs);
        int frameSamples = Math.max(1, (rate * FRAME_MS) / 1000);
        StringBuilder sent = new StringBuilder(digits.length());

        if (!emitChunked(synthesizeSilencePcm16(rate, LEAD_SILENCE_MS), frameSamples, isCancelled, consumer)) {
            return PhoneLineDtmfPlayer.Result.failure("", "Cancelled before in-band DTMF");
        }
        for (int i = 0; i < digits.length(); i++) {
            if (isCancelled.getAsBoolean() || Thread.currentThread().isInterrupted()) {
                return PhoneLineDtmfPlayer.Result.failure(
                    sent.toString(),
                    "Cancelled in-band DTMF before digit index " + i
                );
            }
            char ch = digits.charAt(i);
            if (isPauseChar(ch)) {
                int waitMs = Math.max(clampedPauseMs, WAIT_SYMBOL_PAUSE_MS);
                short[] silence = synthesizeSilencePcm16(rate, waitMs);
                if (!emitChunked(silence, frameSamples, isCancelled, consumer)) {
                    return PhoneLineDtmfPlayer.Result.failure(
                        sent.toString(),
                        "Cancelled during in-band DTMF pause"
                    );
                }
                sent.append(ch);
                continue;
            }

            short[] tone = synthesizeDigitPcm16(ch, rate, clampedToneMs);
            if (!emitChunked(tone, frameSamples, isCancelled, consumer)) {
                return PhoneLineDtmfPlayer.Result.failure(
                    sent.toString(),
                    "Cancelled during in-band DTMF tone"
                );
            }
            sent.append(ch);

            if (i < digits.length() - 1 && !isPauseChar(digits.charAt(i + 1))) {
                short[] gap = synthesizeSilencePcm16(rate, clampedPauseMs);
                if (!emitChunked(gap, frameSamples, isCancelled, consumer)) {
                    return PhoneLineDtmfPlayer.Result.failure(
                        sent.toString(),
                        "Cancelled during in-band DTMF gap"
                    );
                }
            }
        }

        // Every key is out by now, so a call that ends in this silence takes none of them back.
        emitChunked(synthesizeSilencePcm16(rate, TAIL_SILENCE_MS), frameSamples, isCancelled, consumer);
        return PhoneLineDtmfPlayer.Result.success(sent.toString());
    }

    /**
     * How long to wait after writing {@code writtenBytes} of a sequence, so that what was written
     * stays the first silence ahead of what has been played. Frames differ in length.
     */
    static long waitNs(long writtenBytes, int sampleRate, long elapsedNs) {
        long writtenNs = TimeUnit.SECONDS.toNanos(writtenBytes / 2) / sampleRate;
        return Math.max(0L, writtenNs - TimeUnit.MILLISECONDS.toNanos(LEAD_SILENCE_MS) - elapsedNs);
    }

    /** Convenience helper collecting all 10 ms PCM16 LE frames for pure JVM tests. */
    static List<byte[]> synthesizeSequenceFrames(
        String digits,
        int sampleRate,
        int toneDurationMs,
        int pauseMs
    ) {
        List<byte[]> frames = new ArrayList<>();
        PhoneLineDtmfPlayer.Result result = streamSequence(
            digits,
            sampleRate,
            toneDurationMs,
            pauseMs,
            () -> false,
            frame -> {
                frames.add(frame);
                return true;
            }
        );
        if (!result.ok()) {
            throw new IllegalArgumentException(result.error());
        }
        return frames;
    }

    private static boolean emitChunked(
        short[] samples,
        int frameSamples,
        BooleanSupplier isCancelled,
        FrameConsumer consumer
    ) {
        int offset = 0;
        while (offset < samples.length) {
            if (isCancelled.getAsBoolean() || Thread.currentThread().isInterrupted()) {
                return false;
            }
            int chunkLen = Math.min(frameSamples, samples.length - offset);
            byte[] bytes = new byte[chunkLen * 2];
            for (int i = 0; i < chunkLen; i++) {
                short s = samples[offset + i];
                bytes[i * 2] = (byte) (s & 0xFF);
                bytes[i * 2 + 1] = (byte) ((s >> 8) & 0xFF);
            }
            try {
                if (!consumer.acceptFrame(bytes)) {
                    return false;
                }
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return false;
            }
            offset += chunkLen;
        }
        return true;
    }
}
