package com.heliasar.overseer;

import android.Manifest;
import android.app.KeyguardManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.LocationManager;
import android.media.AudioManager;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.os.VibrationAttributes;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.service.voice.VoiceInteractionService;
import android.util.Log;
import android.widget.Toast;
import com.getcapacitor.JSObject;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.Predicate;
import org.json.JSONException;
import org.json.JSONObject;

/** Owns cold assistant calls outside MainActivity. Lifecycle and all media operations run on the main looper. */
final class AssistantVoice {
    record Binding(String sessionId, int epoch, String callId) {}
    private record ReusedCall(Context app, SecureCredentialPlugin.DeviceConfig device,
                              AssistantCallLocation location, Consumer<String> status) {
        String id() { return location.binding.callId(); }
    }

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    // Let a fenced DELETE cancel an in-flight offer on the daemon.
    private static final ScheduledExecutorService SIGNALING = Executors.newScheduledThreadPool(2);
    private static final long START_TIMEOUT_MS = 35_000;
    static final String UNLOCK_FIRST = "Unlock your phone to start Overseer voice.";
    static final String CONNECTING = "Calling…";
    static final String LISTENING = "Listening";
    static final String ENDED = "Voice call ended.";

    /** A call that goes on while its owner changes. */
    record Running(Binding binding, int sequence, VoiceCallService service, CallAudioDevices devices,
                   OpenAiMediaPeer peer, boolean focused) {}

    /** The page, once it wants to run this call. */
    interface Successor {
        void take(Running call);
        void ended(String reason);
    }

    private static volatile AssistantVoice current;
    private static volatile ReusedCall reused;

    private final Context app;
    private final SecureCredentialPlugin.DeviceConfig device;
    private final String callId;
    private final String sessionId;
    private final AssistantVoiceControl control;
    private final CallLocality locality;
    private final Runnable deadline = () -> finish("Voice connection timed out.");
    private volatile Binding live;
    private Binding controlBinding;
    private VoiceCallService service;
    private CallAudioDevices devices;
    private OpenAiMediaPeer peer;
    private Successor successor;
    private Consumer<String> status;
    private String captureId;
    private boolean offered;
    private boolean focused = true;
    private PhoneLocationFix placeFix;
    private CallCalendarWatch calendar;

    private final OpenAiMediaPeer.Host media = new OpenAiMediaPeer.Host() {
        @Override public void emit(String event, JSObject data) {
            if (current != AssistantVoice.this) return;
            if ("event".equals(event)) heardFromVoice(data.optString("message"));
            else if ("state".equals(event) && ("closed".equals(data.optString("state")) || "failed".equals(data.optString("state"))))
                finish("Voice connection ended.");
        }
        @Override public void failed(OpenAiMediaPeer peer, String reason) { finish(reason); }
        @Override public boolean interrupted() { return live == null || !focused; }
        @Override public CallAudioDevices audioDevices() { return devices; }
        @Override public void heard(OwnerSpeech event) { reportSpeech(event); }
        @Override public void recordingFailed() { finish("Android could not record assistant call audio."); }
    };

    private AssistantVoice(Context app, SecureCredentialPlugin.DeviceConfig device, Consumer<String> status,
                           ControlResume session) {
        this.app = app;
        this.device = device;
        this.status = status;
        callId = session.voiceCallId;
        sessionId = session.sessionId;
        control = new AssistantVoiceControl(this, device, MAIN, session);
        locality = new CallLocality(app, MAIN);
    }

    private static void onMain(Runnable operation) {
        if (Looper.myLooper() == Looper.getMainLooper()) operation.run();
        else MAIN.post(operation);
    }

    static void start(Context context, String ticket, Consumer<String> status) {
        Context app = context.getApplicationContext();
        onMain(() -> startOnMain(app, ticket, status));
    }

    private static void startOnMain(Context app, String ticket, Consumer<String> status) {
        if (!AssistantScreenPlugin.state.claimLaunch(ticket, SystemClock.elapsedRealtime())) {
            status.accept("Invoke Overseer again to start voice.");
            return;
        }
        String refusal = refusal(app);
        if (refusal != null) {
            reject(ticket, status, refusal);
            return;
        }
        SecureCredentialPlugin.DeviceConfig device;
        try {
            device = SecureCredentialPlugin.config(app);
        } catch (Exception unavailable) {
            reject(ticket, status, "Enroll this phone to use Overseer voice.");
            return;
        }
        AssistantVoice running = current;
        if (running != null) {
            running.status = status;
            running.acceptCapture(ticket);
            status.accept(running.live == null ? CONNECTING : LISTENING);
            return;
        }
        Binding warm = SecureCredentialPlugin.assistantBinding();
        if (warm != null) {
            follow(app, warm, status);
            if (acceptsCapture(app, ticket)) SecureCredentialPlugin.assistantCapture(ticket);
            status.accept(LISTENING);
            return;
        }
        if (reused != null) {
            reused.location().release();
            reused = null;
        }
        if (CallAudioPlugin.callInProgress() || SecureCredentialPlugin.isVoiceConnecting()) {
            reject(ticket, status, "A phone call is already starting or active.");
            return;
        }
        AssistantVoice opening = new AssistantVoice(app, device, status,
            new ControlResume(UUID.randomUUID().toString(), "openai", UUID.randomUUID().toString(), 0));
        AssistantHangup.callStarted();
        current = opening;
        // The watch saves its pending binding before checking CallAudioPlugin.callInProgress().
        if (WearPhoneService.binding(app) != null) {
            AssistantScreenPlugin.clearCapture(ticket);
            opening.finish("End the call on your watch first.");
            WearPhoneService.recover(app);
            return;
        }
        opening.acceptCapture(ticket);
        MAIN.postDelayed(opening.deadline, START_TIMEOUT_MS);
        try {
            app.startForegroundService(new Intent(app, VoiceCallService.class)
                .setAction(VoiceCallService.ASSISTANT_START).putExtra("callId", opening.callId));
            status.accept(CONNECTING);
            buzz(app);
            SecureCredentialPlugin.assistantCallRuns();
        } catch (RuntimeException unavailable) {
            opening.finish("Android could not start assistant call audio.");
        }
    }

    /** The owner feels that the button did something, also when they look elsewhere. */
    private static void buzz(Context app) {
        Vibrator vibrator = app.getSystemService(Vibrator.class);
        if (vibrator != null) vibrator.vibrate(VibrationEffect.createPredefined(VibrationEffect.EFFECT_DOUBLE_CLICK),
            VibrationAttributes.createForUsage(VibrationAttributes.USAGE_COMMUNICATION_REQUEST));
    }

    /** Tells a window about the call that runs, without being asked for a new one. */
    static void watch(Context context, Consumer<String> status) {
        AssistantVoice running = current;
        if (running != null) {
            running.status = status;
            status.accept(running.live == null ? CONNECTING : LISTENING);
        } else if (CallAudioPlugin.protectsVoice()) {
            Binding warm = SecureCredentialPlugin.assistantBinding();
            if (warm != null) follow(context.getApplicationContext(), warm, status);
            // The connection is on its way back. The window comes again once it is there.
            status.accept(LISTENING);
        } else status.accept(ENDED);
    }

    private static void follow(Context app, Binding warm, Consumer<String> status) {
        if (reused != null) reused.location().release();
        try {
            reused = new ReusedCall(app, SecureCredentialPlugin.config(app), new AssistantCallLocation(warm), status);
        } catch (Exception unavailable) {
            reused = null;
        }
    }

    /** The call that the app does not run itself: its call and session. */
    static JSObject describe() {
        AssistantVoice owner = current;
        return owner == null ? null : new JSObject().put("id", owner.callId).put("sessionId", owner.sessionId);
    }

    /** Lets the page run this call as soon as it is up. False if there is no such call. */
    static boolean handOver(String id, Successor next) {
        AssistantVoice owner = current;
        if (owner == null || !owner.callId.equals(id) || owner.successor != null) return false;
        owner.successor = next;
        owner.handOver();
        return true;
    }

    static void keep(Successor next) {
        AssistantVoice owner = current;
        if (owner != null && owner.successor == next) owner.successor = null;
    }

    static void pageReturned() {
        onMain(() -> { if (current != null) current.handOver(); });
    }

    private void handOver() {
        // A page in the background may not open the connection that it needs.
        if (successor == null || live == null || !SecureCredentialPlugin.inForeground()) return;
        Successor next = successor;
        Consumer<String> window = status;
        successor = null;
        current = null;
        clearScreenOffer();
        stopLocalWork();
        control.close();
        next.take(new Running(live, control.sequence(), service, devices, peer, focused));
        // The window stays until the page shows the call, and can still end it.
        if (window != null) {
            follow(app, live, window);
            window.accept(LISTENING);
        }
        CallWindow.refresh();
    }

    /** Takes a call back whose page goes away. The page must not run it any more. */
    static boolean takeBack(Context context, Running call) {
        SecureCredentialPlugin.DeviceConfig device;
        try {
            device = SecureCredentialPlugin.config(context);
        } catch (Exception unavailable) {
            return false;
        }
        Binding binding = call.binding();
        ControlResume session = new ControlResume(binding.sessionId(), "openai", binding.callId(), call.sequence());
        session.established = true;
        session.epoch = binding.epoch();
        AssistantVoice owner = new AssistantVoice(context.getApplicationContext(), device, null, session);
        owner.live = owner.controlBinding = binding;
        owner.service = call.service();
        owner.devices = call.devices();
        owner.focused = call.focused();
        owner.peer = call.peer();
        if (reused != null) {
            owner.status = reused.status();
            reused.location().release();
            reused = null;
        }
        current = owner;
        owner.devices.listen(owner::focusChanged, () -> {});
        owner.peer.handTo(owner.media);
        owner.control.open();
        CallWindow.refresh();
        return true;
    }

    boolean isLive() { return live != null; }

    void named(JSONObject session) { CallPersona.save(app, session); }

    private void heardFromVoice(String message) {
        try {
            JSONObject event = new JSONObject(message);
            if ("session.started".equals(event.optString("type"))) mediaReady();
            String reason = AssistantVoiceControl.mediaEndReason(event);
            if (reason != null) finish(reason);
        } catch (JSONException ignored) {}
    }

    static boolean unlocked(Context context) {
        KeyguardManager keyguard = context.getSystemService(KeyguardManager.class);
        PowerManager power = context.getSystemService(PowerManager.class);
        return keyguard != null && !keyguard.isKeyguardLocked() && !keyguard.isDeviceLocked()
            && power != null && power.isInteractive();
    }

    private static boolean holdsAssistantRole(Context context) {
        return DefaultAssistantAccess.isAssistantRoleHeld(context) &&
            VoiceInteractionService.isActiveService(context,
                new ComponentName(context, OverseerVoiceInteractionService.class));
    }

    private static String refusal(Context context) {
        if (!holdsAssistantRole(context))
            return "Select Overseer as your Android assistant to start voice.";
        if (!unlocked(context)) return UNLOCK_FIRST;
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED)
            return "Allow microphone access in app settings to start voice.";
        if (!BuildConfig.DEBUG && ReleaseUpdates.installInProgress(context))
            return "Overseer is installing an update.";
        return null;
    }

    private static void reject(String ticket, Consumer<String> status, String message) {
        AssistantScreenPlugin.clearCapture(ticket);
        status.accept(message);
    }

    static boolean hasCall() { return current != null; }

    /** Whether the owner turned the microphone off in the app, whoever runs the call now. */
    static boolean isMuted() {
        AssistantVoice owner = current;
        OpenAiMediaPeer peer = owner != null ? owner.peer : NativeOpenAiMediaPlugin.running();
        return peer != null && !peer.inputEnabled;
    }

    /** The call that runs, in the app or without it. Null if there is none. */
    static String runningCall() {
        AssistantVoice owner = current;
        return owner != null ? owner.callId : CallAudioPlugin.runningCall();
    }

    static boolean isCall(String id) {
        AssistantVoice owner = current;
        return owner != null && owner.callId.equals(id);
    }

    static Binding binding() {
        AssistantVoice owner = current;
        if (owner != null) return unlocked(owner.app) ? owner.live : null;
        ReusedCall attached = reused;
        if (attached == null || !unlocked(attached.app())) return null;
        Binding warm = SecureCredentialPlugin.assistantBinding();
        return warm != null && attached.id().equals(warm.callId()) ? warm : null;
    }

    static void end() {
        onMain(() -> {
            AssistantVoice owner = current;
            if (owner != null) owner.finish(ENDED);
            // Also while the app has no connection to the server. The microphone is on all the same.
            else CallAudioPlugin.endFromAssistant(CallAudioPlugin.runningCall());
        });
    }

    static void warmEnded(String id) {
        ReusedCall ended = reused;
        if (ended == null || !ended.id().equals(id)) return;
        reused = null;
        ended.location().release();
        ended.status().accept(ENDED);
    }

    static boolean owns(VoiceCallService candidate) {
        AssistantVoice owner = current;
        return owner != null && owner.service == candidate;
    }

    static void serviceStarted(VoiceCallService service, String id) {
        AssistantVoice owner = current;
        if (owner == null || !owner.callId.equals(id) || owner.service != null
                || !owner.mayContinueStartup()) return;
        owner.service = service;
        try {
            service.promote(id);
            owner.devices = new CallAudioDevices(service, owner::focusChanged, () -> {});
            owner.devices.start();
            owner.control.open();
        } catch (RuntimeException unavailable) {
            owner.finish("Android could not start assistant call audio.");
        }
    }

    static boolean endFromSystem(VoiceCallService service, String id) {
        if (!owns(service)) return false;
        if (current.callId.equals(id)) current.finish(ENDED);
        return true;
    }

    static void serviceLost(VoiceCallService service) {
        if (owns(service)) current.finish("Android ended assistant call audio.");
    }

    static void screenOff() {
        AssistantScenes.screenOff();
        AssistantScreenPlugin.clearCapture(null);
        stopCallLocation();
        AssistantVoice owner = current;
        if (owner != null && owner.live == null) owner.finish("Unlock your phone to start Overseer voice.");
    }

    static void locationChanged(boolean enabled) {
        if (!enabled && reused != null) reused.location().unavailableNow();
        AssistantVoice owner = current;
        if (owner == null) return;
        Binding binding = owner.controlBinding;
        if (binding != null)
            owner.control.send(CallLocality.sharingFrame(binding.sessionId(), binding.epoch(), enabled));
        if (!enabled) {
            owner.locality.clear();
            if (owner.placeFix != null) owner.placeFix.unavailable();
        }
    }

    private static void stopCallLocation() {
        if (reused != null) reused.location().screenOff();
        AssistantVoice owner = current;
        if (owner != null) {
            owner.locality.clear();
            if (owner.placeFix != null) {
                owner.placeFix.cancel();
                owner.placeFix = null;
            }
        }
    }

    boolean mayContinueStartup() {
        if (current != this) return false;
        String error = refusal(app);
        if (error == null) {
            try {
                if (!device.equals(SecureCredentialPlugin.config(app))) error = "Enrollment changed. Invoke Overseer again.";
            } catch (Exception unavailable) {
                error = "Enroll this phone to use Overseer voice.";
            }
        }
        if (error == null) return true;
        finish(error);
        return false;
    }

    void controlReady(Binding binding, boolean calendarRequested, boolean calendarAnswers) {
        controlBinding = binding;
        if (live != null) {
            // The same call over another connection. A window that shows it needs the new one.
            live = binding;
            watchCalendar(binding, calendarRequested, calendarAnswers);
            control.send(CallLocality.sharingFrame(binding.sessionId(), binding.epoch(), CallLocality.enabled(app)));
            if (status != null) status.accept(LISTENING);
            return;
        }
        if (!mayContinueStartup()) return;
        try {
            OpenAiMediaPeer.initialize(app);
            peer = new OpenAiMediaPeer(callId, callId, media, MAIN, true, SystemClock.elapsedRealtime());
            // The page can turn the camera on later in the same call.
            peer.offer(app, false, true, false, this::signal);
            watchCalendar(binding, calendarRequested, calendarAnswers);
        } catch (RuntimeException | LinkageError unavailable) {
            finish("Unable to start native voice audio.");
        }
    }

    private void watchCalendar(Binding binding, boolean requested, boolean answers) {
        if (calendar != null) calendar.stop();
        // While the phone is locked only a withdrawal may leave it. Unlocking sends the rest.
        calendar = !requested ? null : CallCalendar.watch(app, binding.sessionId(), binding.epoch(), answers,
            (frame, shared) -> current == this && (!shared || unlocked(app)) && control.send(frame));
    }

    private void signal(String offer) {
        if (!mayContinueStartup()) return;
        Binding target = controlBinding;
        SIGNALING.execute(() -> {
            if (current != this) return;
            if (!unlocked(app)) {
                MAIN.post(() -> finish("Unlock your phone to start Overseer voice."));
                return;
            }
            try {
                String answer = control.answer(target, offer);
                MAIN.post(() -> {
                    if (!mayContinueStartup()) return;
                    try {
                        peer.answer(answer, () -> {});
                    } catch (RuntimeException | LinkageError invalid) {
                        finish("Unable to apply the voice answer.");
                    }
                });
            } catch (Exception unavailable) {
                MAIN.post(() -> finish(AssistantVoiceControl.startupFailure(unavailable)));
            }
        });
    }

    void mediaReady() {
        if (live != null || !mayContinueStartup()) return;
        live = controlBinding;
        applyAudioFocus();
        if (current != this) return;
        MAIN.removeCallbacks(deadline);
        if (status != null) status.accept(LISTENING);
        updateScreenOffer();
        handOver();
    }

    private void focusChanged(int change) {
        if (current != this) return;
        if (change == AudioManager.AUDIOFOCUS_LOSS) {
            finish("Another app took over call audio.");
            return;
        }
        focused = change == AudioManager.AUDIOFOCUS_GAIN;
        devices.setFocused(focused);
        if (live != null) applyAudioFocus();
    }

    void reportSpeech(OwnerSpeech event) {
        if (current == this && controlBinding != null && control.acceptsSpeech())
            control.send(OwnerSpeechCapture.frame(controlBinding.sessionId(), controlBinding.epoch(), event));
    }

    private void applyAudioFocus() {
        try {
            peer.applyAudio();
        } catch (RuntimeException | LinkageError unavailable) {
            finish("Android could not enable assistant call audio.");
        }
    }

    private static boolean acceptsCapture(Context app, String ticket) {
        if (AssistantScreenPlugin.mayCapture(app)
                && AssistantScreenPlugin.state.accept(ticket, SystemClock.elapsedRealtime())) {
            AssistantScreenPlugin.changed();
            return true;
        }
        AssistantScreenPlugin.clearCapture(ticket);
        return false;
    }

    private void acceptCapture(String ticket) {
        clearScreenOffer();
        if (acceptsCapture(app, ticket)) captureId = ticket;
        updateScreenOffer();
    }

    static void screenChanged() {
        MAIN.post(() -> {
            AssistantVoice owner = current;
            if (owner != null) owner.updateScreenOffer();
        });
    }

    private void updateScreenOffer() {
        String id = captureId;
        if (id == null) return;
        if (!AssistantScreenPlugin.state.expectsCapture(id, SystemClock.elapsedRealtime()) ||
            !AssistantScreenPlugin.mayCapture(app)) {
            clearScreenOffer();
        } else if (live != null && !offered) {
            var metadata = AssistantScreenPlugin.state.metadata(SystemClock.elapsedRealtime());
            if (metadata != null && id.equals(metadata.id())) {
                try {
                    offered = control.send(screenFrame("android.screen.offer", id));
                } catch (JSONException invalid) {
                    clearScreenOffer();
                }
            }
        }
    }

    private JSONObject screenFrame(String type, String id) throws JSONException {
        return new JSONObject().put("type", type).put("sessionId", controlBinding.sessionId())
            .put("connectionEpoch", controlBinding.epoch()).put("captureId", id);
    }

    private void clearScreenOffer() {
        String id = captureId;
        if (id == null) return;
        captureId = null;
        if (offered) {
            try { control.send(screenFrame("android.screen.clear", id)); }
            catch (JSONException ignored) {}
        }
        offered = false;
        AssistantScreenPlugin.clearCapture(id);
    }

    void controlFrame(JSONObject frame) throws JSONException {
        if (current != this || !AssistantVoiceControl.matches(frame, controlBinding)) return;
        String type = frame.optString("type");
        if ("voice_call_ended".equals(type)) {
            finish(AssistantVoiceControl.controlEndReason(frame));
        } else if ("phone.action".equals(type)) {
            phoneAction(frame);
        } else if (offered && frame.optString("captureId").equals(captureId)) {
            if ("android.screen.consumed".equals(type)) {
                offered = false;
                String consumed = captureId;
                captureId = null;
                if (AssistantScreenPlugin.state.consumeText(consumed)) AssistantScreenPlugin.changed();
            } else if ("android.screen.read".equals(type)) {
                String request = frame.getString("requestId");
                if (request.isBlank()) return;
                String text = AssistantScreenPlugin.takeText(app, captureId);
                if (text == null) clearScreenOffer();
                else control.send(screenFrame("android.screen.result", captureId)
                    .put("requestId", request).put("text", text));
            }
        }
    }

    private static boolean allowsLocation(Context app) {
        return unlocked(app) && CallLocality.enabled(app)
            && (app.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || app.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED);
    }

    static boolean warmLocation(Binding binding, PhoneAction action,
                                Predicate<SecureCredentialPlugin.DeviceConfig> current, Consumer<JSObject> reply) {
        ReusedCall attached = reused;
        if (attached == null || !attached.location().handles(binding, action)) return false;
        Context app = attached.app();
        attached.location().request(action.id(),
            () -> holdsAssistantRole(app) && allowsLocation(app) && current.test(attached.device()),
            complete -> sampleWarmLocation(app, complete), reply);
        return true;
    }

    private static Runnable sampleWarmLocation(Context app, Consumer<JSObject> complete) {
        String pairing = SecureCredentialPlugin.pairing(app);
        PhoneLocationFix sample = new PhoneLocationFix(MAIN, (fix, error) -> {
            if (fix == null) {
                complete.accept(PhoneActions.unavailable(error));
                return;
            }
            PhoneReading.observed(app, pairing, fix);
            JSObject result = new JSObject().put("status", "location").put("latitude", fix.getLatitude())
                .put("longitude", fix.getLongitude());
            if (fix.hasAccuracy()) result.put("accuracyMeters", (double) fix.getAccuracy());
            complete.accept(result);
        });
        LocationManager manager = app.getSystemService(LocationManager.class);
        try {
            if (manager != null) sample.start(manager, 15_000);
            else complete.accept(AssistantCallLocation.unavailable());
        } catch (SecurityException unavailable) {
            sample.cancel();
            complete.accept(AssistantCallLocation.unavailable());
        }
        return sample::cancel;
    }

    private void phoneAction(JSONObject frame) throws JSONException {
        String id = frame.getString("requestId");
        if (!PhoneAction.validId(id)) return;
        String kind = frame.getJSONObject("action").optString("kind");
        if ("location".equals(kind)) {
            if (live == null || !allowsLocation(app) || placeFix != null) {
                replyLocation(id, null);
                return;
            }
            String pairing = SecureCredentialPlugin.pairing(app);
            placeFix = new PhoneLocationFix(MAIN, (fix, error) -> {
                placeFix = null;
                if (fix != null) PhoneReading.observed(app, pairing, fix);
                replyLocation(id, fix);
            });
            placeFix.start(app.getSystemService(android.location.LocationManager.class), 15_000);
            return;
        }
        if ("local_context".equals(kind)) {
            if (allowsLocation(app)) locality.get(result -> replyLocalContext(id, result));
            else replyLocalContext(id, null);
            return;
        }
        PhoneAction action;
        try {
            action = PhoneAction.parse(frame);
        } catch (IllegalArgumentException | JSONException invalid) {
            reply(id, PhoneActions.unavailable("Invalid phone action."));
            return;
        }
        PhoneApps.of(app).run(controlBinding.sessionId(), callId, action, () -> current == this,
            result -> reply(id, result));
    }

    private void reply(String id, JSONObject result) {
        if (current != this) return;
        try {
            control.send(new JSONObject().put("type", "phone.result").put("requestId", id)
                .put("sessionId", controlBinding.sessionId()).put("connectionEpoch", controlBinding.epoch())
                .put("result", result));
        } catch (JSONException ignored) {}
    }

    private void replyLocation(String id, android.location.Location fix) {
        if (current != this) return;
        try {
            JSONObject result = fix != null && allowsLocation(app)
                ? new JSONObject().put("status","location").put("latitude",fix.getLatitude())
                    .put("longitude",fix.getLongitude())
                : PhoneActions.unavailable("Phone location unavailable.");
            reply(id, result);
        } catch (JSONException ignored) {}
    }

    private void replyLocalContext(String id, JSONObject location) {
        if (current != this) return;
        try {
            JSONObject motion = unlocked(app) ? CallMotion.currentSnapshot(app) : null;
            boolean resolved = location != null && "local_context".equals(location.optString("status"))
                && allowsLocation(app);
            JSONObject result;
            if (resolved) result = new JSONObject(location.toString());
            else if (motion != null) result = new JSONObject().put("status", "local_context");
            else result = PhoneActions.unavailable("Assistant call location is unavailable.");
            if (motion != null) result.put("motion", motion);
            reply(id, result);
        } catch (JSONException ignored) {}
    }

    void finish(String reason) {
        if (current != this) return;
        current = null;
        boolean connected = live != null;
        live = null;
        clearScreenOffer();
        stopLocalWork();
        if (peer != null) {
            try { peer.close(reason); }
            catch (RuntimeException | LinkageError failure) { Log.w("AssistantVoice", "Could not release voice media"); }
            peer = null;
        }
        if (devices != null) {
            try { devices.close(); }
            catch (RuntimeException failure) { Log.w("AssistantVoice", "Could not release audio routes"); }
            devices = null;
        }
        VoiceCallService ending = service;
        service = null;
        if (ending != null) ending.end();
        control.close();
        if (ENDED.equals(reason)) PhoneApps.of(app).playAfterCall(callId, played -> {});
        else PhoneApps.of(app).discardPlayback(callId);
        if (controlBinding != null) {
            Binding target = controlBinding;
            AssistantHangup endingCall = new AssistantHangup(target, () -> control.hangup(target),
                connected ? AssistantHangup.currentReceipt(MAIN::post,
                    text -> Toast.makeText(app, text, Toast.LENGTH_LONG).show()) : null);
            SIGNALING.execute(() -> hangup(endingCall, 0));
        }
        Consumer<String> listener = status;
        Successor waiting = successor;
        status = null;
        successor = null;
        if (listener != null) listener.accept(reason);
        if (waiting != null) waiting.ended(reason);
        CallWindow.refresh();
    }

    private void stopLocalWork() {
        MAIN.removeCallbacks(deadline);
        locality.clear();
        if (calendar != null) calendar.stop();
        calendar = null;
        if (placeFix != null) placeFix.cancel();
        placeFix = null;
    }

    private static void hangup(AssistantHangup call, int attempt) {
        switch (call.tryEnd(attempt == 2)) {
            case RETRY -> SIGNALING.schedule(() -> hangup(call, attempt + 1), 2L << attempt, TimeUnit.SECONDS);
            case UNACKNOWLEDGED -> Log.w("AssistantVoice", "Voice hangup was not acknowledged");
            case DONE -> {}
        }
    }
}
