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
 * during an active outbound-only companion call — and switching immediately to explicit
 * {@code manual_fallback} notification state if native audio fails to attach or stalls mid-call.
 */
public final class PhoneLineCompanionService extends Service {
    private static final String TAG = "PhoneLineCompanionSvc";
    static final String CHANNEL_ID = "overseer_phone_companion_call";
    static final int NOTIFICATION_ID = 4912;

    static final String EXTRA_CALL_ID = "callId";
    static final String EXTRA_PHONE_NUMBER = "phoneNumber";
    static final String EXTRA_ACTIVE = "active";
    static final String EXTRA_MODE = "mode";
    static final String EXTRA_FALLBACK_REASON = "fallbackReason";

    static final String MODE_DIALING = "dialing";
    static final String MODE_ACTIVE = "active";
    static final String MODE_MANUAL_FALLBACK = "manual_fallback";

    record NotificationCopy(String mode, String title, String text, boolean showTakeOverAction) {}

    /** Pure-Java notification copy resolver tested directly in JVM unit tests. */
    static NotificationCopy resolveNotificationCopy(
        String rawMode,
        String phoneNumber,
        String fallbackReason
    ) {
        String mode = normalizeMode(rawMode);
        String targetLabel = (phoneNumber != null && !phoneNumber.isBlank()) ? phoneNumber : "Active call";
        if (MODE_MANUAL_FALLBACK.equals(mode)) {
            String reasonSuffix = (fallbackReason != null && !fallbackReason.isBlank())
                ? " (" + fallbackReason + ")"
                : "";
            return new NotificationCopy(
                MODE_MANUAL_FALLBACK,
                "Manual Fallback — Take Over Call",
                targetLabel + " · AI audio detached" + reasonSuffix + " · Speak directly on handset",
                true
            );
        }
        if (MODE_ACTIVE.equals(mode)) {
            return new NotificationCopy(
                MODE_ACTIVE,
                "Marta handling outbound call",
                targetLabel + " · Tap Take Over to speak directly",
                true
            );
        }
        return new NotificationCopy(
            MODE_DIALING,
            "Marta dialing outbound call",
            targetLabel + " · Connecting outbound call",
            true
        );
    }

    static String normalizeMode(String rawMode) {
        if (MODE_MANUAL_FALLBACK.equals(rawMode)) return MODE_MANUAL_FALLBACK;
        if (MODE_ACTIVE.equals(rawMode)) return MODE_ACTIVE;
        return MODE_DIALING;
    }

    static void startOrUpdate(Context context, String callId, String phoneNumber, boolean active) {
        startOrUpdateMode(context, callId, phoneNumber, active ? MODE_ACTIVE : MODE_DIALING, null);
    }

    static void startOrUpdateManualFallback(
        Context context,
        String callId,
        String phoneNumber,
        String fallbackReason
    ) {
        startOrUpdateMode(context, callId, phoneNumber, MODE_MANUAL_FALLBACK, fallbackReason);
    }

    private static void startOrUpdateMode(
        Context context,
        String callId,
        String phoneNumber,
        String mode,
        String fallbackReason
    ) {
        if (context == null) return;
        Context appCtx = context.getApplicationContext();
        String normalizedMode = normalizeMode(mode);
        boolean active = MODE_ACTIVE.equals(normalizedMode);
        Intent intent = new Intent(appCtx, PhoneLineCompanionService.class)
            .putExtra(EXTRA_CALL_ID, callId)
            .putExtra(EXTRA_PHONE_NUMBER, phoneNumber)
            .putExtra(EXTRA_ACTIVE, active)
            .putExtra(EXTRA_MODE, normalizedMode)
            .putExtra(EXTRA_FALLBACK_REASON, fallbackReason);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                appCtx.startForegroundService(intent);
            } else {
                appCtx.startService(intent);
            }
        } catch (RuntimeException err) {
            Log.w(TAG, "Unable to start companion foreground service; falling back to notification: " + err.getMessage());
            postFallbackNotification(appCtx, callId, phoneNumber, normalizedMode, fallbackReason);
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
        return buildNotification(context, callId, phoneNumber, active ? MODE_ACTIVE : MODE_DIALING, null);
    }

    @SuppressLint("MissingPermission")
    static Notification buildNotification(
        Context context,
        String callId,
        String phoneNumber,
        String mode,
        String fallbackReason
    ) {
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

        NotificationCopy copy = resolveNotificationCopy(mode, phoneNumber, fallbackReason);
        boolean alertNow = MODE_MANUAL_FALLBACK.equals(copy.mode());

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_voice_call)
            .setContentTitle(copy.title())
            .setContentText(copy.text())
            .setOngoing(true)
            .setOnlyAlertOnce(!alertNow)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_HIGH);
        if (copy.showTakeOverAction()) {
            builder.addAction(0, "Take Over", takeOverPi);
        }
        builder.addAction(0, "Hang Up", hangupPi);
        return builder.build();
    }

    @SuppressLint("MissingPermission")
    private static void postFallbackNotification(
        Context context,
        String callId,
        String phoneNumber,
        String mode,
        String fallbackReason
    ) {
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null) return;
        try {
            nm.notify(NOTIFICATION_ID, buildNotification(context, callId, phoneNumber, mode, fallbackReason));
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
        String explicitMode = intent != null ? intent.getStringExtra(EXTRA_MODE) : null;
        boolean active = intent != null && intent.getBooleanExtra(EXTRA_ACTIVE, false);
        String resolvedMode = explicitMode != null
            ? normalizeMode(explicitMode)
            : (active ? MODE_ACTIVE : MODE_DIALING);
        String fallbackReason = intent != null ? intent.getStringExtra(EXTRA_FALLBACK_REASON) : null;
        Notification notification = buildNotification(this, callId, phoneNumber, resolvedMode, fallbackReason);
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
            postFallbackNotification(this, callId, phoneNumber, resolvedMode, fallbackReason);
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
