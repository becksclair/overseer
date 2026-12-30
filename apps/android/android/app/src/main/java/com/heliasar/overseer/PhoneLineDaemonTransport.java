package com.heliasar.overseer;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.util.Log;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import okhttp3.Call;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Process-level native HTTP+SSE daemon transport for the dedicated Redmi phone-line device.
 *
 * Runs completely independently of Capacitor WebView / {@link MainActivity} lifecycle so that
 * locked-screen or backgrounded calls continue streaming authoritative cellular call states
 * (with bounded exponential-backoff retry on transient upload failure) and receiving/acking
 * remote call commands (`answer`, `end_call`, `place_call`, `send_dtmf`, `route_audio`) even if
 * the WebView is frozen or destroyed.
 */
final class PhoneLineDaemonTransport {
    private static final String TAG = "PhoneLineDaemonTransport";
    private static final int MAX_DAEMON_RESPONSE_BYTES = 64 * 1024;
    private static final int MAX_SSE_FRAME_BYTES = 64 * 1024;
    private static final int MAX_ACK_ERROR_LENGTH = 512;
    private static final int MAX_SEEN_COMMANDS = 256;
    private static final long STREAM_READ_TIMEOUT_SECONDS = 45L;
    private static final long MAX_REFUSAL_BYTES = 4 * 1024;

    interface StreamObserver {
        void onStreamStatus(String state, String reason);
    }

    private static final class Clients {
        static final OkHttpClient HTTP = new OkHttpClient.Builder()
            .retryOnConnectionFailure(false)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .build();
        static final OkHttpClient STREAM = new OkHttpClient.Builder()
            .retryOnConnectionFailure(false)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(STREAM_READ_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .build();
    }

    private final Context appContext;
    private final PhoneLineCallController controller;

    // Separate executors so stalled call-state uploads never block urgent command acks.
    private final ExecutorService stateHttpExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "overseer-phone-state-http");
        t.setDaemon(true);
        return t;
    });
    private final ExecutorService ackHttpExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "overseer-phone-ack-http");
        t.setDaemon(true);
        return t;
    });
    // Dedicated telemetry executor so best-effort health/alert/metrics uploads never delay state or acks.
    private final ExecutorService telemetryHttpExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "overseer-phone-telemetry-http");
        t.setDaemon(true);
        return t;
    });
    private final ExecutorService streamExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "overseer-phone-sse");
        t.setDaemon(true);
        return t;
    });
    private final ScheduledExecutorService reconnectExecutor = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "overseer-phone-reconnect");
        t.setDaemon(true);
        return t;
    });

    private final Object streamLock = new Object();
    private long streamGeneration;
    private boolean running;
    private volatile boolean streamConnected;
    private volatile long lastDaemonActivityMs;
    private Call activeStreamCall;
    private ScheduledFuture<?> reconnectFuture;
    private final PhoneLineRetry retry = new PhoneLineRetry();
    private boolean watchingNetwork;
    private volatile StreamObserver observer;

    private final Object stateUploadLock = new Object();
    private PhoneLineCallState.Snapshot pendingStateUpload;
    private String lastUploadedContentKey;
    private boolean stateUploadInFlight;
    private int stateUploadRetryAttempt;
    private ScheduledFuture<?> stateUploadRetryFuture;

    private final Object dedupLock = new Object();
    private final Map<String, JSONObject> seenCommands = new LinkedHashMap<>(64, 0.75f, false) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, JSONObject> eldest) {
            return size() > MAX_SEEN_COMMANDS;
        }
    };

    PhoneLineDaemonTransport(Context appContext, PhoneLineCallController controller) {
        this.appContext = appContext.getApplicationContext();
        this.controller = controller;
    }

    void setObserver(StreamObserver observer) {
        this.observer = observer;
    }

    boolean isRunning() {
        synchronized (streamLock) {
            return running;
        }
    }

    boolean isDaemonConnected() {
        return streamConnected && isRunning();
    }

    /** The daemon keeps answering that this phone is not its line. */
    boolean isTurnedAway() {
        synchronized (streamLock) {
            return retry.isTurnedAway();
        }
    }

    long lastDaemonActivityMs() {
        return lastDaemonActivityMs;
    }

    void start() {
        if (!SecureCredentialPlugin.hasStoredEnrollment(appContext)) return;
        if (isRunning()) hurry();
        else reconnect();
    }

    /**
     * Ends a pause between two tries, and a stream that went silent while the process was frozen.
     * A ringing call has only seconds for this before it should be answered.
     */
    void hurry() {
        long generation;
        synchronized (streamLock) {
            if (!running) return;
            retry.hurry();
            boolean silent = streamConnected && System.currentTimeMillis() - lastDaemonActivityMs
                > TimeUnit.SECONDS.toMillis(STREAM_READ_TIMEOUT_SECONDS);
            if (reconnectFuture == null && !silent) return;
            // In the same step, so that a stop in between stays a stop.
            generation = nextStreamLocked();
        }
        openStream(generation);
    }

    /** Android tells about a new network, or one it allows again, before the next try is due. */
    private void watchNetworkLocked() {
        if (watchingNetwork) return;
        ConnectivityManager networks = appContext.getSystemService(ConnectivityManager.class);
        if (networks == null) return;
        networks.registerDefaultNetworkCallback(new ConnectivityManager.NetworkCallback() {
            @Override public void onAvailable(Network network) {
                hurry();
            }

            @Override public void onBlockedStatusChanged(Network network, boolean blocked) {
                if (!blocked) hurry();
            }
        });
        watchingNetwork = true;
    }

    /**
     * Immediately starts or forces a fresh reconnect of the SSE command stream when woken from
     * Android Doze by a high-priority FCM {@code phoneLineWake} push.
     */
    void nudgeForWake() {
        if (!SecureCredentialPlugin.hasStoredEnrollment(appContext)) return;
        reconnect();
    }

    private void reconnect() {
        long generation;
        synchronized (streamLock) {
            generation = nextStreamLocked();
        }
        openStream(generation);
    }

    private long nextStreamLocked() {
        running = true;
        retry.hurry();
        cancelActiveStreamLocked();
        watchNetworkLocked();
        return ++streamGeneration;
    }

    private void openStream(long generation) {
        queueCallStateUpload(controller.currentCallState(), true);
        streamExecutor.execute(() -> runCommandStream(generation));
    }

    synchronized void forgetPairing() {
        stop();
        Clients.HTTP.dispatcher().cancelAll();
        lastDaemonActivityMs = 0;
        synchronized (dedupLock) {
            seenCommands.clear();
        }
        synchronized (stateUploadLock) {
            lastUploadedContentKey = null;
            stateUploadInFlight = false;
        }
    }

    boolean current(String pairing) {
        return SecureCredentialPlugin.samePairing(pairing, SecureCredentialPlugin.pairing(appContext));
    }

    void stop() {
        synchronized (streamLock) {
            running = false;
            streamConnected = false;
            streamGeneration++;
            retry.reset();
            cancelActiveStreamLocked();
        }
        synchronized (stateUploadLock) {
            pendingStateUpload = null;
            stateUploadRetryAttempt = 0;
            if (stateUploadRetryFuture != null) {
                stateUploadRetryFuture.cancel(false);
                stateUploadRetryFuture = null;
            }
        }
    }

    void queueCallStateUpload(PhoneLineCallState.Snapshot snapshot, boolean force) {
        if (snapshot == null) return;
        String pairing = SecureCredentialPlugin.pairing(appContext);
        String key = snapshot.protocolContentKey();
        synchronized (stateUploadLock) {
            if (!current(pairing)) return;
            if (pendingStateUpload != null && pendingStateUpload.sequence() > snapshot.sequence()) return;
            if (!force && key.equals(lastUploadedContentKey) && pendingStateUpload == null) {
                return;
            }
            pendingStateUpload = snapshot;
            if (stateUploadRetryFuture != null) {
                stateUploadRetryFuture.cancel(false);
                stateUploadRetryFuture = null;
            }
            if (stateUploadInFlight) return;
            stateUploadInFlight = true;
        }
        stateHttpExecutor.execute(() -> drainStateUploads(pairing));
    }

    static PhoneLineCallState.Snapshot snapshotForRetry(
        PhoneLineCallState.Snapshot failed, PhoneLineCallState.Snapshot pending
    ) {
        return pending == null || pending.sequence() < failed.sequence() ? failed : pending;
    }

    private void drainStateUploads(String pairing) {
        sendStates(pairing);
        onceStatesAreSent(pairing);
    }

    /** Tells the controller if every state is out. Otherwise it is told after the last one. */
    void onceStatesAreSent(String pairing) {
        synchronized (stateUploadLock) {
            if (!current(pairing) || stateUploadInFlight || pendingStateUpload != null) return;
        }
        controller.onCallStatesSent();
    }

    private void sendStates(String pairing) {
        while (true) {
            PhoneLineCallState.Snapshot next;
            synchronized (stateUploadLock) {
                if (!current(pairing)) return;
                next = pendingStateUpload;
                pendingStateUpload = null;
                if (next == null) {
                    stateUploadInFlight = false;
                    return;
                }
            }
            try {
                postCallStateSync(pairing, next.toProtocolJson());
                synchronized (stateUploadLock) {
                    if (!current(pairing)) return;
                    lastDaemonActivityMs = System.currentTimeMillis();
                    lastUploadedContentKey = next.protocolContentKey();
                    stateUploadRetryAttempt = 0;
                }
            } catch (Exception error) {
                Log.w(TAG, "Failed uploading phone-line call state: " + error.getMessage());
                boolean terminal = isTerminalHttpError(error);
                synchronized (stateUploadLock) {
                    if (!current(pairing)) return;
                    stateUploadInFlight = false;
                    if (!terminal && isRunning()) {
                        // Preserve latest unsent snapshot so a transient error never leaves the daemon stale.
                        pendingStateUpload = snapshotForRetry(next, pendingStateUpload);
                        long delayMs = PhoneLineRetry.pauseMs(stateUploadRetryAttempt++);
                        if (stateUploadRetryFuture != null) {
                            stateUploadRetryFuture.cancel(false);
                        }
                        stateUploadRetryFuture = reconnectExecutor.schedule(() -> triggerRetryUpload(pairing), delayMs, TimeUnit.MILLISECONDS);
                    }
                }
                return;
            }
        }
    }

    private void triggerRetryUpload(String pairing) {
        synchronized (stateUploadLock) {
            if (!current(pairing)) return;
            stateUploadRetryFuture = null;
            if (!isRunning() || pendingStateUpload == null || stateUploadInFlight) return;
            stateUploadInFlight = true;
        }
        stateHttpExecutor.execute(() -> drainStateUploads(pairing));
    }

    private static boolean isTerminalHttpError(Exception error) {
        if (error instanceof IllegalStateException) return true;
        if (error instanceof SecureCredentialPlugin.HttpStatusException http) {
            return http.code == 401 || http.code == 403;
        }
        return false;
    }

    JSONObject postCallStateSync(String pairing, JSONObject body) throws Exception {
        SecureCredentialPlugin.DeviceConfig config = SecureCredentialPlugin.config(appContext, pairing);
        JSONObject response = SecureCredentialPlugin.executeRequest(
            Clients.HTTP,
            config,
            "/v1/phone-line/call-state",
            "POST",
            body,
            MAX_DAEMON_RESPONSE_BYTES
        );
        if (!current(pairing)) throw new IllegalStateException("Pairing changed");
        PhoneLineCallState.Snapshot current = controller.recoverRejectedUpload(
            body.optLong("sequence", -1), response
        );
        if (current != null) queueCallStateUpload(current, true);
        return response;
    }

    JSONObject postCommandAckSync(String pairing, JSONObject body) throws Exception {
        SecureCredentialPlugin.DeviceConfig config = SecureCredentialPlugin.config(appContext, pairing);
        return postAck(body, ack -> SecureCredentialPlugin.executeRequest(
            Clients.HTTP,
            config,
            "/v1/phone-line/commands/ack",
            "POST",
            ack,
            MAX_DAEMON_RESPONSE_BYTES
        ));
    }

    interface AckPost {
        JSONObject post(JSONObject ack) throws Exception;
    }

    /**
     * A service from before {@code dtmfSentAs} refuses an answer that has it. Without an answer the
     * assistant would take the keys for lost and press them again, so it goes out without the field.
     */
    static JSONObject postAck(JSONObject ack, AckPost service) throws Exception {
        try {
            return service.post(ack);
        } catch (SecureCredentialPlugin.HttpStatusException refused) {
            if (refused.code != 400 || !ack.has("dtmfSentAs")) throw refused;
            JSONObject known = new JSONObject(ack.toString());
            known.remove("dtmfSentAs");
            return service.post(known);
        }
    }

    private void postCommandAckAsync(String pairing, JSONObject ack) {
        ackHttpExecutor.execute(() -> {
            try {
                postCommandAckSync(pairing, ack);
            } catch (Exception error) {
                Log.w(TAG, "Failed posting phone-line command ack: " + error.getMessage());
            }
        });
    }

    /** Best-effort per-device health upload (never blocks call state or command acks). */
    void postDeviceHealthAsync(JSONObject deviceHealthJson) {
        postBestEffort("/v1/phone-line/device-health", deviceHealthJson);
    }

    /** Best-effort zero-audio call latency metrics upload. */
    void postCallLatencyMetricsAsync(JSONObject metricsJson) {
        postBestEffort("/v1/phone-line/call-metrics", metricsJson);
    }

    /** Best-effort actionable readiness / manual-fallback alert upload. */
    void postReadinessAlertAsync(JSONObject alertEventJson) {
        postBestEffort("/v1/phone-line/alerts", alertEventJson);
    }

    private void postBestEffort(String path, JSONObject body) {
        String pairing = SecureCredentialPlugin.pairing(appContext);
        if (body == null || pairing == null) return;
        telemetryHttpExecutor.execute(() -> {
            try {
                SecureCredentialPlugin.DeviceConfig config = SecureCredentialPlugin.config(appContext, pairing);
                SecureCredentialPlugin.executeRequest(
                    Clients.HTTP,
                    config,
                    path,
                    "POST",
                    body,
                    MAX_DAEMON_RESPONSE_BYTES
                );
                if (current(pairing)) lastDaemonActivityMs = System.currentTimeMillis();
            } catch (Exception error) {
                Log.d(TAG, "Best-effort phone-line telemetry POST " + path + " failed: " + error.getMessage());
            }
        });
    }

    private void cancelActiveStreamLocked() {
        if (reconnectFuture != null) {
            reconnectFuture.cancel(false);
            reconnectFuture = null;
        }
        Call call = activeStreamCall;
        activeStreamCall = null;
        if (call != null) {
            call.cancel();
        }
    }

    private void runCommandStream(long generation) {
        boolean refused = false;
        try {
            SecureCredentialPlugin.DeviceConfig config = SecureCredentialPlugin.config(appContext);
            String url = SecureCredentialPlugin.endpointFor(config, "/v1/phone-line/commands/stream");
            Request request = new Request.Builder()
                .url(url)
                .header("Authorization", "Bearer " + config.credential())
                .header("X-Client-Id", "android:" + config.deviceId())
                .header("Accept", "text/event-stream")
                .get()
                .build();

            Call httpCall = Clients.STREAM.newCall(request);
            synchronized (streamLock) {
                if (!running || streamGeneration != generation) {
                    httpCall.cancel();
                    return;
                }
                activeStreamCall = httpCall;
            }

            try (Response response = httpCall.execute()) {
                if (!response.isSuccessful()) {
                    int code = response.code();
                    refused = PhoneLineRetry.isRefusal(code, response.peekBody(MAX_REFUSAL_BYTES).string());
                    notifyObserver("error", "HTTP_" + code);
                    return;
                }
                synchronized (streamLock) {
                    if (!running || streamGeneration != generation) return;
                    retry.reset();
                    streamConnected = true;
                    lastDaemonActivityMs = System.currentTimeMillis();
                }
                notifyObserver("connected", null);
                controller.syncStandby();
                queueCallStateUpload(controller.currentCallState(), true);
                controller.publishDeviceHealthAsync();

                ResponseBody body = response.body();
                if (body == null) {
                    streamConnected = false;
                    notifyObserver("closed", "empty_body");
                    return;
                }
                readSseStreamBounded(body.byteStream(), generation);
                streamConnected = false;
                if (isCurrentGeneration(generation)) {
                    notifyObserver("closed", null);
                }
            }
        } catch (Exception error) {
            streamConnected = false;
            if (isCurrentGeneration(generation)) {
                notifyObserver("error", sanitizeError(error.getMessage()));
            }
        } finally {
            streamConnected = false;
            scheduleReconnectIfCurrent(generation, refused);
            if (refused) controller.syncStandby();
        }
    }

    private boolean isCurrentGeneration(long generation) {
        synchronized (streamLock) {
            return running && streamGeneration == generation;
        }
    }

    private void scheduleReconnectIfCurrent(long generation, boolean refused) {
        synchronized (streamLock) {
            if (!running || streamGeneration != generation) return;
            activeStreamCall = null;
            // It was woken only to ask whether it has a role by now.
            if (refused && !controller.isPhoneLineTransportEligible()) {
                running = false;
                return;
            }
            // Only a missing pairing ends this. Pairing again starts it anew.
            if (!SecureCredentialPlugin.hasStoredEnrollment(appContext)) {
                running = false;
                return;
            }
            long delayMs = refused ? retry.pauseAfterRefusal() : retry.pauseAfterFailure();
            long nextGen = ++streamGeneration;
            reconnectFuture = reconnectExecutor.schedule(
                () -> resumeStream(nextGen),
                delayMs,
                TimeUnit.MILLISECONDS
            );
        }
    }

    private void resumeStream(long generation) {
        synchronized (streamLock) {
            if (!running || streamGeneration != generation) return;
            reconnectFuture = null;
        }
        streamExecutor.execute(() -> runCommandStream(generation));
    }

    /** Reads SSE lines with a strict per-frame byte cap to prevent unbounded memory growth. */
    private void readSseStreamBounded(InputStream input, long generation) throws IOException {
        ByteArrayOutputStream lineBuf = new ByteArrayOutputStream(256);
        String currentEvent = null;
        StringBuilder dataBuf = new StringBuilder();
        int frameBytes = 0;

        int b;
        while (isCurrentGeneration(generation) && (b = input.read()) != -1) {
            if (b == '\r') continue;
            if (b != '\n') {
                if (lineBuf.size() >= MAX_SSE_FRAME_BYTES) {
                    throw new IOException("SSE line exceeded 64 KiB cap");
                }
                lineBuf.write(b);
                continue;
            }

            String line = lineBuf.toString(StandardCharsets.UTF_8);
            lineBuf.reset();
            lastDaemonActivityMs = System.currentTimeMillis();

            if (line.isEmpty()) {
                synchronized (this) {
                    if (!isCurrentGeneration(generation)) return;
                    if ("command".equals(currentEvent) && dataBuf.length() > 0) {
                        handleInboundCommandJson(dataBuf.toString());
                    } else if ("settings_updated".equals(currentEvent) && dataBuf.length() > 0) {
                        handleSettingsUpdatedJson(dataBuf.toString());
                    } else if ("vocalis_health".equals(currentEvent) && dataBuf.length() > 0) {
                        handleVocalisHealthJson(dataBuf.toString());
                    }
                }
                currentEvent = null;
                dataBuf.setLength(0);
                frameBytes = 0;
                continue;
            }
            if (line.startsWith(":")) continue;

            frameBytes += line.length();
            if (frameBytes > MAX_SSE_FRAME_BYTES) {
                throw new IOException("SSE frame exceeded 64 KiB cap");
            }

            if (line.startsWith("event:")) {
                currentEvent = line.substring(6).trim();
            } else if (line.startsWith("data:")) {
                if (dataBuf.length() > 0) dataBuf.append('\n');
                dataBuf.append(line.substring(5).trim());
            }
        }
    }

    private void handleSettingsUpdatedJson(String rawJson) {
        try {
            JSONObject settings = new JSONObject(rawJson);
            applyRemoteSettings(settings);
        } catch (JSONException ignored) {
            // Ignore malformed settings payloads.
        }
    }

    private void handleVocalisHealthJson(String rawJson) {
        try {
            JSONObject payload = new JSONObject(rawJson);
            String status = payload.optString("status", "").trim();
            boolean healthy = "connected".equalsIgnoreCase(status) || payload.optBoolean("healthy", false);
            controller.updateVocalisGatewayHealthy(healthy);
        } catch (JSONException ignored) {
            // Ignore malformed vocalis_health payloads.
        }
    }

    /**
     * Applies live phone-line settings pushed over the command SSE stream so {@code audioBackend},
     * {@code answerRingDelay}, {@code allowBluetoothListenIn}, {@code vocalisGatewayHealthy}, and
     * {@code deviceRole} take effect immediately even when Capacitor WebView is asleep or after
     * device reboot.
     */
    void applyRemoteSettings(JSONObject settings) {
        if (settings == null) return;
        if (settings.has("answerRingDelay") && !settings.isNull("answerRingDelay")) {
            int ringDelay = settings.optInt(
                "answerRingDelay",
                PhoneLineAutoAnswerScheduler.DEFAULT_ANSWER_RING_DELAY
            );
            controller.configureAutoAnswer(ringDelay > 0, ringDelay);
        }
        if (settings.has("audioBackend") && !settings.isNull("audioBackend")) {
            String backend = settings.optString("audioBackend", "").trim();
            if (!backend.isEmpty()) {
                controller.configureAudioBackend(backend);
            }
        }
        if (settings.has("allowBluetoothListenIn") && !settings.isNull("allowBluetoothListenIn")) {
            controller.configureAllowBluetoothListenIn(settings.optBoolean("allowBluetoothListenIn", false));
        }
        if (settings.has("vocalisGatewayHealthy") && !settings.isNull("vocalisGatewayHealthy")) {
            controller.updateVocalisGatewayHealthy(settings.optBoolean("vocalisGatewayHealthy", false));
        }
        if (settings.has("deviceRole") && !settings.isNull("deviceRole")) {
            String role = settings.optString("deviceRole", "").trim();
            if (!role.isEmpty()) {
                controller.applyRemoteDeviceRole(role);
            }
        }
    }

    private void handleInboundCommandJson(String rawJson) {
        String pairing = SecureCredentialPlugin.pairing(appContext);
        if (pairing == null) return;
        JSONObject cmd;
        try {
            cmd = new JSONObject(rawJson);
        } catch (JSONException ignored) {
            return;
        }
        String commandId = cmd.optString("commandId", "").trim();
        String type = cmd.optString("type", "").trim();
        if (commandId.isEmpty() || type.isEmpty()) return;

        // The daemon asks whether this phone is still there, so no command in progress may delay it.
        if ("ping".equals(type)) {
            postCommandAckAsync(pairing, buildAckJson(commandId, true, null, null));
            return;
        }

        synchronized (dedupLock) {
            if (seenCommands.containsKey(commandId)) {
                JSONObject cachedAck = seenCommands.get(commandId);
                if (cachedAck != null) postCommandAckAsync(pairing, cachedAck);
                return;
            }
            seenCommands.put(commandId, null);
        }

        if ("send_dtmf".equals(type)) {
            String callId = optNullableString(cmd, "callId");
            String digits = cmd.optString("digits", "");
            int pauseMs = cmd.optInt("pauseMs", PhoneLineDtmfPlayer.DEFAULT_PAUSE_MS);
            boolean asTone = PhoneLineDtmfPlayer.SENT_AS_AUDIO_TONE.equals(cmd.optString("sendAs"));
            controller.executeDtmfAsync(callId, digits, pauseMs, asTone, () -> current(pairing), result -> {
                JSONObject ack = buildDtmfAck(commandId, result);
                cacheAndSendAck(pairing, commandId, ack);
            });
            return;
        }

        if ("route_audio".equals(type)) {
            String route = cmd.optString("route", PhoneLineAudioRouteSelector.ROUTE_USB_HEADSET);
            // Dedicated audio-route executor so 3 s CallEndpoint waits never block end_call/answer.
            controller.executeAudioRouteAsync(() -> {
                if (!current(pairing)) return;
                PhoneLineCallController.CommandOutcome outcome = controller.routeAudio(route, false);
                JSONObject ack = buildAckJson(commandId, outcome.ok(), outcome.error(), null);
                cacheAndSendAck(pairing, commandId, ack);
            });
            return;
        }

        controller.executeControlAsync(() -> {
            if (!current(pairing)) return;
            PhoneLineCallController.CommandOutcome outcome = switch (type) {
                case "answer" -> controller.answerCall(optNullableString(cmd, "callId"), false);
                case "end_call" -> controller.endCall(
                    optNullableString(cmd, "callId"),
                    optNullableString(cmd, "reason"),
                    false
                );
                case "take_over" -> controller.takeOverCall(
                    optNullableString(cmd, "callId"),
                    optNullableString(cmd, "reason")
                );
                case "place_call" -> controller.placeCall(cmd.optString("phoneNumber", ""), false);
                default -> PhoneLineCallController.CommandOutcome.failure("Unsupported command type: " + type);
            };
            JSONObject ack = buildControlAck(commandId, type, outcome);
            cacheAndSendAck(pairing, commandId, ack);
        });
    }

    private void cacheAndSendAck(String pairing, String commandId, JSONObject ack) {
        synchronized (dedupLock) {
            if (!current(pairing)) return;
            seenCommands.put(commandId, ack);
        }
        postCommandAckAsync(pairing, ack);
    }

    private static String optNullableString(JSONObject obj, String key) {
        if (!obj.has(key) || obj.isNull(key)) return null;
        String value = obj.optString(key, "").trim();
        return value.isEmpty() ? null : value;
    }

    static String sanitizeError(String raw) {
        if (raw == null) return "Native phone-line command failed";
        StringBuilder cleaned = new StringBuilder(Math.min(raw.length(), MAX_ACK_ERROR_LENGTH));
        boolean lastWasSpace = false;
        for (int i = 0; i < raw.length() && cleaned.length() < MAX_ACK_ERROR_LENGTH; i++) {
            char ch = raw.charAt(i);
            if (ch < 0x20 || ch == 0x7f) {
                if (!lastWasSpace && cleaned.length() > 0) {
                    cleaned.append(' ');
                    lastWasSpace = true;
                }
            } else {
                cleaned.append(ch);
                lastWasSpace = (ch == ' ');
            }
        }
        String result = cleaned.toString().trim();
        return result.isEmpty() ? "Native phone-line command failed" : result;
    }

    static JSONObject buildControlAck(String commandId, String type, PhoneLineCallController.CommandOutcome outcome) {
        JSONObject ack = buildAckJson(commandId, outcome.ok(), outcome.error(), null);
        try {
            if ("place_call".equals(type) && outcome.ok() && outcome.callId() != null) {
                ack.put("callId", outcome.callId());
            }
            if (outcome.code() != null) ack.put("code", outcome.code());
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
        return ack;
    }

    static JSONObject buildDtmfAck(String commandId, PhoneLineDtmfPlayer.Result result) {
        JSONObject ack = buildAckJson(commandId, result.ok(), result.error(), result.digitsSent());
        try {
            if (result.sentAs() != null) ack.put("dtmfSentAs", result.sentAs());
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
        return ack;
    }

    private static JSONObject buildAckJson(
        String commandId,
        boolean ok,
        String error,
        String dtmfDigitsSent
    ) {
        JSONObject ack = new JSONObject();
        try {
            ack.put("commandId", commandId);
            ack.put("ok", ok);
            if (!ok || (error != null && !error.isBlank())) {
                ack.put("error", sanitizeError(error));
            }
            if (dtmfDigitsSent != null && PhoneLineNumberNormalizer.isValidDtmfSequence(dtmfDigitsSent)) {
                ack.put("dtmfDigitsSent", dtmfDigitsSent);
            }
            ack.put("timestamp", Instant.now().toString());
        } catch (JSONException ignored) {
            // All fields are validated primitives/strings.
        }
        return ack;
    }

    private void notifyObserver(String state, String reason) {
        StreamObserver current = observer;
        if (current != null) {
            current.onStreamStatus(state, reason);
        }
    }
}
