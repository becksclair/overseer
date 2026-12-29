package com.heliasar.overseer;

import org.json.JSONException;
import org.json.JSONObject;

/** How long the command stream pauses before it tries again. It gives up only with the pairing. */
final class PhoneLineRetry {
    private static final long FIRST_PAUSE_MS = 1_000L;
    private static final long LONGEST_PAUSE_MS = 15_000L;
    private static final long REFUSED_PAUSE_MS = 60_000L;
    /** One refusal can be a daemon that is still starting or a setting that is about to change back. */
    private static final int REFUSALS_THAT_COUNT = 3;

    private int failures;
    private int refusals;

    /** The daemon itself says no. A proxy or tunnel in between answers with another body. */
    static boolean isRefusal(int status, String body) {
        if (status != 401 && status != 403) return false;
        try {
            String code = new JSONObject(body).getJSONObject("error").getString("code");
            return "unauthorized".equals(code) || "forbidden".equals(code);
        } catch (JSONException otherAnswer) {
            return false;
        }
    }

    void reset() {
        failures = 0;
        refusals = 0;
    }

    /** Something changed, such as the network or a ringing call, so the next pauses are short again. */
    void hurry() {
        failures = 0;
    }

    static long pauseMs(int earlierFailures) {
        return Math.min(FIRST_PAUSE_MS << Math.min(earlierFailures, 4), LONGEST_PAUSE_MS);
    }

    long pauseAfterFailure() {
        return pauseMs(failures++);
    }

    long pauseAfterRefusal() {
        refusals++;
        return REFUSED_PAUSE_MS;
    }

    /** The daemon keeps saying that this phone is not its line. */
    boolean isTurnedAway() {
        return refusals >= REFUSALS_THAT_COUNT;
    }
}
