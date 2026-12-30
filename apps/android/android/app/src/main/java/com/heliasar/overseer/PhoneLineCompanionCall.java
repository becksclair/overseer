package com.heliasar.overseer;

import android.os.Bundle;
import android.telecom.Call;
import android.telecom.DisconnectCause;
import android.telecom.TelecomManager;
import java.util.UUID;

/**
 * The assistant's own call on a phone where another app is the phone app, as Telecom reports it.
 *
 * Every dial request carries a new random token, which Telecom hands back with the call. That token
 * alone tells the assistant's call from the owner's, so nothing else of a call has to be read. A
 * token that never comes back expires, and none survives the process.
 */
final class PhoneLineCompanionCall {
    private static final String EXTRA_TOKEN = "com.heliasar.overseer.extra.COMPANION_CALL_TOKEN";

    /** {@code telecomState} is a {@code Call.STATE_*}. The cause is null until the call has ended. */
    record Status(String callId, int telecomState, DisconnectCause disconnectCause) {
        boolean ended() {
            return telecomState == PhoneLineCallState.TELECOM_STATE_DISCONNECTED;
        }
    }

    /** The extras of a dial request, which Telecom keeps on the call. */
    static Bundle dialExtras(String token) {
        Bundle callExtras = new Bundle();
        callExtras.putString(EXTRA_TOKEN, token);
        Bundle extras = new Bundle();
        extras.putBundle(TelecomManager.EXTRA_OUTGOING_CALL_EXTRAS, callExtras);
        return extras;
    }

    /** Returns null for a call that was not dialled with {@link #dialExtras}. */
    static String tokenOf(Call.Details details) {
        Bundle callExtras = details.getIntentExtras();
        return callExtras != null ? callExtras.getString(EXTRA_TOKEN) : null;
    }

    private String armedCallId;
    private String armedToken;
    private long armedUntilMs;
    private Status status;
    private boolean live;
    private boolean inConference;

    /** Returns the token for the dial request of this call. */
    synchronized String arm(String callId, long nowMs) {
        armedCallId = callId;
        armedToken = UUID.randomUUID().toString();
        armedUntilMs = nowMs + PhoneLineCompanionGuard.DEFAULT_ARM_WINDOW_MS;
        status = null;
        live = false;
        inConference = false;
        return armedToken;
    }

    synchronized void disarm() {
        armedCallId = null;
        armedToken = null;
    }

    /** False while there is only the owner's own use of the phone, which this app leaves alone. */
    synchronized boolean isExpectedOrLive(long nowMs) {
        return (armedToken != null && nowMs <= armedUntilMs) || live;
    }

    /** Returns the id of the call that this token was made for, once, and null for any other call. */
    synchronized String claim(String token, int telecomState, DisconnectCause cause) {
        if (token == null || !token.equals(armedToken)) return null;
        String callId = armedCallId;
        disarm();
        status = new Status(callId, telecomState, null);
        live = true;
        // It can already have ended when Telecom hands it over.
        update(callId, telecomState, cause);
        return callId;
    }

    /** Returns the new status, or null if this is no longer the current call. */
    synchronized Status update(String callId, int telecomState, DisconnectCause cause) {
        if (status == null || !status.callId().equals(callId)) return null;
        boolean ended = telecomState == PhoneLineCallState.TELECOM_STATE_DISCONNECTED;
        status = new Status(callId, telecomState, ended ? cause : null);
        if (ended) live = false;
        return status;
    }

    /** The owner merged it with another call, or split them again. */
    synchronized void setInConference(String callId, boolean nextInConference) {
        if (status != null && status.callId().equals(callId)) inConference = nextInConference;
    }

    synchronized boolean isInConference(String callId) {
        return inConference && status.callId().equals(callId);
    }

    /** Telecom took the call back. What it said last stays readable. */
    synchronized void release() {
        live = false;
    }

    /**
     * What Telecom says of this call now, as a {@code Call.STATE_*}. Null if it never handed the call
     * over, or took it back while it was still going on.
     */
    synchronized Integer stateOf(String callId) {
        boolean isKnown = status != null && status.callId().equals(callId) && (live || status.ended());
        return isKnown ? status.telecomState() : null;
    }

    /** The current or last call, or null if Telecom never handed it over. */
    synchronized Status status() {
        return status;
    }
}
