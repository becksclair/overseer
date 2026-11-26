package com.heliasar.overseer;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.Uri;
import android.os.Build;
import android.os.IBinder;

/** Keeps an explicitly started call eligible for microphone capture while the activity is hidden. */
public final class VoiceCallService extends Service {
    static final String END = "com.heliasar.overseer.END_VOICE";
    private static final String CHANNEL = "active_voice";
    private static final int NOTIFICATION = 14;

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        String id = intent == null ? null : intent.getStringExtra("callId");
        if (intent != null && END.equals(intent.getAction())) {
            CallAudioPlugin.endFromSystem(this, id);
        } else {
            CallAudioPlugin.serviceStarted(this, id);
        }
        if (!CallAudioPlugin.owns(this)) stopSelf(startId);
        return START_NOT_STICKY;
    }

    void promote(String id) {
        Notification.Builder builder;
        if (Build.VERSION.SDK_INT >= 26) {
            getSystemService(NotificationManager.class).createNotificationChannel(
                new NotificationChannel(CHANNEL, "Active voice calls", NotificationManager.IMPORTANCE_LOW)
            );
            builder = new Notification.Builder(this, CHANNEL);
        } else {
            builder = new Notification.Builder(this);
        }
        int immutable = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        Intent open = new Intent(this, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        Intent end = new Intent(this, VoiceCallService.class).setAction(END)
            .setData(Uri.fromParts("overseer-call", id, null)).putExtra("callId", id);
        Notification notification = builder
            .setSmallIcon(R.drawable.ic_voice_call)
            .setContentTitle("Overseer voice call")
            .setContentText("Tap to return to your conversation")
            .setContentIntent(PendingIntent.getActivity(this, 0, open, immutable))
            .addAction(new Notification.Action.Builder(null, "End call", PendingIntent.getService(this, 0, end, immutable)).build())
            .setCategory(Notification.CATEGORY_CALL)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .build();
        if (Build.VERSION.SDK_INT >= 30) {
            startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
        } else {
            startForeground(NOTIFICATION, notification);
        }
    }

    @Override public void onTaskRemoved(Intent intent) {
        CallAudioPlugin.serviceLost(this);
        stopSelf();
    }

    @Override public void onDestroy() {
        CallAudioPlugin.serviceLost(this);
        super.onDestroy();
    }
}
