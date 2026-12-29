package com.heliasar.overseer;

import androidx.annotation.NonNull;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.Map;

public final class HandoffMessagingService extends FirebaseMessagingService {
    static final String KEY_HANDOFF_ID = "handoffId";
    static final String KEY_PHONE_LINE_WAKE = "phoneLineWake";
    static final String KEY_PHONE_INBOX = "phoneInbox";

    /**
     * Strict zero-PII gate for phone-line Doze wake pushes:
     * requires {@code data.size() == 1}, key {@code phoneLineWake}, and a valid opaque UUID value.
     */
    static String extractPhoneLineWakeId(Map<String, String> data) {
        if (data == null || data.size() != 1) return null;
        String wakeId = data.get(KEY_PHONE_LINE_WAKE);
        return PhoneAction.validId(wakeId) ? wakeId : null;
    }

    static String reading(Map<String, String> data) {
        if (data.size() != 1) return null;
        for (String key : new String[]{PhoneReading.CALENDAR, PhoneReading.LOCATION, PhoneTexts.SYNC, PhoneMedia.SYNC})
            if (PhoneAction.validId(data.get(key))) return key;
        return null;
    }

    @Override public void onMessageReceived(@NonNull RemoteMessage message) {
        Map<String, String> data = message.getData();
        if (data.size() != 1) return;
        if (data.containsKey(KEY_PHONE_LINE_WAKE)) {
            if (extractPhoneLineWakeId(data) != null) {
                PhoneLineCallController.getInstance(getApplicationContext()).onFcmWakeReceived();
            }
            return;
        }
        boolean urgent = message.getPriority() == RemoteMessage.PRIORITY_HIGH;
        String operation = reading(data);
        if (operation != null) {
            HandoffWorker.enqueue(this, operation, urgent);
            return;
        }
        if (data.containsKey(KEY_PHONE_INBOX)) HandoffWorker.fetchInbox(this, urgent);
        else HandoffWorker.fetch(this, data.get(KEY_HANDOFF_ID), urgent);
    }

    @Override public void onNewToken(@NonNull String token) {
        // Read the current token in the worker. WorkManager only persists operation names and IDs.
        HandoffWorker.refreshToken(this);
    }

    @Override public void onDeletedMessages() {
        HandoffWorker.sync(this);
    }
}
