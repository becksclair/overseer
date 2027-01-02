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
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import org.json.JSONObject;

/**
 * Live camera plugin for Android voice calls.
 *
 * Lifecycle:
 * - Off by default; starts from a tap, or when the assistant needs it for what the owner asked,
 *   during an active foreground voice call.
 * - Requires visible on-screen preview overlay and ongoing camera foreground notification.
 * - The page restores an interrupted view after screen lock or app backgrounding on the same call.
 * - Stops on call end, overlay detachment, notification stop action, or server 409/403.
 */
@CapacitorPlugin(
    name = "LiveCamera",
    permissions = @Permission(alias = "camera", strings = Manifest.permission.CAMERA)
)
public final class LiveCameraPlugin extends Plugin {
    static final int MAX_WIRE_FACE_COUNT = 32;
    private static volatile LiveCameraPlugin current;
    private static final OkHttpClient CHECK_CLIENT = DaemonAddresses.client()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(5, TimeUnit.SECONDS)
        .retryOnConnectionFailure(false)
        .build();

    private static final OkHttpClient PROFILE_CLIENT = CHECK_CLIENT.newBuilder()
        .followRedirects(false)
        .build();

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private LiveCameraSession activeSession;
    private LiveCameraOverlay activeOverlay;
    private PluginCall pendingPermissionStart;
    private Ready pendingReadyStart;

    /** Who waits for a camera that is being opened. */
    private interface Ready {
        void ready(JSObject state);
        void refused(String message, String code);
    }

    private final PhotoBooth.Camera photoCamera = new PhotoBooth.Camera() {
        @Override public void on(String sessionId, int epoch, String facing, BooleanSupplier wanted,
                Consumer<String> done) {
            turnOn(sessionId, epoch, facing, wanted, done);
        }
        @Override public void off() { stopInternal("assistant", true); }
        @Override public LiveCameraSession session() { return activeSession; }
        @Override public LiveCameraOverlay overlay() { return activeOverlay; }
        @Override public void lensChanged() { showLens(); }
    };
    private PhotoBooth booth;

    static boolean handles(PhoneAction action) {
        return PhotoRequest.USE.equals(action.kind()) || PhotoRequest.TAKE.equals(action.kind());
    }

    /** Takes back a photo that is still to come, also one that waits for the permission. */
    static boolean stopPhoto() {
        return current != null && current.booth != null && current.booth.stop();
    }

    /** Opening needs the app in front. Turning it off can also cancel a pending resume. */
    static void photo(String sessionId, int epoch, PhoneAction action, BooleanSupplier isCurrent, Consumer<JSObject> reply) {
        LiveCameraPlugin plugin = current;
        if (plugin == null) {
            reply.accept(PhoneActions.unavailable("The camera is not available in this app."));
            return;
        }
        if (plugin.booth == null) plugin.booth = new PhotoBooth(plugin.getContext(), plugin.photoCamera);
        plugin.booth.run(sessionId, epoch, action, isCurrent, reply);
    }

    private void turnOn(String sessionId, int epoch, String facing, BooleanSupplier wanted, Consumer<String> done) {
        // A camera that is already opening belongs to a tap a moment ago.
        if (activeSession != null && activeSession.sessionId().equals(sessionId) && pendingReadyStart == null) {
            done.accept(null);
            return;
        }
        if (!CallAudioPlugin.protectsVoice()) {
            done.accept("The camera works only in a voice call on this phone.");
            return;
        }
        if (getContext().checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            ((MainActivity) getActivity()).requestCamera(granted -> {
                if (!wanted.getAsBoolean()) return;
                if (granted) turnOn(sessionId, epoch, facing, wanted, done);
                else done.accept("The owner has not allowed Overseer to use the camera.");
            });
            return;
        }
        startCapture(sessionId, epoch, facing == null ? "environment" : facing, false, true, new Ready() {
            @Override public void ready(JSObject state) { done.accept(null); }
            @Override public void refused(String message, String code) { done.accept(message); }
        });
    }

    @Override public void load() {
        current = this;
    }

    static void stopFromSystem(String reason) {
        LiveCameraPlugin plugin = current;
        if (plugin == null) return;
        Runnable stop = () -> {
            // A request can wait for the permission before there is any camera to stop.
            if (plugin.booth != null) plugin.booth.cameraStopped(reason);
            plugin.stopInternal(reason, true, null);
        };
        if (Looper.myLooper() == Looper.getMainLooper()) stop.run();
        else plugin.main.post(stop);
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
            startFromPage(call, sessionId, epoch);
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
            startFromPage(target, sessionId, epoch);
        });
    }

    private void startFromPage(PluginCall call, String sessionId, int epoch) {
        startCapture(sessionId, epoch, "user".equals(call.getString("facing")) ? "user" : "environment",
            Boolean.TRUE.equals(call.getBoolean("recordTrace", false)), false, new Ready() {
                @Override public void ready(JSObject state) { call.resolve(state); }
                @Override public void refused(String message, String code) { call.reject(message, code); }
            });
    }

    private void startCapture(String sessionId, int epoch, String facing, boolean recordTrace, boolean byAssistant, Ready call) {
        if (!isForegroundUnlocked() || !CallAudioPlugin.protectsVoice()) {
            call.refused("Return to the active voice call to start the camera", "NOT_FOREGROUND");
            return;
        }
        SecureCredentialPlugin.DeviceConfig device;
        try {
            device = SecureCredentialPlugin.config(getContext());
        } catch (Exception error) {
            call.refused("Enroll this device first", "NOT_ENROLLED");
            return;
        }

        stopInternal("restarting", true);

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
            call.refused("Unable to display live camera indicator", "INDICATOR_UNAVAILABLE");
            return;
        }
        overlay.setFacing(facing, recordTrace);

        try {
            CallAudioPlugin.setCameraActive(true);
        } catch (RuntimeException error) {
            overlay.detach();
            call.refused("Unable to start camera foreground indicator", "FOREGROUND_SERVICE_DENIED");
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
                        Ready pending = pendingReadyStart;
                        pendingReadyStart = null;
                        if (pending != null) {
                            pending.refused(message != null ? message : "Unable to open camera", "CAMERA_ERROR");
                        }
                        stopInternal("error", true, message);
                    });
                }
                @Override public void onOwnerTrackLost() {
                    if (Looper.myLooper() == Looper.getMainLooper()) {
                        overlay.clearOwnerTrack();
                    } else {
                        main.post(overlay::clearOwnerTrack);
                    }
                }
                @Override public void onIdentityHint(JSONObject payload) {
                    if (payload == null) return;
                    main.post(() -> {
                        if (activeSession == null || !activeSession.isActiveCamera(cameraId)) return;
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
            Ready pending = pendingReadyStart;
            pendingReadyStart = null;
            if (activeOverlay != null) {
                activeOverlay.setFacing(session.facing(), session.isRecordingTrace());
            }
            JSObject state = statePayload(true, session, null);
            // The page ends a camera that it did not start, unless it hears who did.
            if (byAssistant) state.put("startedBy", "assistant");
            notifyListeners("state", state);
            if (pending != null) pending.ready(state);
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

    @PluginMethod public void loadOwnerProfile(PluginCall call) {
        main.post(() -> {
            String cameraId = call.getString("cameraId");
            LiveCameraSession session = activeSession;
            if (session == null || !session.isActiveCamera(cameraId)) {
                call.resolve(new JSObject().put("profile", JSONObject.NULL));
                return;
            }
            io.execute(() -> {
                JSONObject result;
                try {
                    result = session.loadOwnerProfile(PROFILE_CLIENT, cameraId);
                } catch (Exception ignored) {
                    call.reject("Owner profile unavailable", "PROFILE_UNAVAILABLE");
                    return;
                }
                main.post(() -> {
                    boolean stillActive = activeSession == session && session.isActiveCamera(cameraId);
                    if (stillActive && result == null) session.revokeOwnerTrack();
                    JSObject response = new JSObject().put("profile", JSONObject.NULL);
                    if (stillActive && result != null) {
                        response.put("profile", result.opt("profile"));
                        response.put("revision", result.optString("revision"));
                    }
                    call.resolve(response);
                });
            });
        });
    }

    /**
     * Draws the matched owner's reticle for a frame this camera reported in {@code identityHint}, or
     * clears it when {@code box} is missing. Resolves {@code applied: false} for stale requests.
     */
    @PluginMethod public void showOwnerTrack(PluginCall call) {
        OwnerTrackGate.Request request = OwnerTrackGate.parse(call.getData());
        if (request == null) {
            call.reject("Invalid owner track", "INVALID_ARGUMENT");
            return;
        }
        main.post(() -> {
            LiveCameraSession session = activeSession;
            LiveCameraOverlay overlay = activeOverlay;
            OwnerTrackGate.Decision decision = OwnerTrackGate.Decision.IGNORED;
            if (session != null && overlay != null) {
                if (getContext().checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    decision = session.resolveOwnerTrack(call.getString("cameraId"), request);
                } else {
                    session.revokeOwnerTrack();
                }
            }
            switch (decision.action()) {
                case SHOW -> overlay.showOwnerTrack(decision);
                case CLEAR -> overlay.clearOwnerTrack();
                case IGNORE -> {}
            }
            call.resolve(new JSObject().put("applied", decision.action() != OwnerTrackGate.Action.IGNORE));
        });
    }

    @PluginMethod public void postIdentityHint(PluginCall call) {
        main.post(() -> {
            String cameraId = call.getString("cameraId");
            JSObject hint = call.getObject("hint");
            LiveCameraSession session = activeSession;
            if (hint == null || session == null || !session.isActiveCamera(cameraId)) {
                JSObject out = new JSObject();
                out.put("accepted", false);
                call.resolve(out);
                return;
            }
            JSONObject wire = sanitizeIdentityHintWirePayload(hint);
            if (wire == null) {
                JSObject out = new JSObject();
                out.put("accepted", false);
                call.resolve(out);
                return;
            }
            String revision = call.getString("revision");
            if ("lost".equals(wire.opt("kind")) && revision != null) {
                call.resolve(new JSObject().put("accepted", false));
                return;
            }
            byte[] body = wire.toString().getBytes(StandardCharsets.UTF_8);
            io.execute(() -> {
                LiveCameraSession.HintResult result = session.postIdentityHint(body, revision);
                if (result == LiveCameraSession.HintResult.DENIED) session.revokeOwnerTrack();
                JSObject out = new JSObject();
                out.put("accepted", result == LiveCameraSession.HintResult.ACCEPTED);
                out.put("denied", result == LiveCameraSession.HintResult.DENIED);
                call.resolve(out);
            });
        });
    }

    /**
     * Allowlists and validates the coarse daemon identity-hint wire payload, stripping crops,
     * boxes, embeddings, and any extra keys. Returns {@code null} when the base hint is invalid,
     * and omits only a malformed {@code ownerBox} without dropping an otherwise valid hint.
     *
     * <p>{@code kind} is optional. A {@code match} must name the owner's face. A {@code lost} hint
     * reports that an earlier match ended, so it carries only a zero face count and its time.
     */
    static JSONObject sanitizeIdentityHintWirePayload(JSONObject hint) {
        if (hint == null) return null;
        Object rawFaceCount = hint.opt("faceCount");
        if (!(rawFaceCount instanceof Number)) return null;
        double faceCountD = ((Number) rawFaceCount).doubleValue();
        if (!Double.isFinite(faceCountD) || Math.rint(faceCountD) != faceCountD) return null;
        int faceCount = (int) faceCountD;
        Object kind = hint.isNull("kind") ? null : hint.opt("kind");
        boolean lost = "lost".equals(kind);
        if (kind != null && !lost && !"match".equals(kind)) return null;
        if (faceCount < (lost ? 0 : 1) || faceCount > (lost ? 0 : MAX_WIRE_FACE_COUNT)) return null;
        if (lost && (hint.isNull("atMs") || !hint.isNull("ownerFaceIndex") || !hint.isNull("ownerBox"))) {
            return null;
        }

        long atMs = 0L;
        if (hint.has("atMs") && !hint.isNull("atMs")) {
            Object rawAtMs = hint.opt("atMs");
            if (!(rawAtMs instanceof Number)) return null;
            double atMsD = ((Number) rawAtMs).doubleValue();
            if (!Double.isFinite(atMsD) || atMsD < 0.0 || atMsD > (double) Long.MAX_VALUE) {
                return null;
            }
            atMs = (long) atMsD;
        }

        JSONObject wire = new JSONObject();
        try {
            wire.put("faceCount", faceCount);
            wire.put("atMs", atMs);
            if (kind != null) wire.put("kind", kind);
            if (hint.has("ownerFaceIndex") && !hint.isNull("ownerFaceIndex")) {
                Object rawIdx = hint.opt("ownerFaceIndex");
                if (rawIdx instanceof Number) {
                    double idxD = ((Number) rawIdx).doubleValue();
                    if (Double.isFinite(idxD) && Math.rint(idxD) == idxD) {
                        int ownerFaceIndex = (int) idxD;
                        if (ownerFaceIndex >= 0 && ownerFaceIndex < faceCount) {
                            wire.put("ownerFaceIndex", ownerFaceIndex);
                            JSONObject cleanBox = sanitizeOwnerBox(hint.optJSONObject("ownerBox"));
                            if (cleanBox != null) {
                                wire.put("ownerBox", cleanBox);
                            }
                        }
                    }
                }
            }
            boolean needsOwner = faceCount == 1 || "match".equals(kind);
            if (needsOwner && !wire.has("ownerFaceIndex")) return null;
            return wire;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static JSONObject sanitizeOwnerBox(JSONObject ownerBox) {
        OwnerFaceIdentityDetector.NormalizedBox box =
            OwnerFaceIdentityDetector.NormalizedBox.fromJson(ownerBox);
        if (box == null) return null;
        try {
            JSONObject cleanBox = new JSONObject();
            cleanBox.put("xMin", box.xMin());
            cleanBox.put("yMin", box.yMin());
            cleanBox.put("xMax", box.xMax());
            cleanBox.put("yMax", box.yMax());
            return cleanBox;
        } catch (Exception ignored) {
            return null;
        }
    }

    private void flipActive() {
        if (activeSession == null) return;
        String next = "user".equals(activeSession.facing()) ? "environment" : "user";
        activeSession.switchFacing(next);
        showLens();
    }

    private void showLens() {
        if (activeSession == null) return;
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
        Ready pending = pendingReadyStart;
        pendingReadyStart = null;
        if (pending != null) {
            pending.refused("Camera stopped before starting (" + reason + ")", "CANCELLED");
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
        // A stop from the notification or the assistant may arrive after Android paused the camera.
        if (ending == null && !"notification".equals(reason) && !"assistant".equals(reason)) return null;
        if (!"restarting".equals(reason)) {
            if (booth != null) booth.cameraStopped(reason == null ? "" : reason);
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
