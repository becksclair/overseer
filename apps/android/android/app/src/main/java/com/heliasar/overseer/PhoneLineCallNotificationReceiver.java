package com.heliasar.overseer;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Non-exported receiver handling Answer, Decline, and Hang Up action buttons on
 * {@link PhoneLineInCallService}'s {@code CallStyle} call notifications.
 */
public final class PhoneLineCallNotificationReceiver extends BroadcastReceiver {
    static final String ACTION_ANSWER = "com.heliasar.overseer.action.PHONE_LINE_ANSWER";
    static final String ACTION_DECLINE = "com.heliasar.overseer.action.PHONE_LINE_DECLINE";
    static final String ACTION_HANGUP = "com.heliasar.overseer.action.PHONE_LINE_HANGUP";
    static final String ACTION_TAKE_OVER = "com.heliasar.overseer.action.PHONE_LINE_TAKE_OVER";
    static final String EXTRA_CALL_ID = "callId";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String action = intent.getAction();
        if (action == null) return;
        String callId = intent.getStringExtra(EXTRA_CALL_ID);
        PhoneLineCallController controller = PhoneLineCallController.getInstance(context.getApplicationContext());

        switch (action) {
            case ACTION_ANSWER ->
                controller.executeControlAsync(() -> controller.answerCall(callId, true));
            case ACTION_DECLINE ->
                controller.executeControlAsync(() -> controller.endCall(callId, "notification_decline", true));
            case ACTION_HANGUP ->
                controller.executeControlAsync(() -> controller.endCall(callId, "notification_hangup", true));
            case ACTION_TAKE_OVER ->
                controller.executeControlAsync(() -> controller.takeOverCall(callId, "notification_take_over"));
            default -> {
                // Ignore unknown actions.
            }
        }
    }
}
