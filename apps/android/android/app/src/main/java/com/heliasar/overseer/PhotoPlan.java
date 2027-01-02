package com.heliasar.overseer;

/**
 * When to press the shutter. The phone keeps this time itself, because speech reaches the people in front
 * of it with a delay that varies. All times are milliseconds of one clock.
 */
final class PhotoPlan {
    enum Phase { WAITING, COUNTING, SHOOT, GAVE_UP }

    /** `left`: seconds to go while counting. */
    record Step(Phase phase, int left) {}

    /** A face is lost for a moment when someone blinks, turns or lifts a hand. */
    private static final long FLICKER_MS = 700;

    private final Integer people;
    private final long settleMs;
    private final long countdownMs;
    private final long giveUpAt;
    private long goodSince = -1;
    private long goodAt = -1;
    private long countingSince = -1;

    /** Without `people` the countdown starts at once. */
    PhotoPlan(Integer people, long settleMs, int countdownSeconds, long waitMs, long now) {
        this.people = people;
        this.settleMs = settleMs;
        this.countdownMs = countdownSeconds * 1_000L;
        this.giveUpAt = now + waitMs;
        if (people == null) countingSince = now;
    }

    /** `whole`: how many people have their whole head in the picture. */
    void seen(int whole, long now) {
        if (people == null || countingSince >= 0) return;
        if (whole >= people) {
            if (goodSince < 0) goodSince = now;
            goodAt = now;
        } else if (now - goodAt > FLICKER_MS) goodSince = -1;
    }

    Step at(long now) {
        if (countingSince < 0) {
            // No frame for a while proves nothing about now.
            boolean good = goodSince >= 0 && now - goodAt <= FLICKER_MS;
            if (good && now - goodSince >= settleMs) countingSince = now;
            else return new Step(now >= giveUpAt && !good ? Phase.GAVE_UP : Phase.WAITING, 0);
        }
        long left = countingSince + countdownMs - now;
        return left <= 0 ? new Step(Phase.SHOOT, 0) : new Step(Phase.COUNTING, (int) Math.ceilDiv(left, 1_000));
    }

    /** When `at` can next say something else, apart from what is seen meanwhile. */
    long nextAt(long now) {
        if (countingSince < 0) return now + 100;
        long left = countingSince + countdownMs - now;
        return now + Math.max(0, left - (Math.ceilDiv(left, 1_000) - 1) * 1_000);
    }
}
