package com.heliasar.overseer;

import java.util.HashMap;
import java.util.Map;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * How a cellular call ended, as far as this phone can tell. What it does not know stays null, and
 * the daemon then says so instead of guessing.
 */
record PhoneLineCallEnd(Boolean rang, String cause, String hungUpBy) {
    /** A hand on this phone, or on something connected to it. */
    static final String BY_OWNER = "owner";
    /** A command of the daemon. */
    static final String BY_SERVICE = "service";
    /** This app itself, because the assistant had no sound on the call. */
    static final String BY_APP = "app";

    // Mirror of android.telecom.DisconnectCause, so that JVM tests do not need the framework.
    static final int CAUSE_UNKNOWN = 0;
    static final int CAUSE_ERROR = 1;
    static final int CAUSE_LOCAL = 2;
    static final int CAUSE_REMOTE = 3;
    static final int CAUSE_CANCELED = 4;
    static final int CAUSE_MISSED = 5;
    static final int CAUSE_REJECTED = 6;
    static final int CAUSE_BUSY = 7;
    static final int CAUSE_RESTRICTED = 8;

    /** Matches the protocol {@code phoneLineCallEndSchema}. */
    JSONObject toProtocolJson() throws JSONException {
        JSONObject obj = new JSONObject();
        if (rang != null) obj.put("rang", rang.booleanValue());
        if (cause != null) obj.put("cause", cause);
        if (hungUpBy != null) obj.put("hungUpBy", hungUpBy);
        return obj;
    }

    /**
     * Null while the call goes on. It is already reported as over while it disconnects. Only a
     * hang-up on this side goes through that state, and Telecom gives its cause later.
     */
    static Integer causeIn(int telecomState, Integer code) {
        return switch (telecomState) {
            case PhoneLineCallState.TELECOM_STATE_DISCONNECTING -> Integer.valueOf(CAUSE_LOCAL);
            case PhoneLineCallState.TELECOM_STATE_DISCONNECTED -> code;
            default -> null;
        };
    }

    static String causeName(int code) {
        return switch (code) {
            case CAUSE_UNKNOWN -> "unknown";
            case CAUSE_ERROR -> "error";
            case CAUSE_LOCAL -> "local";
            case CAUSE_REMOTE -> "remote";
            case CAUSE_CANCELED -> "canceled";
            case CAUSE_MISSED -> "missed";
            case CAUSE_REJECTED -> "rejected";
            case CAUSE_BUSY -> "busy";
            case CAUSE_RESTRICTED -> "restricted";
            default -> "other";
        };
    }

    /** Any other cause ended the call elsewhere, whoever was about to hang up here. */
    private static boolean canBeFromHere(Integer cause) {
        return cause == null || cause == CAUSE_LOCAL || cause == CAUSE_CANCELED || cause == CAUSE_UNKNOWN;
    }

    /** Collects what is known of each call while it goes on. A second one can come in between. */
    static final class Recorder {
        private static final class Known {
            private Boolean rang;
            private String hungUpBy;
        }

        private final Map<String, Known> calls = new HashMap<>();

        /** A call that is dialling does not ring yet, and one that connects at once never did. */
        synchronized void dialing(String callId, boolean rings) {
            Known call = of(callId);
            if (rings || call.rang == null) call.rang = rings;
        }

        /**
         * Noted before the hang-up, because its end can be reported before the request returns.
         * Whoever came first ended the call.
         */
        synchronized void hangingUp(String callId, String by) {
            Known call = of(callId);
            if (call.hungUpBy == null) call.hungUpBy = by;
        }

        /** The call did not take the hang-up and goes on. */
        synchronized void notHungUp(String callId) {
            Known call = calls.get(callId);
            if (call != null) call.hungUpBy = null;
        }

        /**
         * {@code cause} is a {@code DisconnectCause} code, or null if Telecom gave none. Telecom says
         * LOCAL whoever hung up on this side, so without a request of ours it was the owner.
         */
        synchronized PhoneLineCallEnd ended(String callId, Integer cause) {
            Known call = calls.get(callId);
            Boolean rang = call != null ? call.rang : null;
            String by = call != null && canBeFromHere(cause) ? call.hungUpBy : null;
            if (by == null && cause != null && cause == CAUSE_LOCAL) by = BY_OWNER;
            if (rang == null && cause == null && by == null) return null;
            return new PhoneLineCallEnd(rang, cause != null ? causeName(cause) : null, by);
        }

        /** Once its end has been told. */
        synchronized void forget(String callId) {
            calls.remove(callId);
        }

        private Known of(String callId) {
            return calls.computeIfAbsent(callId, id -> new Known());
        }
    }
}
