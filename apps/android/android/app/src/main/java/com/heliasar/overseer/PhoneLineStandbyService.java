package com.heliasar.overseer;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.os.IBinder;
import android.telecom.TelecomManager;
import android.util.Log;

/**
 * Keeps the phone that is the assistant's phone line reachable while Overseer is not on the screen.
 * Without it, Android cuts the app off the network seconds after it leaves the screen and then
 * freezes it, which ends the stream that carries calls to place.
 *
 * <p>The type is {@code specialUse}. Android does not let a {@code phoneCall} service start as the
 * phone boots, and that type stands for a call in progress. {@code dataSync} may not start then
 * either and ends after six hours.
 */
public final class PhoneLineStandbyService extends Service {
    private static final String TAG = "PhoneLineStandby";
    private static final String CHANNEL_ID = "overseer_phone_line_standby";
    private static final int NOTIFICATION_ID = 41021;

    private static volatile PhoneLineStandbyService running;

    /** The owner can give the calls to another app in the settings, with this one closed. */
    private final BroadcastReceiver phoneAppChanged = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            PhoneLineCallController.getInstance(context).onDialerRoleStateChanged();
        }
    };

    /** Only the full line stands by. Any other phone, a companion included, is woken when needed. */
    static boolean isNeeded(String deviceRole, boolean dialerRoleHeld, boolean enrolled, boolean turnedAway) {
        return PhoneLineCallController.DEVICE_ROLE_FULL_LINE.equals(deviceRole)
            && dialerRoleHeld
            && enrolled
            && !turnedAway;
    }

    static void sync(Context context, boolean needed) {
        PhoneLineStandbyService current = running;
        if (!needed) {
            // One that is still starting has to reach startForeground first and then checks again.
            if (current == null) return;
            // Its end takes a moment. If the line comes back meanwhile, a new one has to start.
            running = null;
            current.stopSelf();
            return;
        }
        if (current != null) return;
        try {
            context.startForegroundService(new Intent(context, PhoneLineStandbyService.class));
        } catch (RuntimeException refused) {
            // Android allows it from the screen, boot, an app update, a call and an urgent push.
            Log.w(TAG, "Standby has to wait for the next occasion: " + refused.getMessage());
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        registerReceiver(
            phoneAppChanged,
            new IntentFilter(TelecomManager.ACTION_DEFAULT_DIALER_CHANGED),
            Context.RECEIVER_NOT_EXPORTED
        );
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            startForeground(NOTIFICATION_ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } catch (RuntimeException refused) {
            Log.w(TAG, "Standby refused: " + refused.getMessage());
            stopSelf();
            return START_NOT_STICKY;
        }
        running = this;
        // After Android restarts the process, this also brings back the command stream.
        PhoneLineCallController.getInstance(this).syncStandby();
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        unregisterReceiver(phoneAppChanged);
        if (running == this) running = null;
        super.onDestroy();
    }

    private Notification notification() {
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID, CallPersona.language(this).text(
                "Phone line standby", "Línea telefónica en espera", "Linea telefonica in attesa"
            ), NotificationManager.IMPORTANCE_LOW
        );
        channel.setShowBadge(false);
        getSystemService(NotificationManager.class).createNotificationChannel(channel);
        return new Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_voice_call)
            .setContentTitle(CallPersona.language(this).text("Phone line on", "Línea telefónica activa", "Linea telefonica attiva"))
            .setContentText(CallPersona.language(this).text(
                "Your assistant can take and place calls on this phone", "Tu asistente puede hacer y recibir llamadas en este teléfono", "La tua assistente può fare e ricevere chiamate su questo telefono"
            ))
            .setContentIntent(PendingIntent.getActivity(
                this,
                0,
                new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE
            ))
            .setCategory(Notification.CATEGORY_SERVICE)
            .setOngoing(true)
            .build();
    }
}
