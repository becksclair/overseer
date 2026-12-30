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
 * 5. Never hangs up "the call" of the phone once another one is there, see {@link #isOnlyOwnCallOpen}.
 * 6. Never lends the assistant's ears or mouth to a call of the owner, see {@link #hasLine}.
 * 7. On owner {@code takeOver()}, immediately drops ownership so Marta disconnects, the mic
 *    unmutes, and subsequent {@code ACTIVE} events for the same live cellular call never re-attach.
 */
final class PhoneLineCompanionGuard {
    static final long DEFAULT_ARM_WINDOW_MS = 15_000L;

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
        MANUAL_FALLBACK,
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
    private String manualFallbackReason;
    private long armExpiresAtMs;
    private int lastRinging = PRECISE_IDLE;
    private int lastForeground = PRECISE_IDLE;
    private int lastBackground = PRECISE_IDLE;
    /** From then on the radio's states can be those of a call of the owner. */
    private boolean otherCallSeen;
    /** Two calls were open at once, so the one in front can be either from then on. */
    private boolean twoCallsSeen;
    private boolean isRadioInSight = true;
    /** What Telecom said last of the assistant's call, as a {@code Call.STATE_*}. */
    private Integer telecomSaid;
    /** Telecom knows of the hold that the radio shows, so its word is not from before it. */
    private boolean isHoldKnown;
    /** A call left the front beside a held one, and Telecom has not spoken since. */
    private boolean isFrontUnclear;
    /** Counts what the radio and Telecom say, and the last count that nothing followed for a while. */
    private int words;
    private int settledWord = -1;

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

    /** The assistant's call as long as it is open, also after somebody else speaks on it. */
    synchronized String openCallId() {
        return callId;
    }

    synchronized String openPhoneNumber() {
        return phoneNumber;
    }

    /** The radio has shown nothing of this dial yet, or has shown it and nobody has picked up. */
    synchronized boolean isUnanswered() {
        return phase == Phase.ARMED || phase == Phase.DIALING;
    }

    /** Whether the radio has shown this call since it was dialled, or still has time to. */
    synchronized boolean isFollowing(String targetCallId, long nowMs) {
        return targetCallId.equals(callId) && (phase != Phase.ARMED || nowMs <= armExpiresAtMs);
    }

    /**
     * Whether hanging up "the call" of this phone can only mean the assistant's. A dial that the
     * radio has not shown in time may never have gone out, and then the call is somebody else's.
     */
    synchronized boolean isOnlyOwnCallOpen(long nowMs) {
        boolean isOpen = phase == Phase.ARMED ? nowMs <= armExpiresAtMs : phase != Phase.IDLE;
        return isOpen && !otherCallSeen;
    }

    /**
     * Notes a second call as soon as the radio shows one. The rest of a state waits its turn, and
     * the turn before it may be a hang-up.
     */
    synchronized void noteOtherCall(int ringingState, int backgroundState) {
        boolean isRinging = ringingState == PRECISE_INCOMING || ringingState == PRECISE_WAITING;
        if (phase != Phase.IDLE && (isRinging || !isIdleOrDisconnected(backgroundState))) {
            otherCallSeen = true;
        }
    }

    /**
     * Whether the assistant's call is the one that the phone's sound belongs to. Otherwise it is on
     * hold, and what is spoken on this phone is none of her business. {@code telecomState} is what
     * Telecom says of exactly her call, or null without its word. The radio cannot tell two calls
     * apart, so without Telecom she stays away from the phone's sound once there were two.
     *
     * The two report in any order. She has the line only if they agree, or if the radio did not take
     * up Telecom's word for a while, see {@link #settleLine}.
     */
    synchronized boolean hasLine(Integer telecomState) {
        if (telecomState == null) {
            return !twoCallsSeen && !isLive(lastBackground) && lastForeground != PRECISE_HOLDING;
        }
        return switch (telecomState) {
            case PhoneLineCallState.TELECOM_STATE_ACTIVE -> !isRadioAtOdds() || settledWord == words;
            case PhoneLineCallState.TELECOM_STATE_HOLDING,
                 PhoneLineCallState.TELECOM_STATE_DISCONNECTING,
                 PhoneLineCallState.TELECOM_STATE_DISCONNECTED -> false;
            // Telecom can be a moment behind the radio, which matters only beside another call.
            default -> !otherCallSeen;
        };
    }

    /** The radio shows something else than the assistant's call alone in front. */
    private boolean isRadioAtOdds() {
        if (!isRadioInSight) return false;
        boolean isFrontHers = lastForeground == PRECISE_ACTIVE && isHoldKnown;
        return isFrontUnclear || (isLive(lastBackground) && !isFrontHers);
    }

    /** What Telecom says of exactly the assistant's call. */
    synchronized void onTelecomState(int telecomState) {
        if (phase == Phase.IDLE || Integer.valueOf(telecomState).equals(telecomSaid)) return;
        telecomSaid = telecomState;
        words++;
        isFrontUnclear = false;
        noteWhetherHoldIsKnown();
    }

    private void noteWhetherHoldIsKnown() {
        boolean isHeld = telecomSaid != null && telecomSaid == PhoneLineCallState.TELECOM_STATE_HOLDING;
        isHoldKnown = isHeld || (isHoldKnown && isLive(lastBackground));
    }

    /**
     * The number of the last word, if she is only kept from the line because the radio does not agree
     * with Telecom. Null otherwise.
     */
    synchronized Integer wordToSettle(Integer telecomState) {
        boolean isWaiting = telecomState != null
            && telecomState == PhoneLineCallState.TELECOM_STATE_ACTIVE
            && !hasLine(telecomState);
        return isWaiting ? words : null;
    }

    /**
     * Nothing more came after this word for a while. Then Telecom is right, because only Telecom
     * knows whose call it is, and a radio that has gone quiet must not keep her on hold. Returns
     * whether that was still the last word.
     */
    synchronized boolean settleLine(int word) {
        if (word != words) return false;
        settledWord = word;
        return true;
    }

    /**
     * Nobody sees the radio for a while, and the owner can begin or take a call meanwhile. That is no
     * reason to put the assistant on hold: without a second call before or after, the one call is hers.
     */
    synchronized void noteRadioOutOfSight() {
        isRadioInSight = false;
        if (phase != Phase.IDLE) otherCallSeen = true;
    }

    /**
     * Telecom says that exactly this call is over. The radio cannot, while a call of the owner goes
     * on beside it.
     */
    synchronized Transition onOwnCallEnded(String endedCallId) {
        if (endedCallId == null || !endedCallId.equals(callId)) return Transition.ignore(phase);
        boolean isTakenOver = phase == Phase.TAKEN_OVER;
        Transition end = new Transition(
            ActionType.STOP_AND_END, callId, phoneNumber, PhoneLineCallState.STATE_ENDED, Phase.IDLE
        );
        resetLocked();
        return isTakenOver ? Transition.ignore(phase) : end;
    }

    /** True only while an Overseer-initiated outbound companion call is live and owned by Marta. */
    synchronized boolean isOverseerOwnedActive() {
        return phase == Phase.ACTIVE && callId != null;
    }

    synchronized boolean hasOverseerOwnedCall() {
        return (phase == Phase.ARMED || phase == Phase.DIALING || phase == Phase.ACTIVE)
            && callId != null;
    }

    /** True while an Overseer companion call is armed/live OR taken over / manual fallback and still live. */
    synchronized boolean hasActiveOrTakenOverCall() {
        return hasOverseerOwnedCall() || phase == Phase.TAKEN_OVER || phase == Phase.MANUAL_FALLBACK;
    }

    synchronized String manualFallbackReason() {
        return phase == Phase.MANUAL_FALLBACK ? manualFallbackReason : null;
    }

    /** True if the last observed cellular PreciseCallState indicates any live/ringing/held call. */
    synchronized boolean isCellularCallCurrentlyLive() {
        return !isAllIdleOrDisconnected(lastRinging, lastForeground, lastBackground);
    }

    /** Resets cached PreciseCallState when the companion observer is torn down. */
    synchronized void resetObservedCallState() {
        this.lastRinging = PRECISE_IDLE;
        this.lastForeground = PRECISE_IDLE;
        this.lastBackground = PRECISE_IDLE;
        this.isRadioInSight = false;
    }

    /**
     * Arms an Overseer-initiated outbound companion call immediately before Telecom dialing.
     * Fails closed (returns {@code false}) if a companion call is already active/taken over or if
     * any cellular call is currently non-idle.
     */
    synchronized boolean armOutboundCall(String nextCallId, String normalizedE164, long nowMs) {
        if (hasActiveOrTakenOverCall() || isCellularCallCurrentlyLive()) {
            return false;
        }
        this.phase = Phase.ARMED;
        this.callId = nextCallId;
        this.phoneNumber = normalizedE164;
        this.armExpiresAtMs = nowMs + armWindowMs;
        return true;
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
     * Transitions {@code MANUAL_FALLBACK -> TAKEN_OVER} without resetting mid-call, and stays
     * idempotent if already {@code TAKEN_OVER}.
     */
    synchronized TakeOverOutcome markTakenOver() {
        boolean owned = hasOverseerOwnedCall();
        boolean fromFallback = (phase == Phase.MANUAL_FALLBACK);
        String prevCallId = this.callId;
        String prevNumber = this.phoneNumber;
        if (owned || fromFallback) {
            this.phase = Phase.TAKEN_OVER;
            this.manualFallbackReason = null;
            return new TakeOverOutcome(true, prevCallId, prevNumber, this.phase);
        }
        if (phase == Phase.TAKEN_OVER) {
            return new TakeOverOutcome(false, prevCallId, prevNumber, Phase.TAKEN_OVER);
        }
        resetLocked();
        return new TakeOverOutcome(false, prevCallId, prevNumber, this.phase);
    }

    /**
     * Transitions an active/dialing/armed companion call to explicit {@code MANUAL_FALLBACK} when
     * native audio fails to attach or duplex stalls/dies mid-call. Detaches AI ownership immediately
     * so Marta never re-attaches while the user speaks directly, and blocks colliding dials until
     * the cellular call ends. Idempotent in {@code MANUAL_FALLBACK} and never resets {@code TAKEN_OVER}.
     */
    synchronized TakeOverOutcome markManualFallback(String reason) {
        String prevCallId = this.callId;
        String prevNumber = this.phoneNumber;
        if (phase == Phase.MANUAL_FALLBACK) {
            return new TakeOverOutcome(false, prevCallId, prevNumber, Phase.MANUAL_FALLBACK);
        }
        if (phase == Phase.TAKEN_OVER) {
            return new TakeOverOutcome(false, prevCallId, prevNumber, Phase.TAKEN_OVER);
        }
        boolean owned = hasOverseerOwnedCall();
        if (owned) {
            this.phase = Phase.MANUAL_FALLBACK;
            this.manualFallbackReason = (reason != null && !reason.isBlank()) ? reason : "manual_fallback";
            return new TakeOverOutcome(true, prevCallId, prevNumber, this.phase);
        }
        resetLocked();
        return new TakeOverOutcome(false, prevCallId, prevNumber, this.phase);
    }

    /**
     * Evaluates an authoritative {@code PreciseCallState} transition from Shizuku / priv-app.
     * Enforces strict personal-call isolation and never starts Marta without observing
     * {@code DIALING}/{@code ALERTING} followed by {@code ACTIVE}.
     */
    synchronized Transition onPreciseCallState(
        int ringingState,
        int foregroundState,
        int backgroundState,
        long nowMs
    ) {
        boolean isNews =
            !isRadioInSight || foregroundState != lastForeground || backgroundState != lastBackground;
        this.isRadioInSight = true;
        this.lastRinging = ringingState;
        this.lastForeground = foregroundState;
        this.lastBackground = backgroundState;
        noteWhetherHoldIsKnown();
        if (isNews) {
            words++;
            if (isLive(backgroundState) && foregroundState != PRECISE_ACTIVE) isFrontUnclear = true;
        }
        noteOtherCall(ringingState, backgroundState);
        if (phase != Phase.IDLE && isLive(foregroundState) && isLive(backgroundState)) {
            twoCallsSeen = true;
        }

        if (phase == Phase.IDLE) {
            // Unarmed: manual personal outbound calls and inbound calls are strictly ignored.
            return Transition.ignore(Phase.IDLE);
        }

        if (phase == Phase.TAKEN_OVER) {
            // Owner took over the call; keep Marta detached and block new dials until all-idle/disconnected.
            if (isAllIdleOrDisconnected(ringingState, foregroundState, backgroundState)) {
                resetLocked();
            }
            return Transition.ignore(phase);
        }

        if (phase == Phase.MANUAL_FALLBACK) {
            // Duplex fell back to manual; keep Marta detached until all-idle/disconnected, then
            // emit STOP_AND_END so foreground service/notification, wake lock, and call state clean up!
            if (isAllIdleOrDisconnected(ringingState, foregroundState, backgroundState)) {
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
            return Transition.ignore(phase);
        }

        // Expire stale ARMED tokens that never saw DIALING/ALERTING.
        if (phase == Phase.ARMED && nowMs > armExpiresAtMs) {
            resetLocked();
            return Transition.ignore(Phase.IDLE);
        }

        // Inbound ringing while ARMED immediately disarms so an incoming call can NEVER be adopted.
        boolean ringingIncoming =
            ringingState == PRECISE_INCOMING || ringingState == PRECISE_WAITING;
        if (phase == Phase.ARMED && ringingIncoming) {
            resetLocked();
            return Transition.ignore(Phase.IDLE);
        }

        // Disconnected/disconnecting while ARMED (e.g. failed dial or unrelated call ending) immediately disarms.
        if (phase == Phase.ARMED
                && (foregroundState == PRECISE_DISCONNECTED || foregroundState == PRECISE_DISCONNECTING)) {
            resetLocked();
            return Transition.ignore(Phase.IDLE);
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
            if (phase == Phase.ARMED) {
                // Disallow direct ARMED -> ACTIVE: an already-active personal call or newly answered
                // personal inbound call must NEVER trigger START_NATIVE_DUPLEX. Disarm immediately.
                resetLocked();
                return Transition.ignore(Phase.IDLE);
            }
            if (phase == Phase.DIALING) {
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

        if (phase == Phase.ACTIVE && isTerminalForeground(foregroundState) && isLive(backgroundState)) {
            // One call is still open, on hold with nothing in front of it. That can be the assistant's,
            // which comes back by itself a moment later. If hers is the one that ended, Telecom says so.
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
            // Still ARMED waiting for dialer to start dialing: ignore initial IDLE/NOT_VALID callback.
            return Transition.ignore(phase);
        }

        return Transition.ignore(phase);
    }

    private void resetLocked() {
        this.phase = Phase.IDLE;
        this.callId = null;
        this.phoneNumber = null;
        this.manualFallbackReason = null;
        this.armExpiresAtMs = 0L;
        this.otherCallSeen = false;
        this.twoCallsSeen = false;
        this.telecomSaid = null;
        this.isHoldKnown = false;
        this.isFrontUnclear = false;
    }

    private static boolean isAllIdleOrDisconnected(int ringingState, int foregroundState, int backgroundState) {
        return isIdleOrDisconnected(ringingState)
            && isIdleOrDisconnected(foregroundState)
            && isIdleOrDisconnected(backgroundState);
    }

    private static boolean isIdleOrDisconnected(int state) {
        return state == PRECISE_IDLE
            || state == PRECISE_DISCONNECTED
            || state == PRECISE_NOT_VALID;
    }

    private static boolean isLive(int state) {
        return !isTerminalForeground(state);
    }

    private static boolean isTerminalForeground(int state) {
        return state == PRECISE_IDLE
            || state == PRECISE_DISCONNECTED
            || state == PRECISE_DISCONNECTING
            || state == PRECISE_NOT_VALID;
    }
}
