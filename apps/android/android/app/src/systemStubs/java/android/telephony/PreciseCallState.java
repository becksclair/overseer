package android.telephony;

/**
 * Compile-time stub for Android's {@code @SystemApi} {@code PreciseCallState} (API 30+).
 * Never packaged into the APK; at runtime ART resolves the platform class from framework.jar.
 */
public final class PreciseCallState {
    public static final int PRECISE_CALL_STATE_NOT_VALID = -1;
    public static final int PRECISE_CALL_STATE_IDLE = 0;
    public static final int PRECISE_CALL_STATE_ACTIVE = 1;
    public static final int PRECISE_CALL_STATE_HOLDING = 2;
    public static final int PRECISE_CALL_STATE_DIALING = 3;
    public static final int PRECISE_CALL_STATE_ALERTING = 4;
    public static final int PRECISE_CALL_STATE_INCOMING = 5;
    public static final int PRECISE_CALL_STATE_WAITING = 6;
    public static final int PRECISE_CALL_STATE_DISCONNECTED = 7;
    public static final int PRECISE_CALL_STATE_DISCONNECTING = 8;

    public int getRingingCallState() {
        return PRECISE_CALL_STATE_IDLE;
    }

    public int getForegroundCallState() {
        return PRECISE_CALL_STATE_IDLE;
    }

    public int getBackgroundCallState() {
        return PRECISE_CALL_STATE_IDLE;
    }
}
