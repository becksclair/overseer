package com.heliasar.overseer;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Pure-Java active duplex health watchdog and zero-audio call latency telemetry tracker.
 *
 * This monitor has no part in the daemon’s optional recording:
 * - Tracks ONLY numeric frame counters, scalar RMS thresholds, error streaks, and timestamps.
 * - NEVER buffers, copies, or writes PCM audio samples to memory or disk (`recordCalls: false`).
 *
 * Detects one-way / broken duplex during {@code ACTIVE} cellular calls within bounded thresholds:
 * - RX stall (`duplex_rx_stalled`): zero RX frames arriving on an active downlink track.
 * - TX stall (`duplex_tx_stalled`): queued assistant TX frames fail to drain/write to uplink.
 * - Repeated native I/O error (`audio_track_error` / `audio_record_error`).
 * - Shizuku binder death (`shizuku_died`).
 */
final class PhoneLineDuplexMonitor {
    static final String REASON_DUPLEX_RX_STALLED = "duplex_rx_stalled";
    static final String REASON_DUPLEX_TX_STALLED = "duplex_tx_stalled";
    static final String REASON_SHIZUKU_DIED = "shizuku_died";
    static final String REASON_AUDIO_TRACK_ERROR = "audio_track_error";
    static final String REASON_AUDIO_RECORD_ERROR = "audio_record_error";
    static final String REASON_NATIVE_AUDIO_ATTACH_FAILED = "native_audio_attach_failed";

    static final long DEFAULT_RX_STALL_THRESHOLD_MS = 4_000L;
    static final long DEFAULT_TX_STALL_THRESHOLD_MS = 4_000L;
    /** Whoever picked up is hung up on then, so a slow start gets far more time than a handover. */
    static final long UNHEARD_STALL_THRESHOLD_MS = 12_000L;
    static final int DEFAULT_MAX_CONSECUTIVE_IO_ERRORS = 3;
    static final double DEFAULT_SPEECH_RMS_THRESHOLD = 250.0;
    static final long DEFAULT_SILENCE_HOLD_MS = 450L;
    static final int MAX_LATENCY_SAMPLES = 64;
    static final long DEFAULT_WATCHDOG_POLL_MS = 500L;

    interface Clock {
        long nowMs();
    }

    interface FailureListener {
        void onDuplexFailure(
            String callId,
            String reason,
            PhoneLineReadinessGate.ActionableAlert alert,
            LatencyMetricsSnapshot metrics
        );
    }

    record Config(
        long rxStallThresholdMs,
        long txStallThresholdMs,
        int maxConsecutiveIoErrors,
        double speechRmsThreshold,
        long silenceHoldMs,
        int maxLatencySamples,
        /** Holds until the assistant is first heard, from when media can flow. Zero for no such time. */
        long unheardStallThresholdMs
    ) {
        Config(
            long rxStallThresholdMs,
            long txStallThresholdMs,
            int maxConsecutiveIoErrors,
            double speechRmsThreshold,
            long silenceHoldMs,
            int maxLatencySamples
        ) {
            this(
                rxStallThresholdMs,
                txStallThresholdMs,
                maxConsecutiveIoErrors,
                speechRmsThreshold,
                silenceHoldMs,
                maxLatencySamples,
                0L
            );
        }

        /** For a phone that hangs up a call on which the assistant was never heard. */
        static Config hangingUpUnheard() {
            return new Config(
                DEFAULT_RX_STALL_THRESHOLD_MS,
                DEFAULT_TX_STALL_THRESHOLD_MS,
                DEFAULT_MAX_CONSECUTIVE_IO_ERRORS,
                DEFAULT_SPEECH_RMS_THRESHOLD,
                DEFAULT_SILENCE_HOLD_MS,
                MAX_LATENCY_SAMPLES,
                UNHEARD_STALL_THRESHOLD_MS
            );
        }

        static Config defaults() {
            return new Config(
                DEFAULT_RX_STALL_THRESHOLD_MS,
                DEFAULT_TX_STALL_THRESHOLD_MS,
                DEFAULT_MAX_CONSECUTIVE_IO_ERRORS,
                DEFAULT_SPEECH_RMS_THRESHOLD,
                DEFAULT_SILENCE_HOLD_MS,
                MAX_LATENCY_SAMPLES
            );
        }
    }

    /** Zero-audio latency and duplex health snapshot serializing to {@code PhoneLineCallLatencyMetricsSchema}. */
    record LatencyMetricsSnapshot(
        String callId,
        String deviceId,
        String sessionId,
        Long ringToPrewarmReadyMs,
        Long activeToMediaGateOpenMs,
        Long activeToFirstGreetingMs,
        List<Long> turnLatencyMs,
        List<Long> bargeInLatencyMs,
        boolean duplexFallbackTriggered,
        String duplexFailureReason,
        boolean recordCalls,
        long rxFramesObserved,
        long txFramesWritten,
        long recordedAtMs
    ) {
        /** Serializes strictly to {@code PhoneLineCallLatencyMetricsSchema}. */
        JSONObject toProtocolJson() throws JSONException {
            JSONObject obj = new JSONObject();
            if (callId != null && !callId.isBlank()) {
                obj.put("callId", callId);
            }
            if (deviceId != null && !deviceId.isBlank()) {
                obj.put("deviceId", deviceId);
            }
            if (sessionId != null && !sessionId.isBlank()) {
                obj.put("sessionId", sessionId);
            }
            obj.put(
                "ringToPrewarmReadyMs",
                ringToPrewarmReadyMs != null ? ringToPrewarmReadyMs : JSONObject.NULL
            );
            obj.put(
                "activeToMediaGateOpenMs",
                activeToMediaGateOpenMs != null ? activeToMediaGateOpenMs : JSONObject.NULL
            );
            obj.put(
                "activeToFirstGreetingMs",
                activeToFirstGreetingMs != null ? activeToFirstGreetingMs : JSONObject.NULL
            );
            JSONArray turns = new JSONArray();
            for (Long v : turnLatencyMs) {
                turns.put(v);
            }
            obj.put("turnLatencyMs", turns);
            JSONArray bargeIns = new JSONArray();
            for (Long v : bargeInLatencyMs) {
                bargeIns.put(v);
            }
            obj.put("bargeInLatencyMs", bargeIns);
            obj.put("duplexFallbackTriggered", duplexFallbackTriggered);
            if (duplexFailureReason != null && !duplexFailureReason.isBlank()) {
                obj.put("duplexFailureReason", duplexFailureReason);
            }
            // Describes local telemetry only.
            obj.put("recordCalls", false);
            obj.put("recordedAt", Instant.ofEpochMilli(recordedAtMs).toString());
            return obj;
        }
    }

    private final Object lock = new Object();
    private final String callId;
    private final String deviceId;
    private final Config config;
    private final Clock clock;
    private final FailureListener failureListener;

    private String sessionId;
    private boolean monitoringActive;
    /** The call is on hold. No sound moves then, and none is missing. */
    private boolean paused;
    private boolean closed;
    private boolean fallbackTriggered;
    private String failureReason;

    private long ringOrDialAtMs = -1L;
    private long prewarmReadyAtMs = -1L;
    private long cellularActiveAtMs = -1L;
    private long mediaGateOpenedAtMs = -1L;
    private long duplexStartedAtMs = -1L;
    private long mediaConnectedAtMs = -1L;
    private long firstGreetingAtMs = -1L;

    private long rxFramesObserved;
    private long txFramesWritten;
    private long lastRxFrameAtMs = -1L;
    private long lastTxWriteAtMs = -1L;
    private long txPendingSinceMs = -1L;
    private int consecutiveRxErrors;
    private int consecutiveTxErrors;

    // Speech activity envelope timestamps for turn & barge-in latency (zero audio stored).
    private boolean callerSpeaking;
    private long lastSpeechReportMs = -OwnerSpeech.INTERVAL_MS;
    private long callerLastSpeechAtMs = -1L;
    private long callerSpeechEndedAtMs = -1L;
    private boolean assistantSpeaking;
    private long assistantLastSpeechAtMs = -1L;
    private long bargeInStartedAtMs = -1L;

    private final List<Long> turnLatencyMs = new ArrayList<>();
    private final List<Long> bargeInLatencyMs = new ArrayList<>();

    private ScheduledExecutorService watchdogExecutor;
    private ScheduledFuture<?> watchdogFuture;

    PhoneLineDuplexMonitor(
        String callId,
        String deviceId,
        Config config,
        Clock clock,
        FailureListener failureListener
    ) {
        this.callId = callId;
        this.deviceId = deviceId;
        this.config = config != null ? config : Config.defaults();
        this.clock = clock != null ? clock : System::currentTimeMillis;
        this.failureListener = failureListener;
    }

    /** Computes scalar RMS of a PCM16 LE frame without retaining or copying any audio bytes. */
    static double computePcm16Rms(byte[] pcm16Le, int offset, int length) {
        if (pcm16Le == null || offset < 0 || length < 2 || offset + length > pcm16Le.length) {
            return 0.0;
        }
        int sampleCount = length / 2;
        if (sampleCount == 0) return 0.0;
        double sumSquares = 0.0;
        for (int i = 0; i < sampleCount; i++) {
            int idx = offset + (i * 2);
            int lo = pcm16Le[idx] & 0xFF;
            int hi = pcm16Le[idx + 1];
            short sample = (short) ((hi << 8) | lo);
            sumSquares += (double) sample * (double) sample;
        }
        return Math.sqrt(sumSquares / sampleCount);
    }

    void setSessionId(String nextSessionId) {
        synchronized (lock) {
            this.sessionId = nextSessionId;
        }
    }

    void markPrewarmStarted(long atMs) {
        synchronized (lock) {
            if (ringOrDialAtMs < 0L) {
                ringOrDialAtMs = atMs;
            }
        }
    }

    void markPrewarmReady(long atMs) {
        synchronized (lock) {
            if (prewarmReadyAtMs < 0L) {
                prewarmReadyAtMs = atMs;
            }
        }
    }

    void markCellularActive(long activeAtMs) {
        synchronized (lock) {
            if (cellularActiveAtMs < 0L) {
                cellularActiveAtMs = activeAtMs;
            }
        }
    }

    void markMediaGateOpened(long openedAtMs) {
        synchronized (lock) {
            if (cellularActiveAtMs < 0L) {
                cellularActiveAtMs = openedAtMs;
            }
            if (mediaGateOpenedAtMs < 0L) {
                mediaGateOpenedAtMs = openedAtMs;
            }
            if (duplexStartedAtMs < 0L) {
                duplexStartedAtMs = openedAtMs;
            }
            lastRxFrameAtMs = openedAtMs;
            lastTxWriteAtMs = openedAtMs;
            monitoringActive = !closed && !fallbackTriggered;
        }
    }

    /** The connection to the assistant's voice is up. Before that no sound can move either way. */
    void markMediaConnected(long connectedAtMs) {
        synchronized (lock) {
            if (mediaConnectedAtMs < 0L) mediaConnectedAtMs = connectedAtMs;
        }
    }

    /** Nothing is measured while the call is on hold, however long that takes. */
    void pause() {
        synchronized (lock) {
            paused = true;
        }
    }

    /** The call is back, and all limits start anew. */
    void resume(long nowMs) {
        synchronized (lock) {
            paused = false;
            lastRxFrameAtMs = nowMs;
            lastTxWriteAtMs = nowMs;
            txPendingSinceMs = -1L;
            consecutiveRxErrors = 0;
            consecutiveTxErrors = 0;
            // A turn from before the hold is over, and a pause in between is nobody's slowness.
            callerSpeaking = false;
            callerSpeechEndedAtMs = -1L;
            assistantSpeaking = false;
            bargeInStartedAtMs = -1L;
        }
    }

    void startWatchdog(long pollIntervalMs) {
        long interval = Math.max(100L, pollIntervalMs);
        synchronized (lock) {
            if (closed || fallbackTriggered || watchdogExecutor != null) return;
            watchdogExecutor = Executors.newSingleThreadScheduledExecutor(r -> {
                Thread t = new Thread(r, "overseer-duplex-watchdog");
                t.setDaemon(true);
                return t;
            });
            watchdogFuture = watchdogExecutor.scheduleAtFixedRate(
                () -> checkHealth(clock.nowMs()),
                interval,
                interval,
                TimeUnit.MILLISECONDS
            );
        }
    }

    void stop() {
        ScheduledFuture<?> future;
        ScheduledExecutorService exec;
        synchronized (lock) {
            closed = true;
            monitoringActive = false;
            future = watchdogFuture;
            watchdogFuture = null;
            exec = watchdogExecutor;
            watchdogExecutor = null;
        }
        if (future != null) {
            future.cancel(false);
        }
        if (exec != null) {
            exec.shutdownNow();
        }
    }

    /** Records an observed RX frame (caller downlink -> model) using scalar RMS only. */
    OwnerSpeech onRxFrame(int bytesRead, double rms, long nowMs) {
        if (bytesRead <= 0) return null;
        synchronized (lock) {
            if (closed || !monitoringActive || paused) return null;
            rxFramesObserved++;
            lastRxFrameAtMs = nowMs;
            consecutiveRxErrors = 0;

            boolean wasSpeaking = callerSpeaking;
            if (rms >= config.speechRmsThreshold()) {
                callerLastSpeechAtMs = nowMs;
                if (!callerSpeaking) {
                    callerSpeaking = true;
                    callerSpeechEndedAtMs = -1L;
                    if (assistantSpeaking && bargeInStartedAtMs < 0L) {
                        bargeInStartedAtMs = nowMs;
                    }
                }
            } else if (callerSpeaking
                    && callerLastSpeechAtMs >= 0L
                    && (nowMs - callerLastSpeechAtMs) >= config.silenceHoldMs()) {
                callerSpeaking = false;
                callerSpeechEndedAtMs = callerLastSpeechAtMs;
            }
            if (wasSpeaking == callerSpeaking && nowMs - lastSpeechReportMs < OwnerSpeech.INTERVAL_MS) return null;
            lastSpeechReportMs = nowMs;
            if (wasSpeaking == callerSpeaking) return OwnerSpeech.snapshot(callerSpeaking, nowMs);
            // The downlink is 48 kHz mono PCM16.
            return callerSpeaking ? new OwnerSpeech("start", nowMs - bytesRead / 96, nowMs)
                : new OwnerSpeech("end", callerLastSpeechAtMs, nowMs);
        }
    }

    /** Records that the model enqueued a TX frame expecting uplink delivery. */
    void onTxFrameQueued(long nowMs) {
        synchronized (lock) {
            if (closed || !monitoringActive || paused) return;
            if (txPendingSinceMs < 0L) {
                txPendingSinceMs = nowMs;
            }
        }
    }

    /** Records a successfully written TX frame (assistant uplink) using scalar RMS only. */
    void onTxFrameWritten(int bytesWritten, double rms, long nowMs) {
        if (bytesWritten <= 0) return;
        synchronized (lock) {
            if (closed || !monitoringActive || paused) return;
            txFramesWritten++;
            lastTxWriteAtMs = nowMs;
            txPendingSinceMs = -1L;
            consecutiveTxErrors = 0;

            if (rms >= config.speechRmsThreshold()) {
                assistantLastSpeechAtMs = nowMs;
                if (firstGreetingAtMs < 0L && cellularActiveAtMs >= 0L && nowMs >= cellularActiveAtMs) {
                    firstGreetingAtMs = nowMs;
                }
                if (!assistantSpeaking) {
                    assistantSpeaking = true;
                    if (callerSpeechEndedAtMs >= 0L
                            && nowMs >= callerSpeechEndedAtMs
                            && turnLatencyMs.size() < config.maxLatencySamples()) {
                        turnLatencyMs.add(Math.max(0L, nowMs - callerSpeechEndedAtMs));
                        callerSpeechEndedAtMs = -1L;
                    }
                }
            } else if (assistantSpeaking
                    && assistantLastSpeechAtMs >= 0L
                    && (nowMs - assistantLastSpeechAtMs) >= config.silenceHoldMs()) {
                assistantSpeaking = false;
                if (bargeInStartedAtMs >= 0L
                        && nowMs >= bargeInStartedAtMs
                        && bargeInLatencyMs.size() < config.maxLatencySamples()) {
                    bargeInLatencyMs.add(Math.max(0L, nowMs - bargeInStartedAtMs));
                    bargeInStartedAtMs = -1L;
                }
            }
        }
    }

    /** Explicitly records an assistant playback stop/interruption (e.g. WebRTC response cancel). */
    void onAssistantPlaybackStopped(long nowMs) {
        synchronized (lock) {
            if (closed || !monitoringActive || paused) return;
            assistantSpeaking = false;
            if (bargeInStartedAtMs >= 0L
                    && nowMs >= bargeInStartedAtMs
                    && bargeInLatencyMs.size() < config.maxLatencySamples()) {
                bargeInLatencyMs.add(Math.max(0L, nowMs - bargeInStartedAtMs));
                bargeInStartedAtMs = -1L;
            }
        }
    }

    /** Records an AudioTrack / TX pipe write error; triggers fallback once bounded threshold is hit. */
    boolean onAudioTrackError(int errorCode, long nowMs) {
        boolean trigger;
        synchronized (lock) {
            if (closed || paused || fallbackTriggered) return false;
            consecutiveTxErrors++;
            boolean fatal = isFatalNativeErrorCode(errorCode);
            trigger = fatal || consecutiveTxErrors >= config.maxConsecutiveIoErrors();
        }
        if (trigger) {
            return triggerFailure(REASON_AUDIO_TRACK_ERROR, nowMs);
        }
        return false;
    }

    /** Records an AudioRecord / RX pipe read error; triggers fallback once bounded threshold is hit. */
    boolean onAudioRecordError(int errorCode, long nowMs) {
        boolean trigger;
        synchronized (lock) {
            if (closed || paused || fallbackTriggered) return false;
            consecutiveRxErrors++;
            boolean fatal = isFatalNativeErrorCode(errorCode);
            trigger = fatal || consecutiveRxErrors >= config.maxConsecutiveIoErrors();
        }
        if (trigger) {
            return triggerFailure(REASON_AUDIO_RECORD_ERROR, nowMs);
        }
        return false;
    }

    /** Immediately triggers safe manual fallback when Shizuku binder dies during an active call. */
    boolean onShizukuBinderDied(long nowMs) {
        return triggerFailure(REASON_SHIZUKU_DIED, nowMs);
    }

    /** Immediately triggers safe manual fallback when native duplex fails to attach on pickup. */
    boolean onNativeAudioAttachFailed(long nowMs) {
        return triggerFailure(REASON_NATIVE_AUDIO_ATTACH_FAILED, nowMs);
    }

    /**
     * Evaluates RX and TX stall timers at {@code nowMs}. Returns the triggered failure reason if a
     * stall was detected on this check, or {@code null} when duplex is healthy.
     */
    String checkHealth(long nowMs) {
        String detectedReason = null;
        synchronized (lock) {
            if (closed || !monitoringActive || paused || fallbackTriggered) {
                return null;
            }
            boolean isUnheard = config.unheardStallThresholdMs() > 0L && firstGreetingAtMs < 0L;
            // A connection that never comes up ends the session by itself.
            if (isUnheard && mediaConnectedAtMs < 0L) return null;
            long rxLimit = isUnheard ? config.unheardStallThresholdMs() : config.rxStallThresholdMs();
            long txLimit = isUnheard ? config.unheardStallThresholdMs() : config.txStallThresholdMs();
            long from = isUnheard ? mediaConnectedAtMs : -1L;
            long rxAnchor = Math.max(from, lastRxFrameAtMs >= 0L ? lastRxFrameAtMs : duplexStartedAtMs);
            if (rxAnchor >= 0L && (nowMs - rxAnchor) >= rxLimit) {
                detectedReason = REASON_DUPLEX_RX_STALLED;
            } else if (txPendingSinceMs >= 0L) {
                long txAnchor = Math.max(from, Math.max(txPendingSinceMs, lastTxWriteAtMs));
                if ((nowMs - txAnchor) >= txLimit) {
                    detectedReason = REASON_DUPLEX_TX_STALLED;
                }
            }
        }
        if (detectedReason != null && triggerFailure(detectedReason, nowMs)) {
            return detectedReason;
        }
        return null;
    }

    boolean isFallbackTriggered() {
        synchronized (lock) {
            return fallbackTriggered;
        }
    }

    String failureReason() {
        synchronized (lock) {
            return failureReason;
        }
    }

    LatencyMetricsSnapshot snapshotMetrics() {
        return snapshotMetrics(clock.nowMs());
    }

    LatencyMetricsSnapshot snapshotMetrics(long recordedAtMs) {
        synchronized (lock) {
            return snapshotMetricsLocked(recordedAtMs);
        }
    }

    private LatencyMetricsSnapshot snapshotMetricsLocked(long recordedAtMs) {
        Long ringToPrewarm = (ringOrDialAtMs >= 0L && prewarmReadyAtMs >= ringOrDialAtMs)
            ? (prewarmReadyAtMs - ringOrDialAtMs)
            : null;
        Long activeToGate = (cellularActiveAtMs >= 0L && mediaGateOpenedAtMs >= cellularActiveAtMs)
            ? (mediaGateOpenedAtMs - cellularActiveAtMs)
            : null;
        Long activeToGreeting = (cellularActiveAtMs >= 0L && firstGreetingAtMs >= cellularActiveAtMs)
            ? (firstGreetingAtMs - cellularActiveAtMs)
            : null;
        return new LatencyMetricsSnapshot(
            callId,
            deviceId,
            sessionId,
            ringToPrewarm,
            activeToGate,
            activeToGreeting,
            Collections.unmodifiableList(new ArrayList<>(turnLatencyMs)),
            Collections.unmodifiableList(new ArrayList<>(bargeInLatencyMs)),
            fallbackTriggered,
            failureReason,
            false,
            rxFramesObserved,
            txFramesWritten,
            recordedAtMs
        );
    }

    private boolean triggerFailure(String reason, long nowMs) {
        LatencyMetricsSnapshot snap;
        ScheduledFuture<?> future;
        ScheduledExecutorService exec;
        synchronized (lock) {
            if (closed || fallbackTriggered) return false;
            fallbackTriggered = true;
            failureReason = reason;
            monitoringActive = false;
            snap = snapshotMetricsLocked(nowMs);
            future = watchdogFuture;
            watchdogFuture = null;
            exec = watchdogExecutor;
            watchdogExecutor = null;
        }
        if (future != null) future.cancel(false);
        if (exec != null) exec.shutdown();
        if (failureListener != null) {
            failureListener.onDuplexFailure(
                callId,
                reason,
                PhoneLineReadinessGate.alertForDuplexFailure(reason),
                snap
            );
        }
        return true;
    }

    private static boolean isFatalNativeErrorCode(int errorCode) {
        // AudioRecord/AudioTrack ERROR_DEAD_OBJECT (-6) or binder dead (-32).
        return errorCode == -6 || errorCode == -32;
    }
}
