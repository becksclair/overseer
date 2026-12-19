package com.heliasar.overseer;

import android.Manifest;
import android.app.KeyguardManager;
import android.content.pm.PackageManager;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import androidx.lifecycle.Lifecycle;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import org.json.JSONObject;

/**
 * Explicit opt-in live camera plugin for Android voice calls.
 *
 * Strict privacy lifecycle:
 * - Off by default; starts ONLY from an explicit tap during an active foreground voice call.
 * - Requires visible on-screen preview overlay and ongoing camera foreground notification.
 * - Auto-stops immediately on call end, screen lock, app backgrounding, overlay detachment,
 *   notification stop action, or server 409/403.
 */
@CapacitorPlugin(
    name = "LiveCamera",
    permissions = @Permission(alias = "camera", strings = Manifest.permission.CAMERA)
)
public final class LiveCameraPlugin extends Plugin {
    private static volatile LiveCameraPlugin current;
    private static final OkHttpClient CHECK_CLIENT = new OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(5, TimeUnit.SECONDS)
        .retryOnConnectionFailure(false)
        .build();

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private LiveCameraSession activeSession;
    private LiveCameraOverlay activeOverlay;
    private PluginCall pendingPermissionStart;
    private PluginCall pendingReadyStart;

    @Override public void load() {
        current = this;
    }

    static void stopFromSystem(String reason) {
        LiveCameraPlugin plugin = current;
        if (plugin == null) return;
        if (Looper.myLooper() == Looper.getMainLooper()) {
            plugin.stopInternal(reason, true, null);
        } else {
            plugin.main.post(() -> plugin.stopInternal(reason, true, null));
        }
    }

    @PluginMethod public void availability(PluginCall call) {
        io.execute(() -> {
            try {
                SecureCredentialPlugin.DeviceConfig device = SecureCredentialPlugin.config(getContext());
                String url = device.origin().replaceAll("/$", "") + "/v1/camera";
                Request req = new Request.Builder()
                    .url(url)
                    .header("Authorization", "Bearer " + device.credential())
                    .get()
                    .build();
                try (Response response = CHECK_CLIENT.newCall(req).execute()) {
                    if (!response.isSuccessful() || response.body() == null) {
                        JSObject out = new JSObject();
                        out.put("available", false);
                        out.put("reason", "HTTP_" + response.code());
                        call.resolve(out);
                        return;
                    }
                    JSONObject body = new JSONObject(response.body().string());
                    JSObject out = new JSObject();
                    out.put("available", body.optBoolean("available", false));
                    call.resolve(out);
                }
            } catch (Exception error) {
                JSObject out = new JSObject();
                out.put("available", false);
                out.put("reason", error instanceof IOException ? "offline" : "unavailable");
                call.resolve(out);
            }
        });
    }

    @PluginMethod public void start(PluginCall call) {
        main.post(() -> {
            if (!isForegroundUnlocked()) {
                call.reject("Open Overseer to start the camera", "NOT_FOREGROUND");
                return;
            }
            if (!CallAudioPlugin.protectsVoice()) {
                call.reject("Start a voice call before turning on the camera", "NO_VOICE_CALL");
                return;
            }
            String sessionId = call.getString("sessionId");
            Integer epoch = call.getInt("connectionEpoch");
            if (sessionId == null || sessionId.isBlank() || epoch == null || epoch < 1) {
                call.reject("Active voice session is required", "INVALID_ARGUMENT");
                return;
            }
            if (getContext().checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                if (pendingPermissionStart != null && pendingPermissionStart != call) {
                    pendingPermissionStart.reject("Superseded by another camera start request", "CANCELLED");
                }
                pendingPermissionStart = call;
                requestPermissionForAlias("camera", call, "cameraPermissionResult");
                return;
            }
            startCapture(call, sessionId, epoch);
        });
    }

    @PermissionCallback private void cameraPermissionResult(PluginCall call) {
        main.post(() -> {
            if (pendingPermissionStart == null || pendingPermissionStart != call) return;
            PluginCall target = pendingPermissionStart;
            pendingPermissionStart = null;
            if (getContext().checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                target.reject("Camera permission is required", "PERMISSION_DENIED");
                return;
            }
            String sessionId = target.getString("sessionId");
            Integer epoch = target.getInt("connectionEpoch");
            if (sessionId == null || sessionId.isBlank() || epoch == null || epoch < 1) {
                target.reject("Active voice session is required", "INVALID_ARGUMENT");
                return;
            }
            startCapture(target, sessionId, epoch);
        });
    }

    private void startCapture(PluginCall call, String sessionId, int epoch) {
        if (!isForegroundUnlocked() || !CallAudioPlugin.protectsVoice()) {
            call.reject("Return to the active voice call to start the camera", "NOT_FOREGROUND");
            return;
        }
        SecureCredentialPlugin.DeviceConfig device;
        try {
            device = SecureCredentialPlugin.config(getContext());
        } catch (Exception error) {
            call.reject("Enroll this device first", "NOT_ENROLLED");
            return;
        }

        stopInternal("restarting", true);

        String facing = "user".equals(call.getString("facing")) ? "user" : "environment";
        boolean recordTrace = Boolean.TRUE.equals(call.getBoolean("recordTrace", false));
        String cameraId = UUID.randomUUID().toString();

        LiveCameraOverlay overlay = LiveCameraOverlay.attach(
            getActivity(),
            facing,
            new LiveCameraOverlay.Callbacks() {
                @Override public void onFlipRequested() {
                    main.post(() -> flipActive());
                }
                @Override public void onStopRequested() {
                    main.post(() -> stopInternal("user", true));
                }
                @Override public void onDetached() {
                    main.post(() -> stopInternal("indicator_unavailable", true));
                }
            }
        );
        if (overlay == null) {
            call.reject("Unable to display live camera indicator", "INDICATOR_UNAVAILABLE");
            return;
        }
        overlay.setFacing(facing, recordTrace);

        try {
            CallAudioPlugin.setCameraActive(true);
        } catch (RuntimeException error) {
            overlay.detach();
            call.reject("Unable to start camera foreground indicator", "FOREGROUND_SERVICE_DENIED");
            return;
        }

        LiveCameraSession session = new LiveCameraSession(
            getActivity(),
            getActivity(),
            overlay.previewView(),
            device,
            sessionId,
            epoch,
            cameraId,
            facing,
            recordTrace,
            new LiveCameraSession.Callbacks() {
                @Override public void onStoppedByServer(String reason) {
                    main.post(() -> {
                        if (activeSession == null || !cameraId.equals(activeSession.cameraId())) return;
                        stopInternal(reason, false, null);
                    });
                }
                @Override public void onError(String message) {
                    main.post(() -> {
                        if (activeSession == null || !cameraId.equals(activeSession.cameraId())) return;
                        PluginCall pending = pendingReadyStart;
                        pendingReadyStart = null;
                        if (pending != null) {
                            pending.reject(message != null ? message : "Unable to open camera", "CAMERA_ERROR");
                        }
                        stopInternal("error", true, message);
                    });
                }
                @Override public void onIdentityHint(JSONObject payload) {
                    if (payload == null) return;
                    main.post(() -> {
                        if (activeSession == null || !cameraId.equals(activeSession.cameraId())) return;
                        try {
                            notifyListeners("identityHint", JSObject.fromJSONObject(payload));
                        } catch (Exception ignored) {}
                    });
                }
            }
        );
        activeOverlay = overlay;
        activeSession = session;
        pendingReadyStart = call;
        session.start(() -> {
            if (activeSession != session) return;
            PluginCall pending = pendingReadyStart;
            pendingReadyStart = null;
            if (activeOverlay != null) {
                activeOverlay.setFacing(session.facing(), session.isRecordingTrace());
            }
            JSObject state = statePayload(true, session, null);
            notifyListeners("state", state);
            if (pending != null) pending.resolve(state);
        });
    }

    @PluginMethod public void switchFacing(PluginCall call) {
        main.post(() -> {
            if (activeSession == null) {
                call.reject("Camera is not active", "NOT_ACTIVE");
                return;
            }
            String nextFacing = "user".equals(call.getString("facing")) ? "user" : "environment";
            activeSession.switchFacing(nextFacing);
            if (activeOverlay != null) {
                activeOverlay.setFacing(activeSession.facing(), activeSession.isRecordingTrace());
            }
            JSObject state = statePayload(true, activeSession, null);
            notifyListeners("state", state);
            call.resolve(state);
        });
    }

    @PluginMethod public void stop(PluginCall call) {
        main.post(() -> {
            String reason = call.getString("reason", "user");
            String traceDir = stopInternal(reason, true);
            JSObject result = new JSObject();
            result.put("stopped", true);
            if (traceDir != null) result.put("traceDir", traceDir);
            call.resolve(result);
        });
    }

    @PluginMethod public void postIdentityHint(PluginCall call) {
        main.post(() -> {
            String cameraId = call.getString("cameraId");
            JSObject hint = call.getObject("hint");
            LiveCameraSession session = activeSession;
            if (cameraId == null || hint == null || session == null || !cameraId.equals(session.cameraId())) {
                JSObject out = new JSObject();
                out.put("accepted", false);
                call.resolve(out);
                return;
            }
            int faceCount = hint.optInt("faceCount", 0);
            if (faceCount < 2) {
                JSObject out = new JSObject();
                out.put("accepted", false);
                call.resolve(out);
                return;
            }
            // Strip everything except the coarse daemon wire shape so crops or boxes never leave the device.
            JSONObject wire = new JSONObject();
            try {
                wire.put("faceCount", faceCount);
                wire.put("atMs", Math.max(0L, hint.optLong("atMs", 0L)));
                if (hint.has("ownerFaceIndex") && !hint.isNull("ownerFaceIndex")) {
                    int ownerFaceIndex = hint.optInt("ownerFaceIndex", -1);
                    if (ownerFaceIndex >= 0 && ownerFaceIndex < faceCount) {
                        wire.put("ownerFaceIndex", ownerFaceIndex);
                        JSONObject ownerBox = hint.optJSONObject("ownerBox");
                        if (ownerBox != null) {
                            JSONObject cleanBox = new JSONObject();
                            cleanBox.put("xMin", ownerBox.getDouble("xMin"));
                            cleanBox.put("yMin", ownerBox.getDouble("yMin"));
                            cleanBox.put("xMax", ownerBox.getDouble("xMax"));
                            cleanBox.put("yMax", ownerBox.getDouble("yMax"));
                            wire.put("ownerBox", cleanBox);
                        }
                    }
                }
            } catch (Exception ignored) {
                JSObject out = new JSObject();
                out.put("accepted", false);
                call.resolve(out);
                return;
            }
            byte[] body = wire.toString().getBytes(StandardCharsets.UTF_8);
            io.execute(() -> {
                boolean accepted = session.postIdentityHint(body);
                JSObject out = new JSObject();
                out.put("accepted", accepted);
                call.resolve(out);
            });
        });
    }

    private void flipActive() {
        if (activeSession == null) return;
        String next = "user".equals(activeSession.facing()) ? "environment" : "user";
        activeSession.switchFacing(next);
        if (activeOverlay != null) {
            activeOverlay.setFacing(activeSession.facing(), activeSession.isRecordingTrace());
        }
        notifyListeners("state", statePayload(true, activeSession, null));
    }

    private String stopInternal(String reason, boolean notifyServer) {
        return stopInternal(reason, notifyServer, null);
    }

    private String stopInternal(String reason, boolean notifyServer, String errorMessage) {
        if (!"restarting".equals(reason)) {
            PluginCall pendingPerm = pendingPermissionStart;
            pendingPermissionStart = null;
            if (pendingPerm != null) {
                pendingPerm.reject("Camera stopped before permission completed (" + reason + ")", "CANCELLED");
            }
        }
        PluginCall pending = pendingReadyStart;
        pendingReadyStart = null;
        if (pending != null) {
            pending.reject("Camera stopped before starting (" + reason + ")", "CANCELLED");
        }
        LiveCameraSession ending = activeSession;
        LiveCameraOverlay overlay = activeOverlay;
        activeSession = null;
        activeOverlay = null;
        String traceDir = null;
        String lastFacing = ending != null ? ending.facing() : "environment";
        try {
            if (ending != null) {
                traceDir = ending.stop(notifyServer);
            }
        } finally {
            if (overlay != null) overlay.detach();
            if (ending != null) {
                try {
                    CallAudioPlugin.setCameraActive(false);
                } catch (RuntimeException ignored) {}
            }
        }
        if (ending == null) return null;
        if (!"restarting".equals(reason)) {
            JSObject event = new JSObject();
            event.put("active", false);
            event.put("facing", lastFacing);
            if (reason != null) event.put("reason", reason);
            if (errorMessage != null) event.put("error", errorMessage);
            notifyListeners("state", event);
        }
        return traceDir;
    }

    private boolean isForegroundUnlocked() {
        if (getActivity() == null || !getActivity().getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED)) {
            return false;
        }
        KeyguardManager keyguard = getContext().getSystemService(KeyguardManager.class);
        PowerManager power = getContext().getSystemService(PowerManager.class);
        return keyguard != null && !keyguard.isKeyguardLocked() && power != null && power.isInteractive();
    }

    private static JSObject statePayload(boolean active, LiveCameraSession session, String reason) {
        JSObject obj = new JSObject();
        obj.put("active", active);
        obj.put("cameraId", session.cameraId());
        obj.put("facing", session.facing());
        obj.put("recordingTrace", session.isRecordingTrace());
        if (reason != null) obj.put("reason", reason);
        return obj;
    }

    @Override protected void handleOnDestroy() {
        PluginCall pendingPerm = pendingPermissionStart;
        pendingPermissionStart = null;
        if (pendingPerm != null) {
            pendingPerm.reject("Activity destroyed before camera permission completed", "CANCELLED");
        }
        stopInternal("destroyed", true);
        if (current == this) current = null;
        io.shutdown();
    }
}
