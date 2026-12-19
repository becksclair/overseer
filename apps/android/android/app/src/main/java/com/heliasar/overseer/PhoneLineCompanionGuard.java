package com.heliasar.overseer;

/**
 * Pure-Java personal-call safety guard and {@code PreciseCallState} state machine for
 * {@code outbound_companion} mode (no {@code ROLE_DIALER}).
 *
 * Critical personal-call safety invariants:
 * 1. NEVER intercepts or attaches Marta to inbound calls ({@code INCOMING}/{@code WAITING}).
 * 2. NEVER intercepts or attaches Marta to manual personal outbound calls placed by the user.
 * 3. Arms an explicit Overseer-owned outbound token ONLY when {@code place_call} is dispatched by
 *    Overseer, with a bounded arming window.
 * 4. Keeps Marta silent during {@code DIALING}/{@code ALERTING} ringback and triggers native
 *    duplex ONLY when {@code PreciseCallState} foreground transitions to {@code ACTIVE} (1).
 * 5. On owner {@code takeOver()}, immediately drops ownership so Marta disconnects, the mic
 *    unmutes, and subsequent {@code ACTIVE} events for the same live cellular call never re-attach.
 */
final class PhoneLineCompanionGuard {
    static final long DEFAULT_ARM_WINDOW_MS = 60_000L;

    // Mirrors of android.telephony.PreciseCallState.PRECISE_CALL_STATE_* constants for pure JVM tests.
    static final int PRECISE_NOT_VALID = -1;
    static final int PRECISE_IDLE = 0;
    static final int PRECISE_ACTIVE = 1;
    static final int PRECISE_HOLDING = 2;
    static final int PRECISE_DIALING = 3;
    static final int PRECISE_ALERTING = 4;
    static final int PRECISE_INCOMING = 5;
    static final int PRECISE_WAITING = 6;
    static final int PRECISE_DISCONNECTED = 7;
    static final int PRECISE_DISCONNECTING = 8;

    enum Phase {
        IDLE,
        ARMED,
        DIALING,
        ACTIVE,
        TAKEN_OVER,
    }

    enum ActionType {
        IGNORE,
        REPORT_DIALING,
        START_NATIVE_DUPLEX,
        STOP_AND_END,
    }

    record Transition(
        ActionType action,
        String callId,
        String phoneNumber,
        String mappedCallState,
        Phase phase
    ) {
        static Transition ignore(Phase phase) {
            return new Transition(ActionType.IGNORE, null, null, null, phase);
        }
    }

    record TakeOverOutcome(
        boolean hadOwnedCall,
        String callId,
        String phoneNumber,
        Phase phase
    ) {}

    private final long armWindowMs;
    private Phase phase = Phase.IDLE;
    private String callId;
    private String phoneNumber;
    private long armExpiresAtMs;

    PhoneLineCompanionGuard() {
        this(DEFAULT_ARM_WINDOW_MS);
    }

    PhoneLineCompanionGuard(long armWindowMs) {
        this.armWindowMs = Math.max(1_000L, armWindowMs);
    }

    /** Maps a {@code PreciseCallState} foreground integer to canonical protocol call state. */
    static String mapPreciseForegroundState(int foregroundState) {
        return switch (foregroundState) {
            case PRECISE_DIALING, PRECISE_ALERTING -> PhoneLineCallState.STATE_DIALING;
            case PRECISE_ACTIVE, PRECISE_HOLDING -> PhoneLineCallState.STATE_ACTIVE;
            case PRECISE_DISCONNECTING, PRECISE_DISCONNECTED -> PhoneLineCallState.STATE_ENDED;
            default -> PhoneLineCallState.STATE_IDLE;
        };
    }

    synchronized Phase phase() {
        return phase;
    }

    synchronized String activeCallId() {
        return (phase == Phase.ARMED || phase == Phase.DIALING || phase == Phase.ACTIVE)
            ? callId
            : null;
    }

    synchronized String activePhoneNumber() {
        return (phase == Phase.ARMED || phase == Phase.DIALING || phase == Phase.ACTIVE)
            ? phoneNumber
            : null;
    }

    /** True only while an Overseer-initiated outbound companion call is live and owned by Marta. */
    synchronized boolean isOverseerOwnedActive() {
        return phase == Phase.ACTIVE && callId != null;
    }

    synchronized boolean hasOverseerOwnedCall() {
        return (phase == Phase.ARMED || phase == Phase.DIALING || phase == Phase.ACTIVE)
            && callId != null;
    }

    /** Arms an Overseer-initiated outbound companion call immediately before Telecom dialing. */
    synchronized void armOutboundCall(String nextCallId, String normalizedE164, long nowMs) {
        this.phase = Phase.ARMED;
        this.callId = nextCallId;
        this.phoneNumber = normalizedE164;
        this.armExpiresAtMs = nowMs + armWindowMs;
    }

    /** Clears an armed token if Telecom dialing itself failed synchronously. */
    synchronized void disarmIfCallMatches(String targetCallId) {
        if (targetCallId == null || targetCallId.equals(this.callId)) {
            resetLocked();
        }
    }

    /**
     * Releases Overseer ownership immediately on Take Over so Marta drops off while the cellular
     * call remains alive and subsequent {@code ACTIVE} events never re-attach.
     */
    synchronized TakeOverOutcome markTakenOver() {
        boolean owned = hasOverseerOwnedCall();
        String prevCallId = this.callId;
        String prevNumber = this.phoneNumber;
        if (owned) {
            this.phase = Phase.TAKEN_OVER;
        } else {
            resetLocked();
        }
        return new TakeOverOutcome(owned, prevCallId, prevNumber, this.phase);
    }

    /**
     * Evaluates an authoritative {@code PreciseCallState} transition from Shizuku / priv-app.
     * Enforces strict personal-call isolation and never starts Marta before {@code ACTIVE}.
     */
    synchronized Transition onPreciseCallState(
        int ringingState,
        int foregroundState,
        int backgroundState,
        long nowMs
    ) {
        if (phase == Phase.IDLE) {
            // Unarmed: manual personal outbound calls and inbound calls are strictly ignored.
            return Transition.ignore(Phase.IDLE);
        }

        if (phase == Phase.TAKEN_OVER) {
            // Owner took over the call; keep Marta detached until the cellular call fully ends.
            if (isTerminalForeground(foregroundState) && isIdleRinging(ringingState)
                    && isTerminalBackground(backgroundState)) {
                resetLocked();
            }
            return Transition.ignore(phase);
        }

        // Expire stale ARMED tokens that never saw DIALING/ALERTING/ACTIVE.
        if (phase == Phase.ARMED && nowMs > armExpiresAtMs) {
            resetLocked();
            return Transition.ignore(Phase.IDLE);
        }

        // Inbound ringing while ARMED must never hijack an incoming call.
        boolean ringingIncoming =
            ringingState == PRECISE_INCOMING || ringingState == PRECISE_WAITING;
        if (phase == Phase.ARMED && ringingIncoming
                && foregroundState != PRECISE_DIALING
                && foregroundState != PRECISE_ALERTING) {
            return Transition.ignore(phase);
        }

        if (foregroundState == PRECISE_DIALING || foregroundState == PRECISE_ALERTING) {
            if (phase == Phase.ARMED || phase == Phase.DIALING) {
                phase = Phase.DIALING;
                return new Transition(
                    ActionType.REPORT_DIALING,
                    callId,
                    phoneNumber,
                    PhoneLineCallState.STATE_DIALING,
                    phase
                );
            }
            return Transition.ignore(phase);
        }

        if (foregroundState == PRECISE_ACTIVE) {
            if (phase == Phase.ARMED || phase == Phase.DIALING) {
                // Reject if an inbound call just answered before we ever saw outbound DIALING/ALERTING
                // AND the arming window was invalid; while ARMED for an Overseer place_call, some
                // fast carriers jump straight to ACTIVE, so allow ARMED -> ACTIVE when not ringing.
                if (phase == Phase.ARMED && ringingIncoming) {
                    return Transition.ignore(phase);
                }
                phase = Phase.ACTIVE;
                return new Transition(
                    ActionType.START_NATIVE_DUPLEX,
                    callId,
                    phoneNumber,
                    PhoneLineCallState.STATE_ACTIVE,
                    phase
                );
            }
            // Already ACTIVE: ignore duplicate ACTIVE notifications.
            return Transition.ignore(phase);
        }

        if (foregroundState == PRECISE_HOLDING) {
            // Keep ownership without restarting duplex while held.
            return Transition.ignore(phase);
        }

        if (isTerminalForeground(foregroundState)) {
            if (phase == Phase.DIALING || phase == Phase.ACTIVE) {
                String endedCallId = this.callId;
                String endedNumber = this.phoneNumber;
                String mapped = mapPreciseForegroundState(foregroundState);
                resetLocked();
                return new Transition(
                    ActionType.STOP_AND_END,
                    endedCallId,
                    endedNumber,
                    mapped,
                    Phase.IDLE
                );
            }
            // Still ARMED waiting for dialer to start dialing: ignore initial IDLE callback.
            return Transition.ignore(phase);
        }

        return Transition.ignore(phase);
    }

    private void resetLocked() {
        this.phase = Phase.IDLE;
        this.callId = null;
        this.phoneNumber = null;
        this.armExpiresAtMs = 0L;
    }

    private static boolean isTerminalForeground(int state) {
        return state == PRECISE_IDLE
            || state == PRECISE_DISCONNECTED
            || state == PRECISE_DISCONNECTING
            || state == PRECISE_NOT_VALID;
    }

    private static boolean isTerminalBackground(int state) {
        return state == PRECISE_IDLE
            || state == PRECISE_DISCONNECTED
            || state == PRECISE_DISCONNECTING
            || state == PRECISE_NOT_VALID;
    }

    private static boolean isIdleRinging(int state) {
        return state == PRECISE_IDLE
            || state == PRECISE_DISCONNECTED
            || state == PRECISE_NOT_VALID;
    }
}
