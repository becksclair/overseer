package com.heliasar.overseer;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Person;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.net.Uri;
import android.os.IBinder;

/**
 * Keeps an explicitly started call eligible for microphone capture (and camera capture while
 * the user has live camera explicitly turned on in the foreground).
 */
public final class VoiceCallService extends Service {
    static final String END = "com.heliasar.overseer.END_VOICE";
    static final String ASSISTANT_START = "com.heliasar.overseer.START_ASSISTANT_VOICE";
    static final String STOP_CAMERA = "com.heliasar.overseer.STOP_CAMERA";
    /** The channel of earlier versions. It was silent, so the call was hidden below everything else. */
    private static final String OLD_CHANNEL = "active_voice";
    private static final String CHANNEL = "running_call";
    private static final String ALERT_CHANNEL = "running_call_alert";
    private static final int NOTIFICATION = 14;
    private static VoiceCallService current;

    private String activeCallId;
    private long connectedAt;
    private boolean alerting;
    private boolean cameraActive;
    private boolean watchingScreen;
    private final BroadcastReceiver screen = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            if (Intent.ACTION_SCREEN_OFF.equals(intent.getAction())) AssistantVoice.screenOff();
            else CallWindow.refresh();
        }
    };

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        String id = intent == null ? null : intent.getStringExtra("callId");
        String action = intent == null ? null : intent.getAction();
        if (END.equals(action)) {
            if (!AssistantVoice.endFromSystem(this, id)) CallAudioPlugin.endFromSystem(this, id);
        } else if (STOP_CAMERA.equals(action)) {
            if (activeCallId != null && activeCallId.equals(id))
                LiveCameraPlugin.stopFromSystem("notification");
        } else if (ASSISTANT_START.equals(action)) {
            AssistantVoice.serviceStarted(this, id);
        } else {
            CallAudioPlugin.serviceStarted(this, id);
        }
        if (!CallAudioPlugin.owns(this) && !AssistantVoice.owns(this)) stopSelf(startId);
        return START_NOT_STICKY;
    }

    void promote(String id) {
        activeCallId = id;
        cameraActive = false;
        connectedAt = 0;
        alerting = false;
        current = this;
        updateForeground(false, true);
        if (!watchingScreen) {
            IntentFilter filter = new IntentFilter(Intent.ACTION_SCREEN_OFF);
            filter.addAction(Intent.ACTION_SCREEN_ON);
            filter.addAction(Intent.ACTION_USER_PRESENT);
            registerReceiver(screen, filter, Context.RECEIVER_EXPORTED);
            watchingScreen = true;
        }
        CallWindow.refresh();
    }

    /** The voice answered. The time of the call begins. */
    static void connected(String id) {
        VoiceCallService service = current;
        if (service == null || service.connectedAt != 0 || !id.equals(service.activeCallId)) return;
        service.connectedAt = System.currentTimeMillis();
        refresh();
    }

    /** When the voice answered, in the time of `System.currentTimeMillis()`. 0 until then. */
    static long connectedAt() {
        VoiceCallService service = current;
        return service == null ? 0 : service.connectedAt;
    }

    static VoiceCallService running() { return current; }

    static void refresh() {
        VoiceCallService service = current;
        if (service != null) service.updateForeground(service.cameraActive, false);
    }

    /** Whether the notification itself has to come up, because nothing else shows the call. */
    static void alert(boolean needed) {
        VoiceCallService service = current;
        if (service == null || service.alerting == needed) return;
        service.alerting = needed;
        refresh();
    }

    /** The call is over. Nothing brings its notification back after this. */
    void end() {
        activeCallId = null;
        if (current == this) current = null;
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    void setCameraActive(boolean active) {
        if (activeCallId == null) {
            if (active) throw new IllegalStateException("No active voice call foreground service");
            return;
        }
        if (cameraActive == active) return;
        if (active) {
            updateForeground(true, false);
            cameraActive = true;
        } else {
            cameraActive = false;
            updateForeground(false, false);
        }
    }

    private void updateForeground(boolean withCamera, boolean starting) {
        String id = activeCallId;
        if (id == null) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.deleteNotificationChannel(OLD_CHANNEL);
        // Neither makes a sound: the voice is already in the owner's ear.
        CallPersona persona = CallPersona.load(this);
        var language = persona.language();
        NotificationChannel quiet = new NotificationChannel(CHANNEL, language.text(
            "Calls", "Llamadas", "Chiamate"
        ), NotificationManager.IMPORTANCE_DEFAULT);
        NotificationChannel loud = new NotificationChannel(ALERT_CHANNEL, language.text(
            "Calls without a window", "Llamadas sin ventana", "Chiamate senza finestra"
        ),
            NotificationManager.IMPORTANCE_HIGH);
        for (NotificationChannel channel : new NotificationChannel[] {quiet, loud}) {
            channel.setSound(null, null);
            manager.createNotificationChannel(channel);
        }
        int immutable = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        Intent end = new Intent(this, VoiceCallService.class).setAction(END)
            .setData(Uri.fromParts("overseer-call", id, null)).putExtra("callId", id);
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP), immutable);
        Notification.Builder builder = new Notification.Builder(this, alerting ? ALERT_CHANNEL : CHANNEL)
            .setSmallIcon(R.drawable.ic_voice_call)
            .setContentTitle(persona.name())
            .setContentText(connectedAt == 0
                ? language.text("Calling…", "Llamando…", "Chiamata in corso…")
                : withCamera
                    ? language.text("On a call · Camera on", "En llamada · Cámara activada", "In chiamata · Fotocamera attiva")
                    : language.text("On a call", "En llamada", "In chiamata"))
            .setStyle(Notification.CallStyle.forOngoingCall(
                new Person.Builder().setName(persona.name()).setIcon(persona.icon(this)).setImportant(true).build(),
                PendingIntent.getService(this, 0, end, immutable)))
            .setCategory(Notification.CATEGORY_CALL)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(open)
            .setOnlyAlertOnce(!alerting)
            .setOngoing(true);
        // Android leaves a call like this on the screen until the owner has dealt with it.
        if (alerting) builder.setFullScreenIntent(open, true);
        if (connectedAt != 0) builder.setWhen(connectedAt).setShowWhen(true).setUsesChronometer(true);
        if (withCamera) {
            Intent stopCamera = new Intent(this, VoiceCallService.class).setAction(STOP_CAMERA)
                .setData(Uri.fromParts("overseer-camera", id, null)).putExtra("callId", id);
            builder.addAction(new Notification.Action.Builder(
                null,
                language.text("Turn off camera", "Apagar cámara", "Disattiva fotocamera"),
                PendingIntent.getService(this, 1, stopCamera, immutable)
            ).build());
        }
        Notification notification = builder.build();
        try {
            int serviceTypes = ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
            if (withCamera) serviceTypes |= ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA;
            startForeground(NOTIFICATION, notification, serviceTypes);
        } catch (RuntimeException error) {
            if (withCamera || starting) throw error;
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
        // A call from the assistant button did not begin with the app and does not end with it.
        if (AssistantVoice.owns(this) || CallAudioPlugin.giveBack()) return;
        LiveCameraPlugin.stopFromSystem("task_removed");
        CallAudioPlugin.serviceLost(this);
        stopSelf();
    }

    @Override public void onDestroy() {
        if (watchingScreen) unregisterReceiver(screen);
        cameraActive = false;
        if (current == this) current = null;
        LiveCameraPlugin.stopFromSystem("service_destroyed");
        CallAudioPlugin.serviceLost(this);
        AssistantVoice.serviceLost(this);
        super.onDestroy();
    }
}
