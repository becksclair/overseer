package com.heliasar.overseer;

import android.os.Build;
import android.telephony.PreciseCallState;
import android.telephony.TelephonyCallback;
import android.telephony.TelephonyManager;
import androidx.annotation.RequiresApi;
import java.util.concurrent.Executor;

/**
 * Isolated API 31+ helper registering {@code TelephonyCallback.PreciseCallStateListener} for
 * privileged {@code priv-app} or Shizuku execution without exposing {@code @SystemApi} class
 * references inside {@link PhoneLineCallController}'s bytecode.
 */
final class PhoneLinePreciseCallListener {
    interface Callback {
        void onPreciseCallStateChanged(int ringingState, int foregroundState, int backgroundState);
    }

    private PhoneLinePreciseCallListener() {}

    @RequiresApi(api = Build.VERSION_CODES.S)
    static TelephonyCallback register(
        TelephonyManager telephonyManager,
        Executor executor,
        Callback callback
    ) {
        Impl impl = new Impl(callback);
        telephonyManager.registerTelephonyCallback(executor, impl);
        return impl;
    }

    @RequiresApi(api = Build.VERSION_CODES.S)
    static void unregister(TelephonyManager telephonyManager, Object registered) {
        if (telephonyManager != null && registered instanceof TelephonyCallback cb) {
            telephonyManager.unregisterTelephonyCallback(cb);
        }
    }

    @RequiresApi(api = Build.VERSION_CODES.S)
    private static final class Impl extends TelephonyCallback
            implements TelephonyCallback.PreciseCallStateListener {
        private final Callback callback;

        Impl(Callback callback) {
            this.callback = callback;
        }

        @Override
        public void onPreciseCallStateChanged(PreciseCallState callState) {
            if (callState == null || callback == null) return;
            callback.onPreciseCallStateChanged(
                callState.getRingingCallState(),
                callState.getForegroundCallState(),
                callState.getBackgroundCallState()
            );
        }
    }
}
