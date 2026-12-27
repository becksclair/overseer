package com.heliasar.overseer;

import android.telephony.PreciseCallState;
import android.telephony.TelephonyCallback;
import android.telephony.TelephonyManager;
import java.util.concurrent.Executor;

/**
 * Isolated helper registering {@code TelephonyCallback.PreciseCallStateListener} for
 * privileged {@code priv-app} or Shizuku execution without exposing {@code @SystemApi} class
 * references inside {@link PhoneLineCallController}'s bytecode.
 */
final class PhoneLinePreciseCallListener {
    interface Callback {
        void onPreciseCallStateChanged(int ringingState, int foregroundState, int backgroundState);
    }

    private PhoneLinePreciseCallListener() {}

    static TelephonyCallback register(
        TelephonyManager telephonyManager,
        Executor executor,
        Callback callback
    ) {
        Impl impl = new Impl(callback);
        telephonyManager.registerTelephonyCallback(executor, impl);
        return impl;
    }

    static void unregister(TelephonyManager telephonyManager, Object registered) {
        if (telephonyManager != null && registered instanceof TelephonyCallback cb) {
            telephonyManager.unregisterTelephonyCallback(cb);
        }
    }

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
