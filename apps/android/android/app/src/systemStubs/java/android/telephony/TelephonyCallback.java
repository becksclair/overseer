package android.telephony;

/**
 * Compile-time stub extending {@code TelephonyCallback} with Android's {@code @SystemApi}
 * {@code PreciseCallStateListener} (API 31+). Never packaged into the APK; at runtime ART
 * resolves the platform class from framework.jar.
 */
public class TelephonyCallback {
    public TelephonyCallback() {}

    public interface CallStateListener {
        void onCallStateChanged(int state);
    }

    public interface PreciseCallStateListener {
        void onPreciseCallStateChanged(PreciseCallState callState);
    }
}
