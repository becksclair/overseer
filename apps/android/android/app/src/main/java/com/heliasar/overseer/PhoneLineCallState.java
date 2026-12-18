package com.heliasar.overseer;

import java.time.Instant;
import java.util.Objects;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Authoritative cellular call state model and fail-safe state tracker.
 *
 * CRITICAL GATE (#19/#20): Cellular call state transitions ONLY from Android {@code InCallService}
 * or {@code TelephonyCallback} cellular call lifecycle events — NEVER from USB audio endpoint or
 * headset connection events.
 */
final class PhoneLineCallState {
    static final String STATE_IDLE = "idle";
    static final String STATE_RINGING = "ringing";
    static final String STATE_DIALING = "dialing";
    static final String STATE_ACTIVE = "active";
    static final String STATE_ENDED = "ended";

    static final String DIRECTION_INBOUND = "inbound";
    static final String DIRECTION_OUTBOUND = "outbound";

    // Mirror of Android Call.STATE_* integer constants so pure JVM unit tests do not require
    // Android framework stubs.
    static final int TELECOM_STATE_NEW = 0;
    static final int TELECOM_STATE_DIALING = 1;
    static final int TELECOM_STATE_RINGING = 2;
    static final int TELECOM_STATE_HOLDING = 3;
    static final int TELECOM_STATE_ACTIVE = 4;
    static final int TELECOM_STATE_DISCONNECTED = 7;
    static final int TELECOM_STATE_SELECT_PHONE_ACCOUNT = 8;
    static final int TELECOM_STATE_CONNECTING = 9;
    static final int TELECOM_STATE_DISCONNECTING = 10;
    static final int TELECOM_STATE_PULLING_CALL = 11;
    static final int TELECOM_STATE_AUDIO_PROCESSING = 12;
    static final int TELECOM_STATE_SIMULATED_RINGING = 13;

    // Mirror of TelephonyManager.CALL_STATE_* integer constants.
    static final int TELEPHONY_CALL_STATE_IDLE = 0;
    static final int TELEPHONY_CALL_STATE_RINGING = 1;
    static final int TELEPHONY_CALL_STATE_OFFHOOK = 2;

    record Snapshot(
        String callId,
        String state,
        String direction,
        String callerNumber,
        String callerDisplayName,
        String audioRoute,
        boolean hasDialerRole,
        boolean usbHeadsetConnected,
        long connectTimeMillis,
        String disconnectCauseLabel,
        long timestampMs
    ) {
        /** Serializes strictly to the protocol {@code phoneLineCallStateEventSchema} shape. */
        JSONObject toProtocolJson() throws JSONException {
            JSONObject obj = new JSONObject();
            obj.put("callId", callId != null ? callId : JSONObject.NULL);
            obj.put("state", state);
            obj.put("direction", direction != null ? direction : JSONObject.NULL);
            obj.put("callerNumber", callerNumber != null ? callerNumber : JSONObject.NULL);
            if (audioRoute != null && !audioRoute.isBlank()) {
                obj.put("audioRoute", audioRoute);
            }
            obj.put("hasDialerRole", hasDialerRole);
            obj.put("usbHeadsetConnected", usbHeadsetConnected);
            obj.put("timestamp", Instant.ofEpochMilli(timestampMs).toString());
            return obj;
        }

        /** Stable key of protocol fields (excluding timestamp) used to deduplicate uploads/events. */
        String protocolContentKey() {
            return String.valueOf(callId)
                + "|" + state
                + "|" + direction
                + "|" + callerNumber
                + "|" + audioRoute
                + "|" + hasDialerRole
                + "|" + usbHeadsetConnected;
        }
    }

    private PhoneLineCallState() {}

    static String mapInCallState(int callState) {
        return switch (callState) {
            case TELECOM_STATE_RINGING, TELECOM_STATE_SIMULATED_RINGING -> STATE_RINGING;
            case TELECOM_STATE_DIALING, TELECOM_STATE_CONNECTING,
                 TELECOM_STATE_SELECT_PHONE_ACCOUNT, TELECOM_STATE_PULLING_CALL -> STATE_DIALING;
            case TELECOM_STATE_ACTIVE, TELECOM_STATE_HOLDING, TELECOM_STATE_AUDIO_PROCESSING -> STATE_ACTIVE;
            case TELECOM_STATE_DISCONNECTED, TELECOM_STATE_DISCONNECTING -> STATE_ENDED;
            // TELECOM_STATE_NEW stays idle until Telecom resolves incoming RINGING vs outgoing DIALING.
            default -> STATE_IDLE;
        };
    }

    static String mapTelephonyState(int telephonyState) {
        return switch (telephonyState) {
            case TELEPHONY_CALL_STATE_RINGING -> STATE_RINGING;
            case TELEPHONY_CALL_STATE_OFFHOOK -> STATE_ACTIVE;
            default -> STATE_IDLE;
        };
    }

    /**
     * Tracks authoritative cellular call state separately from USB audio/role metadata so
     * audio route updates can never fabricate or override cellular call state.
     */
    static final class Tracker {
        private String callId;
        private String state = STATE_IDLE;
        private String direction;
        private String callerNumber;
        private String callerDisplayName;
        private String audioRoute;
        private boolean hasDialerRole;
        private boolean usbHeadsetConnected;
        private long connectTimeMillis;
        private String disconnectCauseLabel;
        private long timestampMs;

        Tracker(long initialTimestampMs) {
            this.timestampMs = initialTimestampMs;
        }

        synchronized Snapshot snapshot() {
            return new Snapshot(
                callId,
                state,
                direction,
                callerNumber,
                callerDisplayName,
                audioRoute,
                hasDialerRole,
                usbHeadsetConnected,
                connectTimeMillis,
                disconnectCauseLabel,
                timestampMs
            );
        }

        /** Updates cellular call state from {@code InCallService} lifecycle callbacks. */
        synchronized Snapshot updateFromInCall(
            String nextCallId,
            int telecomState,
            String nextDirection,
            String rawHandle,
            String nextDisplayName,
            long nextConnectTimeMillis,
            String nextDisconnectCauseLabel,
            long nowMs
        ) {
            this.callId = nextCallId;
            this.state = mapInCallState(telecomState);
            this.direction = nextDirection;
            this.callerNumber = PhoneLineNumberNormalizer.normalizeE164(rawHandle);
            this.callerDisplayName = (nextDisplayName != null && !nextDisplayName.isBlank())
                ? nextDisplayName.trim()
                : null;
            this.connectTimeMillis = nextConnectTimeMillis;
            this.disconnectCauseLabel = nextDisconnectCauseLabel;
            this.timestampMs = nowMs;
            return snapshot();
        }

        /** Transitions to idle when all {@code InCallService} calls are removed. */
        synchronized Snapshot clearToIdle(long nowMs) {
            this.callId = null;
            this.state = STATE_IDLE;
            this.direction = null;
            this.callerNumber = null;
            this.callerDisplayName = null;
            this.connectTimeMillis = 0L;
            this.disconnectCauseLabel = null;
            this.timestampMs = nowMs;
            return snapshot();
        }

        /**
         * Updates cellular call state from {@code TelephonyCallback} fallback when
         * {@code InCallService} is not bound.
         */
        synchronized Snapshot updateFromTelephonyFallback(
            int telephonyState,
            String fallbackCallId,
            String rawCallerNumber,
            long nowMs
        ) {
            String mapped = mapTelephonyState(telephonyState);
            if (STATE_IDLE.equals(mapped)) {
                if (STATE_RINGING.equals(this.state) || STATE_ACTIVE.equals(this.state) || STATE_DIALING.equals(this.state)) {
                    this.state = STATE_ENDED;
                    this.timestampMs = nowMs;
                    return snapshot();
                }
                return clearToIdle(nowMs);
            }
            boolean startingNewCall = this.callId == null
                || STATE_IDLE.equals(this.state)
                || STATE_ENDED.equals(this.state);
            if (startingNewCall) {
                this.callId = fallbackCallId;
                this.direction = STATE_RINGING.equals(mapped) ? DIRECTION_INBOUND : DIRECTION_OUTBOUND;
                this.callerNumber = null;
                this.callerDisplayName = null;
                this.connectTimeMillis = STATE_ACTIVE.equals(mapped) ? nowMs : 0L;
                this.disconnectCauseLabel = null;
            } else if (STATE_ACTIVE.equals(mapped) && this.connectTimeMillis == 0L) {
                this.connectTimeMillis = nowMs;
            }
            this.state = mapped;
            String normalized = PhoneLineNumberNormalizer.normalizeE164(rawCallerNumber);
            if (normalized != null) {
                this.callerNumber = normalized;
            }
            this.timestampMs = nowMs;
            return snapshot();
        }

        /**
         * Updates audio route / USB headset / role metadata ONLY.
         * Never transitions cellular call state, callId, direction, or callerNumber.
         */
        synchronized boolean updateAudioAndRoleMetadata(
            String nextAudioRoute,
            boolean nextUsbHeadsetConnected,
            boolean nextHasDialerRole,
            long nowMs
        ) {
            boolean changed = !Objects.equals(this.audioRoute, nextAudioRoute)
                || this.usbHeadsetConnected != nextUsbHeadsetConnected
                || this.hasDialerRole != nextHasDialerRole;
            if (!changed) return false;
            this.audioRoute = nextAudioRoute;
            this.usbHeadsetConnected = nextUsbHeadsetConnected;
            this.hasDialerRole = nextHasDialerRole;
            this.timestampMs = nowMs;
            return true;
        }
    }
}
