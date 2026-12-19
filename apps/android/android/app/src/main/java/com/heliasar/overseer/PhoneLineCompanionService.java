package com.heliasar.overseer;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;
import androidx.core.app.NotificationCompat;

/**
 * Lightweight {@code phoneCall} foreground service keeping Overseer's WebRTC, Shizuku audio
 * bridge, and SSE threads alive while the OEM phone dialer (e.g. Samsung Phone) is foregrounded
 * during an active outbound-only companion call.
 */
public final class PhoneLineCompanionService extends Service {
    private static final String TAG = "PhoneLineCompanionSvc";
    static final String CHANNEL_ID = "overseer_phone_companion_call";
    static final int NOTIFICATION_ID = 4912;

    static final String EXTRA_CALL_ID = "callId";
    static final String EXTRA_PHONE_NUMBER = "phoneNumber";
    static final String EXTRA_ACTIVE = "active";

    static void startOrUpdate(Context context, String callId, String phoneNumber, boolean active) {
        if (context == null) return;
        Context appCtx = context.getApplicationContext();
        Intent intent = new Intent(appCtx, PhoneLineCompanionService.class)
            .putExtra(EXTRA_CALL_ID, callId)
            .putExtra(EXTRA_PHONE_NUMBER, phoneNumber)
            .putExtra(EXTRA_ACTIVE, active);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                appCtx.startForegroundService(intent);
            } else {
                appCtx.startService(intent);
            }
        } catch (RuntimeException err) {
            Log.w(TAG, "Unable to start companion foreground service; falling back to notification: " + err.getMessage());
            postFallbackNotification(appCtx, callId, phoneNumber, active);
        }
    }

    static void stop(Context context) {
        if (context == null) return;
        Context appCtx = context.getApplicationContext();
        try {
            appCtx.stopService(new Intent(appCtx, PhoneLineCompanionService.class));
        } catch (RuntimeException err) {
            Log.w(TAG, "Unable to stop companion foreground service: " + err.getMessage());
        }
        NotificationManager nm = appCtx.getSystemService(NotificationManager.class);
        if (nm != null) {
            try {
                nm.cancel(NOTIFICATION_ID);
            } catch (RuntimeException ignored) {
                // Best-effort notification cleanup.
            }
        }
    }

    @SuppressLint("MissingPermission")
    static Notification buildNotification(Context context, String callId, String phoneNumber, boolean active) {
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Overseer Assistant Call",
                NotificationManager.IMPORTANCE_HIGH
            );
            channel.setDescription("Ongoing assistant phone call with quick Take Over and Hang Up actions");
            nm.createNotificationChannel(channel);
        }

        Intent takeOverIntent = new Intent(context, PhoneLineCallNotificationReceiver.class)
            .setAction(PhoneLineCallNotificationReceiver.ACTION_TAKE_OVER)
            .putExtra(PhoneLineCallNotificationReceiver.EXTRA_CALL_ID, callId);
        PendingIntent takeOverPi = PendingIntent.getBroadcast(
            context,
            NOTIFICATION_ID + 1,
            takeOverIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Intent hangupIntent = new Intent(context, PhoneLineCallNotificationReceiver.class)
            .setAction(PhoneLineCallNotificationReceiver.ACTION_HANGUP)
            .putExtra(PhoneLineCallNotificationReceiver.EXTRA_CALL_ID, callId);
        PendingIntent hangupPi = PendingIntent.getBroadcast(
            context,
            NOTIFICATION_ID + 2,
            hangupIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        String targetLabel = (phoneNumber != null && !phoneNumber.isBlank()) ? phoneNumber : "Active call";
        String title = active ? "Marta handling outbound call" : "Marta dialing outbound call";
        String text = active
            ? targetLabel + " · Tap Take Over to speak directly"
            : targetLabel + " · Connecting outbound call";

        return new NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_voice_call)
            .setContentTitle(title)
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .addAction(0, "Take Over", takeOverPi)
            .addAction(0, "Hang Up", hangupPi)
            .build();
    }

    @SuppressLint("MissingPermission")
    private static void postFallbackNotification(
        Context context,
        String callId,
        String phoneNumber,
        boolean active
    ) {
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null) return;
        try {
            nm.notify(NOTIFICATION_ID, buildNotification(context, callId, phoneNumber, active));
        } catch (SecurityException err) {
            Log.w(TAG, "Unable to post fallback companion notification: " + err.getMessage());
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String callId = intent != null ? intent.getStringExtra(EXTRA_CALL_ID) : null;
        String phoneNumber = intent != null ? intent.getStringExtra(EXTRA_PHONE_NUMBER) : null;
        boolean active = intent != null && intent.getBooleanExtra(EXTRA_ACTIVE, false);
        Notification notification = buildNotification(this, callId, phoneNumber, active);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL
                );
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (RuntimeException err) {
            Log.w(TAG, "startForeground failed for companion service: " + err.getMessage());
            postFallbackNotification(this, callId, phoneNumber, active);
            stopSelf(startId);
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                @SuppressWarnings("deprecation")
                boolean ignored = true;
                stopForeground(true);
            }
        } catch (RuntimeException ignored) {
            // Best-effort cleanup.
        }
        super.onDestroy();
    }
}
