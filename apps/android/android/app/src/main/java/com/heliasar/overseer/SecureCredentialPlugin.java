package com.heliasar.overseer;

import android.Manifest;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.AudioRecordingConfiguration;
import android.media.audiofx.AudioEffect;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.telephony.TelephonyManager;
import android.util.Base64;
import android.view.ContextThemeWrapper;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowManager;
import androidx.appcompat.app.AlertDialog;
import androidx.annotation.NonNull;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.mlkit.common.MlKitException;
import com.google.mlkit.vision.codescanner.GmsBarcodeScanner;
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions;
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning;
import com.google.mlkit.vision.barcode.common.Barcode;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.net.URLEncoder;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

@CapacitorPlugin(
    name = "SecureCredential",
    permissions = {
        @Permission(alias = "microphone", strings = Manifest.permission.RECORD_AUDIO),
        @Permission(alias = "calendar", strings = {
            Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR
        }),
        @Permission(alias = "texts", strings = {Manifest.permission.READ_SMS, Manifest.permission.RECEIVE_SMS}),
        @Permission(alias = "contacts", strings = Manifest.permission.READ_CONTACTS),
        @Permission(alias = "photos", strings = {
            Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO,
            Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED, Manifest.permission.ACCESS_MEDIA_LOCATION
        }),
        @Permission(alias = "termux", strings = PhoneCommands.PERMISSION),
        @Permission(alias = "phoneNumber", strings = Manifest.permission.READ_PHONE_NUMBERS)
    }
)
public class SecureCredentialPlugin extends Plugin {
    private static final String ALIAS = "overseer-enrollment-credential";
    private static final String VALUE = "encrypted-device-config";
    private static final String PAIRING = "pairing";
    private static final String STORE = "overseer-secure-credentials";
    static final int MAX_CONTROL_BYTES = 256 * 1024;
    private static final int MAX_OPENAI_SDP_CHARS = 1_000_000;
    private static final int OPENAI_WEBRTC_DATA_CHANNEL_ID = 4;
    private static final int MAX_OPENAI_CALL_RESPONSE_BYTES = 1_000_000;
    // A scene can include three 160,000-character inline images plus text.
    private static final int MAX_SCENE_RESPONSE_BYTES = 1_000_000;
    private static final int MAX_CALL_LATENCY_BYTES = 16 * 1024;
    private static final Set<String> COMMAND_TYPES = Set.of(
        "ClientAck", "TaskSteer", "TaskCancel", "ApprovalRespond", "DraftRespond", "DraftEdit", "QuestionRespond",
        "SessionRelease", "SessionReset", "HistoryDeleteSession", "HistoryDeleteAll",
        "analysis-mode.set", "analysis-mode.select", "analysis-mode.action", "phone_inbox.request",
        "phone_line.active_call.get", "phone_line.active_call.whisper", "phone_line.active_call.hangup",
        "phone_line.active_call.take_over",
        "btw.ask", "btw.cancel", "approval.file.request", "session.call.brief", "conversation.seen",
        "conversation.answer", "conversation.attention", "scene.here",
        "client.delivery.read", "client.delivery.ack", "client.late_outcome.retrieve", "client.command.lookup",
        "client.live_video.stats"
    );
    private static volatile SecureCredentialPlugin current;
    private static final ChatImageCache chatImages = new ChatImageCache();

    // Registering the bridge plugin does not require a network client.
    static final class Clients {
        static final MediaType JSON = MediaType.get("application/json; charset=utf-8");
        static final OkHttpClient REQUEST = DaemonAddresses.client().retryOnConnectionFailure(false).build();
        static final OkHttpClient UPLOAD = REQUEST.newBuilder()
            .socketFactory(new UploadSocketFactory())
            .readTimeout(2, TimeUnit.MINUTES).writeTimeout(2, TimeUnit.MINUTES).build();
        // Each read or write can stall, but a slow part can still take as long as it needs.
        static final OkHttpClient PARTS = UPLOAD.newBuilder()
            .readTimeout(10, TimeUnit.SECONDS).writeTimeout(10, TimeUnit.SECONDS).build();
        static final OkHttpClient CATALOG = REQUEST.newBuilder().retryOnConnectionFailure(true).build();
        static final OkHttpClient ASSETS = CATALOG.newBuilder().addInterceptor(chatImages).build();
        static final OkHttpClient REPORT = REQUEST.newBuilder().readTimeout(2, TimeUnit.MINUTES).build();
        /** Watches the daemon every other second while it is away, so a dead address may not hold it up. */
        static final OkHttpClient HEALTH = REQUEST.newBuilder()
            .connectTimeout(2, TimeUnit.SECONDS).readTimeout(2, TimeUnit.SECONDS).build();
        static final OkHttpClient SCENE = REQUEST.newBuilder().readTimeout(3, TimeUnit.MINUTES).build();
        // An answer waits up to 20 seconds for something to be said.
        static final OkHttpClient READ_ALOUD = REQUEST.newBuilder()
            .readTimeout(30, TimeUnit.SECONDS).callTimeout(40, TimeUnit.SECONDS).build();
        static final OkHttpClient PREVIEW = REQUEST.newBuilder()
            .readTimeout(20, TimeUnit.SECONDS).callTimeout(20, TimeUnit.SECONDS).build();
    }

    private static final String CALLS = "/v1/openai/calls";
    // Pair and revoke in order, independently of slow reads from the old computer.
    private final PairingQueue pairingQueue = new PairingQueue();
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final ExecutorService callIo = Executors.newSingleThreadExecutor();
    private final ExecutorService phoneSettingsIo = Executors.newSingleThreadExecutor();
    // Call-latency telemetry never blocks voice signaling.
    private final ExecutorService telemetryIo = Executors.newSingleThreadExecutor();
    private final ExecutorService reminderIo = Executors.newSingleThreadExecutor();
    // Plugin installs and marketplace refreshes can take up to a minute and must not block voice signaling.
    private final ExecutorService pluginIo = Executors.newSingleThreadExecutor();
    private final ChatPhoto photo = new ChatPhoto();
    private final ExecutorService previewIo = Executors.newCachedThreadPool();
    private final NativeCallbackState<PluginCall> callbackState = new NativeCallbackState<>();
    private boolean choosingSaveLocation;
    private AlertDialog pairingDialog;
    private final Handler controlTimer = new Handler(Looper.getMainLooper());
    private ConnectivityManager connectivity;
    private Network defaultNetwork;
    private ControlResume resume;
    /** The call that this page took over from the assistant button. */
    private AssistantVoice.Binding received;
    private String screenCaptureId;
    private boolean assistantOwnsCapture;
    private boolean screenOffered;
    private Request controlRequest;
    private Runnable retry;
    private Runnable handshakeDeadline;
    private volatile WebSocket controlSocket;
    private ControlHeartbeat heartbeat;

    private void stopHeartbeat() {
        if (heartbeat != null) heartbeat.stop();
        heartbeat = null;
    }

    private CallCalendarWatch callCalendar;
    private boolean askedToAdd;
    /**
     * Asks again once the owner is back from the page where Android lifts its restriction. Android
     * can end this page in the meantime. `PhoneTexts.askAgain` outlives that.
     */
    private PluginCall messagesAfterSettings;
    private final ConnectivityManager.NetworkCallback networkChanges = new ConnectivityManager.NetworkCallback() {
        @Override public void onAvailable(@NonNull Network network) {
            boolean changed;
            synchronized (SecureCredentialPlugin.this) {
                changed = !network.equals(defaultNetwork);
                defaultNetwork = network;
                if (changed && heartbeat != null) heartbeat.activity();
                scheduleResume(true);
            }
            if (changed) ChatUploadWorker.wake(true);
            if (!BuildConfig.DEBUG && changed) ReleaseUpdateWorker.wake(getContext());
        }
        @Override public void onLost(@NonNull Network network) {
            synchronized (SecureCredentialPlugin.this) {
                if (network.equals(defaultNetwork)) {
                    defaultNetwork = null;
                    if (heartbeat != null) heartbeat.activity();
                    cancelRetry();
                }
            }
        }
    };
    private volatile boolean foreground = true;

    record DeviceConfig(
        String origin,
        String deviceId,
        String displayName,
        String credential
    ) {}

    @Override
    public synchronized void load() {
        connectivity = getContext().getSystemService(ConnectivityManager.class);
        defaultNetwork = connectivity.getActiveNetwork();
        connectivity.registerDefaultNetworkCallback(networkChanges);
        SecureCredentialPlugin previous = current;
        if (previous != null && previous != this) previous.pairingQueue.detach();
        current = this;
        WearPhoneService.recover(getContext());
    }

    static boolean pauseForWatch(String sessionId) {
        SecureCredentialPlugin plugin = current;
        if (CallAudioPlugin.callInProgress()) return false;
        if (plugin == null) return true;
        synchronized (plugin) {
            if (plugin.resume == null) return true;
            if (plugin.resume.voiceCallId != null) return false;
            if (!sessionId.equals(plugin.resume.sessionId)) return true;
            if (plugin.controlSocket != null && !plugin.resume.established)
                return false;
            if (plugin.controlSocket != null) {
                plugin.suspendControl();
                plugin.notifyListeners("controlStatus", new JSObject().put("state", "closed"));
            }
            return true;
        }
    }

    static void resumeAfterWatch() {
        SecureCredentialPlugin plugin = current;
        if (plugin == null) return;
        synchronized (plugin) { plugin.scheduleResume(true); }
    }

    public static void foregroundChanged(boolean active) {
        foregroundChanged(active, false, 0L);
    }

    public static void foregroundChanged(boolean active, boolean assistantLaunch, long assistantLaunchId) {
        SecureCredentialPlugin plugin = current;
        if (plugin == null) return;
        plugin.foreground = active;
        if (!active) {
            if (CallAudioPlugin.protectsVoice()) return;
            plugin.endActiveCallBestEffort();
            plugin.suspendControl();
            plugin.notifyListeners("foregroundLost", new JSObject());
        } else {
            // First, so that the page does not look for something else to connect to.
            assistantCallRuns();
            AssistantVoice.pageReturned();
            synchronized (plugin) {
                JSObject status = new JSObject()
                    .put("resuming", plugin.resume != null && plugin.resume.established)
                    .put("assistantLaunch", assistantLaunch);
                if (assistantLaunch && assistantLaunchId > 0L) {
                    status.put("assistantLaunchId", assistantLaunchId);
                }
                plugin.notifyListeners("foregroundReady", status);
                if (!assistantLaunch || CallAudioPlugin.protectsVoice()) plugin.scheduleResume(true);
            }
        }
    }

    static boolean inForeground() {
        SecureCredentialPlugin plugin = current;
        return plugin != null && plugin.foreground;
    }

    /** The page shows the call that the assistant button started, and then runs it. */
    static void assistantCallRuns() {
        JSObject call = AssistantVoice.describe();
        if (call != null && inForeground()) current.notifyListeners("assistantCall", call);
    }

    @PluginMethod
    public void assistantCall(PluginCall call) {
        JSObject running = AssistantVoice.describe();
        call.resolve(running == null ? new JSObject() : new JSObject().put("call", running));
    }

    /** The page can end this call and connect to its session from now on. */
    static void receiveCall(AssistantVoice.Binding call) {
        SecureCredentialPlugin plugin = current;
        synchronized (plugin) {
            plugin.callbackState.detachActiveCall();
            plugin.callbackState.claimActiveCall(call.sessionId(), call.epoch(), call.callId());
            plugin.received = call;
        }
    }

    /** Leaves a running call to somebody else. Null if this page does not run it. */
    static AssistantVoice.Binding releaseCall(String callId) {
        SecureCredentialPlugin plugin = current;
        if (plugin == null) return null;
        synchronized (plugin) {
            NativeCallbackState.ActiveCall active = plugin.callbackState.detachActiveCall();
            if (active == null || !callId.equals(active.voiceCallId())) return null;
            plugin.detachScreen();
            return new AssistantVoice.Binding(active.sessionId(), active.connectionEpoch(), callId);
        }
    }

    static int sequenceOf(AssistantVoice.Binding call) {
        SecureCredentialPlugin plugin = current;
        if (plugin == null) return 0;
        synchronized (plugin) {
            return plugin.resume != null && plugin.resume.sessionId.equals(call.sessionId()) ? plugin.resume.sequence : 0;
        }
    }

    static boolean isVoiceConnecting() {
        SecureCredentialPlugin plugin = current;
        if (plugin == null) return false;
        synchronized (plugin) {
            return plugin.resume != null
                && plugin.resume.voiceCallId != null
                && !CallAudioPlugin.protectsVoice();
        }
    }

    static void callServiceReleased(String voiceCallId) {
        SecureCredentialPlugin plugin = current;
        if (plugin == null || voiceCallId == null) return;
        synchronized (plugin) {
            if (plugin.resume == null || !voiceCallId.equals(plugin.resume.voiceCallId)) return;
            plugin.releaseVoiceOwnership();
            if (!plugin.foreground) {
                plugin.suspendControl();
                plugin.notifyListeners("foregroundLost", new JSObject());
            }
        }
    }

    static void endVoiceFromSystem() {
        SecureCredentialPlugin plugin = current;
        if (plugin == null) return;
        plugin.endActiveCallBestEffort();
        if (!plugin.foreground) plugin.suspendControl();
    }

    static boolean hasStoredEnrollment(Context context) {
        return context.getSharedPreferences(STORE, Context.MODE_PRIVATE).contains(VALUE);
    }

    // A non-secret work key, written atomically with the credential. Existing installations
    // use the empty key until their next pairing. Null never authorizes queued work.
    static String pairing(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE);
        return prefs.contains(VALUE) ? prefs.getString(PAIRING, "") : null;
    }

    static boolean samePairing(String expected, String current) {
        return expected != null && expected.equals(current);
    }

    static DeviceConfig config(Context context, String expected) throws Exception {
        DeviceConfig device = config(context);
        if (!samePairing(expected, pairing(context))) throw new IllegalStateException("Pairing changed");
        return device;
    }

    private static SharedPreferences preferences(Context context) {
        return context.getSharedPreferences(STORE, Context.MODE_PRIVATE);
    }

    private static SecretKey existingKey() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (!store.containsAlias(ALIAS)) return null;
        return ((KeyStore.SecretKeyEntry) store.getEntry(ALIAS, null)).getSecretKey();
    }

    private static SecretKey key() throws Exception {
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
        return config(getContext());
    }

    static DeviceConfig config(Context context) throws Exception {
        DaemonAddresses.use(context);
        String encoded = context.getSharedPreferences(STORE, Context.MODE_PRIVATE).getString(VALUE, null);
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

    private static void store(Context context, DeviceConfig config) throws Exception {
        JSONObject value = new JSONObject();
        value.put("origin", config.origin());
        value.put("deviceId", config.deviceId());
        value.put("displayName", config.displayName());
        value.put("credential", config.credential());
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key());
        byte[] ciphertext = cipher.doFinal(value.toString().getBytes(StandardCharsets.UTF_8));
        CallCalendar.enable(context, false);
        PhoneTexts.forget(context);
        PhoneContacts.forget(context);
        PhoneMedia.forget(context);
        if (!preferences(context).edit().putString(PAIRING, UUID.randomUUID().toString()).putString(
            VALUE,
            Base64.encodeToString(CredentialEnvelope.pack(cipher.getIV(), ciphertext), Base64.NO_WRAP)
        ).commit()) throw new IllegalStateException("Credential write failed");
    }

    static final class ComputerUnreachable extends IOException {}

    private static OkHttpClient pairingClient(OkHttpClient client) {
        return client.newBuilder().callTimeout(30, TimeUnit.SECONDS).followRedirects(false).build();
    }

    static void requestRevocation(OkHttpClient client, DeviceConfig device) throws IOException {
        Request request = authenticated(device, "/v1/android/devices/self").delete().build();
        try (Response response = pairingClient(client).newCall(request).execute()) {
            int status = response.code();
            // A 401 means this phone was already removed elsewhere.
            if (status == 401) return;
            // The address may now serve another app, a login page or a gateway without a backend.
            if (status == 404 || status == 405 || status == 502 || status == 504 || status == 530
                    || (status >= 300 && status < 400))
                throw new ComputerUnreachable();
            if (!response.isSuccessful()) throw new HttpStatusException(status);
            JSONObject reply = new JSONObject(response.body().string());
            if (!device.deviceId().equals(reply.opt("deviceId")) || !"revoked".equals(reply.opt("status")))
                throw new ComputerUnreachable();
        } catch (HttpStatusException refused) {
            throw refused;
        } catch (IOException | JSONException unavailable) {
            throw new ComputerUnreachable();
        }
    }

    /** Asks the daemon first. If it cannot be reached, the device stays enrolled. */
    private static void revokeEnrollment(Context context, DeviceConfig device, PairingQueue.Reply reply) throws Exception {
        WearPhoneService.clearEnrollment(context, device, () -> {
            if (!pairingInForeground(reply)) throw new IllegalStateException("Open Overseer to revoke this phone");
            requestRevocation(Clients.REQUEST, device);
            removeCredential(context);
            return null;
        });
        forgetEnrollment(context, device);
    }

    /** Removes everything of an enrollment that is over. The device can be unknown by now. */
    private static void forgetEnrollment(Context context, DeviceConfig device) throws Exception {
        runAll(
            // Invalidate queued work first. All bridge clients share REQUEST's dispatcher.
            () -> removeCredential(context),
            () -> {
                SecureCredentialPlugin plugin = current;
                if (plugin != null) plugin.closeControl();
            },
            () -> Clients.REQUEST.dispatcher().cancelAll(),
            () -> WearPhoneService.clearEnrollment(context, device, () -> null),
            () -> PhoneLineCallController.getInstance(context).forgetPairing(),
            () -> PhoneInboxNotifications.clear(context),
            () -> HandoffWorker.forgetPairing(context),
            () -> AssistantScreenPlugin.clearCapture(null),
            () -> {
                KeyStore store = KeyStore.getInstance("AndroidKeyStore");
                store.load(null);
                if (store.containsAlias(ALIAS)) store.deleteEntry(ALIAS);
            }
        );
    }

    private static void removeCredential(Context context) throws IOException {
        chatImages.clear();
        if (!preferences(context).edit().remove(VALUE).remove(PAIRING).commit())
            throw new IOException("Credential removal failed");
    }

    interface Step {
        void run() throws Exception;
    }

    /** Runs every step, also after one that fails, and then reports the first failure. */
    static void runAll(Step... steps) throws Exception {
        Exception failure = null;
        for (Step step : steps) try {
            step.run();
        } catch (Exception error) {
            if (failure == null) failure = error;
            else failure.addSuppressed(error);
        }
        if (failure != null) throw failure;
    }

    private static String credential() {
        byte[] value = new byte[32];
        new SecureRandom().nextBytes(value);
        return Base64.encodeToString(value, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }

    private static String endpoint(DeviceConfig config, String path) {
        return config.origin().replaceAll("/$", "") + path;
    }

    static String endpointFor(DeviceConfig config, String path) {
        return endpoint(config, path);
    }

    static String encodePathComponent(String value) {
        try {
            return URLEncoder.encode(value, "UTF-8").replace("+", "%20");
        } catch (java.io.UnsupportedEncodingException impossible) {
            throw new AssertionError(impossible);
        }
    }

    private JSONObject deleteCall(DeviceConfig config, NativeCallbackState.ActiveCall fence, boolean replacing) throws Exception {
        JSONObject body = new JSONObject().put("sessionId", fence.sessionId()).put("connectionEpoch", fence.connectionEpoch());
        if (fence.voiceCallId() != null) body.put("voiceCallId", fence.voiceCallId());
        if (replacing) body.put("reason", "media-recovery");
        return executeRequest(Clients.REQUEST, config, CALLS, "DELETE", body, null);
    }

    private JSONObject deleteOwnedCall(DeviceConfig config, NativeCallbackState.Owner owner, boolean replacing) throws Exception {
        NativeCallbackState.ActiveCall fence = callbackState.current(owner);
        while (fence != null) {
            try {
                return deleteCall(config, fence, replacing);
            } catch (IOException error) {
                NativeCallbackState.ActiveCall next = callbackState.current(owner);
                if (next == null || next.connectionEpoch() == fence.connectionEpoch()) throw error;
                fence = next; // Control resumed during this DELETE. Retry against the same logical call only.
            }
        }
        return new JSONObject().put("closed", false);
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
        stopHeartbeat();
        stopCallCalendar();
        detachScreen();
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
        return executeRequest(Clients.REQUEST, config, path, method, body, maxResponseBytes);
    }

    static final class HttpStatusException extends IOException {
        final int code;

        HttpStatusException(int code) {
            super("HTTP_" + code);
            this.code = code;
        }
    }

    static Request.Builder authenticated(DeviceConfig device, String path) {
        return new Request.Builder()
            .url(endpoint(device, path))
            .header("Authorization", "Bearer " + device.credential())
            .header("X-Client-Id", "android:" + device.deviceId());
    }

    static JSONObject executeRequest(
        OkHttpClient client, DeviceConfig config, String path, String method, JSONObject body, Integer maxResponseBytes
    ) throws Exception {
        Request.Builder request = authenticated(config, path);
        if (body == null) request.method(method, null);
        else request.method(method, RequestBody.create(body.toString(), Clients.JSON));
        try (Response response = client.newCall(request.build()).execute()) {
            // Settings shows the service's launch failure, including how to fix it.
            boolean checkError = path.equals("/v1/settings/memory-check")
                && (response.code() == 502 || response.code() == 503);
            if (!response.isSuccessful() && !checkError) throw new HttpStatusException(response.code());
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

    /** Sends or fetches a file as it is. What it is goes in a header. The caller closes the response. */
    static Response executeBytes(OkHttpClient client, DeviceConfig device, String path, String method,
            RequestBody file, JSONObject about) throws IOException {
        Request.Builder request = authenticated(device, path).method(method, file);
        if (about != null) request.header("X-File-Encoded", encodePathComponent(about.toString()));
        Response response = client.newCall(request.build()).execute();
        if (response.isSuccessful()) return response;
        response.close();
        throw new HttpStatusException(response.code());
    }

    /** Reads a response incrementally, rejecting a declared or observed body over the limit. */
    static String readBoundedResponse(InputStream input, long declaredLength, int maxBytes)
        throws IOException {
        return new String(readBoundedBytes(input, declaredLength, maxBytes), StandardCharsets.UTF_8);
    }

    /** Reads raw response bytes incrementally, rejecting a declared or observed body over the limit. */
    static byte[] readBoundedBytes(InputStream input, long declaredLength, int maxBytes)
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
            return output.toByteArray();
        }
    }

    static boolean isValidOpenAiSdp(String sdp) {
        return sdp != null && sdp.startsWith("v=0") && sdp.length() <= MAX_OPENAI_SDP_CHARS;
    }

    private void runHttp(PluginCall call, String path, String method, JSONObject body) {
        runHttp(call, requestExecutor(path), device -> execute(device, path, method, body));
    }

    private Executor requestExecutor(String path) {
        return requestExecutor(path, io, phoneSettingsIo, callIo);
    }

    static Executor requestExecutor(String path, Executor general, Executor phoneSettings, Executor calls) {
        if (CALLS.equals(path)) return calls;
        return "/v1/settings/phone-line".equals(path) ? phoneSettings : general;
    }

    private void readCatalog(PluginCall call, String path) {
        runHttp(call, requestExecutor(path), device -> {
            // Call events refresh the library even while a permission sheet or lock screen covers the activity.
            if (!foreground && !CallAudioPlugin.protectsVoice())
                throw new IllegalStateException("Catalog access requires the app or an active call");
            return executeRequest(Clients.CATALOG, device, path, "GET", null, null);
        });
    }

    private interface DeviceRequest {
        JSONObject send(DeviceConfig device) throws Exception;
    }

    private void runHttp(PluginCall call, DeviceRequest request) {
        runHttp(call, io, request);
    }

    private void runHttp(PluginCall call, Executor executor, DeviceRequest request) {
        String pairing = pairing(getContext());
        executor.execute(() -> {
            try {
                JSONObject result = request.send(config(getContext(), pairing));
                if (!samePairing(pairing, pairing(getContext()))) throw new IllegalStateException("Pairing changed");
                call.resolve(JSObject.fromJSONObject(result));
            } catch (Exception error) {
                call.reject("Request failed", safeCode(error), error);
            }
        });
    }

    static String safeCode(Exception error) {
        if (error instanceof ComputerUnreachable) return "COMPUTER_UNREACHABLE";
        String value = error.getMessage();
        return value != null && value.matches("HTTP_[0-9]{3}|REMINDER_EXPIRED|IN_CALL|UPLOAD_TIMEOUT|FILE_UNAVAILABLE") ? value : "TRANSPORT_ERROR";
    }

    private synchronized void requireForegroundSession(String sessionId, Integer epoch) throws IOException {
        if (!foreground || resume == null || !resume.sessionId.equals(sessionId) || epoch == null || resume.epoch != epoch)
            throw new IOException("Control session changed");
    }

    @PluginMethod
    public void prepareChatPhoto(PluginCall call) {
        previewIo.execute(() -> {
            try {
                call.resolve(photo.append(getContext().getCacheDir(), call.getString("base64"),
                    call.getBoolean("first", false), call.getBoolean("last", false)));
            } catch (Exception error) {
                call.reject("Could not read the photo", "PHOTO_UNREADABLE", error);
            }
        });
    }

    private synchronized ControlHeartbeat beginUpload(String sessionId, Integer epoch) throws IOException {
        requireForegroundSession(sessionId, epoch);
        if (heartbeat != null) heartbeat.uploading(true);
        return heartbeat;
    }

    @PluginMethod
    public void pickChatFiles(PluginCall call) {
        Intent picker = call.getBoolean("media", false)
            ? new Intent(MediaStore.ACTION_PICK_IMAGES)
                .putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, call.getInt("count"))
            : new Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*")
                .addCategory(Intent.CATEGORY_OPENABLE).putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        startActivityForResult(call, picker, "chatFilesChosen");
    }

    @ActivityCallback
    private void chatFilesChosen(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null) {
            call.resolve();
            return;
        }
        previewIo.execute(() -> {
            try {
                var files = new JSONArray();
                var resolver = getContext().getContentResolver();
                ClipData many = data.getClipData();
                for (int i = 0; i < (many == null ? 1 : many.getItemCount()); i++) {
                    Uri uri = many == null ? data.getData() : many.getItemAt(i).getUri();
                    resolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    String name = uri.getLastPathSegment();
                    try (var row = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
                        if (row != null && row.moveToFirst() && !row.isNull(0)) name = row.getString(0);
                    }
                    files.put(new JSONObject().put("name", name).put("uri", uri.toString())
                        .put("mime", resolver.getType(uri)));
                }
                call.resolve(new JSObject().put("files", files));
            } catch (Exception error) {
                call.reject("Could not read the selected files", "PICK_FAILED", error);
            }
        });
    }

    @PluginMethod
    public void chatTransfer(PluginCall call) {
        runHttp(call, previewIo, device -> {
            String id = call.getString("id");
            if (call.getBoolean("release", false)) {
                ChatUploadWorker.release(getContext(), device, id);
                return new JSONObject();
            }
            return ChatUploadWorker.status(getContext(), id, call.getString("uri"),
                call.getString("filename"), call.getBoolean("start", false));
        });
    }

    @PluginMethod
    public void uploadChatAttachment(PluginCall call) {
        String sessionId = call.getString("sessionId");
        String filename = call.getString("filename");
        Integer epoch = call.getInt("connectionEpoch");
        String encoded = call.getString("base64");
        String uri = call.getString("uri");
        String hash = call.getString("hash");
        if ((hash == null && uri == null && encoded == null) || filename == null || filename.isBlank() || epoch == null) {
            call.reject("Invalid attachment", "INVALID_ARGUMENT");
            return;
        }
        runHttp(call, previewIo, device -> {
            RequestBody body;
            try {
                body = hash != null ? RequestBody.create(new byte[0], null) : uri == null
                    ? RequestBody.create(Base64.decode(encoded, Base64.NO_WRAP), MediaType.get("application/octet-stream"))
                    : PhoneMedia.content(getContext(), Uri.parse(uri), (sent, total) ->
                        notifyListeners("uploadProgress", new JSObject().put("id", call.getString("id"))
                            .put("sent", sent).put("total", total)));
            } catch (IOException | SecurityException error) {
                throw new IOException("FILE_UNAVAILABLE", error);
            }
            Request.Builder upload = new Request.Builder();
            if (hash != null) upload.header("X-Transfer-Id", call.getString("id")).header("X-File-Sha256", hash);
            Request request = upload
                .url(endpoint(device, "/v1/sessions/" + encodePathComponent(sessionId) + "/attachments"))
                .header("Authorization", "Bearer " + device.credential())
                .header("X-Client-Id", "android:" + device.deviceId())
                .header("X-Connection-Epoch", String.valueOf(epoch))
                .header("X-Filename-Encoded", encodePathComponent(filename))
                .header("X-Upload-Heartbeat", "1")
                .header("Content-Type", "application/octet-stream")
                .post(body)
                .build();
            ControlHeartbeat control = beginUpload(sessionId, epoch);
            try (Response response = Clients.UPLOAD.newCall(request).execute()) {
                if (!response.isSuccessful() || response.body() == null) throw new IOException("HTTP_" + response.code());
                return new JSONObject(response.body().string());
            } catch (java.net.SocketTimeoutException timeout) {
                throw new IOException("UPLOAD_TIMEOUT", timeout);
            } finally {
                synchronized (SecureCredentialPlugin.this) {
                    if (control != null) control.uploading(false);
                }
            }
        });
    }

    private Response openChatAsset(DeviceConfig device, String sessionId, String assetId, java.util.Map<String, String> headers, boolean gallery) throws Exception {
        // The chat shows files of every conversation. The daemon decides which ones this phone may read.
        if (sessionId == null || sessionId.isBlank()) throw new IOException("Invalid asset");
        if (assetId == null || !assetId.matches("[a-zA-Z0-9_-]+")) throw new IOException("Invalid asset");
        Request.Builder request = new Request.Builder()
            .url(endpoint(device, "/v1/sessions/" + encodePathComponent(sessionId) + "/assets/" + assetId))
            .header("Authorization", "Bearer " + device.credential())
            .header("X-Client-Id", "android:" + device.deviceId());
        // The gallery may have a HEIC copy. Share uses the JPEG that other apps can open.
        if (gallery) request.header("X-Overseer-Display", "gallery");
        if (headers != null) {
            request.header("X-Overseer-Display", "webp");
            headers.forEach((key, value) -> { if (key.equalsIgnoreCase("Range")) request.header("Range", value); });
        }
        Response response = Clients.ASSETS.newCall(request.build()).execute();
        ResponseBody body = response.body();
        if (!response.isSuccessful() || body == null || body.contentType() == null) {
            response.close();
            throw new IOException("HTTP_" + response.code());
        }
        return response;
    }

    @PluginMethod
    public synchronized void saveChatAsset(PluginCall call) {
        String filename = call.getString("filename");
        if (filename == null || filename.isBlank() || choosingSaveLocation) {
            call.reject("Cannot start file save");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(call.getString("mime", "application/octet-stream"))
            .putExtra(Intent.EXTRA_TITLE, filename);
        choosingSaveLocation = true;
        try {
            startActivityForResult(call, intent, "saveLocationChosen");
        } catch (RuntimeException error) {
            choosingSaveLocation = false;
            call.reject("Unable to open the file picker");
        }
    }

    @ActivityCallback
    private synchronized void saveLocationChosen(PluginCall call, ActivityResult result) {
        choosingSaveLocation = false;
        if (call == null) return;
        if (result.getResultCode() == Activity.RESULT_CANCELED) {
            call.resolve();
            return;
        }
        Uri destination = result.getData() == null ? null : result.getData().getData();
        if (result.getResultCode() != Activity.RESULT_OK || destination == null || !"content".equals(destination.getScheme())) {
            call.reject("Unable to save to the selected location");
            return;
        }
        runHttp(call, device -> {
            try (Response response = openChatAsset(device, call.getString("sessionId"), call.getString("assetId"), null, false);
                 OutputStream output = getContext().getContentResolver().openOutputStream(destination, "wt")) {
                if (output == null) throw new IOException("Unable to open document");
                InputStream input = response.body().byteStream();
                byte[] buffer = new byte[8192];
                for (int count; (count = input.read(buffer)) != -1;) output.write(buffer, 0, count);
            }
            return new JSONObject();
        });
    }

    /** The whole file. The caller closes the response. */
    Response openChatAsset(String sessionId, String assetId, boolean gallery) throws Exception {
        return openChatAsset(config(), sessionId, assetId, null, gallery);
    }

    android.webkit.WebResourceResponse chatAsset(String sessionId, String assetId,
            java.util.Map<String, String> headers, boolean isolated) throws Exception {
        Response response = openChatAsset(config(), sessionId, assetId, headers, false);
        ResponseBody body = response.body();
        String mime = body.contentType().type() + "/" + body.contentType().subtype();
        if (!isolated && mime.equals("text/html")) {
            response.close();
            throw new IOException("Isolated frame unavailable");
        }
        java.util.Map<String, String> out = new java.util.HashMap<>();
        for (String header : Set.of("Content-Length", "Content-Range", "Accept-Ranges", "Content-Disposition")) {
            String value = response.header(header);
            if (value != null) out.put(header, value);
        }
        out.put("Cache-Control", "no-store");
        out.put("X-Content-Type-Options", "nosniff");
        out.put("Referrer-Policy", "no-referrer");
        out.put("Content-Security-Policy", response.header("Content-Security-Policy", "sandbox; default-src 'none'"));
        return new android.webkit.WebResourceResponse(mime, mime.startsWith("text/") ? "UTF-8" : null,
            response.code(), response.code() == 206 ? "Partial Content" : "OK", out, body.byteStream());
    }

    // A native field keeps the code out of WebView state, bridge arguments and diagnostics.
    @PluginMethod
    public void enterPairingCode(PluginCall call) {
        controlTimer.post(() -> {
            Activity activity = getActivity();
            if (!foreground || pairingDialog != null || activity == null || activity.isFinishing()
                    || activity.isDestroyed()) {
                call.reject("Pairing cancelled", "CANCELLED");
                return;
            }
            if (hasStoredEnrollment(activity)) {
                try {
                    config();
                    call.reject("This phone is still connected. Try again after it disconnects.");
                    return;
                } catch (Exception unreadable) {
                    // status() also treats an unreadable credential as disconnected.
                }
            }
            Configuration theme = new Configuration();
            theme.uiMode = "light".equals(call.getString("appearance"))
                ? Configuration.UI_MODE_NIGHT_NO
                : Configuration.UI_MODE_NIGHT_YES;
            ContextThemeWrapper context = new ContextThemeWrapper(activity, R.style.AppTheme);
            context.applyOverrideConfiguration(theme);
            AlertDialog dialog = new AlertDialog.Builder(context).create();
            PairingCodeView form = new PairingCodeView(context, dialog::cancel, code -> {
                dialog.dismiss();
                enroll(call, code);
            });
            dialog.setView(form);
            dialog.setOnCancelListener(ignored -> call.reject("Pairing cancelled", "CANCELLED"));
            dialog.setOnDismissListener(ignored -> {
                form.clear();
                pairingDialog = null;
            });
            Window window = dialog.getWindow();
            var layout = window.getAttributes();
            layout.setFitInsetsTypes(layout.getFitInsetsTypes() | WindowInsets.Type.ime());
            window.setAttributes(layout);
            window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_VISIBLE);
            pairingDialog = dialog;
            dialog.show();
            form.focusCode();
        });
    }

    @Override
    protected void handleOnPause() {
        if (pairingDialog != null) pairingDialog.cancel();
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
            .addOnFailureListener(error -> {
                // System Back can close the Play services scanner without a result intent.
                // ML Kit 16.1 reports INTERNAL for that exit as well as for internal errors.
                if (error instanceof MlKitException scan && scan.getErrorCode() == MlKitException.INTERNAL) {
                    call.reject("No QR code was read", "NO_SCAN_RESULT", error);
                } else {
                    call.reject("QR scan failed", "SCAN_FAILED", error);
                }
            });
    }

    static boolean canCall(boolean calling, boolean watch, String hardware, String product, String fingerprint) {
        return calling && !watch
            && !hardware.contains("ranchu") && !hardware.contains("goldfish")
            && !hardware.contains("cuttlefish") && !hardware.contains("vbox")
            && !product.startsWith("sdk") && !product.startsWith("aosp_cf")
            && !fingerprint.startsWith("generic") && !fingerprint.contains("/sdk_");
    }

    static String phoneKey(String androidId) throws Exception {
        if (androidId == null || androidId.isBlank()) return null;
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(
            ("overseer:phone:" + androidId).getBytes(StandardCharsets.UTF_8));
        return HexFormat.of().formatHex(digest);
    }

    private static JSONObject phoneCapabilities(Context context) throws Exception {
        JSONObject body = new JSONObject();
        PackageManager packages = context.getPackageManager();
        TelephonyManager telephony = context.getSystemService(TelephonyManager.class);
        boolean calling = canCall(
            packages.hasSystemFeature(PackageManager.FEATURE_TELEPHONY_CALLING)
                && telephony != null && telephony.isDeviceVoiceCapable(),
            packages.hasSystemFeature(PackageManager.FEATURE_WATCH),
            Build.HARDWARE, Build.PRODUCT, Build.FINGERPRINT);
        body.put("canCall", calling);
        if (calling) {
            try {
                String id = Settings.Secure.getString(context.getContentResolver(), Settings.Secure.ANDROID_ID);
                body.put("phoneKey", phoneKey(id));
            } catch (SecurityException unavailable) {
                // Pair without claiming a previous phone.
            }
        }
        return body;
    }

    private static boolean pairingInForeground(PairingQueue.Reply reply) {
        SecureCredentialPlugin plugin = current;
        return plugin != null && plugin.foreground && plugin.pairingQueue.owns(reply);
    }

    private void enroll(PluginCall call, String payload) {
        Context context = getContext().getApplicationContext();
        pairingQueue.execute(call, reply -> {
            DeviceConfig pending = null;
            try {
                EnrollmentPayload.Value qr = EnrollmentPayload.parse(payload, System.currentTimeMillis());
                pending = new DeviceConfig(
                    qr.origin(),
                    UUID.randomUUID().toString(),
                    qr.displayName(),
                    credential()
                );
                // Repair a leave interrupted after credential removal but before phone-line cleanup.
                PhoneLineCallController.getInstance(context).forgetPairing();
                store(context, pending);
                JSONObject body = phoneCapabilities(context);
                body.put("ticket", qr.ticket());
                body.put("deviceId", pending.deviceId());
                body.put("displayName", pending.displayName());
                body.put("credential", pending.credential());

                requestEnrollment(Clients.REQUEST, pending, body);
                resolveEnrollment(context, reply, pending);
            } catch (Exception error) {
                if (pending != null) {
                    try {
                        // The POST may have succeeded even if its reply never arrived.
                        confirmEnrollment(Clients.REQUEST, pending);
                        resolveEnrollment(context, reply, pending);
                        return;
                    } catch (Exception ignored) {
                        try { forgetEnrollment(context, pending); } catch (Exception ignoredAgain) { }
                    }
                }
                // JSON, URI and timestamp exceptions may include the entire code.
                reply.reject(pairingError(error, pending != null), safeCode(error));
            }
        });
    }

    static void requestEnrollment(OkHttpClient client, DeviceConfig pending, JSONObject body) throws IOException {
        Request request = new Request.Builder()
            .url(endpoint(pending, "/v1/android/enroll"))
            .post(RequestBody.create(body.toString(), Clients.JSON))
            .build();
        try (Response response = pairingClient(client).newCall(request).execute()) {
            if (!response.isSuccessful()) throw new IOException("HTTP_" + response.code());
        }
    }

    static void confirmEnrollment(OkHttpClient client, DeviceConfig pending) throws Exception {
        JSONObject result = executeRequest(pairingClient(client), pending, "/v1/android/devices/self", "GET", null, null);
        if (!pending.deviceId().equals(result.opt("deviceId")) || !"active".equals(result.opt("status")))
            throw new IOException("Pairing not confirmed");
    }

    static String pairingError(Exception error, boolean parsed) {
        if (error instanceof EnrollmentPayload.Expired) return "This code has expired. Get a new one.";
        if (!parsed) return "Invalid pairing code. Copy the whole code and try again.";
        if (error instanceof InterruptedIOException)
            return "Couldn't confirm the connection. Check the computer, then get a new code in case this one was used.";
        if ("HTTP_400".equals(safeCode(error))) return "This code is no longer valid. Get a new one.";
        return "Couldn’t connect. Check the computer and try again.";
    }

    private static void resolveEnrollment(Context context, PairingQueue.Reply reply, DeviceConfig config) {
        HandoffWorker.sync(context);
        CalendarChanges.sync(context);
        MessageStoreChanges.sync(context);
        PhoneReading.syncLocation(context);
        JSObject result = new JSObject();
        result.put("enrolled", true);
        result.put("deviceId", config.deviceId());
        result.put("displayName", config.displayName());
        result.put("origin", config.origin());
        reply.resolve(result);
    }

    @PluginMethod
    public void firstScreenReady(PluginCall call) {
        MainActivity activity = (MainActivity) getActivity();
        activity.runOnUiThread(activity::firstScreenReady);
        call.resolve();
    }

    @PluginMethod
    public void installUpdate(PluginCall call) {
        if (!BuildConfig.DEBUG && getActivity() instanceof MainActivity activity)
            activity.runOnUiThread(() -> ReleaseUpdates.installNow(activity));
        call.resolve();
    }

    private static String currentAppVersion() {
        String tag = BuildConfig.OVERSEER_RELEASE_TAG;
        if (tag != null && !tag.isBlank() && !"development".equalsIgnoreCase(tag.trim())) {
            return tag.trim();
        }
        String versionName = BuildConfig.VERSION_NAME;
        return (versionName != null && !versionName.isBlank()) ? versionName.trim() : "dev";
    }

    @PluginMethod
    public void status(PluginCall call) {
        Context context = getContext().getApplicationContext();
        pairingQueue.status(call, () -> readStatus(context));
    }

    private static JSObject readStatus(Context context) {
        JSObject result = new JSObject();
        result.put("appVersion", currentAppVersion());
        try {
            String pairing = pairing(context);
            DeviceConfig config = config(context, pairing);
            result.put("enrolled", true);
            result.put("deviceId", config.deviceId());
            result.put("displayName", config.displayName());
            result.put("origin", config.origin());
            SecureCredentialPlugin plugin = current;
            if (plugin != null) plugin.reportCapabilities(pairing, config);
        } catch (Exception error) {
            result.put("enrolled", false);
        }
        return result;
    }

    private void reportCapabilities(String pairing, DeviceConfig config) {
        telemetryIo.execute(() -> {
            try {
                JSONObject capabilities = phoneCapabilities(getContext());
                if (samePairing(pairing, pairing(getContext())))
                    execute(config, "/v1/android/devices/self", "PUT", capabilities);
            } catch (Exception ignored) {
                // Older daemons and offline startup still support the existing enrollment.
            }
        });
    }

    @PluginMethod public void musicPlaybackAccess(PluginCall call) {
        controlTimer.post(() -> {
            if (Boolean.TRUE.equals(call.getBoolean("settings"))) {
                Activity activity = getActivity();
                if (activity == null || activity.isFinishing() || activity.isDestroyed()
                        || !MusicPlaybackAccess.openSettings(activity)) {
                    call.reject("Android notification access settings could not be opened.");
                    return;
                }
            }
            call.resolve(new JSObject().put("enabled", MusicPlaybackAccess.enabled(getContext())));
        });
    }

    @PluginMethod public void defaultAssistantAccess(PluginCall call) {
        controlTimer.post(() -> {
            if (Boolean.TRUE.equals(call.getBoolean("settings"))) {
                Activity activity = getActivity();
                if (activity == null || activity.isFinishing() || activity.isDestroyed()
                        || !DefaultAssistantAccess.openSettings(activity)) {
                    call.reject("Android digital assistant settings could not be opened.");
                    return;
                }
            }
            call.resolve(DefaultAssistantAccess.status(getContext()));
        });
    }

    @PluginMethod public void consumeAssistantLaunch(PluginCall call) {
        Long expectedId = call.getLong("expectedId");
        controlTimer.post(() -> {
            AssistantLaunchState.Outcome outcome = getActivity() instanceof MainActivity activity
                && !activity.isFinishing()
                && !activity.isDestroyed()
                ? activity.consumeAssistantLaunch(expectedId)
                : AssistantLaunchState.Outcome.NONE;
            if (!outcome.autoStart()) {
                synchronized (this) {
                    scheduleResume(true);
                }
            }
            if (outcome.invoked()) {
                synchronized (this) {
                    withdrawScreen();
                }
            }
            call.resolve(new JSObject().put("invoked", outcome.invoked()).put("launch", outcome.autoStart()));
        });
    }

    @PluginMethod public void callLocation(PluginCall call) {
        controlTimer.post(() -> {
            if (!(getActivity() instanceof MainActivity activity) || activity.isDestroyed()) {
                call.reject("Open Overseer to manage location.");
                return;
            }
            if (Boolean.TRUE.equals(call.getBoolean("settings"))) {
                openAppPage(activity);
            }
            Boolean enabled = call.getBoolean("enabled");
            if (enabled != null) activity.phoneActions.enableCallLocation(enabled);
            if (Boolean.TRUE.equals(call.getBoolean("offer"))) activity.phoneActions.offerCallLocation(call::resolve);
            else call.resolve(activity.phoneActions.locationPreferences());
        });
    }

    @PluginMethod
    public void callMotion(PluginCall call) {
        controlTimer.post(() -> {
            if (!(getActivity() instanceof MainActivity activity) || activity.isDestroyed()) {
                call.reject("Open Overseer to manage motion.");
                return;
            }
            if (Boolean.TRUE.equals(call.getBoolean("settings"))) {
                openAppPage(activity);
            }
            Boolean enabled = call.getBoolean("enabled");
            if (enabled != null) activity.phoneActions.enableCallMotion(enabled);
            if (Boolean.TRUE.equals(call.getBoolean("offer"))) activity.phoneActions.offerCallMotion(call::resolve);
            else call.resolve(activity.phoneActions.motionPreferences());
        });
    }

    @PluginMethod public void callCalendar(PluginCall call) {
        controlTimer.post(() -> {
            if (!(getActivity() instanceof MainActivity activity) || activity.isDestroyed()) {
                call.reject("Open Overseer to manage calendar access.");
                return;
            }
            if (call.getBoolean("settings", false)) {
                openAppPage(activity);
            } else if (call.getBoolean("enabled", false)
                    ? !(CallCalendar.permitted(activity) && PhoneAppointments.permitted(activity))
                    : call.getBoolean("enabled") == null && lacksOnlyAdding(activity)) {
                requestPermissionForAlias("calendar", call, "calendarAllowed");
                return;
            }
            calendarDecision(call);
        });
    }

    /**
     * Sharing from before appointments could be added has only the permission to read. Android then
     * gives the other one of the pair without a dialog. Asked once, as the answer resumes the app.
     */
    private boolean lacksOnlyAdding(Activity activity) {
        if (askedToAdd || !CallCalendar.enabled(activity) || PhoneAppointments.permitted(activity)) return false;
        return askedToAdd = true;
    }

    @PermissionCallback private void calendarAllowed(PluginCall call) {
        // An appointment can have waited for this.
        if (call.getBoolean("enabled") == null) CalendarChanges.sync(getContext());
        calendarDecision(call);
    }

    private void calendarDecision(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        if (enabled != null) {
            CallCalendar.enable(getContext(), enabled);
            CalendarChanges.sync(getContext());
        }
        call.resolve(new JSObject().put("enabled", CallCalendar.enabled(getContext()))
            .put("permission", !CallCalendar.permitted(getContext()) ? "off"
                : PhoneAppointments.permitted(getContext()) ? "allowed" : "reading only"));
    }

    /** Android's page about this app, with its permissions. */
    private static void openAppPage(Activity activity) {
        activity.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.fromParts("package", activity.getPackageName(), null)));
    }

    /** Texts and contacts are asked for together, so that the owner decides once. */
    @PluginMethod public void phoneMessages(PluginCall call) {
        controlTimer.post(() -> {
            if (!(getActivity() instanceof MainActivity activity) || activity.isDestroyed()) {
                call.reject("Open Overseer to manage texts and contacts.");
                return;
            }
            Boolean texts = call.getBoolean("texts");
            Boolean contacts = call.getBoolean("contacts");
            if (texts != null) PhoneTexts.enable(activity, texts);
            if (contacts != null) PhoneContacts.enable(activity, contacts);
            boolean settings = call.getBoolean("settings", false);
            boolean offer = call.getBoolean("offer", false) && !activity.phoneActions.permissionDialog;
            if (Boolean.TRUE.equals(texts) || Boolean.TRUE.equals(contacts)
                    || (settings || offer && PhoneTexts.shouldAskAgain(activity)) && (lacksTexts() || lacksContacts())) {
                requestMessages(call);
                return;
            }
            if (settings) {
                openAppPage(activity);
            } else if (offer && PhoneTexts.offer(activity)) {
                offerMessages(activity, call);
                return;
            }
            resolveMessages(call);
        });
    }

    private void offerMessages(MainActivity activity, PluginCall call) {
        new AlertDialog.Builder(activity)
            .setTitle("Text messages and contacts")
            .setMessage("Let your assistant read the text messages and contacts on this phone, such as a code, "
                + "a message from a friend or a birthday? Your paired computer keeps a copy of your contacts and "
                + "of each new text. Your assistant can also look up earlier texts on this phone. Overseer never "
                + "sends, changes or deletes any.")
            .setPositiveButton("Continue", (dialog, which) -> {
                PhoneTexts.enable(activity, true);
                PhoneContacts.enable(activity, true);
                requestMessages(call);
            })
            .setNegativeButton("No thanks", (dialog, which) -> resolveMessages(call))
            .setOnCancelListener(dialog -> resolveMessages(call))
            .show();
    }

    private boolean lacksTexts() { return PhoneTexts.wanted(getContext()) && !PhoneTexts.permitted(getContext()); }

    private boolean lacksContacts() {
        return PhoneContacts.wanted(getContext()) && !PhoneContacts.permitted(getContext());
    }

    private void requestMessages(PluginCall call) {
        PhoneTexts.askAgain(getContext(), false);
        var aliases = new ArrayList<String>();
        if (lacksTexts()) aliases.add("texts");
        if (lacksContacts()) aliases.add("contacts");
        // Once the phone line has the phone permission, Android adds this one without a question.
        if (PhoneTexts.wanted(getContext()) && getPermissionState("phoneNumber") != PermissionState.GRANTED
                && getContext().checkSelfPermission(Manifest.permission.READ_PHONE_STATE)
                    == PackageManager.PERMISSION_GRANTED)
            aliases.add("phoneNumber");
        if (aliases.isEmpty()) messagesDecision(call);
        else requestPermissionForAliases(aliases.toArray(new String[0]), call, "messagesDecision");
    }

    @PermissionCallback private void messagesDecision(PluginCall call) {
        MessageStoreChanges.sync(getContext());
        Activity activity = getActivity();
        // Android refuses without a question after two refusals, and texts also where the owner has to
        // allow them on its own page first.
        boolean texts = lacksTexts() && isRefused(activity, Manifest.permission.READ_SMS);
        boolean contacts = lacksContacts() && isRefused(activity, Manifest.permission.READ_CONTACTS);
        if (!texts && !contacts) {
            resolveMessages(call);
            return;
        }
        String what = texts && contacts ? "texts and contacts" : texts ? "texts" : "contacts";
        new AlertDialog.Builder(activity)
            .setTitle("Android has not allowed " + what + " yet")
            .setMessage(texts
                ? "Android blocks this for apps that did not come from a store. To allow it:\n\n"
                    + "1. Tap “Open the page”.\n"
                    + "2. Tap ⋮ at the top right, then “Allow restricted settings”. Android may ask for your "
                    + "PIN or fingerprint.\n"
                    + "3. Come back here and tap Allow when Android asks.\n\n"
                    + "No ⋮ there? Then open Permissions on that page and allow "
                    + (contacts ? "SMS and Contacts." : "SMS.")
                : "On the page that opens, tap Permissions › Contacts and choose Allow.")
            .setPositiveButton("Open the page", (dialog, which) -> {
                messagesAfterSettings = call;
                PhoneTexts.askAgain(activity, true);
                openAppPage(activity);
            })
            .setNegativeButton("Not now", (dialog, which) -> resolveMessages(call))
            .setOnCancelListener(dialog -> resolveMessages(call))
            .show();
    }

    private static boolean isRefused(Activity activity, String permission) {
        return activity != null && !activity.isFinishing()
            && !activity.shouldShowRequestPermissionRationale(permission);
    }

    @Override protected void handleOnResume() {
        super.handleOnResume();
        ChatUploadWorker.wake(false);
        PluginCall call = messagesAfterSettings;
        messagesAfterSettings = null;
        if (call != null) requestMessages(call);
    }

    private void resolveMessages(PluginCall call) {
        Context app = getContext();
        call.resolve(new JSObject()
            .put("texts", PhoneTexts.available(app) ? PhoneTexts.state(PhoneTexts.wanted(app), PhoneTexts.permitted(app)) : null)
            .put("contacts", PhoneTexts.state(PhoneContacts.wanted(app), PhoneContacts.permitted(app)))
            .put("codesHeldBack", PhoneTexts.codesHeldBack(app)));
    }

    /** Photos and videos have a permission. For all downloads Android has a page of its own. */
    @PluginMethod public void phoneFiles(PluginCall call) {
        controlTimer.post(() -> {
            if (!(getActivity() instanceof MainActivity activity) || activity.isDestroyed()) {
                call.reject("Open Overseer to manage photos and files.");
                return;
            }
            Boolean photos = call.getBoolean("photos");
            Boolean files = call.getBoolean("files");
            if (photos != null || files != null) PhoneMedia.enable(activity, photos, files);
            if (Boolean.TRUE.equals(photos) || Boolean.TRUE.equals(files)) {
                requestPhotos(call);
            } else if (call.getBoolean("settings", false)) {
                boolean lacks = lacksPhotos() || lacksFiles();
                if (!lacks) openAppPage(activity);
                call.getData().put("photos", lacks).put("files", lacks);
                requestPhotos(call);
            } else if (call.getBoolean("offer", false) && !activity.phoneActions.permissionDialog
                    && (lacksPhotos() || lacksFiles()) && PhoneMedia.offer(activity)) {
                offerFiles(activity, call);
            } else resolveFiles(call);
        });
    }

    private void offerFiles(MainActivity activity, PluginCall call) {
        new AlertDialog.Builder(activity)
            .setTitle("Photos and files")
            .setMessage("Let your assistant find and open the photos, videos, downloads and other files on this "
                + "phone when you ask? Android asks about photos first, then opens its page for all files. "
                + "Your assistant can also save files here. It never changes or deletes one that is there.")
            .setPositiveButton("Continue", (dialog, which) -> {
                PhoneMedia.enable(activity, true, true);
                call.getData().put("photos", true).put("files", true);
                requestPhotos(call);
            })
            .setNegativeButton("No thanks", (dialog, which) -> resolveFiles(call))
            .setOnCancelListener(dialog -> resolveFiles(call))
            .show();
    }

    private boolean lacksPhotos() {
        return PhoneMedia.wantsPhotos(getContext()) && !"on".equals(PhoneMedia.photos(getContext()));
    }

    private boolean lacksFiles() { return "notAllowed".equals(PhoneMedia.files(getContext())); }

    private void requestPhotos(PluginCall call) {
        boolean lacksPlaces = PhoneMedia.wantsPhotos(getContext())
            && getContext().checkSelfPermission(Manifest.permission.ACCESS_MEDIA_LOCATION)
                != PackageManager.PERMISSION_GRANTED;
        if (Boolean.TRUE.equals(call.getBoolean("photos")) && (lacksPhotos() || lacksPlaces))
            requestPermissionForAlias("photos", call, "photosDecision");
        else requestFiles(call);
    }

    @PermissionCallback private void photosDecision(PluginCall call) {
        Activity activity = getActivity();
        // Android refuses without a question after two refusals.
        if (!"notAllowed".equals(PhoneMedia.photos(getContext()))
                || !isRefused(activity, Manifest.permission.READ_MEDIA_IMAGES)) {
            requestFiles(call);
            return;
        }
        new AlertDialog.Builder(activity)
            .setTitle("Android has not allowed photos yet")
            .setMessage("On the page that opens, tap Permissions › Photos and videos and choose Always allow all.")
            .setPositiveButton("Open the page", (dialog, which) -> {
                openAppPage(activity);
                resolveFiles(call);
            })
            .setNegativeButton("Not now", (dialog, which) -> requestFiles(call))
            .setOnCancelListener(dialog -> resolveFiles(call))
            .show();
    }

    private void requestFiles(PluginCall call) {
        if (!Boolean.TRUE.equals(call.getBoolean("files")) || !lacksFiles()) {
            resolveFiles(call);
            return;
        }
        startActivityForResult(call, new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
            Uri.fromParts("package", getContext().getPackageName(), null)), "filesDecision");
    }

    @ActivityCallback private void filesDecision(PluginCall call, ActivityResult result) {
        if (call != null) resolveFiles(call);
    }

    private void resolveFiles(PluginCall call) {
        Context app = getContext();
        HandoffWorker.enqueue(app, PhoneMedia.SYNC, false);
        call.resolve(new JSObject().put("photos", PhoneMedia.photos(app)).put("files", PhoneMedia.files(app)));
    }

    /** With `settings` it also leads to the next step that is left. */
    @PluginMethod public void phoneCommands(PluginCall call) {
        controlTimer.post(() -> PhoneCommands.state(getContext(), state -> {
            if (call.getBoolean("settings", false) && getActivity() instanceof MainActivity activity) {
                switch (state.optString("state")) {
                    case "noTermux", "otherTermux" -> activity.startActivity(
                        new Intent(Intent.ACTION_VIEW, Uri.parse(PhoneCommands.GET_TERMUX)));
                    case "noPermission" -> {
                        requestPermissionForAlias("termux", call, "commandsDecision");
                        return;
                    }
                    case "ready" -> openAppPage(activity);
                    case "externalApps" -> {
                        activity.getSystemService(ClipboardManager.class)
                            .setPrimaryClip(ClipData.newPlainText("Termux", PhoneCommands.ALLOW_EXTERNAL_APPS));
                        openTermux(activity);
                    }
                    default -> openTermux(activity);
                }
            }
            call.resolve(state);
        }));
    }

    private static void openTermux(Activity activity) {
        Intent termux = activity.getPackageManager().getLaunchIntentForPackage(PhoneCommands.TERMUX);
        if (termux == null) return;
        PhoneCommands.askAgain(activity);
        activity.startActivity(termux);
    }

    @PermissionCallback private void commandsDecision(PluginCall call) {
        Activity activity = getActivity();
        // Android refuses without a question after two refusals.
        if ("noPermission".equals(PhoneCommands.setup(getContext())) && isRefused(activity, PhoneCommands.PERMISSION))
            new AlertDialog.Builder(activity)
                .setTitle("Android has not allowed commands yet")
                .setMessage("On the page that opens, tap Permissions › Additional permissions › "
                    + "Run commands in Termux environment and choose Allow.")
                .setPositiveButton("Open the page", (dialog, which) -> openAppPage(activity))
                .setNegativeButton("Not now", null)
                .show();
        PhoneCommands.state(getContext(), call::resolve);
    }

    private void watchCallCalendar(WebSocket socket, long generation, ControlResume target) {
        if (!target.takeCalendarRequest()) return;
        int epoch = target.epoch;
        String callId = target.voiceCallId;
        stopCallCalendar();
        callCalendar = CallCalendar.watch(getContext().getApplicationContext(), target.sessionId, epoch,
                target.calendarAnswers, (frame, shared) -> {
            synchronized (this) {
                return currentPhoneAction(socket, generation, target, epoch) && callId.equals(target.voiceCallId)
                    && socket.send(frame);
            }
        });
    }

    private void stopCallCalendar() {
        if (callCalendar != null) callCalendar.stop();
        callCalendar = null;
    }

    private boolean hasActiveOpenAiCall(ControlResume target) {
        if (target == null || !target.ready || !"openai".equals(target.provider)
                || target.sessionId == null || target.epoch <= 0) return false;
        if (target.voiceCallId != null) return true;
        WearCallBinding wrist = WearPhoneService.binding(getContext());
        return wrist != null && target.sessionId.equals(wrist.session());
    }

    private void sendCallMotion(WebSocket socket, ControlResume target, JSONObject motion) {
        if (socket == null || !hasActiveOpenAiCall(target)) return;
        socket.send(new JSObject().put("type", "call.motion")
            .put("sessionId", target.sessionId)
            .put("connectionEpoch", target.epoch)
            .put("motion", motion != null ? motion : JSONObject.NULL).toString());
    }

    static void locationChanged(boolean enabled) {
        SecureCredentialPlugin plugin = current;
        if (plugin == null) return;
        synchronized (plugin) {
            ControlResume target = plugin.resume;
            if (plugin.controlSocket != null && target != null && target.ready)
                plugin.sendOnControl(plugin.controlSocket, CallLocality.sharingFrame(target.sessionId, target.epoch, enabled).toString());
        }
    }

    static void motionChanged(JSONObject motion) {
        SecureCredentialPlugin plugin = current;
        if (plugin == null) return;
        synchronized (plugin) {
            plugin.sendCallMotion(plugin.controlSocket, plugin.resume, motion);
        }
    }

    static void phoneInboxActionPending() {
        SecureCredentialPlugin plugin = current;
        if (plugin == null) return;
        plugin.notifyListeners("phoneInboxAction", new JSObject());
    }

    @PluginMethod
    public void beginPhoneInboxRead(PluginCall call) {
        call.resolve(new JSObject().put("read", PhoneInboxNotifications.beginRead()));
    }

    @PluginMethod
    public void syncPhoneInboxNotifications(PluginCall call) {
        JSObject snapshot = call.getObject("snapshot");
        Integer read = call.getInt("read");
        if (snapshot == null || read == null) {
            call.reject("Invalid phone inbox snapshot", "INVALID_ARGUMENT");
            return;
        }
        final JSONObject value;
        try {
            value = new JSONObject(snapshot.toString());
        } catch (JSONException error) {
            call.reject("Invalid phone inbox snapshot", "INVALID_ARGUMENT", error);
            return;
        }
        controlTimer.post(() -> {
            boolean synced = PhoneInboxNotifications.sync(getContext(), value, read);
            call.resolve(new JSObject().put("synced", synced));
        });
    }

    @PluginMethod
    public void clearPhoneInboxNotifications(PluginCall call) {
        controlTimer.post(() -> {
            if (getActivity() instanceof MainActivity activity) activity.clearPendingPhoneInboxAction();
            PhoneInboxNotifications.clear(getContext());
            call.resolve();
        });
    }

    @PluginMethod
    public void consumePhoneInboxAction(PluginCall call) {
        controlTimer.post(() -> {
            JSObject target = getActivity() instanceof MainActivity activity
                ? activity.consumePhoneInboxAction()
                : null;
            JSObject result = new JSObject();
            if (target != null) result.put("target", target);
            else result.put("target", JSONObject.NULL);
            call.resolve(result);
        });
    }

    @PluginMethod
    public void revoke(PluginCall call) {
        Context context = getContext().getApplicationContext();
        boolean local = Boolean.TRUE.equals(call.getBoolean("local"));
        pairingQueue.execute(call, reply -> {
            try {
                if (local) {
                    DeviceConfig device = null;
                    try {
                        device = config(context);
                    } catch (Exception unreadable) {
                        // What is left of it still has to go.
                    }
                    forgetEnrollment(context, device);
                } else revokeEnrollment(context, config(context), reply);
                JSObject result = new JSObject();
                result.put("revoked", true);
                reply.resolve(result);
            } catch (Exception error) {
                reply.reject("Couldn’t remove this phone.", safeCode(error));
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
        String path = "/v1/sessions?view=library&limit=" + limit;
        if (cursor != null) path += "&cursor=" + encodePathComponent(cursor);
        readCatalog(call, path);
    }

    @PluginMethod
    public void getSessionCatalogStatus(PluginCall call) {
        readCatalog(call, "/v1/sessions/status");
    }

    @PluginMethod
    public void getSessionCatalogItem(PluginCall call) {
        String sessionId = call.getString("sessionId");
        if (sessionId == null || sessionId.isBlank()) {
            call.reject("Session ID is required", "INVALID_ARGUMENT");
            return;
        }
        readCatalog(call, "/v1/sessions/" + encodePathComponent(sessionId) + "?view=library");
    }

    /** The path of one page of the shared conversation, or null for an invalid request. */
    static String conversationPagePath(PluginCall call) {
        Integer limit = call.getInt("limit");
        if (limit == null || limit < 1 || limit > 100) return null;
        String path = "/v1/conversation?limit=" + limit;
        if (!call.getData().has("before")) return path;
        String before = call.getString("before");
        return before == null || before.isEmpty() ? null : path + "&before=" + encodePathComponent(before);
    }

    /** The path of what came after a position in the shared conversation, or null for an invalid request. */
    static String conversationUpdatesPath(PluginCall call) {
        String after = call.getString("after");
        return after == null || after.isEmpty() ? null : "/v1/conversation/updates?after=" + encodePathComponent(after);
    }

    private void readConversation(PluginCall call, String path) {
        if (path == null) call.reject("Invalid conversation request", "INVALID_ARGUMENT");
        else readCatalog(call, path);
    }

    static JSONObject readHealth(OkHttpClient client, DeviceConfig device) throws Exception {
        return executeRequest(client, device, "/health", "GET", null, null);
    }

    @PluginMethod
    public void getHealth(PluginCall call) {
        runHttp(call, previewIo, device -> readHealth(Clients.HEALTH, device));
    }

    @PluginMethod
    public void requestScene(PluginCall call) {
        // An interaction can wait for an approval card. Keep signaling and other scenes free.
        runHttp(call, Clients.SCENE.dispatcher().executorService(), device -> {
            requireForegroundSession(call.getString("sessionId"), call.getInt("connectionEpoch"));
            return executeRequest(Clients.SCENE, device, "/v1/plugins/apparition/scene", "POST",
                call.getData(), MAX_SCENE_RESPONSE_BYTES);
        });
    }

    @PluginMethod
    public void getConversationPage(PluginCall call) {
        readConversation(call, conversationPagePath(call));
    }

    @PluginMethod
    public void getConversationUpdates(PluginCall call) {
        readConversation(call, conversationUpdatesPath(call));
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
        String encoded = encodePathComponent(deletionOperationId);
        runHttp(call, "/v1/history/deletion-operations/" + encoded + "/retry", "POST", new JSONObject());
    }
    private static final java.util.regex.Pattern REMINDER_ITEM_ID = java.util.regex.Pattern.compile(
        "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
    );

    /** The acknowledgement path for a fired reminder item, or null for anything but a UUID. */
    static String reminderAckPath(String itemId) {
        if (itemId == null) return null;
        String normalized = itemId.toLowerCase(java.util.Locale.ROOT);
        if (!REMINDER_ITEM_ID.matcher(normalized).matches()) return null;
        return "/v1/reminder-items/" + normalized + "/ack";
    }

    /** The resume path for a paused reminder, or null for anything but a UUID. */
    static String reminderResumePath(String reminderId) {
        if (reminderId == null) return null;
        String normalized = reminderId.toLowerCase(java.util.Locale.ROOT);
        if (!REMINDER_ITEM_ID.matcher(normalized).matches()) return null;
        return "/v1/reminders/" + normalized;
    }

    /**
     * The only edit this bridge sends: re-enable exactly the revision the owner saw. Null unless the
     * revision is a whole number from 1 to JavaScript's largest safe integer.
     */
    static JSONObject reminderResumeBody(Object revision) throws JSONException {
        if (!(revision instanceof Integer || revision instanceof Long)) return null;
        long value = ((Number) revision).longValue();
        if (value < 1 || value > 9_007_199_254_740_991L) return null;
        return new JSONObject().put("revision", value).put("enabled", true);
    }

    /** Whether a resume call carries exactly its two options. */
    static boolean onlyResumeOptions(JSONObject options) {
        java.util.Iterator<String> keys = options.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            if (!key.equals("reminderId") && !key.equals("revision")) return false;
        }
        return true;
    }

    /**
     * The failure code for a refused resume. The daemon's 400 for a one-off whose time has passed is
     * the only reason passed through; every other refusal stays a bare status.
     */
    static String resumeFailureCode(int status, String responseBody) throws JSONException {
        if (status == 400 && responseBody != null) {
            JSONObject error = new JSONObject(responseBody.isEmpty() ? "{}" : responseBody).optJSONObject("error");
            String message = error == null ? "" : error.optString("message");
            if (message.startsWith("dueAt has passed")) return "REMINDER_EXPIRED";
        }
        return "HTTP_" + status;
    }

    @PluginMethod
    public void resumeReminder(PluginCall call) {
        JSObject options = call.getData();
        String path = reminderResumePath(call.getString("reminderId"));
        JSONObject body;
        try {
            body = onlyResumeOptions(options) ? reminderResumeBody(options.opt("revision")) : null;
        } catch (JSONException error) {
            body = null;
        }
        if (path == null || body == null) {
            call.reject("A paused reminder ID and revision are required", "INVALID_ARGUMENT");
            return;
        }
        JSONObject request = body;
        // Sent once: an unknown outcome is reported, never retried.
        runHttp(call, reminderIo, device -> {
            if (!foreground) throw new IllegalStateException("Android voice is foreground-only");
            Request patch = new Request.Builder()
                .url(endpoint(device, path))
                .header("Authorization", "Bearer " + device.credential())
                .header("X-Client-Id", "android:" + device.deviceId())
                .patch(RequestBody.create(request.toString(), Clients.JSON))
                .build();
            try (Response response = Clients.REQUEST.newCall(patch).execute()) {
                ResponseBody responseBody = response.body();
                if (response.isSuccessful()) return new JSONObject();
                String detail;
                try {
                    detail = responseBody == null
                        ? null
                        : readBoundedResponse(responseBody.byteStream(), responseBody.contentLength(), 4_096);
                } catch (IOException unreadable) {
                    detail = null;
                }
                String code;
                try {
                    code = resumeFailureCode(response.code(), detail);
                } catch (JSONException malformed) {
                    code = "HTTP_" + response.code();
                }
                throw new IOException(code);
            }
        });
    }

    @PluginMethod
    public void getReminders(PluginCall call) {
        String watch = call.getString("watch");
        String path = watch == null ? "/v1/reminders" : "/v1/reminders?watch=" + encodePathComponent(watch);
        runHttp(call, reminderIo, device -> execute(device, path, "GET", null));
    }

    @PluginMethod
    public void ackReminderItem(PluginCall call) {
        String itemId = call.getString("itemId");
        String path = reminderAckPath(itemId);
        if (path == null) {
            call.reject("Reminder item ID is required", "INVALID_ARGUMENT");
            return;
        }
        runHttp(call, reminderIo, device -> {
            JSONObject done = execute(device, path, "POST", new JSONObject());
            PhoneInboxNotifications.settle(getContext(), PhoneInboxNotifications.REMINDER_KEY + itemId);
            return done;
        });
    }


    @PluginMethod
    public void takeBack(PluginCall call) {
        MainActivity activity = (MainActivity) getActivity();
        activity.runOnUiThread(() -> {
            activity.viewBack.setEnabled(Boolean.TRUE.equals(call.getBoolean("open")));
            call.resolve();
        });
    }

    static String objectivePath(String action, String id) {
        if ("list".equals(action)) return "/v1/objectives";
        if (id == null || !id.matches("[A-Za-z0-9_-]+")) return null;
        String path = "/v1/objectives/" + id;
        if ("read".equals(action) || "update".equals(action)) return path;
        if ("pause".equals(action) || "end".equals(action)) return path + "/" + action;
        return null;
    }

    static String objectiveListPath(JSONObject request) {
        String watch = request.optString("watch", "");
        long read = request.optLong("read", 0);
        return "/v1/objectives" + (watch.isEmpty() || read <= 0 ? "" :
            "?watch=" + encodePathComponent(watch) + "&read=" + read);
    }

    @PluginMethod
    public void objectives(PluginCall call) {
        String action = call.getString("action");
        String path = objectivePath(action, call.getString("id"));
        JSObject body = call.getObject("body");
        boolean read = "list".equals(action) || "read".equals(action);
        if (path == null || (!read && body == null)) {
            call.reject("Invalid objective request", "INVALID_ARGUMENT");
            return;
        }
        if ("list".equals(action)) path = objectiveListPath(call.getData());
        if (read) runHttp(call, path, "GET", null);
        else runRevisionHttp(call, path, "update".equals(action) ? "PATCH" : "POST", body);
    }

    private static String sessionPlanPath(String sessionId) {
        if (sessionId == null || sessionId.isBlank()) return null;
        return "/v1/sessions/" + encodePathComponent(sessionId) + "/plan";
    }

    private void runRevisionHttp(PluginCall call, String path, String method, JSONObject body) {
        runHttp(call, pluginIo, device -> {
            Request request = new Request.Builder()
                .url(endpoint(device, path))
                .header("Authorization", "Bearer " + device.credential())
                .header("X-Client-Id", "android:" + device.deviceId())
                .method(method, RequestBody.create(body.toString(), Clients.JSON))
                .build();
            try (Response response = Clients.REQUEST.newCall(request).execute()) {
                ResponseBody responseBody = response.body();
                String text = responseBody == null ? "" : responseBody.string();
                if (text.length() > 1024 * 1024) throw new IOException("Response too large");
                if (response.isSuccessful()) return text.isEmpty() ? new JSONObject() : new JSONObject(text);
                if (response.code() == 409) {
                    try {
                        return new JSONObject(text);
                    } catch (JSONException malformed) {
                        throw new HttpStatusException(409);
                    }
                }
                throw new HttpStatusException(response.code());
            }
        });
    }

    @PluginMethod
    public void getSessionPlan(PluginCall call) {
        String path = sessionPlanPath(call.getString("sessionId"));
        if (path == null) {
            call.reject("Session ID is required", "INVALID_ARGUMENT");
            return;
        }
        runHttp(call, path, "GET", null);
    }

    @PluginMethod
    public void replaceSessionPlan(PluginCall call) {
        String path = sessionPlanPath(call.getString("sessionId"));
        if (path == null) {
            call.reject("Session ID is required", "INVALID_ARGUMENT");
            return;
        }
        try {
            JSONObject body = new JSONObject(call.getData().toString());
            body.remove("sessionId");
            runRevisionHttp(call, path, "PUT", body);
        } catch (JSONException error) {
            call.reject("Invalid session plan request", "INVALID_ARGUMENT", error);
        }
    }

    @PluginMethod
    public void patchSessionPlanItem(PluginCall call) {
        String sessionId = call.getString("sessionId");
        String itemId = call.getString("itemId");
        if (sessionId == null || sessionId.isBlank() || itemId == null || itemId.isBlank()) {
            call.reject("Session and item IDs are required", "INVALID_ARGUMENT");
            return;
        }
        try {
            JSONObject body = new JSONObject(call.getData().toString());
            body.remove("sessionId");
            body.remove("itemId");
            runRevisionHttp(
                call,
                "/v1/sessions/" + encodePathComponent(sessionId) + "/plan/items/" + encodePathComponent(itemId),
                "PATCH",
                body
            );
        } catch (JSONException error) {
            call.reject("Invalid session plan item request", "INVALID_ARGUMENT", error);
        }
    }

    @PluginMethod public void getProblemReportDefaultModel(PluginCall call) {
        runHttp(call, "/v1/problem-reports/default-model", "GET", null);
    }

    @PluginMethod public void sendProblemReport(PluginCall call) {
        JSObject report = call.getData();
        report.put("platform", "android");
        report.put("appVersion", BuildConfig.OVERSEER_RELEASE_TAG);
        // Worktree preparation can take time. Keep the voice signaling queue available.
        runHttp(call, Clients.REPORT.dispatcher().executorService(), device -> {
            if (!foreground) throw new IllegalStateException("Open Overseer to report a problem");
            return executeRequest(Clients.REPORT, device, "/v1/problem-reports", "POST", report, null);
        });
    }

    @PluginMethod
    public void getSettingsCapabilities(PluginCall call) {
        String search = call.getString("search");
        boolean includeFavorites = Boolean.TRUE.equals(call.getBoolean("includeFavorites", false));
        boolean includeBrain = Boolean.TRUE.equals(call.getBoolean("includeBrain", false));
        StringBuilder query = new StringBuilder();
        if (search != null && !search.isEmpty()) {
            query.append("?search=").append(encodePathComponent(search));
        }
        if (includeFavorites) {
            query.append(query.length() == 0 ? "?" : "&").append("includeFavorites=1");
        }
        if (includeBrain) {
            query.append(query.length() == 0 ? "?" : "&").append("includeBrain=1&brainChoices=1&chatChoices=1&translatedReading=1");
        }
        runHttp(call, "/v1/settings/capabilities" + query, "GET", null);
    }
    @PluginMethod public void getDefaultSettings(PluginCall call) { runHttp(call, "/v1/settings/defaults?chatChoices=1", "GET", null); }
    @PluginMethod public void getWorkerProfiles(PluginCall call) {
        runHttp(call, "/v1/settings/worker-profiles", "GET", null);
    }

    @PluginMethod public void getPictures(PluginCall call) {
        runHttp(call, "/v1/settings/pictures", "GET", null);
    }

    @PluginMethod public void putWorkerProfiles(PluginCall call) {
        runHttp(call, "/v1/settings/worker-profiles", "PUT", call.getData());
    }

    @PluginMethod public void putPictures(PluginCall call) {
        runHttp(call, "/v1/settings/pictures", "PUT", call.getData());
    }

    @PluginMethod public void memoryCheck(PluginCall call) {
        String path = "/v1/settings/memory-check";
        if (call.getString("requestId") == null) {
            runHttp(call, path, "GET", null);
            return;
        }
        runHttp(call, Clients.REPORT.dispatcher().executorService(), device ->
            executeRequest(Clients.REPORT, device, path, "POST", call.getData(), null));
    }

    @PluginMethod public void getLearnedSkills(PluginCall call) {
        runHttp(call, "/v1/settings/learned-skills", "GET", null);
    }

    @PluginMethod public void changeLearnedSkill(PluginCall call) {
        runHttp(call, "/v1/settings/learned-skills", "PUT", call.getData());
    }

    @PluginMethod public void getOwnWriting(PluginCall call) {
        runHttp(call, "/v1/settings/own-writing", "GET", null);
    }

    @PluginMethod public void putOwnWriting(PluginCall call) {
        runHttp(call, "/v1/settings/own-writing", "PUT", call.getData());
    }

    @PluginMethod public void getStandingInstructions(PluginCall call) {
        runHttp(call, "/v1/settings/standing-instructions?sources=1", "GET", null);
    }

    @PluginMethod public void changeStandingInstruction(PluginCall call) {
        runHttp(call, "/v1/settings/standing-instructions?sources=1", "PUT", call.getData());
    }

    @PluginMethod public void getPhoneLineSettings(PluginCall call) {
        runHttp(call, phoneSettingsIo, device -> execute(device, "/v1/settings/phone-line?pairing=1", "GET", null));
    }

    @PluginMethod public void chooseMainPhone(PluginCall call) {
        runHttp(call, "/v1/settings/phone-line", "POST", call.getData());
    }

    @PluginMethod public void getPhonesForCalls(PluginCall call) {
        runHttp(call, "/v1/phone-line/phones", "GET", null);
    }

    @PluginMethod public void choosePhoneForCalls(PluginCall call) {
        runHttp(call, "/v1/phone-line/phones", "POST", call.getData());
    }

    @PluginMethod
    public void putPhoneLineSettings(PluginCall call) {
        Integer expectedRevision = call.getInt("expectedRevision");
        if (expectedRevision == null || expectedRevision < 1) {
            call.reject("expectedRevision is required", "INVALID_ARGUMENT");
            return;
        }
        try {
            JSONObject body = new JSONObject(call.getData().toString());
            runHttp(call, phoneSettingsIo, device -> execute(device, "/v1/settings/phone-line?pairing=1", "PUT", body));
        } catch (Exception error) {
            call.reject("Phone line settings update failed", "INVALID_ARGUMENT", error);
        }
    }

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
            runHttp(call, "/v1/settings/defaults?chatChoices=1", "PATCH", body);
        } catch (Exception error) {
            call.reject("Settings update failed", "INVALID_ARGUMENT", error);
        }
    }

    @PluginMethod
    public void previewVoice(PluginCall call) {
        String provider = call.getString("provider");
        String personaId = call.getString("personaId");
        String voice = call.getString("voice");
        if (provider == null || personaId == null || voice == null) {
            call.reject("provider, personaId and voice are required", "INVALID_ARGUMENT");
            return;
        }
        runHttp(call, previewIo, device -> {
            if (!foreground) throw new IllegalStateException("Android voice is foreground-only");
            JSONObject body = new JSONObject()
                .put("provider", provider)
                .put("personaId", personaId)
                .put("voice", voice);
            return executeRequest(Clients.PREVIEW, device, "/v1/settings/voice-preview", "POST", body, null);
        });
    }

    @PluginMethod
    public void dictationActive(PluginCall call) {
        MainActivity activity = (MainActivity) getActivity();
        activity.runOnUiThread(() -> {
            activity.dictationHoldsUpdate = Boolean.TRUE.equals(call.getBoolean("holdsUpdate"));
            getBridge().getWebView().setKeepScreenOn(Boolean.TRUE.equals(call.getBoolean("active")));
            call.resolve();
        });
    }

    @PluginMethod
    public void transcribeDictation(PluginCall call) {
        runHttp(call, previewIo, device -> transcribe(device,
            Base64.decode(call.getString("base64"), Base64.NO_WRAP), call.getString("type"), call.getDouble("seconds")));
    }

    static JSONObject transcribe(DeviceConfig device, byte[] audio, String type, double seconds) throws Exception {
        String path = "/v1/dictation?seconds=" + seconds;
        RequestBody file = RequestBody.create(audio, MediaType.get(type));
        try (Response response = executeBytes(Clients.UPLOAD, device, path, "POST", file, null)) {
            return new JSONObject(response.body().string());
        }
    }

    /** Goes on while the screen is locked, because what is read aloud does. */
    @PluginMethod
    public void readAloud(PluginCall call) {
        runHttp(call, previewIo, device -> {
            if (!Boolean.TRUE.equals(call.getBoolean("stop")) && isInCall()) throw new IllegalStateException("IN_CALL");
            return executeRequest(Clients.READ_ALOUD, device, "/v1/read-aloud", "POST",
                new JSONObject(call.getData().toString()), null);
        });
    }

    /** Any call on this phone, of any app. The other side would hear what is read. */
    private boolean isInCall() {
        int mode = ((AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE)).getMode();
        return mode != AudioManager.MODE_NORMAL && mode != AudioManager.MODE_RINGTONE;
    }

    private void runPluginHttp(PluginCall call, String path, String method, JSONObject body) {
        runHttp(call, pluginIo, device -> executeRequest(Clients.REPORT, device, path, method, body, null));
    }

    private void runPluginPost(PluginCall call, String path) {
        try {
            runPluginHttp(call, path, "POST", new JSONObject(call.getData().toString()));
        } catch (Exception error) {
            call.reject("Plugin request failed", "INVALID_ARGUMENT", error);
        }
    }

    private static String marketplacePath(String id, String suffix) {
        if (id == null || !id.matches("^[a-z0-9]+(?:[._-][a-z0-9]+)*$")) return null;
        return "/v1/plugins/marketplaces/" + encodePathComponent(id) + suffix;
    }

    static String subscriptionPath(String id, String suffix) {
        if (id == null || ".".equals(id) || "..".equals(id) || !id.matches("^[A-Za-z0-9._-]{1,128}$")) {
            return null;
        }
        return "/v1/plugins/events/subscriptions/" + encodePathComponent(id) + suffix;
    }

    private static String subscriptionPath(PluginCall call, String suffix) {
        return subscriptionPath(call.getString("id"), suffix);
    }

    @PluginMethod
    public void listPluginEvents(PluginCall call) {
        runPluginHttp(call, "/v1/plugins/events", "GET", null);
    }

    @PluginMethod
    public void refreshPluginEvents(PluginCall call) {
        try {
            JSONObject body = new JSONObject(call.getData().toString());
            runPluginHttp(call, "/v1/plugins/events/refresh", "POST", body);
        } catch (Exception error) {
            call.reject("Plugin request failed", "INVALID_ARGUMENT", error);
        }
    }

    @PluginMethod
    public void updatePluginEventSubscription(PluginCall call) {
        String path = subscriptionPath(call, "");
        if (path == null) {
            call.reject("Invalid subscription ID", "INVALID_ARGUMENT");
            return;
        }
        try {
            JSONObject body = new JSONObject(call.getData().toString());
            body.remove("id");
            runPluginHttp(call, path, "PATCH", body);
        } catch (Exception error) {
            call.reject("Plugin request failed", "INVALID_ARGUMENT", error);
        }
    }

    @PluginMethod
    public void unsubscribePluginEvent(PluginCall call) {
        String path = subscriptionPath(call, "");
        if (path == null) {
            call.reject("Invalid subscription ID", "INVALID_ARGUMENT");
            return;
        }
        runPluginHttp(call, path, "DELETE", null);
    }

    @PluginMethod public void listPlugins(PluginCall call) { runPluginHttp(call, "/v1/plugins", "GET", null); }
    @PluginMethod public void installPlugin(PluginCall call) { runPluginPost(call, "/v1/plugins/install"); }
    @PluginMethod public void uninstallPlugin(PluginCall call) { runPluginPost(call, "/v1/plugins/uninstall"); }
    @PluginMethod public void setPluginEnabled(PluginCall call) { runPluginPost(call, "/v1/plugins/enable"); }
    @PluginMethod public void setPluginPermission(PluginCall call) { runPluginPost(call, "/v1/plugins/permission"); }
    @PluginMethod public void startPluginOAuth(PluginCall call) { runPluginPost(call, "/v1/plugins/oauth/start"); }
    @PluginMethod public void disconnectPluginOAuth(PluginCall call) { runPluginPost(call, "/v1/plugins/oauth/disconnect"); }
    @PluginMethod public void upsertPluginMarketplace(PluginCall call) { runPluginPost(call, "/v1/plugins/marketplaces"); }

    @PluginMethod
    public void removePluginMarketplace(PluginCall call) {
        String path = marketplacePath(call.getString("id"), "");
        if (path == null) {
            call.reject("Invalid marketplace ID", "INVALID_ARGUMENT");
            return;
        }
        runPluginHttp(call, path, "DELETE", null);
    }

    static String parseSafeExternalHttpsUrl(String rawUrl) {
        if (rawUrl == null || rawUrl.isEmpty() || rawUrl.length() > 4096) return null;
        for (int i = 0; i < rawUrl.length(); i++) {
            char c = rawUrl.charAt(i);
            if (c <= 0x20 || c == 0x7f) return null;
        }
        if (!rawUrl.regionMatches(true, 0, "https://", 0, "https://".length())) return null;
        int authorityStart = "https://".length();
        int authorityEnd = rawUrl.length();
        for (int i = authorityStart; i < rawUrl.length(); i++) {
            char c = rawUrl.charAt(i);
            if (c == '\\') return null;
            if (c == '/' || c == '?' || c == '#') {
                authorityEnd = i;
                break;
            }
        }
        int atIndex = rawUrl.indexOf('@', authorityStart);
        if (atIndex >= 0 && atIndex < authorityEnd) return null;
        HttpUrl parsed = HttpUrl.parse(rawUrl);
        if (parsed == null || !"https".equals(parsed.scheme()) || parsed.host().isEmpty()) return null;
        if (!parsed.encodedUsername().isEmpty() || !parsed.encodedPassword().isEmpty()) return null;
        return parsed.toString();
    }

    static boolean isSafeExternalHttpsUrl(String rawUrl) {
        return parseSafeExternalHttpsUrl(rawUrl) != null;
    }

    @PluginMethod
    public void openExternalUrl(PluginCall call) {
        String canonicalUrl = parseSafeExternalHttpsUrl(call.getString("url"));
        if (canonicalUrl == null) {
            call.reject("Refused unsafe OAuth authorization URL.", "INVALID_ARGUMENT");
            return;
        }
        controlTimer.post(() -> {
            Activity activity = getActivity();
            if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
                call.reject("Open Overseer to complete sign-in.", "UNAVAILABLE");
                return;
            }
            try {
                Intent view = new Intent(Intent.ACTION_VIEW, Uri.parse(canonicalUrl))
                    .addCategory(Intent.CATEGORY_BROWSABLE);
                activity.startActivity(view);
                call.resolve();
            } catch (Exception error) {
                call.reject("Could not open sign-in URL in browser.", "UNAVAILABLE", error);
            }
        });
    }

    @PluginMethod
    public void refreshPluginMarketplace(PluginCall call) {
        String path = marketplacePath(call.getString("id"), "/refresh");
        if (path == null) {
            call.reject("Invalid marketplace ID", "INVALID_ARGUMENT");
            return;
        }
        runPluginHttp(call, path, "POST", new JSONObject());
    }

    @PluginMethod
    public void getUsage(PluginCall call) {
        String sessionId = call.getString("sessionId");
        String callId = call.getString("callId");
        if (sessionId != null && callId != null) {
            runPluginHttp(call, "/v1/sessions/" + encodePathComponent(sessionId) + "/usage?callId=" + encodePathComponent(callId), "GET", null);
            return;
        }
        String month = call.getString("month");
        if (month != null && !month.isEmpty()) {
            if (!month.matches("^\\d{4}-(0[1-9]|1[0-2])$")) {
                call.reject("Invalid usage month", "INVALID_ARGUMENT");
                return;
            }
            runPluginHttp(call, "/v1/usage?month=" + encodePathComponent(month), "GET", null);
            return;
        }
        runPluginHttp(call, "/v1/usage", "GET", null);
    }

    @PluginMethod
    public void createOpenAiCall(PluginCall call) {
        String sessionId = call.getString("sessionId");
        Integer epoch = call.getInt("connectionEpoch");
        String sdp = call.getString("sdp");
        String voiceCallId = call.getString("voiceCallId");
        Object dcid = call.getData().opt("dcid");
        String analysisSwap = call.getString("analysisSwap");
        Integer swapGeneration = call.getInt("swapGeneration");
        Boolean supportsAnalysisSwap = call.getData().has("supportsAnalysisSwap")
            ? call.getBoolean("supportsAnalysisSwap")
            : null;
        if (sessionId == null || epoch == null || epoch < 1 || !isValidOpenAiSdp(sdp) ||
            (dcid != null && !Integer.valueOf(OPENAI_WEBRTC_DATA_CHANNEL_ID).equals(dcid)) ||
            (analysisSwap != null && !"enter".equals(analysisSwap) && !"exit".equals(analysisSwap)) ||
            (swapGeneration != null && (analysisSwap == null || swapGeneration < 1))) {
            call.reject("Invalid OpenAI call", "INVALID_ARGUMENT");
            return;
        }
        final boolean replacing;
        final NativeCallbackState.Owner owner;
        synchronized (this) {
            boolean ownsService = voiceCallId != null && ownsMedia(sessionId, epoch, voiceCallId);
            NativeCallbackState.Owner claim = null;
            if (ownsService) {
                claim = analysisSwap != null
                    ? callbackState.claimAnalysisSwap(sessionId, epoch, voiceCallId)
                    : callbackState.claimReplacement(sessionId, epoch, voiceCallId);
            }
            replacing = claim != null;
            if (!replacing && analysisSwap == null && foreground && (voiceCallId == null || ownsService))
                claim = callbackState.claimActiveCall(sessionId, epoch, voiceCallId);
            owner = claim;
            if (owner == null) {
                call.reject("OpenAI call is unavailable", "CALL_UNAVAILABLE");
                return;
            }
        }
        String pairing = pairing(getContext());
        requestExecutor(CALLS).execute(() -> {
            boolean posted = false;
            try {
                JSONObject body = new JSONObject();
                body.put("sessionId", sessionId);
                body.put("connectionEpoch", epoch);
                body.put("sdp", sdp);
                if (voiceCallId != null) body.put("voiceCallId", voiceCallId);
                if (dcid != null) body.put("dcid", dcid);
                if (supportsAnalysisSwap != null) body.put("supportsAnalysisSwap", supportsAnalysisSwap);
                if (analysisSwap != null) body.put("analysisSwap", analysisSwap);
                if (swapGeneration != null) body.put("swapGeneration", swapGeneration);
                DeviceConfig value = config(getContext(), pairing);
                if (!mayStartSignaling(owner, sessionId, epoch, voiceCallId, replacing))
                    throw new IllegalStateException("Voice call ended before provider signaling");
                posted = true;
                JSONObject response = executeRequest(Clients.REQUEST, value, CALLS, "POST", body, MAX_OPENAI_CALL_RESPONSE_BYTES);
                if (!mayFinishSignaling(owner, sessionId, epoch, voiceCallId))
                    throw new IllegalStateException("Voice call ended during provider signaling");
                call.resolve(JSObject.fromJSONObject(response));
            } catch (Exception error) {
                // A lost reply can leave a live provider call. An initial failure ends this call;
                // a failed replacement keeps its logical claim until the next recovery DELETE.
                if (!replacing) {
                    try {
                        if (posted) deleteOwnedCall(config(getContext(), pairing), owner, false);
                    } catch (Exception cleanupError) {
                        error.addSuppressed(cleanupError);
                    } finally {
                        callbackState.releaseActiveCall(owner);
                    }
                }
                call.reject("OpenAI call failed", safeCode(error), error);
            }
        });
    }

    private synchronized boolean mayStartSignaling(NativeCallbackState.Owner owner, String sessionId, int epoch,
                                                   String voiceCallId, boolean replacing) {
        NativeCallbackState.ActiveCall fence = callbackState.current(owner);
        return fence != null && fence.connectionEpoch() == epoch &&
            (voiceCallId == null ? foreground : ownsMedia(sessionId, epoch, voiceCallId) && (foreground || replacing));
    }

    // An accepted provider answer belongs to the call even while its control socket resumes.
    private synchronized boolean mayFinishSignaling(NativeCallbackState.Owner owner, String sessionId, int epoch,
                                                   String voiceCallId) {
        NativeCallbackState.ActiveCall fence = callbackState.current(owner);
        if (fence == null) return false;
        if (voiceCallId == null) return foreground && fence.connectionEpoch() == epoch;
        return resume != null && resume.ownsEstablishedMedia(sessionId, voiceCallId, CallAudioPlugin.ownsCall(voiceCallId));
    }

    @PluginMethod
    public void reportCallLatency(PluginCall call) {
        JSObject data = call.getData();
        String serialized = data == null ? "" : data.toString();
        String surface = data == null ? null : data.getString("surface");
        String recordedAt = data == null ? null : data.getString("recordedAt");
        if (serialized.getBytes(StandardCharsets.UTF_8).length > MAX_CALL_LATENCY_BYTES ||
            surface == null || "desktop".equals(surface) ||
            recordedAt == null || recordedAt.isEmpty()) {
            call.reject("Invalid call connect latency sample", "INVALID_ARGUMENT");
            return;
        }
        runHttp(call, telemetryIo, device -> executeRequest(
            Clients.REQUEST,
            device,
            "/v1/telemetry/call-latency",
            "POST",
            new JSONObject(serialized),
            16 * 1024
        ));
    }

    @PluginMethod
    public void getAudioDiagnostics(PluginCall call) {
        AudioManager manager = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        JSObject result = new JSObject();
        result.put("mode", manager.getMode());
        result.put("microphoneMuted", manager.isMicrophoneMute());
        JSONArray recordings = new JSONArray();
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
        boolean replacing = "media-recovery".equals(call.getString("reason"));
        String voiceCallId = call.getString("voiceCallId");
        final NativeCallbackState.Owner owner = callbackState.ownedCall(sessionId, epoch, voiceCallId);
        if (owner == null) {
            if (replacing) call.reject("Voice recovery no longer owns this call", "CALL_UNAVAILABLE");
            else call.resolve(new JSObject().put("closed", false));
            return;
        }
        String pairing = pairing(getContext());
        requestExecutor(CALLS).execute(() -> {
            try {
                final ControlResume target;
                synchronized (this) {
                    if (replacing && (!ownsMedia(sessionId, epoch, voiceCallId) || callbackState.current(owner) == null))
                        throw new IllegalStateException("Voice recovery no longer owns this call");
                    target = resume;
                }
                JSONObject response = deleteOwnedCall(config(getContext(), pairing), owner, replacing);
                synchronized (this) {
                    if (replacing && target == resume && CallAudioPlugin.ownsCall(voiceCallId))
                        callbackState.authorizeReplacement(owner);
                }
                call.resolve(JSObject.fromJSONObject(response));
            } catch (Exception error) {
                call.reject("OpenAI call teardown failed", safeCode(error), error);
            } finally {
                // An uncertain recovery DELETE keeps its claim. It must be reconciled before a replacement POST.
                if (!replacing) callbackState.releaseActiveCall(owner);
            }
        });
    }

    @PluginMethod
    public synchronized void connectControl(PluginCall call) {
        String mode = call.getString("mode");
        String sessionId = call.getString("sessionId");
        String provider = call.getString("provider", "openai");
        Integer afterSequence = call.getInt("afterSequence", 0);
        if (!("start".equals(mode) || "resume".equals(mode)) || sessionId == null ||
            !"openai".equals(provider) ||
            afterSequence == null || afterSequence < 0) {
            call.reject("Invalid control connection", "INVALID_ARGUMENT");
            return;
        }
        AssistantVoice.Binding running = received;
        boolean joins = running != null && running.sessionId().equals(sessionId)
            && running.callId().equals(call.getString("voiceCallId")) && CallAudioPlugin.ownsCall(running.callId());
        if (!foreground && !joins) {
            call.reject("Android voice is foreground-only", "CONTROL_UNAVAILABLE");
            return;
        }
        if (call.getString("voiceCallId") != null && WearPhoneService.binding(getContext()) != null) {
            call.reject("End the call on your watch first.", "WATCH_CALL_ACTIVE");
            return;
        }
        if (WearPhoneService.negotiating(sessionId)) {
            call.reject("Your watch is connecting. Try again in a moment.", "CONTROL_UNAVAILABLE");
            return;
        }
        closeControl();
        final Request request;
        try {
            DeviceConfig value = config();
            String socketUrl = endpoint(value, "/v1/control").replaceFirst("^https:", "wss:");
            Request.Builder builder = new Request.Builder()
                .url(socketUrl)
                .header("Authorization", "Bearer " + value.credential())
                .header("X-Client-Id", "android:" + value.deviceId());
            if ("openai".equals(provider))
                builder.header("X-Overseer-OpenAI-Dcid", Integer.toString(OPENAI_WEBRTC_DATA_CHANNEL_ID));
            request = builder.build();
        } catch (Exception error) {
            call.reject("Control connection failed", safeCode(error), error);
            return;
        }
        resume = new ControlResume(sessionId, provider, call.getString("voiceCallId"), afterSequence,
            Boolean.TRUE.equals(call.getBoolean("visit")));
        // The call runs whether or not this connection comes up at once, so it is tried again.
        if (joins) resume.established = true;
        if (resume.voiceCallId != null && "openai".equals(provider)) screenCaptureId = call.getString("captureId");
        controlRequest = request;
        openSocket(mode, call);
    }

    private void cancelRetry() {
        if (retry != null) controlTimer.removeCallbacks(retry);
        retry = null;
    }

    private void cancelHandshakeDeadline() {
        if (handshakeDeadline != null) controlTimer.removeCallbacks(handshakeDeadline);
        handshakeDeadline = null;
    }

    // Called under the plugin lock. A network change can wake a pending retry, but cannot evict a healthy socket.
    private void scheduleResume(boolean immediately) {
        ControlResume target = resume;
        // The page connects to the session of that call instead.
        if (AssistantVoice.hasCall()) return;
        if (target == null || controlSocket != null || defaultNetwork == null || WearPhoneService.negotiating(target.sessionId) ||
            !target.canResume(foreground, CallAudioPlugin.ownsCall(target.voiceCallId))) return;
        if (retry != null && !immediately) return;
        cancelRetry();
        retry = () -> {
            synchronized (this) {
                if (target != resume || controlSocket != null || defaultNetwork == null || WearPhoneService.negotiating(target.sessionId) ||
                    !target.canResume(foreground, CallAudioPlugin.ownsCall(target.voiceCallId))) return;
                retry = null;
                JSObject status = new JSObject();
                status.put("state", "reconnecting");
                status.put("sessionId", target.sessionId);
                status.put("provider", target.provider);
                status.put("afterSequence", target.sequence);
                notifyListeners("controlStatus", status);
                openSocket("resume", null);
            }
        };
        controlTimer.postDelayed(retry, immediately ? 0 : target.nextDelayMillis());
    }

    static void reportOwnerSpeech(String callId, OwnerSpeech event) {
        SecureCredentialPlugin plugin = current;
        if (plugin == null) return;
        synchronized (plugin) {
            ControlResume session = plugin.resume;
            if (session == null || !session.ownerSpeech || plugin.controlSocket == null ||
                    !plugin.ownsMedia(session.sessionId, session.epoch, callId)) return;
            plugin.controlSocket.send(OwnerSpeechCapture.frame(session.sessionId, session.epoch, event).toString());
        }
    }

    /** What the computer wants to know at once while a picture is being prepared. */
    static void reportCamera(String sessionId, String what, JSONObject measured) {
        SecureCredentialPlugin plugin = current;
        if (plugin == null) return;
        synchronized (plugin) {
            ControlResume session = plugin.resume;
            if (session == null || !session.ready || plugin.controlSocket == null || !session.sessionId.equals(sessionId)) return;
            plugin.sendOnControl(plugin.controlSocket, new JSObject().put("type", "camera." + what).put("sessionId", sessionId)
                .put("connectionEpoch", session.epoch).put("measured", measured).toString());
        }
    }

    private synchronized boolean ownsMedia(String sessionId, int epoch, String voiceCallId) {
        return resume != null && resume.ownsMedia(sessionId, epoch, voiceCallId, CallAudioPlugin.ownsCall(voiceCallId));
    }

    private synchronized boolean currentPhoneAction(WebSocket socket, long generation, ControlResume target, int epoch) {
        return controlSocket == socket && callbackState.isCurrentControl(generation) && resume == target
            && target.ready && target.epoch == epoch;
    }

    private synchronized boolean currentAssistantLocation(WebSocket socket, long generation, ControlResume target,
                                                          AssistantVoice.Binding binding, DeviceConfig device) {
        if (current != this || !currentPhoneAction(socket, generation, target, binding.epoch()) ||
            !ownsMedia(binding.sessionId(), binding.epoch(), binding.callId())) return false;
        try {
            return device.equals(config()) && matchesAssistantControlEnrollment(socket.request(), device);
        } catch (Exception unavailable) {
            return false;
        }
    }

    static boolean matchesAssistantControlEnrollment(Request request, DeviceConfig device) {
        return request.url().equals(HttpUrl.get(endpoint(device, "/v1/control")))
            && ("android:" + device.deviceId()).equals(request.header("X-Client-Id"))
            && ("Bearer " + device.credential()).equals(request.header("Authorization"));
    }

    private void handlePhoneAction(WebSocket socket, long generation, ControlResume target, JSONObject frame) {
        int epoch = frame.optInt("connectionEpoch", -1);
        if (!target.sessionId.equals(frame.optString("sessionId")) || !currentPhoneAction(socket, generation, target, epoch)) return;
        String id = frame.optString("requestId");
        java.util.function.Consumer<JSObject> reply = result -> {
            synchronized (this) {
                if (!currentPhoneAction(socket, generation, target, epoch)) return;
                sendOnControl(socket, new JSObject().put("type", "phone.result").put("requestId", id)
                    .put("sessionId", target.sessionId).put("connectionEpoch", epoch).put("result", result).toString());
            }
        };
        try {
            PhoneAction action = PhoneAction.parse(frame);
            MainActivity activity = (MainActivity) getActivity();
            activity.runOnUiThread(() -> {
                synchronized (this) {
                    if (!currentPhoneAction(socket, generation, target, epoch)) return;
                    if ("location".equals(action.kind()) && target.voiceCallId != null) {
                        var binding = new AssistantVoice.Binding(target.sessionId, epoch, target.voiceCallId);
                        if (AssistantVoice.warmLocation(binding, action,
                            device -> currentAssistantLocation(socket, generation, target, binding, device),
                            reply)) return;
                    }
                    activity.phoneActions.run(target.sessionId, target.voiceCallId, epoch, action,
                        () -> currentPhoneAction(socket, generation, target, epoch), reply);
                }
            });
        } catch (JSONException | IllegalArgumentException error) {
            reply.accept(PhoneActions.unavailable("Invalid phone action."));
        }
    }

    private String phoneName() {
        String name = null;
        try {
            name = Settings.Global.getString(getContext().getContentResolver(), Settings.Global.DEVICE_NAME);
        } catch (SecurityException ignored) {
            // A device policy can restrict access to the user-configured name.
        }
        return name == null || name.trim().isEmpty() ? Build.MODEL : name;
    }

    private void openSocket(String mode, PluginCall call) {
        ControlResume target = resume;
        target.beginAttempt();
        final long generation = beginControlConnection(call);
        try {
            JSONObject bootstrap = target.bootstrap(mode, phoneName(), WearPhoneService.binding(getContext()));
            // Calls (including wrist) and visits check every five seconds, even with an idle composer.
            boolean interactive = bootstrap.has("voiceCallId") || bootstrap.has("visit");
            WebSocket opened = Clients.REQUEST.newWebSocket(controlRequest, new WebSocketListener() {
                private boolean refused;
                private boolean alerts;

                @Override public void onOpen(@NonNull WebSocket socket, @NonNull Response response) {
                    synchronized (SecureCredentialPlugin.this) {
                        if (!claimCurrentControl(socket, generation)) {
                            socket.cancel();
                            return;
                        }
                        if ((!foreground && !target.canResume(false, CallAudioPlugin.ownsCall(target.voiceCallId))) ||
                            !socket.send(bootstrap.toString())) {
                            socket.cancel();
                            return;
                        }
                        JSObject status = new JSObject();
                        status.put("state", "connected");
                        notifyListeners("controlStatus", status);
                        PluginCall pending = takePendingControl(generation);
                        if (pending != null) pending.resolve(status);
                    }
                }
                @Override public void onMessage(@NonNull WebSocket socket, @NonNull String text) {
                    synchronized (SecureCredentialPlugin.this) {
                        if (!claimCurrentControl(socket, generation)) return;
                        if (text.getBytes(StandardCharsets.UTF_8).length > MAX_CONTROL_BYTES) {
                            refused = true;
                            socket.close(1009, "Message too large");
                            return;
                        }
                        try {
                            JSONObject value = new JSONObject(text);
                            JSONObject deferred = ControlResume.deferList(foreground, value);
                            if (deferred != null) {
                                socket.send(deferred.toString());
                                return;
                            }
                            String type = value.optString("type");
                            if (heartbeat != null && heartbeat.received(type, value.optString("requestId"))) return;
                            if ("phone.action".equals(type)) {
                                handlePhoneAction(socket, generation, target, value);
                                return;
                            }
                            if (assistantOwnsCapture && "android.screen.read".equals(type)
                                && target.sessionId.equals(value.optString("sessionId"))
                                && value.optInt("connectionEpoch") == target.epoch
                                && value.optString("captureId").equals(screenCaptureId)
                                && !value.optString("requestId").isEmpty() && assistantBinding() != null) {
                                var result = assistantFrame("android.screen.result");
                                if (!AssistantScreenPlugin.result(result, screenCaptureId, value.getString("requestId"), value.optBoolean("picture"))
                                        || !socket.send(result.toString())) withdrawScreen();
                                return;
                            }
                            if ("android.screen.consumed".equals(type) && target.sessionId.equals(value.optString("sessionId"))
                                && value.optInt("connectionEpoch") == target.epoch
                                && value.optString("captureId").equals(screenCaptureId)) {
                                screenOffered = false;
                                withdrawScreen();
                            }
                            if ("session".equals(type) && target.session(value,
                                socket.request().header("X-Client-Id"))) {
                                alerts = value.optInt("phoneCallAlerts") == 1;
                                stopCallCalendar();
                                CallPersona.save(getContext(), value);
                                callbackState.advanceActiveCallEpoch(target.sessionId, target.epoch);
                            } else if ("event".equals(type)) {
                                JSONObject event = value.optJSONObject("event");
                                if (event != null && "SessionReady".equals(event.optString("type"))) {
                                    target.ready(event.optString("sessionId"), event.optInt("connectionEpoch"),
                                        value.optBoolean("replay"));
                                    if (target.ready) {
                                        cancelHandshakeDeadline();
                                        if (heartbeat == null) {
                                            heartbeat = new ControlHeartbeat(alerts, interactive, SystemClock::uptimeMillis, (task, delay) -> {
                                                Runnable guarded = () -> {
                                                    synchronized (SecureCredentialPlugin.this) {
                                                        if (controlSocket == socket) task.run();
                                                    }
                                                };
                                                controlTimer.postDelayed(guarded, delay);
                                                return () -> controlTimer.removeCallbacks(guarded);
                                            }, socket::send, socket::queueSize, socket::cancel);
                                        }
                                        if (target.voiceCallId != null)
                                            socket.send(CallLocality.sharingFrame(target.sessionId, target.epoch,
                                                CallLocality.enabled(getContext())).toString());
                                        sendCallMotion(socket, target, CallMotion.currentSnapshot(getContext()));
                                        watchCallCalendar(socket, generation, target);
                                        // A window that waits for this connection can show its scenes now.
                                        if (target.voiceCallId != null) {
                                            CallWindow.connected();
                                            String screen = AssistantScreenPlugin.state.forCall(target.voiceCallId);
                                            if (screen != null && !screenOffered) assistantCapture(screen);
                                        }
                                    }
                                }
                            } else if ("error".equals(type) && !target.ready) {
                                target.established = false;
                                refused = true;
                                socket.close(1008, "Session refused");
                            }
                        } catch (Exception ignored) {
                            // The renderer owns full protocol validation.
                        }
                        JSObject message = new JSObject();
                        message.put("message", text);
                        notifyListeners("controlMessage", message);
                    }
                }
                @Override public void onClosing(@NonNull WebSocket socket, int code, @NonNull String reason) {
                    socket.close(1000, null);
                }
                @Override public void onClosed(@NonNull WebSocket socket, int code, @NonNull String reason) {
                    ended(socket, "closed", code, null, code != 4003 && code != 1008 && code != 1009);
                }
                @Override public void onFailure(@NonNull WebSocket socket, @NonNull Throwable error, Response response) {
                    int code = response == null ? 0 : response.code();
                    ended(socket, "failed", code, error, code == 0 || code == 408 || code == 429 || code >= 500);
                }
                private void ended(WebSocket socket, String state, int code, Throwable error, boolean retryable) {
                    synchronized (SecureCredentialPlugin.this) {
                        if (!releaseCurrentControl(socket, generation)) return;
                        cancelHandshakeDeadline();
                        target.ready = false;
                        PluginCall pending = takePendingControl(generation);
                        if (pending != null) pending.reject("Control handshake failed", "CONTROL_UNAVAILABLE",
                            new IOException("Control handshake failed", error));
                        retryable = retryable && !refused;
                        JSObject status = new JSObject();
                        status.put("state", state);
                        status.put("code", code);
                        status.put("terminal", !retryable);
                        notifyListeners("controlStatus", status);
                        if (retryable) scheduleResume(false);
                        else {
                            resume = null;
                            controlRequest = null;
                            CallAudioPlugin.controlRefused(target.voiceCallId);
                        }
                    }
                }
            });
            controlSocket = opened;
            handshakeDeadline = () -> {
                synchronized (this) {
                    if (callbackState.isCurrentControl(generation) && !target.ready) opened.cancel();
                }
            };
            controlTimer.postDelayed(handshakeDeadline, 8_000);
        } catch (Exception error) {
            callbackState.finishControl(generation);
            PluginCall pending = takePendingControl(generation);
            if (pending != null) pending.reject("Control connection failed", safeCode(error), error);
            scheduleResume(false);
        }
    }

    static AssistantVoice.Binding assistantBinding() {
        SecureCredentialPlugin plugin = current;
        if (plugin == null) return null;
        synchronized (plugin) {
            ControlResume session = plugin.resume;
            if (session == null || session.voiceCallId == null || plugin.controlSocket == null ||
                !plugin.ownsMedia(session.sessionId, session.epoch, session.voiceCallId)) return null;
            return new AssistantVoice.Binding(session.sessionId, session.epoch, session.voiceCallId);
        }
    }

    static void assistantCapture(String ticket) {
        SecureCredentialPlugin plugin = current;
        if (plugin == null) return;
        synchronized (plugin) {
            if (plugin != current || assistantBinding() == null) return;
            if (!ticket.equals(plugin.screenCaptureId)) plugin.withdrawScreen();
            plugin.screenCaptureId = ticket;
            plugin.assistantOwnsCapture = true;
        }
        AssistantScreenPlugin.changed();
    }

    static void screenCaptureChanged() {
        SecureCredentialPlugin plugin = current;
        if (plugin == null) return;
        synchronized (plugin) {
            if (plugin.screenCaptureId != null &&
                !AssistantScreenPlugin.state.expectsCapture(plugin.screenCaptureId))
                plugin.withdrawScreen();
            if (plugin.assistantOwnsCapture && !plugin.screenOffered && assistantBinding() != null) {
                var metadata = AssistantScreenPlugin.state.metadata();
                if (metadata != null && metadata.id().equals(plugin.screenCaptureId))
                    plugin.screenOffered = plugin.controlSocket.send(plugin.assistantFrame("android.screen.offer").toString());
            }
        }
    }

    private JSObject assistantFrame(String type) {
        return new JSObject().put("type", type).put("sessionId", resume.sessionId)
            .put("connectionEpoch", resume.epoch).put("captureId", screenCaptureId);
    }

    // A replacement control socket for the same voice call can offer the same screen again.
    private void detachScreen() {
        screenCaptureId = null;
        assistantOwnsCapture = screenOffered = false;
    }

    // Revocation or native hangup can precede renderer callbacks. Called under the lock.
    private void withdrawScreen() {
        String id = screenCaptureId;
        if (id == null) return;
        screenCaptureId = null;
        assistantOwnsCapture = false;
        if (screenOffered && controlSocket != null && resume != null && resume.ready) {
            JSObject clear = new JSObject().put("type", "android.screen.clear").put("sessionId", resume.sessionId)
                .put("connectionEpoch", resume.epoch).put("captureId", id);
            if (!controlSocket.send(clear.toString())) controlSocket.cancel();
        }
        screenOffered = false;
        AssistantScreenPlugin.clearCapture(id);
    }

    /** Screen text never enters Capacitor messages or the replayable command pipeline. */
    @PluginMethod
    public synchronized void sendScreenControl(PluginCall call) {
        String type = call.getString("type", "");
        String sessionId = call.getString("sessionId", "");
        int epoch = call.getInt("connectionEpoch", -1);
        String captureId = call.getString("captureId", "");
        String callId = call.getString("voiceCallId", "");
        boolean clear = "android.screen.clear".equals(type);
        boolean result = "android.screen.result".equals(type);
        if ((!clear && !result && !"android.screen.offer".equals(type)) ||
            captureId.isEmpty() || callId.isEmpty() || controlSocket == null || resume == null ||
            !sessionId.equals(resume.sessionId) || epoch != resume.epoch || !callId.equals(resume.voiceCallId) ||
            !"openai".equals(resume.provider) || !captureId.equals(screenCaptureId) ||
            (!clear && !ownsMedia(sessionId, epoch, callId))) {
            call.resolve(new JSObject().put("sent", false));
            return;
        }
        if (clear) {
            withdrawScreen();
            call.resolve(new JSObject().put("sent", true));
            return;
        }
        JSObject frame = new JSObject().put("sessionId", sessionId)
            .put("connectionEpoch", epoch).put("captureId", captureId).put("type", type);
        if (result) {
            String requestId = call.getString("requestId", "");
            if (requestId.isEmpty()) {
                call.resolve(new JSObject().put("sent", false));
                return;
            }
            try {
                if (!AssistantScreenPlugin.result(frame, captureId, requestId, call.getBoolean("picture", false))) {
                    call.resolve(new JSObject().put("sent", false));
                    return;
                }
            } catch (JSONException invalid) {
                call.resolve(new JSObject().put("sent", false));
                return;
            }
        }
        boolean sent = controlSocket.send(frame.toString());
        if (sent && "android.screen.offer".equals(type)) screenOffered = true;
        call.resolve(new JSObject().put("sent", sent));
    }

    private boolean sendOnControl(WebSocket socket, String message) {
        boolean sent = socket.send(message);
        if (sent && heartbeat != null) heartbeat.activity();
        return sent;
    }

    @PluginMethod
    public synchronized void controlBusy(PluginCall call) {
        if (heartbeat != null && resume != null && resume.ready
                && resume.sessionId.equals(call.getString("sessionId"))
                && Integer.valueOf(resume.epoch).equals(call.getInt("connectionEpoch")))
            heartbeat.busy(Boolean.TRUE.equals(call.getBoolean("busy")));
        call.resolve();
    }

    @PluginMethod
    public synchronized void sendControl(PluginCall call) {
        String message = call.getString("message");
        WebSocket socket = controlSocket;
        if (socket == null || resume == null || !resume.acceptsCommands() || message == null ||
            message.getBytes(StandardCharsets.UTF_8).length > MAX_CONTROL_BYTES) {
            call.reject("Control is unavailable", "CONTROL_UNAVAILABLE");
            return;
        }
        try {
            JSONObject value = new JSONObject(message);
            String type = value.getString("type");
            if ("scene.here".equals(type) && !foreground) {
                call.reject("Scene is no longer visible");
                return;
            }
            if (!COMMAND_TYPES.contains(type))
                throw new IllegalArgumentException("Unsupported Android command");
            if ("SessionReset".equals(type) || type.startsWith("HistoryDelete")) {
                WearCallBinding wrist = WearPhoneService.binding(getContext());
                if (wrist != null && wrist.blocksThreadChange(type, value)) {
                    call.reject("End the watch call before changing its history.", "WATCH_CALL_ACTIVE");
                    return;
                }
            }
            boolean sent = sendOnControl(socket, message);
            if (sent && "ClientAck".equals(type)) {
                JSONObject payload = value.optJSONObject("payload");
                if (payload != null)
                    resume.acknowledge(value.optString("sessionId"), value.optInt("connectionEpoch"), payload.optInt("throughSequence"));
            }
            JSObject result = new JSObject();
            result.put("sent", sent);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("Invalid control command", "INVALID_COMMAND", error);
        }
    }

    @PluginMethod
    public synchronized void disconnectControl(PluginCall call) {
        if (call.getBoolean("afterVoice", false) && resume != null && resume.established) {
            releaseVoiceOwnership();
            if (foreground) scheduleResume(false);
            else suspendControl();
            call.resolve(new JSObject().put("closed", !foreground));
            return;
        }
        closeControl();
        JSObject result = new JSObject();
        result.put("closed", true);
        call.resolve(result);
    }

    private synchronized void releaseVoiceOwnership() {
        stopCallCalendar();
        withdrawScreen();
        if (resume != null) resume.voiceCallId = null;
    }

    private synchronized void suspendControl() {
        releaseVoiceOwnership();
        closeControl(true);
    }

    private void closeControl() { closeControl(false); }

    private void closeControl(boolean suspend) {
        WebSocket socket;
        PluginCall pending;
        synchronized (this) {
            stopCallCalendar();
            withdrawScreen();
            cancelRetry();
            cancelHandshakeDeadline();
            if (suspend && resume != null && resume.established) {
                resume.beginAttempt();
            } else {
                resume = null;
                controlRequest = null;
            }
            pending = callbackState.cancelControl();
            socket = controlSocket;
            controlSocket = null;
            stopHeartbeat();
        }
        if (pending != null)
            pending.reject("Control connection cancelled", "CONTROL_UNAVAILABLE");
        if (socket != null) socket.close(1000, "Foreground session ended");
    }

    private void endActiveCallBestEffort() {
        NativeCallbackState.ActiveCall activeCall = callbackState.detachActiveCall();
        if (activeCall == null) return;
        String pairing = pairing(getContext());
        requestExecutor(CALLS).execute(() -> {
            try {
                DeviceConfig value = config(getContext(), pairing);
                deleteCall(value, activeCall, false);
            } catch (Exception ignored) { }
        });
    }

    @Override
    protected void handleOnDestroy() {
        pairingQueue.detach();
        foreground = false;
        connectivity.unregisterNetworkCallback(networkChanges);
        endActiveCallBestEffort();
        closeControl();
        io.shutdown();
        callIo.shutdown(); // allow the fenced provider DELETE to finish after the WebView is gone
        telemetryIo.shutdown(); // allow pending latency telemetry to finish
        phoneSettingsIo.shutdown(); // drain saves queued behind inbox eligibility reads
        reminderIo.shutdownNow();
        pluginIo.shutdownNow();
        previewIo.shutdownNow();
        if (current == this) current = null;
    }
}
