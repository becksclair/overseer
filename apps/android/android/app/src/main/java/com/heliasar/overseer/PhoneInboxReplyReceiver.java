package com.heliasar.overseer;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;

/** Android authenticates the notification action before delivering this private broadcast. */
public final class PhoneInboxReplyReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        String token = intent.getStringExtra(PhoneInboxNotifications.EXTRA_ACTION_TOKEN);
        if (token == null) return;
        PendingResult pending = goAsync();
        new Thread(() -> {
            try {
                String pairing = SecureCredentialPlugin.pairing(context);
                PhoneInboxNotifications.answer(context, token, body -> {
                    var device = SecureCredentialPlugin.config(context, pairing);
                    // Finish within the foreground broadcast's ten seconds, even offline.
                    var client = DaemonAddresses.client().followRedirects(false)
                        .callTimeout(8, TimeUnit.SECONDS).build();
                    return SecureCredentialPlugin.executeRequest(client, device,
                        "/v1/android/devices/self/inbox-notifications/reply", "POST", body, null);
                }, () -> SecureCredentialPlugin.samePairing(pairing, SecureCredentialPlugin.pairing(context)));
            } finally {
                pending.finish();
            }
        }, "Inbox reply").start();
    }

    interface Send {
        JSONObject reply(JSONObject body) throws Exception;
    }
}
