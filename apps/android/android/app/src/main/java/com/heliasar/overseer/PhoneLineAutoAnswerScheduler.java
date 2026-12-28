package com.heliasar.overseer;

import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Pure state machine managing configurable delayed auto-answer from cellular "ringing" entry.
 *
 * Maps {@code answerRingDelay} (default 2 rings -> 7,000 ms, matching verified HyperOS 3.0 2-ring
 * timing; 0 disables auto-answer). Armed ONLY when auto-answer mode is enabled, no other call is
 * already active/dialing, and a cellular call is "ringing". Automatically re-arms an eligible
 * call-waiting ringing call once a blocking active/dialing call ends or is removed, while
 * guaranteeing per-ringing-episode suppression on manual cancel/answer or prior trigger.
 */
final class PhoneLineAutoAnswerScheduler {
    static final int DEFAULT_ANSWER_RING_DELAY = 2;
    static final int MIN_ANSWER_RING_DELAY = 0;
    static final int MAX_ANSWER_RING_DELAY = 10;
    static final long MS_PER_RING = 3_500L;

    interface TimerHandle {
        void cancel();
    }

    interface TimerScheduler {
        /** Monotonic clock in milliseconds used for all delay arithmetic. */
        long nowMs();

        /** Wall-clock epoch milliseconds used only for UI countdown timestamps. */
        default long wallClockNowMs() {
            return nowMs();
        }

        TimerHandle schedule(long delayMs, Runnable action);
    }

    interface AnswerTrigger {
        boolean triggerAnswer(String callId);
    }

    interface Listener {
        void onSchedulerChanged(Snapshot snapshot, String eventType, String callId, String detail);
    }

    record Snapshot(
        boolean enabled,
        int answerRingDelay,
        long delayMs,
        String pendingCallId,
        Long scheduledForEpochMs
    ) {}

    static final class SystemTimerScheduler implements TimerScheduler {
        private final ScheduledExecutorService executor = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread thread = new Thread(r, "overseer-phone-auto-answer");
            thread.setDaemon(true);
            return thread;
        });

        @Override
        public long nowMs() {
            return System.nanoTime() / 1_000_000L;
        }

        @Override
        public long wallClockNowMs() {
            return System.currentTimeMillis();
        }

        @Override
        public TimerHandle schedule(long delayMs, Runnable action) {
            ScheduledFuture<?> future = executor.schedule(action, Math.max(0L, delayMs), TimeUnit.MILLISECONDS);
            return () -> future.cancel(false);
        }

        void shutdown() {
            executor.shutdownNow();
        }
    }

    static long delayMsForRings(int answerRingDelay) {
        if (answerRingDelay <= MIN_ANSWER_RING_DELAY) return 0L;
        int clamped = Math.min(answerRingDelay, MAX_ANSWER_RING_DELAY);
        return clamped * MS_PER_RING;
    }

    static int clampRingDelay(int answerRingDelay) {
        if (answerRingDelay < MIN_ANSWER_RING_DELAY) return MIN_ANSWER_RING_DELAY;
        return Math.min(answerRingDelay, MAX_ANSWER_RING_DELAY);
    }

    private final Object lock = new Object();
    private final AtomicLong tokenGen = new AtomicLong(0L);
    private final TimerScheduler timer;
    private final AnswerTrigger answerTrigger;
    private final Listener listener;

    private boolean enabled = false;
    private int answerRingDelay = DEFAULT_ANSWER_RING_DELAY;
    private final Map<String, String> callStates = new LinkedHashMap<>();
    private final Map<String, Long> stateEnteredAt = new LinkedHashMap<>();
    /** Ringing call IDs already manually cancelled or triggered during this ringing episode. */
    private final Set<String> suppressedCallIds = new HashSet<>();

    private String pendingCallId;
    private long pendingToken;
    private TimerHandle pendingHandle;
    private Long scheduledForEpochMs;

    PhoneLineAutoAnswerScheduler(TimerScheduler timer, AnswerTrigger answerTrigger, Listener listener) {
        this.timer = timer;
        this.answerTrigger = answerTrigger;
        this.listener = listener;
    }

    Snapshot snapshot() {
        synchronized (lock) {
            return snapshotLocked();
        }
    }

    private Snapshot snapshotLocked() {
        return new Snapshot(
            enabled,
            answerRingDelay,
            delayMsForRings(answerRingDelay),
            pendingCallId,
            scheduledForEpochMs
        );
    }

    void forgetPairing() {
        synchronized (lock) {
            clearPendingLocked();
            enabled = false;
            answerRingDelay = 0;
            callStates.clear();
            stateEnteredAt.clear();
            suppressedCallIds.clear();
        }
    }

    Snapshot configure(boolean newEnabled, int newAnswerRingDelay) {
        int clampedRings = clampRingDelay(newAnswerRingDelay);
        Snapshot snap;
        String eventType = "config_updated";
        String eventCallId = null;
        String eventDetail = null;

        synchronized (lock) {
            enabled = newEnabled;
            answerRingDelay = clampedRings;
            long delayMs = delayMsForRings(answerRingDelay);

            if (!enabled || delayMs <= 0L) {
                if (pendingCallId != null) {
                    eventCallId = pendingCallId;
                    eventType = "auto_answer_cancelled";
                    eventDetail = !enabled ? "auto_answer_disabled" : "ring_delay_zero";
                    clearPendingLocked();
                }
            } else if (!hasOtherBusyCallLocked(null)) {
                String ringingId = firstEligibleRingingCallIdLocked();
                if (ringingId != null) {
                    if (pendingCallId != null) clearPendingLocked();
                    long enteredAt = stateEnteredAt.getOrDefault(ringingId, timer.nowMs());
                    scheduleLocked(ringingId, enteredAt, delayMs);
                    eventType = "auto_answer_scheduled";
                    eventCallId = ringingId;
                }
            }
            snap = snapshotLocked();
        }

        notifyListener(snap, eventType, eventCallId, eventDetail);
        return snap;
    }

    void onCallStateChanged(String callId, String newState, long enteredAtMs) {
        if (callId == null || callId.isEmpty() || newState == null) return;
        Snapshot snap;
        String cancelledCallId = null;
        String cancelReason = null;
        String scheduledCallId = null;

        synchronized (lock) {
            String previous = callStates.put(callId, newState);
            if (!newState.equals(previous) || !stateEnteredAt.containsKey(callId)) {
                stateEnteredAt.put(callId, enteredAtMs);
            }

            if (!"ringing".equals(newState)) {
                suppressedCallIds.remove(callId);
                if (callId.equals(pendingCallId)) {
                    cancelledCallId = pendingCallId;
                    cancelReason = "state_changed_to_" + newState;
                    clearPendingLocked();
                }
            }

            // If another call became active/dialing, never leave a call-waiting auto-answer armed.
            if (isBusyState(newState) && pendingCallId != null && !callId.equals(pendingCallId)) {
                cancelledCallId = pendingCallId;
                cancelReason = "other_call_" + newState;
                clearPendingLocked();
            }

            long delayMs = delayMsForRings(answerRingDelay);
            if ("ringing".equals(newState)
                    && enabled
                    && delayMs > 0L
                    && !suppressedCallIds.contains(callId)
                    && !hasOtherBusyCallLocked(callId)) {
                if (pendingCallId != null && !callId.equals(pendingCallId)) {
                    cancelledCallId = pendingCallId;
                    cancelReason = "superseded_by_" + callId;
                    clearPendingLocked();
                }
                if (!callId.equals(pendingCallId)) {
                    scheduleLocked(callId, stateEnteredAt.getOrDefault(callId, enteredAtMs), delayMs);
                    scheduledCallId = callId;
                }
            } else if (!isBusyState(newState)
                    && enabled
                    && delayMs > 0L
                    && pendingCallId == null
                    && !hasOtherBusyCallLocked(null)) {
                // When an active/dialing call ends, re-arm any still-ringing eligible call-waiting call.
                String ringingId = firstEligibleRingingCallIdLocked();
                if (ringingId != null) {
                    long ringingEnteredAt = stateEnteredAt.getOrDefault(ringingId, timer.nowMs());
                    scheduleLocked(ringingId, ringingEnteredAt, delayMs);
                    scheduledCallId = ringingId;
                }
            }
            snap = snapshotLocked();
        }

        if (cancelledCallId != null) {
            notifyListener(snap, "auto_answer_cancelled", cancelledCallId, cancelReason);
        }
        if (scheduledCallId != null) {
            notifyListener(snap, "auto_answer_scheduled", scheduledCallId, null);
        }
    }

    void onCallRemoved(String callId) {
        if (callId == null) return;
        Snapshot snap;
        String cancelledCallId = null;
        String scheduledCallId = null;
        synchronized (lock) {
            callStates.remove(callId);
            stateEnteredAt.remove(callId);
            suppressedCallIds.remove(callId);
            if (callId.equals(pendingCallId)) {
                cancelledCallId = pendingCallId;
                clearPendingLocked();
            }
            long delayMs = delayMsForRings(answerRingDelay);
            if (enabled && delayMs > 0L && pendingCallId == null && !hasOtherBusyCallLocked(null)) {
                String ringingId = firstEligibleRingingCallIdLocked();
                if (ringingId != null) {
                    long ringingEnteredAt = stateEnteredAt.getOrDefault(ringingId, timer.nowMs());
                    scheduleLocked(ringingId, ringingEnteredAt, delayMs);
                    scheduledCallId = ringingId;
                }
            }
            snap = snapshotLocked();
        }
        if (cancelledCallId != null) {
            notifyListener(snap, "auto_answer_cancelled", cancelledCallId, "call_removed");
        }
        if (scheduledCallId != null) {
            notifyListener(snap, "auto_answer_scheduled", scheduledCallId, null);
        }
    }

    void cancelForCall(String callId, String reason) {
        Snapshot snap;
        String cancelledCallId = null;
        synchronized (lock) {
            if (callId != null) {
                if ("ringing".equals(callStates.get(callId))) {
                    suppressedCallIds.add(callId);
                }
            } else {
                for (Map.Entry<String, String> entry : callStates.entrySet()) {
                    if ("ringing".equals(entry.getValue())) {
                        suppressedCallIds.add(entry.getKey());
                    }
                }
            }
            if (pendingCallId != null && (callId == null || callId.equals(pendingCallId))) {
                cancelledCallId = pendingCallId;
                clearPendingLocked();
            }
            snap = snapshotLocked();
        }
        if (cancelledCallId != null) {
            notifyListener(snap, "auto_answer_cancelled", cancelledCallId, reason);
        }
    }

    private static boolean isBusyState(String state) {
        return PhoneLineCallState.STATE_ACTIVE.equals(state)
            || PhoneLineCallState.STATE_DIALING.equals(state);
    }

    private boolean hasOtherBusyCallLocked(String excludeCallId) {
        for (Map.Entry<String, String> entry : callStates.entrySet()) {
            if (excludeCallId != null && excludeCallId.equals(entry.getKey())) continue;
            if (isBusyState(entry.getValue())) return true;
        }
        return false;
    }

    private String firstEligibleRingingCallIdLocked() {
        for (Map.Entry<String, String> entry : callStates.entrySet()) {
            if ("ringing".equals(entry.getValue()) && !suppressedCallIds.contains(entry.getKey())) {
                return entry.getKey();
            }
        }
        return null;
    }

    private void scheduleLocked(String callId, long enteredAtMs, long delayMs) {
        long nowMono = timer.nowMs();
        long targetMono = enteredAtMs + delayMs;
        long remainingMs = Math.max(0L, targetMono - nowMono);
        long token = tokenGen.incrementAndGet();

        pendingCallId = callId;
        pendingToken = token;
        scheduledForEpochMs = timer.wallClockNowMs() + remainingMs;
        pendingHandle = timer.schedule(remainingMs, () -> fireAnswer(callId, token));
    }

    private void fireAnswer(String callId, long token) {
        boolean shouldExecute;
        synchronized (lock) {
            if (pendingToken != token || !callId.equals(pendingCallId)) return;
            pendingCallId = null;
            pendingHandle = null;
            pendingToken = 0L;
            scheduledForEpochMs = null;
            suppressedCallIds.add(callId);
            shouldExecute = enabled
                && delayMsForRings(answerRingDelay) > 0L
                && "ringing".equals(callStates.get(callId))
                && !hasOtherBusyCallLocked(callId);
        }

        boolean accepted = false;
        if (shouldExecute) {
            accepted = answerTrigger.triggerAnswer(callId);
        }
        Snapshot snap = snapshot();
        if (shouldExecute) {
            notifyListener(snap, "auto_answer_triggered", callId, accepted ? "accepted" : "rejected");
        }
    }

    private void clearPendingLocked() {
        if (pendingHandle != null) pendingHandle.cancel();
        pendingHandle = null;
        pendingCallId = null;
        pendingToken = 0L;
        scheduledForEpochMs = null;
    }

    private void notifyListener(Snapshot snapshot, String eventType, String callId, String detail) {
        if (listener != null) {
            listener.onSchedulerChanged(snapshot, eventType, callId, detail);
        }
    }
}
