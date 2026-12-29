package com.heliasar.overseer;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Restores what Android drops on a reboot or APK update: the phone line, Activity Transition updates
 * and inbox notifications. Never reads Intent extras.
 */
public final class CallMotionBootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent == null ? null : intent.getAction();
        if (Intent.ACTION_BOOT_COMPLETED.equals(action)
                || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            if (!BuildConfig.DEBUG && Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
                context.getSharedPreferences("release-updates", 0).edit().remove("remind-after").apply();
                ReleaseUpdateWorker.clear(context);
                ReleaseUpdateWorker.schedule(context);
            }
            PhoneLineCallController.resumeLine(context);
            CallMotion.syncRegistration(context);
            CalendarChanges.sync(context);
            MessageStoreChanges.sync(context);
            PhoneReading.syncLocation(context);
            PhoneInboxNotifications.repost(context);
            HandoffWorker.fetchInbox(context, false);
        }
    }
}
