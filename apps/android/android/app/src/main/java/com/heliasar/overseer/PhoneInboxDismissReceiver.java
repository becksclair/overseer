package com.heliasar.overseer;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Remembers a dismissed inbox notification, so that a reboot or app update does not bring it back. */
public final class PhoneInboxDismissReceiver extends BroadcastReceiver {
    static final String EXTRA_KEY = "key";

    @Override
    public void onReceive(Context context, Intent intent) {
        String key = intent.getStringExtra(EXTRA_KEY);
        if (key != null) PhoneInboxNotifications.dismissed(context, key);
    }
}
