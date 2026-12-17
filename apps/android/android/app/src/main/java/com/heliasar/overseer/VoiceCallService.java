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

/**
 * Keeps an explicitly started call eligible for microphone capture (and camera capture while
 * the user has live camera explicitly turned on in the foreground).
 */
public final class VoiceCallService extends Service {
    static final String END = "com.heliasar.overseer.END_VOICE";
    static final String STOP_CAMERA = "com.heliasar.overseer.STOP_CAMERA";
    private static final String CHANNEL = "active_voice";
    private static final int NOTIFICATION = 14;

    private String activeCallId;
    private boolean cameraActive;

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        String id = intent == null ? null : intent.getStringExtra("callId");
        String action = intent == null ? null : intent.getAction();
        if (END.equals(action)) {
            LiveCameraPlugin.stopFromSystem("call_ended");
            CallAudioPlugin.endFromSystem(this, id);
        } else if (STOP_CAMERA.equals(action)) {
            LiveCameraPlugin.stopFromSystem("notification");
        } else {
            CallAudioPlugin.serviceStarted(this, id);
        }
        if (!CallAudioPlugin.owns(this)) stopSelf(startId);
        return START_NOT_STICKY;
    }

    void promote(String id) {
        activeCallId = id;
        cameraActive = false;
        updateForeground(false);
    }

    void setCameraActive(boolean active) {
        if (activeCallId == null) {
            if (active) throw new IllegalStateException("No active voice call foreground service");
            return;
        }
        if (cameraActive == active) return;
        if (active) {
            updateForeground(true);
            cameraActive = true;
        } else {
            cameraActive = false;
            updateForeground(false);
        }
    }

    private void updateForeground(boolean withCamera) {
        String id = activeCallId;
        if (id == null) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        Notification.Builder builder;
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(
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
        builder
            .setSmallIcon(R.drawable.ic_voice_call)
            .setContentTitle(withCamera ? "Overseer voice call · Camera on" : "Overseer voice call")
            .setContentText(
                withCamera
                    ? "Live camera is active. Tap to return or turn off camera."
                    : "Tap to return to your conversation"
            )
            .setContentIntent(PendingIntent.getActivity(this, 0, open, immutable))
            .setCategory(Notification.CATEGORY_CALL)
            .setOnlyAlertOnce(true)
            .setOngoing(true);
        if (withCamera) {
            Intent stopCamera = new Intent(this, VoiceCallService.class).setAction(STOP_CAMERA)
                .setData(Uri.fromParts("overseer-camera", id, null)).putExtra("callId", id);
            builder.addAction(new Notification.Action.Builder(
                null,
                "Turn off camera",
                PendingIntent.getService(this, 1, stopCamera, immutable)
            ).build());
        }
        builder.addAction(new Notification.Action.Builder(
            null,
            "End call",
            PendingIntent.getService(this, 0, end, immutable)
        ).build());
        Notification notification = builder.build();
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                int serviceTypes = ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
                if (withCamera) serviceTypes |= ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA;
                startForeground(NOTIFICATION, notification, serviceTypes);
            } else {
                startForeground(NOTIFICATION, notification);
            }
        } catch (RuntimeException error) {
            if (withCamera) throw error;
            // Demoting from camera+mic back to mic-only while backgrounded/locked on Android 14+
            // can throw ForegroundServiceStartNotAllowedException/SecurityException; refresh the
            // ongoing notification without breaking camera teardown.
            if (manager != null) {
                try {
                    manager.notify(NOTIFICATION, notification);
                } catch (SecurityException ignored) {}
            }
        }
    }

    @Override public void onTaskRemoved(Intent intent) {
        LiveCameraPlugin.stopFromSystem("task_removed");
        CallAudioPlugin.serviceLost(this);
        stopSelf();
    }

    @Override public void onDestroy() {
        cameraActive = false;
        LiveCameraPlugin.stopFromSystem("service_destroyed");
        CallAudioPlugin.serviceLost(this);
        super.onDestroy();
    }
}
