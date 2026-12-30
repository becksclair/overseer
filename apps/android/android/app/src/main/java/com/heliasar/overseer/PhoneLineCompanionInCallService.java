package com.heliasar.overseer;

import android.content.Intent;
import android.os.IBinder;
import android.telecom.Call;
import android.telecom.InCallService;
import android.util.Log;
import java.util.function.BooleanSupplier;

/**
 * Gives the assistant's own call real key presses and exact states on a phone where another app is
 * the phone app. Telecom binds it next to that app's service, without any screen of ours, because
 * the app holds the {@code MANAGE_ONGOING_CALLS} app-op.
 *
 * It turns Telecom away unless a call of the assistant is expected or live, and ignores every call
 * that does not carry the token of {@link PhoneLineCompanionCall}.
 */
public final class PhoneLineCompanionInCallService extends InCallService {
    private static final String TAG = "PhoneLineCompanionKeys";

    private record OwnCall(String callId, Call call, Call.Callback callback) {}

    private volatile OwnCall ownCall;

    @Override
    public IBinder onBind(Intent intent) {
        // Without a running controller there is no call of ours, so the owner's calls never start one.
        PhoneLineCallController controller = PhoneLineCallController.existingInstance();
        if (controller == null || !controller.isCompanionCallExpectedOrLive()) return null;
        return super.onBind(intent);
    }

    @Override
    public void onCallAdded(Call call) {
        PhoneLineCallController controller = PhoneLineCallController.existingInstance();
        if (controller == null) return;
        Call.Details details = call.getDetails();
        String token = PhoneLineCompanionCall.tokenOf(details);
        if (token == null) return;
        String callId = controller.claimCompanionCall(
            this, token, details.getState(), details.getDisconnectCause()
        );
        if (callId == null) return;

        Call.Callback callback = new Call.Callback() {
            @Override
            public void onStateChanged(Call updated, int state) {
                controller.onCompanionCallUpdated(callId, state, updated.getDetails().getDisconnectCause());
            }

            @Override
            public void onParentChanged(Call updated, Call parent) {
                controller.onCompanionConference(callId, parent != null);
            }
        };
        ownCall = new OwnCall(callId, call, callback);
        call.registerCallback(callback);
        Log.i(TAG, "Telecom handed over the assistant's call " + callId);
    }

    @Override
    public void onCallRemoved(Call call) {
        OwnCall own = ownCall;
        if (own != null && own.call() == call) release();
    }

    @Override
    public boolean onUnbind(Intent intent) {
        release();
        return super.onUnbind(intent);
    }

    private void release() {
        OwnCall own = ownCall;
        ownCall = null;
        if (own != null) own.call().unregisterCallback(own.callback());
        PhoneLineCallController controller = PhoneLineCallController.existingInstance();
        if (controller != null) controller.releaseCompanionKeys(this);
    }

    /** Hangs up this call and no other one. Returns false if Telecom has taken it back. */
    boolean disconnect(String callId) {
        OwnCall own = ownCall;
        if (own == null || !own.callId().equals(callId)) return false;
        own.call().disconnect();
        return true;
    }

    /** Whether Telecom can press keys on this call. */
    boolean holds(String callId) {
        OwnCall own = ownCall;
        return own != null && own.callId().equals(callId);
    }

    /** Returns null if Telecom has taken the call back. */
    PhoneLineDtmfPlayer.Result playDtmf(String callId, String digits, int pauseMs, BooleanSupplier cancelled) {
        OwnCall own = ownCall;
        if (own == null || !own.callId().equals(callId)) return null;
        return PhoneLineInCallService.pressKeys(
            own.call(),
            digits,
            PhoneLineDtmfPlayer.DEFAULT_TONE_DURATION_MS,
            pauseMs,
            () -> cancelled.getAsBoolean() || ownCall != own
        );
    }
}
