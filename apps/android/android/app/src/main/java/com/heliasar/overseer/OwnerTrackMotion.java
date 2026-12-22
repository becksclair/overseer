package com.heliasar.overseer;

/**
 * Pure animation state for the owner reticle. Follows one track smoothly, plays a short
 * acquisition when a track first appears and never moves the reticle from one track to another.
 */
final class OwnerTrackMotion {
    static final long ACQUIRE_MS = 180L;
    /** A track that returns within this window resumes in place without acquiring again. */
    static final long REACQUIRE_AFTER_MS = 500L;
    private static final double FOLLOW_TIME_CONSTANT_MS = 45.0;
    private static final float SETTLED_FRACTION = 0.002f;

    /** Current rect (left, top, right, bottom) and eased acquisition progress in [0, 1]. */
    record Pose(float[] rect, float acquisition) {}

    private String trackId;
    private boolean visible;
    private float[] current;
    private float[] target;
    private long expiresAtMs;
    private long acquiredAtMs;
    private long lastStepMs;
    private long hiddenAtMs;

    void show(String nextTrackId, float[] rect, long expiresAt, long nowMs, boolean animate) {
        boolean sameTrack = nextTrackId.equals(trackId);
        boolean following = step(nowMs) != null && sameTrack && animate;
        boolean resuming = sameTrack && nowMs - hiddenAtMs < REACQUIRE_AFTER_MS;

        target = rect.clone();
        if (!following) {
            current = rect.clone();
            if (!sameTrack || (!visible && !resuming)) acquiredAtMs = nowMs;
            if (!animate) acquiredAtMs = nowMs - ACQUIRE_MS;
        }
        trackId = nextTrackId;
        expiresAtMs = expiresAt;
        lastStepMs = nowMs;
        visible = true;
    }

    void clear(long nowMs) {
        if (!visible) return;
        visible = false;
        hiddenAtMs = Math.min(nowMs, expiresAtMs);
    }

    /** Advances to {@code nowMs}; returns null when nothing may be drawn. */
    Pose step(long nowMs) {
        if (visible && nowMs >= expiresAtMs) clear(nowMs);
        if (!visible) return null;

        long elapsed = Math.max(0L, nowMs - lastStepMs);
        lastStepMs = nowMs;
        float blend = (float) (1.0 - Math.exp(-elapsed / FOLLOW_TIME_CONSTANT_MS));
        for (int i = 0; i < 4; i++) current[i] += (target[i] - current[i]) * blend;

        float progress = Math.min(1f, Math.max(0f, (nowMs - acquiredAtMs) / (float) ACQUIRE_MS));
        float remaining = 1f - progress;
        return new Pose(current.clone(), 1f - remaining * remaining * remaining);
    }

    boolean isSettled(long nowMs) {
        if (!visible) return true;
        if (nowMs - acquiredAtMs < ACQUIRE_MS) return false;
        float tolerance = SETTLED_FRACTION * Math.max(target[2] - target[0], target[3] - target[1]);
        for (int i = 0; i < 4; i++) {
            if (Math.abs(target[i] - current[i]) > tolerance) return false;
        }
        return true;
    }
}
