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
        return resolveNotificationCopy(rawMode, phoneNumber, fallbackReason, CallPersona.Language.EN);
    }

    static NotificationCopy resolveNotificationCopy(
        String rawMode, String phoneNumber, String fallbackReason, CallPersona.Language language
    ) {
        String mode = normalizeMode(rawMode);
        String targetLabel = (phoneNumber != null && !phoneNumber.isBlank()) ? phoneNumber : language.text(
            "Active call", "Llamada en curso", "Chiamata in corso"
        );
        if (MODE_MANUAL_FALLBACK.equals(mode)) {
            String reasonSuffix = (fallbackReason != null && !fallbackReason.isBlank())
                ? " (" + fallbackReason + ")"
                : "";
            return new NotificationCopy(
                MODE_MANUAL_FALLBACK,
                language.text("Manual Fallback — Take Over Call", "Ponte al teléfono", "Prendi la chiamata"),
                targetLabel + language.text(
                    " · AI audio detached", " · Audio de la asistente desconectado", " · Audio dell’assistente scollegato"
                ) + reasonSuffix + language.text(
                    " · Speak directly on handset", " · Habla directamente por el teléfono", " · Parla direttamente al telefono"
                ),
                true
            );
        }
        if (MODE_ACTIVE.equals(mode)) {
            return new NotificationCopy(
                MODE_ACTIVE,
                language.text("Marta handling outbound call", "Tu asistente está al teléfono", "La tua assistente è al telefono"),
                targetLabel + language.text(
                    " · Tap Take Over to speak directly", " · Pulsa «Tomar la llamada» para hablar tú", " · Tocca «Prendi la chiamata» per parlare tu"
                ),
                true
            );
        }
        return new NotificationCopy(
            MODE_DIALING,
            language.text("Marta dialing outbound call", "Tu asistente está llamando", "La tua assistente sta chiamando"),
            targetLabel + language.text(" · Connecting outbound call", " · Conectando la llamada", " · Connessione in corso"),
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
            appCtx.startForegroundService(intent);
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
        var language = CallPersona.language(context);
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm != null) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                language.text("Overseer Assistant Call", "Llamada de la asistente de Overseer", "Chiamata dell’assistente di Overseer"),
                NotificationManager.IMPORTANCE_HIGH
            );
            channel.setDescription(language.text(
                "Ongoing assistant phone call with quick Take Over and Hang Up actions",
                "Llamada de la asistente con opciones para tomar la llamada o colgar",
                "Chiamata dell’assistente con comandi per prendere la chiamata o riagganciare"
            ));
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

        NotificationCopy copy = resolveNotificationCopy(mode, phoneNumber, fallbackReason, language);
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
            builder.addAction(0, language.text("Take Over", "Tomar la llamada", "Prendi la chiamata"), takeOverPi);
        }
        builder.addAction(0, language.text("Hang Up", "Colgar", "Riaggancia"), hangupPi);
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
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL
            );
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
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (RuntimeException ignored) {
            // Best-effort cleanup.
        }
        super.onDestroy();
    }
}
