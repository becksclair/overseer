package com.heliasar.overseer;

import android.content.Context;
import android.content.SharedPreferences;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.AudioRecordingConfiguration;
import android.media.audiofx.AudioEffect;
import android.os.Build;
import android.os.Bundle;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Base64;
import androidx.annotation.NonNull;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.mlkit.vision.codescanner.GmsBarcodeScanner;
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions;
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning;
import com.google.mlkit.vision.barcode.common.Barcode;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.net.URLEncoder;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONArray;
import org.json.JSONObject;

@CapacitorPlugin(name = "SecureCredential")
public class SecureCredentialPlugin extends Plugin {
    private static final String ALIAS = "overseer-enrollment-credential";
    private static final String VALUE = "encrypted-device-config";
    private static final String STORE = "overseer-secure-credentials";
    private static final int MAX_CONTROL_BYTES = 256 * 1024;
    private static final int MAX_OPENAI_SDP_CHARS = 1_000_000;
    private static final int MAX_OPENAI_CALL_RESPONSE_BYTES = 1_000_000;
    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");
    private static final Set<String> COMMAND_TYPES = Set.of(
        "ClientAck", "TaskSteer", "TaskCancel", "ApprovalRespond", "QuestionRespond",
        "SessionRelease", "SessionReset", "HistoryDeleteSession", "HistoryDeleteAll",
        "client.delivery.read", "client.delivery.ack", "client.late_outcome.retrieve",
        "gemini.transport.started", "gemini.transport.ended", "gemini.tool.call"
    );
    private static volatile SecureCredentialPlugin current;

    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final OkHttpClient http = new OkHttpClient.Builder().retryOnConnectionFailure(false).build();
    private final NativeCallbackState<PluginCall> callbackState = new NativeCallbackState<>();
    private volatile WebSocket controlSocket;
    private volatile boolean foreground = true;

    private record DeviceConfig(
        String origin,
        String deviceId,
        String displayName,
        String credential
    ) {}

    @Override
    public void load() {
        current = this;
    }

    public static void foregroundChanged(boolean active) {
        SecureCredentialPlugin plugin = current;
        if (plugin == null) return;
        if (!active) {
            plugin.endActiveCallBestEffort();
            plugin.foreground = false;
            plugin.closeControl();
            plugin.notifyListeners("foregroundLost", new JSObject());
        } else {
            plugin.foreground = true;
            plugin.notifyListeners("foregroundReady", new JSObject());
        }
    }

    public static void shutdownCurrent() {
        SecureCredentialPlugin plugin = current;
        if (plugin == null) return;
        plugin.foreground = false;
        plugin.closeControl();
        plugin.http.dispatcher().cancelAll();
    }

    private SharedPreferences preferences() {
        return getContext().getSharedPreferences(STORE, Context.MODE_PRIVATE);
    }

    private SecretKey existingKey() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (!store.containsAlias(ALIAS)) return null;
        return ((KeyStore.SecretKeyEntry) store.getEntry(ALIAS, null)).getSecretKey();
    }

    private SecretKey key() throws Exception {
        SecretKey existing = existingKey();
        if (existing != null) return existing;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(
            ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
         .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
         .setKeySize(256)
         .build());
        return generator.generateKey();
    }

    private DeviceConfig config() throws Exception {
        String encoded = preferences().getString(VALUE, null);
        if (encoded == null) throw new IllegalStateException("Enrollment is required");
        CredentialEnvelope.Payload payload = CredentialEnvelope.unpack(Base64.decode(encoded, Base64.NO_WRAP));
        SecretKey existing = existingKey();
        if (existing == null) throw new IllegalStateException("Credential key is absent");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, existing, new GCMParameterSpec(128, payload.iv()));
        JSONObject value = new JSONObject(new String(cipher.doFinal(payload.ciphertext()), StandardCharsets.UTF_8));
        return new DeviceConfig(
            value.getString("origin"),
            value.getString("deviceId"),
            value.getString("displayName"),
            value.getString("credential")
        );
    }

    private void store(DeviceConfig config) throws Exception {
        JSONObject value = new JSONObject();
        value.put("origin", config.origin());
        value.put("deviceId", config.deviceId());
        value.put("displayName", config.displayName());
        value.put("credential", config.credential());
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key());
        byte[] ciphertext = cipher.doFinal(value.toString().getBytes(StandardCharsets.UTF_8));
        if (!preferences().edit().putString(
            VALUE,
            Base64.encodeToString(CredentialEnvelope.pack(cipher.getIV(), ciphertext), Base64.NO_WRAP)
        ).commit()) throw new IllegalStateException("Credential write failed");
    }

    private void clearLocal() throws Exception {
        closeControl();
        preferences().edit().remove(VALUE).commit();
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(ALIAS)) store.deleteEntry(ALIAS);
    }

    private static String credential() {
        byte[] value = new byte[32];
        new SecureRandom().nextBytes(value);
        return Base64.encodeToString(value, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }

    private static String endpoint(DeviceConfig config, String path) {
        return config.origin().replaceAll("/$", "") + path;
    }

    static String encodePathComponent(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private boolean claimActiveCall(String sessionId, Integer epoch) {
        return callbackState.claimActiveCall(sessionId, epoch);
    }

    private boolean isActiveCall(String sessionId, Integer epoch) {
        return callbackState.isActiveCall(sessionId, epoch);
    }

    private void clearActiveCall(String sessionId, Integer epoch) {
        callbackState.releaseActiveCall(sessionId, epoch);
    }

    private void advanceActiveCallEpoch(String sessionId, Integer epoch) {
        callbackState.advanceActiveCallEpoch(sessionId, epoch);
    }

    private void deleteCall(DeviceConfig config, String sessionId, Integer epoch) throws Exception {
        JSONObject body = new JSONObject();
        body.put("sessionId", sessionId);
        body.put("connectionEpoch", epoch);
        Request request = new Request.Builder()
            .url(endpoint(config, "/v1/openai/calls"))
            .header("Authorization", "Bearer " + config.credential())
            .header("X-Client-Id", "android:" + config.deviceId())
            .delete(RequestBody.create(body.toString(), JSON))
            .build();
        try (Response response = http.newCall(request).execute()) {
            if (!response.isSuccessful()) throw new IOException("HTTP_" + response.code());
        }
    }

    private long beginControlConnection(PluginCall call) {
        return callbackState.beginControl(call);
    }

    private PluginCall takePendingControl(long generation) {
        return callbackState.takePendingControl(generation);
    }

    private synchronized boolean claimCurrentControl(WebSocket socket, long generation) {
        if (!callbackState.isCurrentControl(generation)) return false;
        if (controlSocket == null) controlSocket = socket;
        return controlSocket == socket;
    }

    private synchronized boolean releaseCurrentControl(WebSocket socket, long generation) {
        if (!callbackState.finishControl(generation)) return false;
        if (controlSocket != null && controlSocket != socket) return false;
        controlSocket = null;
        return true;
    }

    private JSONObject execute(DeviceConfig config, String path, String method, JSONObject body) throws Exception {
        return execute(config, path, method, body, null);
    }

    private JSONObject execute(
        DeviceConfig config,
        String path,
        String method,
        JSONObject body,
        Integer maxResponseBytes
    ) throws Exception {
        if (!foreground) throw new IllegalStateException("Android voice is foreground-only");
        Request.Builder request = new Request.Builder()
            .url(endpoint(config, path))
            .header("Authorization", "Bearer " + config.credential())
            .header("X-Client-Id", "android:" + config.deviceId());
        if (body == null) request.method(method, null);
        else request.method(method, RequestBody.create(body.toString(), JSON));
        try (Response response = http.newCall(request.build()).execute()) {
            if (!response.isSuccessful()) throw new IOException("HTTP_" + response.code());
            ResponseBody responseBodyValue = response.body();
            String responseBody = responseBodyValue == null
                ? "{}"
                : maxResponseBytes == null
                    ? responseBodyValue.string()
                    : readBoundedResponse(
                        responseBodyValue.byteStream(),
                        responseBodyValue.contentLength(),
                        maxResponseBytes
                    );
            return responseBody.isEmpty() ? new JSONObject() : new JSONObject(responseBody);
        }
    }

    /** Reads a response incrementally, rejecting a declared or observed body over the limit. */
    static String readBoundedResponse(InputStream input, long declaredLength, int maxBytes)
        throws IOException {
        if (maxBytes < 0) throw new IllegalArgumentException("maxBytes must not be negative");
        if (declaredLength > maxBytes) {
            input.close();
            throw new IOException("Response too large");
        }
        try (InputStream source = input) {
            ByteArrayOutputStream output = new ByteArrayOutputStream(Math.min(maxBytes, 16 * 1024));
            byte[] buffer = new byte[8 * 1024];
            int total = 0;
            int count;
            while ((count = source.read(buffer)) != -1) {
                if (count > maxBytes - total) throw new IOException("Response too large");
                output.write(buffer, 0, count);
                total += count;
            }
            return new String(output.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    static boolean isValidOpenAiSdp(String sdp) {
        return sdp != null && sdp.startsWith("v=0") && sdp.length() <= MAX_OPENAI_SDP_CHARS;
    }

    private void runHttp(PluginCall call, String path, String method, JSONObject body) {
        io.execute(() -> {
            try {
                call.resolve(JSObject.fromJSONObject(execute(config(), path, method, body)));
            } catch (Exception error) {
                call.reject("Request failed", safeCode(error), error);
            }
        });
    }

    private static String safeCode(Exception error) {
        String value = error.getMessage();
        return value != null && value.matches("HTTP_[0-9]{3}") ? value : "TRANSPORT_ERROR";
    }

    @PluginMethod
    public void scanEnrollment(PluginCall call) {
        GmsBarcodeScannerOptions options = new GmsBarcodeScannerOptions.Builder()
            .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
            .enableAutoZoom()
            .build();
        GmsBarcodeScanner scanner = GmsBarcodeScanning.getClient(getActivity(), options);
        scanner.startScan()
            .addOnSuccessListener(barcode -> {
                String payload = barcode.getRawValue();
                if (payload == null) {
                    call.reject("QR code is empty", "INVALID_QR");
                    return;
                }
                enroll(call, payload);
            })
            .addOnCanceledListener(() -> call.reject("Enrollment cancelled", "CANCELLED"))
            .addOnFailureListener(error -> call.reject("QR scan failed", "SCAN_FAILED", error));
    }

    private void enroll(PluginCall call, String payload) {
        io.execute(() -> {
            DeviceConfig pending = null;
            try {
                EnrollmentPayload.Value qr = EnrollmentPayload.parse(payload, System.currentTimeMillis());
                pending = new DeviceConfig(
                    qr.origin(),
                    UUID.randomUUID().toString(),
                    qr.displayName(),
                    credential()
                );
                store(pending);
                JSONObject body = new JSONObject();
                body.put("ticket", qr.ticket());
                body.put("deviceId", pending.deviceId());
                body.put("displayName", pending.displayName());
                body.put("credential", pending.credential());
                Request request = new Request.Builder()
                    .url(endpoint(pending, "/v1/android/enroll"))
                    .post(RequestBody.create(body.toString(), JSON))
                    .build();
                try (Response response = http.newCall(request).execute()) {
                    if (!response.isSuccessful()) throw new IOException("HTTP_" + response.code());
                }
                resolveEnrollment(call, pending);
            } catch (Exception error) {
                if (pending != null) {
                    try {
                        execute(pending, "/v1/android/devices/self", "GET", null);
                        resolveEnrollment(call, pending);
                        return;
                    } catch (Exception ignored) {
                        try { clearLocal(); } catch (Exception ignoredAgain) { }
                    }
                }
                call.reject("Enrollment failed", safeCode(error), error);
            }
        });
    }

    private static void resolveEnrollment(PluginCall call, DeviceConfig config) {
        JSObject result = new JSObject();
        result.put("enrolled", true);
        result.put("deviceId", config.deviceId());
        result.put("displayName", config.displayName());
        result.put("origin", config.origin());
        call.resolve(result);
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject result = new JSObject();
        try {
            DeviceConfig config = config();
            result.put("enrolled", true);
            result.put("deviceId", config.deviceId());
            result.put("displayName", config.displayName());
            result.put("origin", config.origin());
        } catch (Exception error) {
            result.put("enrolled", false);
        }
        call.resolve(result);
    }

    @PluginMethod
    public void revoke(PluginCall call) {
        io.execute(() -> {
            try {
                DeviceConfig value = config();
                execute(value, "/v1/android/devices/self", "DELETE", null);
                clearLocal();
                JSObject result = new JSObject();
                result.put("revoked", true);
                call.resolve(result);
            } catch (Exception error) {
                call.reject("Revocation failed", safeCode(error), error);
            }
        });
    }

    @PluginMethod
    public void getSessionCatalogPage(PluginCall call) {
        Integer limit = call.getInt("limit");
        String cursor = call.getString("cursor");
        if (limit == null) limit = 50;
        if (limit < 1 || limit > 100 || (cursor != null && cursor.isBlank())) {
            call.reject("Invalid session catalog page", "INVALID_ARGUMENT");
            return;
        }
        String path = "/v1/sessions?limit=" + limit;
        if (cursor != null) path += "&cursor=" + encodePathComponent(cursor);
        runHttp(call, path, "GET", null);
    }

    @PluginMethod
    public void getSessionCatalogStatus(PluginCall call) {
        runHttp(call, "/v1/sessions/status", "GET", null);
    }

    @PluginMethod
    public void getSessionCatalogItem(PluginCall call) {
        String sessionId = call.getString("sessionId");
        if (sessionId == null || sessionId.isBlank()) {
            call.reject("Session ID is required", "INVALID_ARGUMENT");
            return;
        }
        runHttp(call, "/v1/sessions/" + encodePathComponent(sessionId), "GET", null);
    }
    @PluginMethod
    public void previewHistoryDeletion(PluginCall call) {
        JSObject scope = call.getObject("scope");
        if (scope == null) {
            call.reject("Deletion scope is required", "INVALID_ARGUMENT");
            return;
        }
        try {
            JSONObject body = new JSONObject();
            body.put("scope", new JSONObject(scope.toString()));
            runHttp(call, "/v1/history/deletion-previews", "POST", body);
        } catch (Exception error) {
            call.reject("Deletion preview failed", "INVALID_ARGUMENT", error);
        }
    }

    @PluginMethod
    public void retryHistoryDeletion(PluginCall call) {
        String deletionOperationId = call.getString("deletionOperationId");
        if (deletionOperationId == null || deletionOperationId.isBlank()) {
            call.reject("Deletion operation is required", "INVALID_ARGUMENT");
            return;
        }
        String encoded = URLEncoder.encode(deletionOperationId, StandardCharsets.UTF_8)
            .replace("+", "%20");
        runHttp(call, "/v1/history/deletion-operations/" + encoded + "/retry", "POST", new JSONObject());
    }
    @PluginMethod public void getSettingsCapabilities(PluginCall call) { runHttp(call, "/v1/settings/capabilities", "GET", null); }
    @PluginMethod public void getDefaultSettings(PluginCall call) { runHttp(call, "/v1/settings/defaults", "GET", null); }

    @PluginMethod
    public void patchDefaultSettings(PluginCall call) {
        Integer expectedRevision = call.getInt("expectedRevision");
        JSObject settings = call.getObject("settings");
        if (expectedRevision == null || expectedRevision < 1 || settings == null) {
            call.reject("expectedRevision and settings are required", "INVALID_ARGUMENT");
            return;
        }
        try {
            JSONObject body = new JSONObject();
            body.put("expectedRevision", expectedRevision);
            body.put("settings", new JSONObject(settings.toString()));
            runHttp(call, "/v1/settings/defaults", "PATCH", body);
        } catch (Exception error) {
            call.reject("Settings update failed", "INVALID_ARGUMENT", error);
        }
    }

    @PluginMethod
    public void createOpenAiCall(PluginCall call) {
        String sessionId = call.getString("sessionId");
        Integer epoch = call.getInt("connectionEpoch");
        String sdp = call.getString("sdp");
        if (sessionId == null || epoch == null || epoch < 1 || !isValidOpenAiSdp(sdp)) {
            call.reject("Invalid OpenAI call", "INVALID_ARGUMENT");
            return;
        }
        if (!foreground || !claimActiveCall(sessionId, epoch)) {
            call.reject("OpenAI call is unavailable", "CALL_UNAVAILABLE");
            return;
        }
        io.execute(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("sessionId", sessionId);
                body.put("connectionEpoch", epoch);
                body.put("sdp", sdp);
                DeviceConfig value = config();
                JSONObject response = execute(
                    value,
                    "/v1/openai/calls",
                    "POST",
                    body,
                    MAX_OPENAI_CALL_RESPONSE_BYTES
                );
                if (!foreground || !isActiveCall(sessionId, epoch)) {
                    deleteCall(value, sessionId, epoch);
                    clearActiveCall(sessionId, epoch);
                    throw new IllegalStateException("Foreground was lost during call creation");
                }
                call.resolve(JSObject.fromJSONObject(response));
            } catch (Exception error) {
                clearActiveCall(sessionId, epoch);
                call.reject("OpenAI call failed", safeCode(error), error);
            }
        });
    }

    @PluginMethod
    public void getAudioDiagnostics(PluginCall call) {
        AudioManager manager = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        JSObject result = new JSObject();
        result.put("mode", manager.getMode());
        result.put("microphoneMuted", manager.isMicrophoneMute());
        JSONArray recordings = new JSONArray();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            for (AudioRecordingConfiguration configuration : manager.getActiveRecordingConfigurations()) {
                JSObject recording = new JSObject();
                recording.put("sessionId", configuration.getClientAudioSessionId());
                recording.put("clientAudioSource", configuration.getClientAudioSource());
                recording.put("audioSource", configuration.getAudioSource());
                recording.put("clientSilenced", configuration.isClientSilenced());
                AudioDeviceInfo device = configuration.getAudioDevice();
                if (device != null) {
                    JSObject selected = new JSObject();
                    selected.put("id", device.getId());
                    selected.put("type", device.getType());
                    selected.put("name", device.getProductName().toString());
                    recording.put("device", selected);
                }
                JSObject format = new JSObject();
                format.put("sampleRate", configuration.getFormat().getSampleRate());
                format.put("channelMask", configuration.getFormat().getChannelMask());
                format.put("encoding", configuration.getFormat().getEncoding());
                recording.put("format", format);
                JSONArray effects = new JSONArray();
                for (AudioEffect.Descriptor effect : configuration.getEffects())
                    effects.put(effect.name);
                recording.put("effects", effects);
                recordings.put(recording);
            }
        }
        result.put("activeRecordings", recordings);
        call.resolve(result);
    }

    @PluginMethod
    public void endOpenAiCall(PluginCall call) {
        String sessionId = call.getString("sessionId");
        Integer epoch = call.getInt("connectionEpoch");
        if (sessionId == null || epoch == null || epoch < 1) {
            call.reject("Invalid OpenAI call teardown", "INVALID_ARGUMENT");
            return;
        }
        io.execute(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("sessionId", sessionId);
                body.put("connectionEpoch", epoch);
                JSONObject response = execute(config(), "/v1/openai/calls", "DELETE", body);
                call.resolve(JSObject.fromJSONObject(response));
            } catch (Exception error) {
                call.reject("OpenAI call teardown failed", safeCode(error), error);
            } finally {
                clearActiveCall(sessionId, epoch);
            }
        });
    }

    @PluginMethod
    public void createGeminiEphemeralToken(PluginCall call) {
        String sessionId = call.getString("sessionId");
        Integer epoch = call.getInt("connectionEpoch");
        if (sessionId == null || epoch == null || epoch < 1 || !foreground) {
            call.reject("Invalid Gemini token request", "INVALID_ARGUMENT");
            return;
        }
        io.execute(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("sessionId", sessionId);
                body.put("connectionEpoch", epoch);
                call.resolve(JSObject.fromJSONObject(
                    execute(config(), "/v1/gemini/ephemeral-token", "POST", body)
                ));
            } catch (Exception error) {
                call.reject("Gemini session authorization failed", safeCode(error), error);
            }
        });
    }

    @PluginMethod
    public void speakGeminiAcceptanceFixture(PluginCall call) {
        String fixture = call.getString("fixture");
        if (!BuildConfig.DEBUG || !foreground ||
            !("turn-one".equals(fixture) || "turn-two".equals(fixture))) {
            call.reject("Invalid Gemini acceptance fixture", "INVALID_ARGUMENT");
            return;
        }
        final String text = "turn-one".equals(fixture)
            ? "Hello Gemini. Please answer me now by saying hello and briefly identifying yourself."
            : "Hello Gemini. This is my second request. Please say goodbye in one short sentence.";
        getActivity().runOnUiThread(() -> {
            final TextToSpeech[] holder = new TextToSpeech[1];
            holder[0] = new TextToSpeech(getContext(), status -> {
                TextToSpeech speech = holder[0];
                if (speech == null || status != TextToSpeech.SUCCESS) {
                    if (speech != null) speech.shutdown();
                    call.reject("Android acceptance speech is unavailable", "TTS_UNAVAILABLE");
                    return;
                }
                String utteranceId = UUID.randomUUID().toString();
                speech.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build());
                speech.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                    @Override public void onStart(String ignored) {}
                    @Override public void onDone(String completedId) {
                        speech.shutdown();
                        JSObject result = new JSObject();
                        result.put("spoken", completedId.equals(utteranceId));
                        call.resolve(result);
                    }
                    @Override public void onError(String ignored) {
                        speech.shutdown();
                        call.reject("Android acceptance speech failed", "TTS_FAILED");
                    }
                });
                Bundle parameters = new Bundle();
                parameters.putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, 1.0f);
                if (speech.speak(text, TextToSpeech.QUEUE_FLUSH, parameters, utteranceId) !=
                    TextToSpeech.SUCCESS) {
                    speech.shutdown();
                    call.reject("Android acceptance speech failed", "TTS_FAILED");
                }
            });
        });
    }

    @PluginMethod
    public void connectControl(PluginCall call) {
        String mode = call.getString("mode");
        String sessionId = call.getString("sessionId");
        String provider = call.getString("provider", "openai");
        Integer afterSequence = call.getInt("afterSequence", 0);
        if (!("start".equals(mode) || "resume".equals(mode)) || sessionId == null ||
            !("openai".equals(provider) || "gemini".equals(provider)) ||
            afterSequence == null || afterSequence < 0) {
            call.reject("Invalid control connection", "INVALID_ARGUMENT");
            return;
        }
        if (!foreground) {
            call.reject("Android voice is foreground-only", "CONTROL_UNAVAILABLE");
            return;
        }
        closeControl();
        final Request request;
        try {
            DeviceConfig value = config();
            String socketUrl = endpoint(value, "/v1/control").replaceFirst("^https:", "wss:");
            request = new Request.Builder()
                .url(socketUrl)
                .header("Authorization", "Bearer " + value.credential())
                .header("X-Client-Id", "android:" + value.deviceId())
                .build();
        } catch (Exception error) {
            call.reject("Control connection failed", safeCode(error), error);
            return;
        }
        final long generation = beginControlConnection(call);
        try {
            WebSocket opened = http.newWebSocket(request, new WebSocketListener() {
                @Override public void onOpen(@NonNull WebSocket socket, @NonNull Response response) {
                    if (!claimCurrentControl(socket, generation)) {
                        socket.close(1000, "Superseded control connection");
                        return;
                    }
                    try {
                        JSONObject start = new JSONObject();
                        start.put("type", mode);
                        start.put("sessionId", sessionId);
                        start.put("provider", provider);
                        start.put("owner", "android");
                        start.put("afterSequence", afterSequence);
                        if (!socket.send(start.toString()))
                            throw new IOException("Control bootstrap send failed");
                        JSObject status = new JSObject();
                        status.put("state", "connected");
                        notifyListeners("controlStatus", status);
                        PluginCall pending = takePendingControl(generation);
                        if (pending != null) pending.resolve(status);
                    } catch (Exception error) {
                        socket.close(1002, "Invalid bootstrap");
                        PluginCall pending = takePendingControl(generation);
                        if (pending != null)
                            pending.reject("Control bootstrap failed", "PROTOCOL_ERROR", error);
                    }
                }
                @Override public void onMessage(@NonNull WebSocket socket, @NonNull String text) {
                    if (!claimCurrentControl(socket, generation)) return;
                    if (text.getBytes(StandardCharsets.UTF_8).length > MAX_CONTROL_BYTES) {
                        socket.close(1009, "Message too large");
                        return;
                    }
                    try {
                        JSONObject value = new JSONObject(text);
                        if ("session".equals(value.optString("type")) && sessionId.equals(value.optString("sessionId"))) {
                            int resumedEpoch = value.optInt("connectionEpoch", 0);
                            if (resumedEpoch > 0) advanceActiveCallEpoch(sessionId, resumedEpoch);
                        }
                    } catch (Exception ignored) {
                        // The WebView owns full protocol validation; native only observes fenced identity.
                    }
                    JSObject message = new JSObject();
                    message.put("message", text);
                    notifyListeners("controlMessage", message);
                }
                @Override public void onClosed(@NonNull WebSocket socket, int code, @NonNull String reason) {
                    if (!releaseCurrentControl(socket, generation)) return;
                    PluginCall pending = takePendingControl(generation);
                    if (pending != null)
                        pending.reject("Control connection closed before opening", "CONTROL_UNAVAILABLE");
                    JSObject status = new JSObject();
                    status.put("state", "closed");
                    status.put("code", code);
                    notifyListeners("controlStatus", status);
                }
                @Override public void onFailure(@NonNull WebSocket socket, @NonNull Throwable error, Response response) {
                    if (!releaseCurrentControl(socket, generation)) return;
                    PluginCall pending = takePendingControl(generation);
                    if (pending != null)
                        pending.reject(
                            "Control connection failed",
                            "CONTROL_UNAVAILABLE",
                            new IOException("Control handshake failed", error)
                        );
                    JSObject status = new JSObject();
                    status.put("state", "failed");
                    status.put("code", response == null ? 0 : response.code());
                    notifyListeners("controlStatus", status);
                }
            });
            if (!claimCurrentControl(opened, generation)) opened.cancel();
        } catch (Exception error) {
            callbackState.finishControl(generation);
            PluginCall pending = takePendingControl(generation);
            if (pending != null)
                pending.reject("Control connection failed", safeCode(error), error);
        }
    }

    @PluginMethod
    public void sendControl(PluginCall call) {
        String message = call.getString("message");
        WebSocket socket = controlSocket;
        if (socket == null || message == null || message.getBytes(StandardCharsets.UTF_8).length > MAX_CONTROL_BYTES) {
            call.reject("Control is unavailable", "CONTROL_UNAVAILABLE");
            return;
        }
        try {
            JSONObject value = new JSONObject(message);
            String type = value.getString("type");
            if (!COMMAND_TYPES.contains(type))
                throw new IllegalArgumentException("Unsupported Android command");
            JSObject result = new JSObject();
            result.put("sent", socket.send(message));
            call.resolve(result);
        } catch (Exception error) {
            call.reject("Invalid control command", "INVALID_COMMAND", error);
        }
    }

    @PluginMethod
    public void disconnectControl(PluginCall call) {
        closeControl();
        JSObject result = new JSObject();
        result.put("closed", true);
        call.resolve(result);
    }

    private void closeControl() {
        WebSocket socket;
        PluginCall pending;
        synchronized (this) {
            pending = callbackState.cancelControl();
            socket = controlSocket;
            controlSocket = null;
        }
        if (pending != null)
            pending.reject("Control connection cancelled", "CONTROL_UNAVAILABLE");
        if (socket != null) socket.close(1000, "Foreground session ended");
    }

    private void endActiveCallBestEffort() {
        NativeCallbackState.ActiveCall activeCall = callbackState.detachActiveCall();
        if (activeCall == null) return;
        io.execute(() -> {
            try {
                DeviceConfig value = config();
                deleteCall(value, activeCall.sessionId(), activeCall.connectionEpoch());
            } catch (Exception ignored) { }
        });
    }

    @Override
    protected void handleOnDestroy() {
        shutdownCurrent();
        io.shutdownNow();
        current = null;
    }
}
