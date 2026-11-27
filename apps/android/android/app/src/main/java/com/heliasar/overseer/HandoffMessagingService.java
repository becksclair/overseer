package com.heliasar.overseer;

import androidx.annotation.NonNull;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

public final class HandoffMessagingService extends FirebaseMessagingService {
    @Override public void onMessageReceived(@NonNull RemoteMessage message) {
        if (message.getData().size() == 1) {
            HandoffWorker.fetch(this, message.getData().get("handoffId"),
                message.getPriority() == RemoteMessage.PRIORITY_HIGH);
        }
    }

    @Override public void onNewToken(@NonNull String token) {
        // Read the current token in the worker. WorkManager only persists operation names and IDs.
        HandoffWorker.refreshToken(this);
    }

    @Override public void onDeletedMessages() {
        HandoffWorker.sync(this);
    }
}
