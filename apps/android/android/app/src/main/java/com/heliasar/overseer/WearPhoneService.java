package com.heliasar.overseer;

import android.app.KeyguardManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.PowerManager;
import android.util.Log;
import com.google.android.gms.tasks.Task;
import com.google.android.gms.tasks.Tasks;
import com.google.android.gms.wearable.Node;
import com.google.android.gms.wearable.Wearable;
import com.google.android.gms.wearable.WearableListenerService;
import com.heliasar.overseer.wear.WearProtocol;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONException;
import org.json.JSONObject;

/** Paired phone owns enrollment and the exact daemon session. Wear owns both media tracks. */
public final class WearPhoneService extends WearableListenerService {
    // Ordinary handset startup can check the binding without constructing network clients.
    private static final class Network {
        static final ScheduledExecutorService IO = Executors.newSingleThreadScheduledExecutor();
        static final OkHttpClient HTTP = DaemonAddresses.client()
            .followRedirects(false).retryOnConnectionFailure(false)
            .connectTimeout(6, TimeUnit.SECONDS).readTimeout(25, TimeUnit.SECONDS)
            .callTimeout(30, TimeUnit.SECONDS).build();
        // A slow history read must never hold up a hangup or a call offer.
        static final ExecutorService CHAT = Executors.newSingleThreadExecutor();
        // Recover stale connections on read-only requests after the watch sleeps.
        static final WearConversation CONVERSATION = new WearConversation(
            HTTP.newBuilder().retryOnConnectionFailure(true).build());
    }
    private static final int MAX_WEAR_BYTES = 95_000;
    private static final String CALLS = "/v1/openai/calls";
    // Access to the bootstrap socket and retries is serialized on io.
    private static Bootstrap control;
    static volatile String monitored;
    private static volatile String negotiatingSession;

    static boolean negotiating(String session) { return session.equals(negotiatingSession); }

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("wear-companion", MODE_PRIVATE);
    }

    static WearCallBinding binding(Context c) {
        return WearCallBinding.decode(prefs(c).getString("call", null));
    }

    static void clearEnrollment(Context c, SecureCredentialPlugin.DeviceConfig device, Callable<Void> clearCredential)
        throws Exception {
        // An offer must finish before cleanup, and the next offer must see the cleared credential.
        try {
            Network.IO.submit(() -> {
                WearCallBinding saved = binding(c);
                if (saved != null) {
                    try {
                        finish(c, device, saved);
                        notifyEnded(c, saved, "");
                    } catch (Exception unavailable) {
                        Log.w("OverseerWear", "Could not confirm watch hangup before clearing enrollment");
                    }
                }
                clearCredential.call();
                WearCallBinding remaining = binding(c);
                prefs(c).edit().clear().apply();
                if (remaining != null) {
                    closeControl(remaining.call());
                    notifyEnded(c, remaining, "");
                }
                return null;
            }).get();
        } catch (ExecutionException failure) {
            if (failure.getCause() instanceof Exception cause) throw cause;
            throw failure;
        }
    }

    static void locationChanged(boolean enabled) {
        Bootstrap active = control;
        if (active != null && active.ready && active.socket != null)
            active.socket.send(CallLocality.sharingFrame(active.session, active.epoch, enabled).toString());
    }

    static void motionChanged(JSONObject motion) {
        Network.IO.execute(() -> {
            Bootstrap active = control;
            if (active == null || !active.ready || active.socket == null) return;
            try {
                JSONObject frame = new JSONObject().put("type", "call.motion")
                    .put("sessionId", active.session)
                    .put("connectionEpoch", active.epoch)
                    .put("motion", motion != null ? motion : JSONObject.NULL);
                if (!active.socket.send(frame.toString()))
                    Log.w("OverseerWear", "Could not queue watch call motion");
            } catch (JSONException ignored) {
                Log.w("OverseerWear", "Could not encode watch call motion");
            }
        });
    }

    static void recover(Context c) {
        if (binding(c) == null) return;
        Context app = c.getApplicationContext();
        Network.IO.execute(() -> {
            WearCallBinding saved = binding(app);
            if (saved != null && !saved.call().equals(monitored)) checkWatch(app, saved, 0);
        });
    }

    @Override public Task<byte[]> onRequest(String node, String path, byte[] request) {
        boolean chat = WearProtocol.PERSONA.equals(path) || WearProtocol.CONVERSATION.equals(path);
        if (!chat && !WearProtocol.OLD_THREADS.equals(path) && !WearProtocol.OLD_MESSAGES.equals(path)
            && !WearProtocol.OFFER.equals(path) && !WearProtocol.END.equals(path)) return null;
        Context app = getApplicationContext();
        String pairing = SecureCredentialPlugin.pairing(app);
        return Tasks.call(chat ? Network.CHAT : Network.IO, () -> {
            JSONObject response;
            try {
                if (request == null || request.length > MAX_WEAR_BYTES)
                    throw new WristError("Invalid watch request.");
                JSONObject body = new JSONObject(new String(request, StandardCharsets.UTF_8));
                if (requiresUpdate(path, body)) throw new WristError("Update the watch app.");
                if (!SecureCredentialPlugin.hasStoredEnrollment(app))
                    throw new WristError("Enroll Overseer on your phone first.");
                var device = SecureCredentialPlugin.config(app, pairing);
                if (WearProtocol.PERSONA.equals(path)) {
                    response = Network.CONVERSATION.persona(device);
                } else if (WearProtocol.CONVERSATION.equals(path)) {
                    response = Network.CONVERSATION.page(device, node, body);
                } else {
                    String call = body.getString("callId");
                    if (!UUID.fromString(call).toString().equals(call))
                        throw new WristError("Invalid watch call.");
                    if (BuildConfig.DEBUG) {
                        boolean locked = app.getSystemService(KeyguardManager.class).isDeviceLocked();
                        boolean interactive = app.getSystemService(PowerManager.class).isInteractive();
                        Log.d("OverseerWear", path + " call=" + call + " locked=" + locked + " interactive=" + interactive);
                    }
                    response = WearProtocol.OFFER.equals(path)
                        ? offer(app, device, node, call, body.getString("sdp"))
                        : end(app, device, node, call);
                }
            } catch (Exception e) {
                Log.w("OverseerWear", "Request failed on " + path + " (" + e.getClass().getSimpleName() + ")");
                response = new JSONObject().put("error", problem(e));
            }
            return bytes(response);
        });
    }

    /** Sends what the watch recorded, as the device that this phone is enrolled as. */
    static WearDictation dictation(Context c) throws Exception {
        Context app = c.getApplicationContext();
        if (!SecureCredentialPlugin.hasStoredEnrollment(app))
            throw new WristError("Enroll Overseer on your phone first.");
        var device = SecureCredentialPlugin.config(app);
        return new WearDictation(new WearDictation.Daemon() {
            @Override public String transcribe(byte[] audio, double seconds) throws Exception {
                return SecureCredentialPlugin.transcribe(device, audio, "audio/mp4", seconds).getString("text");
            }
            @Override public JSONObject leg() throws Exception { return Network.CONVERSATION.leg(device); }
            @Override public boolean deliver(JSONObject leg, String commandId, WearDictation.Frame frame) throws Exception {
                // In turn with the calls of the watch, which need the same connection.
                try {
                    return Network.IO.submit(() -> deliverMessage(app, device, leg, commandId, frame)).get();
                } catch (ExecutionException failure) {
                    if (failure.getCause() instanceof Exception cause) throw cause;
                    throw failure;
                }
            }
        }, new WearDictation.Store() {
            @Override public JSONObject read() throws JSONException {
                String saved = prefs(app).getString("dictation", null);
                return saved == null ? null : new JSONObject(saved);
            }
            @Override public void write(JSONObject state) throws IOException {
                if (!prefs(app).edit().putString("dictation", state.toString()).commit())
                    throw new IOException("Could not save the dictation");
            }
        });
    }

    static boolean deliverMessage(Context c, SecureCredentialPlugin.DeviceConfig device, JSONObject leg,
                                  String commandId, WearDictation.Frame frame) throws Exception {
        String session = leg.getString("sessionId");
        if (binding(c) != null) {
            // It can be left over from a call that this process does not know about.
            recover(c);
            throw new PhoneBusy();
        }
        try {
            negotiatingSession = session;
            if (!SecureCredentialPlugin.pauseForWatch(session)) throw new PhoneBusy();
            MessageSocket message = new MessageSocket(leg, commandId, frame);
            WebSocket socket = Network.HTTP.newWebSocket(controlRequest(device).build(), message);
            try {
                return message.taken.get(20, TimeUnit.SECONDS);
            } finally {
                socket.close(1000, null);
            }
        } finally {
            negotiatingSession = null;
            SecureCredentialPlugin.resumeAfterWatch();
        }
    }

    /** A code that the watch has words for, or the words themselves. */
    static JSONObject dictationProblem(Exception error) throws JSONException {
        if (error instanceof PhoneBusy) return new JSONObject().put("state", "BUSY");
        // These need the owner. Anything else can pass, so the watch tries again.
        if (error instanceof WristError || (error instanceof SecureCredentialPlugin.HttpStatusException status
            && status.code >= 400 && status.code < 500 && status.code != 408 && status.code != 429))
            return new JSONObject().put("error", problem(error));
        // The daemon answered without a text.
        return new JSONObject().put("state", error instanceof JSONException ? "UNHEARD" : "OFFLINE");
    }

    static String problem(Exception error) {
        if (error instanceof WristError) return error.getMessage();
        if (error instanceof SecureCredentialPlugin.HttpStatusException status) {
            if (status.code == 401 || status.code == 403) return "Reconnect Overseer on your phone.";
            if (status.code == 402) {
                return AssistantVoiceControl.OUT_OF_CREDITS;
            }
        }
        return "Phone could not reach this conversation. Try again.";
    }

    static boolean requiresUpdate(String path, JSONObject body) {
        return WearProtocol.OLD_THREADS.equals(path) || WearProtocol.OLD_MESSAGES.equals(path)
            || (WearProtocol.OFFER.equals(path) && body.has("sessionId"));
    }

    static JSONObject bootstrap(JSONObject leg, String call, String watchName) throws JSONException {
        return new JSONObject().put("type", leg.getString("mode")).put("provider", leg.getString("provider"))
            .put("owner", "android").put("voiceCallId", call).put("sessionId", leg.getString("sessionId"))
            .put("afterSequence", leg.getInt("afterSequence")).put("callLocality", 1)
            .put("callDevice", new JSONObject().put("kind", "watch").put("name", watchName)
                .put("timeZone", java.util.TimeZone.getDefault().getID()));
    }

    private static JSONObject offer(Context c, SecureCredentialPlugin.DeviceConfig device, String node,
                                    String call, String sdp) throws Exception {
        try { CallMotion.syncRegistration(c); } catch (RuntimeException | LinkageError ignored) {}
        if (!SecureCredentialPlugin.isValidOpenAiSdp(sdp)) throw new WristError("Invalid watch audio offer.");
        Task<List<Node>> nodes = Wearable.getNodeClient(c).getConnectedNodes();
        JSONObject leg = Network.CONVERSATION.leg(device);
        String session = leg.getString("sessionId");
        WearCallBinding opening = new WearCallBinding(node, session, call, 0);
        WearCallBinding previous = binding(c);
        if (previous != null) {
            monitorIfNeeded(c, previous);
            if (!previous.node().equals(node) || previous.call().equals(call) || !watchReportsActive(c, opening))
                throw new WristError("A watch call is already in progress.");
            // Only the call currently displayed on this watch may replace its abandoned binding.
            finish(c, device, previous);
        }
        WearCallBinding live = opening;
        try {
            save(c, opening);
            negotiatingSession = session;
            if (!SecureCredentialPlugin.pauseForWatch(session))
                throw new WristError("Finish the call or connection on your phone first.");
            control = new Bootstrap(c, device, opening, leg, watchName(nodes, node));
            int epoch = control.establish();
            live = new WearCallBinding(node, session, call, epoch);
            save(c, live);
            JSONObject answer = request(device, CALLS, "POST", live.daemonFence().put("sdp", sdp).put("dcid", 4));
            String remote = answer.getString("answerSdp");
            if (!SecureCredentialPlugin.isValidOpenAiSdp(remote))
                throw new WristError("Invalid voice service answer.");
            JSONObject result = live.identity().put("sdp", remote).put("persona", control.persona);
            if (bytes(result).length > MAX_WEAR_BYTES) throw new WristError("Voice service answer is too large.");
            checkLater(c, live, 0);
            return result;
        } catch (Exception failure) {
            closeControl(call);
            try {
                finish(c, device, live);
            } catch (Exception cleanup) {
                failure.addSuppressed(cleanup);
                checkLater(c, live, 0);
            }
            throw failure;
        } finally {
            negotiatingSession = null;
            SecureCredentialPlugin.resumeAfterWatch();
        }
    }

    private static String watchName(Task<List<Node>> nodes, String nodeId) throws InterruptedException {
        try {
            for (Node peer : Tasks.await(nodes, 250, TimeUnit.MILLISECONDS))
                if (nodeId.equals(peer.getId())) return peer.getDisplayName();
        } catch (CancellationException | ExecutionException | TimeoutException ignored) {
            // Discovery runs alongside session lookup. A missing label must not hold up the call.
        }
        return null;
    }

    private static JSONObject end(Context c, SecureCredentialPlugin.DeviceConfig device, String node,
                                  String call) throws Exception {
        WearCallBinding saved = binding(c);
        if (saved != null && saved.matches(node, call)) {
            try {
                finish(c, device, saved);
            } catch (Exception failure) {
                monitorIfNeeded(c, saved);
                throw failure;
            }
        }
        return new JSONObject().put("closed", true);
    }

    private static void finish(Context c, SecureCredentialPlugin.DeviceConfig device, WearCallBinding saved) throws Exception {
        if (saved.epoch() > 0) {
            try {
                request(device, CALLS, "DELETE", saved.daemonFence());
            } catch (SecureCredentialPlugin.HttpStatusException e) {
                // A revoked credential or removed session no longer grants access to this call.
                if (e.code != 401 && e.code != 403 && e.code != 404) throw e;
            }
        }
        closeControl(saved.call());
        monitored = null;
        clearFinishedBinding(c, saved);
    }

    private static void clearFinishedBinding(Context c, WearCallBinding finished) {
        WearCallBinding current = binding(c);
        if (current != null && !current.equals(finished)) return;
        // A failed disk commit can already have removed the in-memory preference.
        if (!prefs(c).edit().remove("call").commit())
            Network.IO.schedule(() -> clearFinishedBinding(c, finished), 30, TimeUnit.SECONDS);
    }

    private static void closeControl(String call) {
        if (control == null || !control.call.equals(call)) return;
        Bootstrap obsolete = control;
        control = null;
        if (obsolete.socket != null) obsolete.socket.cancel();
    }

    private static void save(Context c, WearCallBinding value) throws Exception {
        if (!prefs(c).edit().putString("call", value.encode()).commit())
            throw new IOException("Could not save watch call");
    }

    private static boolean watchReportsActive(Context c, WearCallBinding saved) throws Exception {
        byte[] reply = Tasks.await(Wearable.getMessageClient(c).sendRequest(saved.node(), WearProtocol.STATUS,
            bytes(saved.identity())), 8, TimeUnit.SECONDS);
        return new JSONObject(new String(reply, StandardCharsets.UTF_8)).getBoolean("active");
    }

    private static void monitorIfNeeded(Context c, WearCallBinding saved) {
        if (!saved.call().equals(monitored)) checkLater(c, saved, 0);
    }

    private static void checkLater(Context c, WearCallBinding saved, int missed) {
        monitored = saved.call();
        Network.IO.schedule(() -> checkWatch(c, saved, missed), 30, TimeUnit.SECONDS);
    }

    private static void checkWatch(Context c, WearCallBinding saved, int missed) {
        if (!saved.equals(binding(c))) return;
        boolean active;
        try {
            active = watchReportsActive(c, saved);
        } catch (Exception unreachable) {
            if (missed == 0) {
                checkLater(c, saved, 1);
                return;
            }
            active = false;
        }
        if (active && (control != null || !enrollmentRevoked(c))) checkLater(c, saved, 0);
        else endAndNotify(c, saved, "");
    }

    // A detached bootstrap cannot receive the daemon's device-revoked close frame.
    private static boolean enrollmentRevoked(Context c) {
        try {
            request(SecureCredentialPlugin.config(c), "/v1/android/devices/self", "GET", null);
        } catch (SecureCredentialPlugin.HttpStatusException status) {
            return status.code == 401 || status.code == 403;
        } catch (Exception unavailable) {
            // A temporary control-path outage can leave direct watch audio healthy.
        }
        return false;
    }

    private static void endAndNotify(Context c, WearCallBinding saved, String reason) {
        if (!saved.equals(binding(c))) return;
        try {
            finish(c, SecureCredentialPlugin.config(c), saved);
            notifyEnded(c, saved, reason);
        } catch (Exception offline) {
            // Keep this exact fence until the daemon can confirm the hangup.
            checkLater(c, saved, 1);
        }
    }

    static JSONObject ended(WearCallBinding saved, String reason) throws JSONException {
        JSONObject body = saved.identity();
        if (AssistantVoiceControl.OUT_OF_CREDITS.equals(reason)) body.put("error", reason);
        return body;
    }

    private static void notifyEnded(Context c, WearCallBinding saved, String reason) {
        try {
            Wearable.getMessageClient(c).sendMessage(saved.node(), WearProtocol.ENDED, bytes(ended(saved, reason)));
        } catch (JSONException invalid) {
            Log.w("OverseerWear", "Could not encode watch hangup");
        }
    }

    private static void notifyAnalysisMode(Context c, String node, String session, String call, boolean active) {
        try {
            JSONObject body = new JSONObject()
                .put("sessionId", session)
                .put("callId", call)
                .put("active", active);
            Wearable.getMessageClient(c).sendMessage(node, WearProtocol.ANALYSIS_MODE, bytes(body));
        } catch (JSONException invalid) {
            Log.w("OverseerWear", "Could not encode watch analysis mode");
        }
    }

    private static byte[] bytes(JSONObject json) {
        return json.toString().getBytes(StandardCharsets.UTF_8);
    }

    private static JSONObject request(SecureCredentialPlugin.DeviceConfig device, String path, String method,
                                      JSONObject body) throws Exception {
        return SecureCredentialPlugin.executeRequest(Network.HTTP, device, path, method, body, 512 * 1024);
    }

    private static final class WristError extends IOException {
        WristError(String message) { super(message); }
    }

    /** A call has the connection, here or on the watch. */
    static final class PhoneBusy extends IOException {}

    private static Request.Builder controlRequest(SecureCredentialPlugin.DeviceConfig device) throws IOException {
        return new Request.Builder().url(SecureCredentialPlugin.endpointFor(device, "/v1/control"))
            .header("Authorization", "Bearer " + device.credential());
    }

    /** Connects to a session for one command, as the phone app does when it is open. */
    private static final class MessageSocket extends WebSocketListener {
        final CompletableFuture<Boolean> taken = new CompletableFuture<>();
        private final JSONObject leg;
        private final String commandId;
        private final WearDictation.Frame frame;
        private int epoch;

        MessageSocket(JSONObject leg, String commandId, WearDictation.Frame frame) {
            this.leg = leg;
            this.commandId = commandId;
            this.frame = frame;
        }

        @Override public void onOpen(WebSocket ws, Response response) {
            try {
                ws.send(WearDictation.bootstrap(leg, android.os.Build.MODEL).toString());
            } catch (JSONException invalid) {
                taken.completeExceptionally(invalid);
            }
        }

        @Override public void onMessage(WebSocket ws, String text) {
            try {
                JSONObject message = new JSONObject(text);
                switch (message.optString("type")) {
                    case "session" -> epoch = message.getInt("connectionEpoch");
                    case "event" -> {
                        JSONObject event = message.getJSONObject("event");
                        if (epoch > 0 && !message.optBoolean("replay") && "SessionReady".equals(event.optString("type"))
                            && epoch == event.getInt("connectionEpoch")) ws.send(frame.at(epoch).toString());
                    }
                    case "command", "error" -> {
                        Boolean answer = WearDictation.answer(message, commandId);
                        if (answer != null) taken.complete(answer);
                    }
                }
            } catch (Exception failure) {
                taken.completeExceptionally(failure);
            }
        }

        @Override public void onClosing(WebSocket ws, int code, String reason) { ws.close(1000, null); }
        @Override public void onClosed(WebSocket ws, int code, String reason) { lost(null); }
        @Override public void onFailure(WebSocket ws, Throwable error, Response response) { lost(error); }
        private void lost(Throwable cause) {
            taken.completeExceptionally(new IOException("The connection ended before the answer", cause));
        }
    }

    private static final class Bootstrap extends WebSocketListener {
        private final Context context;
        private final SecureCredentialPlugin.DeviceConfig device;
        private final String node;
        private final String session;
        private final String call;
        private final String watchName;
        private final JSONObject leg;
        private JSONObject persona;
        private final CountDownLatch gate = new CountDownLatch(1);
        private WebSocket socket;
        private int epoch;
        private boolean ready;

        Bootstrap(Context c, SecureCredentialPlugin.DeviceConfig d, WearCallBinding fence, JSONObject leg, String watchName) {
            context = c;
            device = d;
            node = fence.node();
            session = fence.session();
            call = fence.call();
            this.leg = leg;
            this.watchName = watchName;
        }

        int establish() throws Exception {
            Request request = controlRequest(device).header("X-Overseer-OpenAI-Dcid", "4").build();
            socket = Network.HTTP.newWebSocket(request, this);
            if (!gate.await(10, TimeUnit.SECONDS) || !ready)
                throw new WristError("Could not start the call on your phone.");
            return epoch;
        }

        @Override public void onOpen(WebSocket ws, Response response) {
            try {
                ws.send(bootstrap(leg, call, watchName).toString());
            } catch (JSONException e) {
                gate.countDown();
            }
        }

        @Override public void onMessage(WebSocket ws, String text) {
            if (ready) {
                try {
                    JSONObject frame = new JSONObject(text);
                    String type = frame.optString("type");
                    if ("event".equals(type) && !frame.optBoolean("replay")) {
                        JSONObject event = frame.optJSONObject("event");
                        if (event != null
                            && session.equals(event.optString("sessionId"))
                            && epoch == event.optInt("connectionEpoch")) {
                            String eventType = event.optString("type");
                            JSONObject payload = event.optJSONObject("payload");
                            if ("VoiceAnalysisModeChanged".equals(eventType)) {
                                Object active = payload != null ? payload.opt("active") : null;
                                if (active instanceof Boolean) {
                                    notifyAnalysisMode(context, node, session, call, (Boolean) active);
                                }
                            }
                        }
                    } else if ("voice_call_ended".equals(type) && session.equals(frame.optString("sessionId"))
                            && epoch == frame.optInt("connectionEpoch", epoch)) {
                        Network.IO.execute(() -> {
                            WearCallBinding saved = binding(context);
                            if (saved != null && call.equals(saved.call())) endAndNotify(context, saved, frame.optString("reason"));
                        });
                    } else if ("phone.action".equals(type)
                            && session.equals(frame.optString("sessionId"))
                            && epoch == frame.optInt("connectionEpoch")) {
                        JSONObject action = frame.optJSONObject("action");
                        if (action != null && "local_context".equals(action.optString("kind"))) {
                            JSONObject motion = CallMotion.currentSnapshot(context);
                            JSONObject result = motion != null
                                ? new JSONObject().put("status", "local_context").put("motion", motion)
                                : PhoneActions.unavailable("Motion context is unavailable.");
                            ws.send(new JSONObject().put("type", "phone.result")
                                .put("requestId", frame.optString("requestId"))
                                .put("sessionId", session).put("connectionEpoch", epoch)
                                .put("result", result).toString());
                        }
                    }
                } catch (JSONException ignored) {
                    // Ignore malformed event frames on an already-established watch call.
                }
                return;
            }
            try {
                JSONObject frame = new JSONObject(text);
                if ("session".equals(frame.optString("type"))) {
                    if (!session.equals(frame.getString("sessionId")) || !"android".equals(frame.getString("owner"))
                        || !"openai".equals(frame.getString("provider"))
                        || !("android:" + device.deviceId()).equals(frame.getString("recipientId"))
                        || frame.getInt("openaiDataChannelId") != 4) throw new JSONException("Invalid session");
                    persona = WearConversation.identity(frame.getJSONObject("persona"));
                    epoch = frame.getInt("connectionEpoch");
                } else if ("error".equals(frame.optString("type"))) {
                    gate.countDown();
                } else if ("event".equals(frame.optString("type")) && !frame.optBoolean("replay")) {
                    JSONObject event = frame.getJSONObject("event");
                    if (epoch > 0 && session.equals(event.getString("sessionId")) && epoch == event.getInt("connectionEpoch")
                        && "SessionReady".equals(event.optString("type"))) {
                        ready = true;
                        socket.send(CallLocality.sharingFrame(session, epoch, CallLocality.enabled(context)).toString());
                        gate.countDown();
                    }
                }
            } catch (JSONException invalid) {
                gate.countDown();
            }
        }

        @Override public void onClosing(WebSocket ws, int code, String reason) { ws.close(1000, null); }
        @Override public void onClosed(WebSocket ws, int code, String reason) { disconnected(code == 4003); }
        @Override public void onFailure(WebSocket ws, Throwable t, Response response) {
            disconnected(response != null && (response.code() == 401 || response.code() == 403));
        }

        private void disconnected(boolean revoked) {
            gate.countDown();
            Network.IO.execute(() -> {
                if (control != this) return;
                control = null;
                if (!revoked) return;
                WearCallBinding saved = binding(context);
                if (saved != null && call.equals(saved.call())) endAndNotify(context, saved, "");
            });
        }
    }
}
