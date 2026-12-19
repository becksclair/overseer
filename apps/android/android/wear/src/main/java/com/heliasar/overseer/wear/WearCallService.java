package com.heliasar.overseer.wear;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.Set;
import java.util.UUID;
import org.json.JSONObject;

/** The visible activity starts microphone access. This service owns it while the watch sleeps. */
public final class WearCallService extends Service {
    public enum Phase { IDLE, CONNECTING, ACTIVE }

    public static final class State {
        public final Phase phase;
        public final String sessionId;
        public final String title;
        public final String error;
        public final boolean muted;
        public final boolean interrupted;
        public final boolean analysisMode;
        final String nodeId;
        final String callId;

        State(Phase phase, String nodeId, String sessionId, String title, String callId,
              boolean muted, boolean interrupted, String error) {
            this(phase, nodeId, sessionId, title, callId, muted, interrupted, false, error);
        }

        State(Phase phase, String nodeId, String sessionId, String title, String callId,
              boolean muted, boolean interrupted, boolean analysisMode, String error) {
            this.phase = phase;
            this.nodeId = nodeId;
            this.sessionId = sessionId;
            this.title = title;
            this.callId = callId;
            this.muted = muted;
            this.interrupted = interrupted;
            this.analysisMode = phase != Phase.IDLE && analysisMode;
            this.error = error;
        }

        static State idle(String error) { return new State(Phase.IDLE, "", "", "", "", false, false, false, error); }

        State update(Phase phase, boolean muted, boolean interrupted) {
            return new State(phase, nodeId, sessionId, title, callId, muted, interrupted,
                phase != Phase.IDLE && analysisMode, "");
        }

        State withAnalysisMode(boolean active) {
            return new State(phase, nodeId, sessionId, title, callId, muted, interrupted,
                phase != Phase.IDLE && active, error);
        }

        boolean matches(String node, JSONObject body) {
            return phase != Phase.IDLE && nodeId.equals(node) && sessionId.equals(body.optString("sessionId"))
                && callId.equals(body.optString("callId"));
        }

        boolean microphoneEnabled() { return phase == Phase.ACTIVE && !muted && !interrupted; }
    }

    public interface Listener { void onState(State state); }
    public interface MessageListener { void onMessage(String sessionId, WearPhone.ChatMessage message); }

    private static final int NOTIFICATION_ID = 1;
    private static final String CHANNEL = "overseer_wrist_call";
    private static final String START = "start", END = "end";
    private static final Set<Listener> observers = new LinkedHashSet<>();
    private static final Set<MessageListener> messageObservers = new LinkedHashSet<>();
    // WearableListenerService may answer a status request on its binder looper.
    private static volatile State state = State.idle("");
    private static volatile WristPeer.LatencySnapshot lastConnectLatency;
    private static WearCallService current;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable timeout = () -> finishCall("The call did not connect in time.");
    private String ownedCallId = "";
    private WristPeer peer;
    private AudioManager audio;
    private AudioFocusRequest focus;
    private boolean routed;

    public static void observe(Listener observer) {
        observers.add(observer);
        observer.onState(state);
    }
    public static void removeListener(Listener observer) { observers.remove(observer); }
    public static void observeMessages(MessageListener observer) { messageObservers.add(observer); }
    public static void removeMessageListener(MessageListener observer) { messageObservers.remove(observer); }

    private static void publish(State next) {
        state = next;
        for (Listener listener : new ArrayList<>(observers)) listener.onState(next);
    }

    // Main-looper only. No Service, audio focus or microphone until the tap starts the service.
    static final class WarmSlot {
        private State target;
        private WristPeer candidate;
        private Runnable cancelExpiry;

        void put(State next, WristPeer peer, Runnable cancel) {
            clear();
            target = next;
            candidate = peer;
            cancelExpiry = cancel;
        }

        boolean matches(String node, String session) {
            return target != null && target.nodeId.equals(node) && target.sessionId.equals(session);
        }

        void clear() {
            WristPeer previous = detach();
            if (previous != null) previous.end();
        }

        private WristPeer detach() {
            WristPeer previous = candidate;
            target = null;
            candidate = null;
            if (cancelExpiry != null) cancelExpiry.run();
            cancelExpiry = null;
            return previous;
        }

        String readyId(String node, String session) {
            if (matches(node, session) && candidate.hasUsableWarmTicket()) return target.callId;
            clear();
            return null;
        }

        WristPeer take(State call, WristPeer.Listener listener) {
            if (!matches(call.nodeId, call.sessionId) || !target.callId.equals(call.callId)) return null;
            WristPeer adopted = detach();
            adopted.bindListener(listener);
            return adopted;
        }
    }

    private static final WarmSlot warm = new WarmSlot();

    static void clearIdlePeer() {
        if (state.phase == Phase.IDLE) warm.clear();
    }

    static void prepare(Context context, String node, String session, String title) {
        if (state.phase != Phase.IDLE || warm.matches(node, session)) return;
        Handler handler = new Handler(Looper.getMainLooper());
        State target = new State(Phase.CONNECTING, node, session, title, UUID.randomUUID().toString(),
            false, false, "");
        Runnable expire = () -> {
            if (warm.target == target) warm.clear();
        };
        try {
            WristPeer idle = new WristPeer(context.getApplicationContext(), handler, target, new WristPeer.Listener() {
                @Override public void connected() { expire.run(); }
                @Override public void finished(String error) { expire.run(); }
                @Override public void onWarmFailed(String reason) { expire.run(); }
                @Override public void onWarmReady(String ticket, long expiresAtMs) {
                    handler.removeCallbacks(expire);
                    handler.postDelayed(expire, Math.max(0L, expiresAtMs - System.currentTimeMillis()
                        - WristPeer.WARM_EXPIRY_SAFETY_MARGIN_MS));
                }
            });
            warm.put(target, idle, () -> handler.removeCallbacks(expire));
            handler.postDelayed(expire, 30000);
            idle.prewarm();
        } catch (RuntimeException | UnsatisfiedLinkError unavailable) {
            warm.clear();
        }
    }

    public static void start(Context context, String nodeId, String sessionId, String title) {
        if (state.phase != Phase.IDLE) return;
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            publish(State.idle("Allow microphone access to start a call."));
            return;
        }
        if (nodeId.isEmpty() || sessionId.isEmpty()) {
            publish(State.idle("Select a thread from your phone."));
            return;
        }
        String callId = warm.readyId(nodeId, sessionId);
        if (callId == null) callId = UUID.randomUUID().toString();
        publish(new State(Phase.CONNECTING, nodeId, sessionId, title, callId, false, false, ""));
        try {
            context.startForegroundService(new Intent(context, WearCallService.class)
                .setAction(START).putExtra("callId", callId));
        } catch (RuntimeException denied) {
            warm.clear();
            publish(State.idle("Open Overseer on your watch to start a call."));
        }
    }

    public static void setMuted(boolean muted) {
        if (current != null && state.phase == Phase.ACTIVE)
            current.update(state.update(Phase.ACTIVE, muted, state.interrupted));
    }

    public static void end() {
        if (state.phase == Phase.IDLE) return;
        if (current != null && current.ownedCallId.equals(state.callId)) current.finishCall("");
        else {
            warm.clear();
            publish(State.idle(""));
        }
    }

    static WristPeer.LatencySnapshot lastConnectLatency() {
        return lastConnectLatency;
    }

    static boolean matches(String node, JSONObject body) { return state.matches(node, body); }
    static void remoteEnded(String node, JSONObject body) {
        if (current != null && state.matches(node, body)) current.finishCall("");
    }
    static void remoteAnalysisMode(String node, JSONObject body) {
        Object active = body.opt("active");
        if (current != null && state.matches(node, body) && active instanceof Boolean) {
            current.update(state.withAnalysisMode((Boolean) active));
        }
    }
    static void remoteMessageAppended(String node, JSONObject body) {
        if (!state.matches(node, body)) return;
        JSONObject raw = body.optJSONObject("message");
        if (raw == null) return;
        try {
            WearPhone.ChatMessage message = WearPhone.ChatMessage.fromJson(raw);
            String sessionId = body.optString("sessionId", "");
            for (MessageListener listener : new ArrayList<>(messageObservers)) {
                listener.onMessage(sessionId, message);
            }
        } catch (org.json.JSONException ignored) {
        }
    }

    @Override public void onCreate() {
        super.onCreate();
        current = this;
        audio = getSystemService(AudioManager.class);
        getSystemService(NotificationManager.class).createNotificationChannel(
            new NotificationChannel(CHANNEL, "Wrist calls", NotificationManager.IMPORTANCE_LOW));
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        String id = intent == null ? null : intent.getStringExtra("callId");
        if (START.equals(action)) {
            try {
                // Even an already cancelled startForegroundService must fulfill its promotion contract.
                startForeground(NOTIFICATION_ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
                if (state.callId.equals(id) && state.phase == Phase.CONNECTING && peer == null) {
                    ownedCallId = id;
                    begin();
                }
            } catch (RuntimeException | UnsatisfiedLinkError failure) {
                finishCall("Unable to start watch audio. Check microphone access and try again.");
            }
        } else if (END.equals(action) && state.callId.equals(id)) finishCall("");
        if (state.phase == Phase.IDLE) stopSelf(startId);
        return START_NOT_STICKY;
    }

    private void begin() {
        peer = warm.take(state, createPeerListener());
        main.postDelayed(timeout, 70000);
        focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setOnAudioFocusChangeListener(change -> {
                if (current == this && focus != null && ownedCallId.equals(state.callId)) onFocus(change);
            }, main).build();
        if (audio.requestAudioFocus(focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
            finishCall("Watch audio is in use.");
            return;
        }
        audio.setMode(AudioManager.MODE_IN_COMMUNICATION);
        routed = true;
        if (Build.VERSION.SDK_INT >= 31) {
            for (AudioDeviceInfo device : audio.getAvailableCommunicationDevices()) {
                if (device.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
                    audio.setCommunicationDevice(device);
                    break;
                }
            }
        } else audio.setSpeakerphoneOn(true);
        if (peer == null) {
            peer = new WristPeer(getApplicationContext(), main, state, createPeerListener());
            peer.start();
        } else if (!peer.activateWarm()) {
            startDirectFallback("expired");
        }
    }

    static State fallbackBinding(State previous) {
        return new State(Phase.CONNECTING, previous.nodeId, previous.sessionId, previous.title,
            UUID.randomUUID().toString(), previous.muted, previous.interrupted, "");
    }

    private void startDirectFallback(String reason) {
        long tap = peer.currentLatency().tapAtMs;
        peer.end();
        State next = fallbackBinding(state);
        ownedCallId = next.callId;
        peer = new WristPeer(getApplicationContext(), main, next, createPeerListener());
        publish(next);
        getSystemService(NotificationManager.class).notify(NOTIFICATION_ID, notification());
        peer.startFallback(tap, reason);
    }

    private WristPeer.Listener createPeerListener() {
        return new WristPeer.Listener() {
            @Override public void connected() {
                main.removeCallbacks(timeout);
                update(state.update(Phase.ACTIVE, state.muted, state.interrupted));
            }
            @Override public void finished(String error) { finishCall(error); }
            @Override public boolean onWarmActivateFallback(String reason) {
                if (state.phase == Phase.CONNECTING && peer != null) startDirectFallback(reason);
                return true;
            }
            @Override public void onLatencyUpdated(WristPeer.LatencySnapshot latency) {
                lastConnectLatency = latency;
            }
        };
    }

    private void onFocus(int change) {
        if (state.phase == Phase.IDLE || focus == null) return;
        if (change == AudioManager.AUDIOFOCUS_LOSS) finishCall("Another app took watch audio.");
        else update(state.update(state.phase, state.muted, change != AudioManager.AUDIOFOCUS_GAIN));
    }

    private void update(State next) {
        if (peer != null) peer.setAudio(next.microphoneEnabled(), next.phase == Phase.ACTIVE && !next.interrupted);
        publish(next);
        getSystemService(NotificationManager.class).notify(NOTIFICATION_ID, notification());
    }

    private Notification notification() {
        Intent end = new Intent(this, WearCallService.class).setAction(END)
            .setData(new Uri.Builder().scheme("overseer-call").authority("end").appendPath(state.callId).build())
            .putExtra("callId", state.callId);
        PendingIntent action = PendingIntent.getService(this, 0, end, PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = new Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_phone_call)
            .setContentTitle(state.title.isEmpty() ? "Overseer" : state.title)
            .setContentText(state.phase == Phase.CONNECTING ? "Connecting…" : state.interrupted
                ? "Audio paused" : state.muted ? "Microphone muted" : state.analysisMode
                ? "Analysis mode" : "Voice call")
            .setCategory(Notification.CATEGORY_CALL).setOnlyAlertOnce(true).setOngoing(true)
            .addAction(new Notification.Action.Builder(null, "End call", action).build());
        Intent show = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (show != null) builder.setContentIntent(PendingIntent.getActivity(this, 0, show, PendingIntent.FLAG_IMMUTABLE));
        return builder.build();
    }

    private void release() {
        main.removeCallbacks(timeout);
        if (peer != null) {
            peer.end();
            peer = null;
        }
        if (routed) {
            if (Build.VERSION.SDK_INT >= 31) audio.clearCommunicationDevice();
            else audio.setSpeakerphoneOn(false);
            audio.setMode(AudioManager.MODE_NORMAL);
            routed = false;
        }
        if (focus != null) {
            audio.abandonAudioFocusRequest(focus);
            focus = null;
        }
        stopForeground(STOP_FOREGROUND_REMOVE);
    }

    private void finishCall(String error) {
        release();
        ownedCallId = "";
        stopSelf();
        publish(State.idle(error));
    }

    @Override public void onDestroy() {
        if (current == this) {
            release();
            current = null;
            if (state.phase != Phase.IDLE && ownedCallId.equals(state.callId)) publish(State.idle(""));
        }
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
