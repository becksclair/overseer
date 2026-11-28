package com.heliasar.overseer;

import java.util.function.Supplier;

/**
 * Tracks a pending Android assistant invocation in-process so cold and warm launches share one
 * single-consumption, TTL-bounded, fail-closed auto-start decision while still suppressing
 * first-run prompts on rejected or slow assistant invocations.
 */
final class AssistantLaunchState {
    static final String ACTION_ASSIST = "android.intent.action.ASSIST";
    static final String ACTION_VOICE_COMMAND = "android.intent.action.VOICE_COMMAND";
    static final long TTL_MILLIS = 10_000L;
    static final long STARTUP_GRACE_MILLIS = 5_000L;

    record Preconditions(
        boolean resumed,
        boolean unlocked,
        boolean interactive,
        boolean enrolled,
        boolean microphoneGranted,
        boolean assistantRoleHeld,
        boolean updateInstallInProgress
    ) {
        boolean allowsAutoStart() {
            return resumed
                && unlocked
                && interactive
                && enrolled
                && microphoneGranted
                && assistantRoleHeld
                && !updateInstallInProgress;
        }
    }

    record Outcome(boolean invoked, boolean autoStart, long id) {
        static final Outcome NONE = new Outcome(false, false, 0L);
    }

    private long nextId = 1L;
    private long pendingId;
    private String pendingAction;
    private long recordedAtMs = -1L;
    private boolean autoStartEligible;
    private long startupGraceUntilMs = -1L;

    static boolean isAssistantAction(String action) {
        return ACTION_ASSIST.equals(action) || ACTION_VOICE_COMMAND.equals(action);
    }

    synchronized boolean recordIntent(
        String action,
        boolean launchedFromHistory,
        boolean recreatedFromSavedState,
        long nowMs
    ) {
        if (!isAssistantAction(action) || launchedFromHistory || recreatedFromSavedState) {
            clear();
            return false;
        }
        pendingId = nextId++;
        pendingAction = action;
        recordedAtMs = nowMs;
        autoStartEligible = true;
        startupGraceUntilMs = -1L;
        return true;
    }

    synchronized Outcome validateForResume(Supplier<Preconditions> preconditions, long nowMs) {
        if (pendingAction == null) return Outcome.NONE;
        if (autoStartEligible) {
            if (!isAutoStartFresh(nowMs)) {
                autoStartEligible = false;
            } else {
                Preconditions evaluated = preconditions == null ? null : preconditions.get();
                if (evaluated == null || !evaluated.allowsAutoStart()) {
                    autoStartEligible = false;
                }
            }
        }
        return new Outcome(true, autoStartEligible, pendingId);
    }

    synchronized Outcome consume(Supplier<Preconditions> preconditions, long nowMs) {
        return consume(null, preconditions, nowMs);
    }

    synchronized Outcome consume(Long expectedId, Supplier<Preconditions> preconditions, long nowMs) {
        if (expectedId != null && (pendingAction == null || pendingId != expectedId)) {
            return Outcome.NONE;
        }
        Outcome outcome = validateForResume(preconditions, nowMs);
        pendingId = 0L;
        pendingAction = null;
        recordedAtMs = -1L;
        autoStartEligible = false;
        if (outcome.autoStart()) {
            startupGraceUntilMs = nowMs + STARTUP_GRACE_MILLIS;
        }
        return outcome;
    }

    synchronized boolean isBusyForUpdates(long nowMs) {
        if (pendingAction != null && autoStartEligible && isAutoStartFresh(nowMs)) return true;
        if (startupGraceUntilMs < 0L) return false;
        if (nowMs >= startupGraceUntilMs - STARTUP_GRACE_MILLIS && nowMs <= startupGraceUntilMs) {
            return true;
        }
        startupGraceUntilMs = -1L;
        return false;
    }

    synchronized void clear() {
        pendingId = 0L;
        pendingAction = null;
        recordedAtMs = -1L;
        autoStartEligible = false;
        startupGraceUntilMs = -1L;
    }

    private boolean isAutoStartFresh(long nowMs) {
        if (pendingAction == null || recordedAtMs < 0L) return false;
        long elapsed = nowMs - recordedAtMs;
        return elapsed >= 0L && elapsed <= TTL_MILLIS;
    }
}
