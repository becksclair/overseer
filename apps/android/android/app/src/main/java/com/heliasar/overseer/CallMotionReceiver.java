package com.heliasar.overseer;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Receives the explicit mutable PendingIntent from Play Services Activity Transition updates. */
public final class CallMotionReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent != null && CallMotion.ACTION_TRANSITION.equals(intent.getAction())) {
            CallMotion.handleTransitionIntent(context, intent);
        }
    }
}
