package com.heliasar.overseer;

/**
 * Pure sequential DTMF tone player with bounded tone duration, inter-digit pause, pause-symbol
 * support (',', 'w', 'W'), and guaranteed {@code stopTone()} cleanup on interruption or disconnect.
 */
final class PhoneLineDtmfPlayer {
    static final long DEFAULT_TONE_DURATION_MS = 150L;
    static final long MIN_TONE_DURATION_MS = 50L;
    static final long MAX_TONE_DURATION_MS = 500L;

    static final int DEFAULT_PAUSE_MS = 250;
    static final int MIN_PAUSE_MS = 50;
    static final int MAX_PAUSE_MS = 2_000;

    private static final long SHORT_WAIT_CHAR_MS = 500L;
    private static final long LONG_WAIT_CHAR_MS = 1_000L;

    interface ToneSink {
        void playTone(char digit);
        void stopTone();
    }

    interface ActiveCheck {
        boolean isCallActive();
    }

    interface Sleeper {
        void sleep(long millis) throws InterruptedException;
    }

    /** Handed to the phone's own dialling, which the network carries apart from the call audio. */
    static final String SENT_AS_NETWORK_KEY = "network_key";
    /** Mixed into the call audio as a tone, which speech processing on the way can damage. */
    static final String SENT_AS_AUDIO_TONE = "audio_tone";

    /**
     * {@code sentAs} is the way the keys went, or null if none did. Neither way reports back, so no
     * result says whether the other end recognized a key.
     */
    record Result(boolean ok, String digitsSent, String error, String sentAs) {
        static Result success(String digitsSent) {
            return new Result(true, digitsSent, null, null);
        }

        static Result failure(String digitsSent, String error) {
            return new Result(false, digitsSent, error, null);
        }

        Result via(String way) {
            return new Result(ok, digitsSent, error, digitsSent.isEmpty() ? null : way);
        }
    }

    private PhoneLineDtmfPlayer() {}

    static long clampToneDurationMs(long toneDurationMs) {
        if (toneDurationMs < MIN_TONE_DURATION_MS) return MIN_TONE_DURATION_MS;
        return Math.min(toneDurationMs, MAX_TONE_DURATION_MS);
    }

    static int clampPauseMs(int pauseMs) {
        if (pauseMs < MIN_PAUSE_MS) return MIN_PAUSE_MS;
        return Math.min(pauseMs, MAX_PAUSE_MS);
    }

    static Result playSequence(
        String digits,
        long toneDurationMs,
        int pauseMs,
        ActiveCheck activeCheck,
        ToneSink sink,
        Sleeper sleeper
    ) {
        if (!PhoneLineNumberNormalizer.isValidDtmfSequence(digits)) {
            return Result.failure("", "Invalid DTMF digits: expected 1..32 characters from 0-9*#,wW");
        }
        long clampedToneMs = clampToneDurationMs(toneDurationMs);
        int clampedPauseMs = clampPauseMs(pauseMs);
        StringBuilder sent = new StringBuilder(digits.length());

        for (int i = 0; i < digits.length(); i++) {
            if (!activeCheck.isCallActive()) {
                return Result.failure(
                    sent.toString(),
                    "Call is no longer active while sending DTMF at index " + i
                );
            }

            char ch = digits.charAt(i);
            if (ch == ',' || ch == 'w' || ch == 'W') {
                long waitMs = ch == 'W'
                    ? Math.max(clampedPauseMs, LONG_WAIT_CHAR_MS)
                    : Math.max(clampedPauseMs, SHORT_WAIT_CHAR_MS);
                try {
                    sleeper.sleep(waitMs);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return Result.failure(sent.toString(), "Interrupted during DTMF pause");
                }
                sent.append(ch);
                continue;
            }

            boolean toneStarted = false;
            try {
                sink.playTone(ch);
                toneStarted = true;
                sleeper.sleep(clampedToneMs);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return Result.failure(sent.toString(), "Interrupted during DTMF tone");
            } catch (RuntimeException error) {
                return Result.failure(sent.toString(), "DTMF playback failed: " + error.getMessage());
            } finally {
                if (toneStarted) {
                    try {
                        sink.stopTone();
                    } catch (RuntimeException ignored) {
                        // Best-effort tone stop on teardown.
                    }
                }
            }
            sent.append(ch);

            if (i < digits.length() - 1) {
                char next = digits.charAt(i + 1);
                if (next != ',' && next != 'w' && next != 'W') {
                    try {
                        sleeper.sleep(clampedPauseMs);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        return Result.failure(sent.toString(), "Interrupted during DTMF gap");
                    }
                }
            }
        }

        return Result.success(sent.toString());
    }
}
