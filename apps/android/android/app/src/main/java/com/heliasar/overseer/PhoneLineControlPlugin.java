package com.heliasar.overseer;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.time.Instant;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.BooleanSupplier;
import java.util.function.Supplier;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Capacitor plugin exposing Redmi phone-line call control, {@code ROLE_DIALER} opt-in/revert,
 * 2-ring auto-answer configuration, and status bridging over the process-level
 * {@link PhoneLineCallController} and {@link PhoneLineDaemonTransport}.
 */
@CapacitorPlugin(
    name = "PhoneLineControl",
    permissions = {
        @Permission(
            alias = "phoneLine",
            strings = {
                Manifest.permission.READ_PHONE_STATE,
                Manifest.permission.CALL_PHONE,
                Manifest.permission.ANSWER_PHONE_CALLS,
                Manifest.permission.READ_CALL_LOG,
            }
        ),
    }
)
public final class PhoneLineControlPlugin extends Plugin {
    private final Handler main = new Handler(Looper.getMainLooper());
    // Separate HTTP executors so stalled call-state uploads never block command acks.
    private final ExecutorService stateUploadExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "overseer-phone-plugin-state");
        t.setDaemon(true);
        return t;
    });
    private final ExecutorService ackUploadExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "overseer-phone-plugin-ack");
        t.setDaemon(true);
        return t;
    });

    private PhoneLineCallController controller;
    private volatile String lastEmittedProtocolKey;
    private volatile Boolean lastObservedDialerRoleHeld;

    private final PhoneLineCallController.StateListener stateListener =
        (callState, autoAnswer, muted, endpoints, activeEndpoint) -> {
            String key = callState.protocolContentKey();
            if (key.equals(lastEmittedProtocolKey)) return;
            lastEmittedProtocolKey = key;
            try {
                JSObject payload = JSObject.fromJSONObject(callState.toProtocolJson());
                notifyListeners("callStateChanged", payload);
            } catch (JSONException ignored) {
                // Validated snapshots always serialize cleanly.
            }
        };

    private final PhoneLineDaemonTransport.StreamObserver streamObserver = (state, reason) -> {
        JSObject status = new JSObject().put("state", state);
        if (reason != null && !reason.isBlank()) status.put("reason", reason);
        notifyListeners("commandStreamStatus", status);
    };

    private final PhoneLineCallController.TelemetryListener telemetryListener =
        new PhoneLineCallController.TelemetryListener() {
            @Override
            public void onDeviceHealthChanged(PhoneLineReadinessGate.ReadinessSnapshot health) {
                if (health == null) return;
                try {
                    notifyListeners("deviceHealthChanged", JSObject.fromJSONObject(health.toDeviceHealthJson()));
                } catch (JSONException ignored) {
                    // Validated health snapshots always serialize cleanly.
                }
            }

            @Override
            public void onReadinessAlert(String eventType, JSONObject alertPayload) {
                if (alertPayload == null) return;
                try {
                    notifyListeners("readinessAlert", JSObject.fromJSONObject(alertPayload));
                } catch (JSONException ignored) {
                    // Validated alert payloads always serialize cleanly.
                }
            }

            @Override
            public void onCallLatencyMetrics(PhoneLineDuplexMonitor.LatencyMetricsSnapshot metrics) {
                if (metrics == null) return;
                try {
                    notifyListeners("callLatencyMetrics", JSObject.fromJSONObject(metrics.toProtocolJson()));
                } catch (JSONException ignored) {
                    // Validated latency snapshots always serialize cleanly.
                }
            }
        };

    @Override
    public void load() {
        controller = PhoneLineCallController.getInstance(getContext());
        lastObservedDialerRoleHeld = PhoneLineCallController.isDialerRoleHeld(getContext());
        controller.addListener(stateListener);
        controller.addTelemetryListener(telemetryListener);
        controller.daemonTransport().setObserver(streamObserver);
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (controller == null) return;
        boolean heldNow = PhoneLineCallController.isDialerRoleHeld(getContext());
        if (lastObservedDialerRoleHeld == null || lastObservedDialerRoleHeld != heldNow) {
            lastObservedDialerRoleHeld = heldNow;
            controller.onDialerRoleStateChanged();
            notifyListeners("dialerRoleChanged", dialerRoleStatusObject());
        }
        // Android can refuse the standby in the background. On the screen it is always allowed.
        controller.syncStandby();
    }

    @Override
    protected void handleOnDestroy() {
        if (controller != null) {
            controller.removeListener(stateListener);
            controller.removeTelemetryListener(telemetryListener);
            controller.daemonTransport().setObserver(null);
            // Keep native daemon transport alive if ROLE_DIALER is held OR outbound companion mode
            // is enabled; only stop it when neither mode is active.
            if (!controller.isPhoneLineTransportEligible()) {
                controller.daemonTransport().stop();
            }
        }
        stateUploadExecutor.shutdownNow();
        ackUploadExecutor.shutdownNow();
    }

    @PluginMethod
    public void getDialerRoleStatus(PluginCall call) {
        call.resolve(dialerRoleStatusObject());
    }

    @PluginMethod
    public void requestDialerRole(PluginCall call) {
        main.post(() -> {
            Activity activity = getActivity();
            if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
                call.reject("Open Overseer to request default phone app role.", "UNAVAILABLE");
                return;
            }
            if (PhoneLineCallController.isDialerRoleHeld(getContext())) {
                controller.onDialerRoleStateChanged();
                call.resolve(dialerRoleStatusObject());
                return;
            }
            Intent intent = PhoneLineCallController.createRequestDialerRoleIntent(getContext());
            try {
                startActivityForResult(call, intent, "dialerRoleResult");
            } catch (RuntimeException error) {
                call.reject("Could not launch default dialer role prompt.", "UNAVAILABLE", error);
            }
        });
    }

    @ActivityCallback
    private void dialerRoleResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        lastObservedDialerRoleHeld = PhoneLineCallController.isDialerRoleHeld(getContext());
        controller.onDialerRoleStateChanged();
        JSObject status = dialerRoleStatusObject();
        notifyListeners("dialerRoleChanged", status);
        call.resolve(status);
    }

    @PluginMethod
    public void openDefaultAppsSettings(PluginCall call) {
        main.post(() -> {
            Activity activity = getActivity();
            if (activity == null || activity.isFinishing() || activity.isDestroyed()
                    || !PhoneLineCallController.openDefaultAppsSettings(activity)) {
                call.reject("Default apps settings could not be opened.", "UNAVAILABLE");
                return;
            }
            call.resolve(dialerRoleStatusObject());
        });
    }

    @PluginMethod
    public void getPhonePermissionsStatus(PluginCall call) {
        call.resolve(phonePermissionsObject());
    }

    @PluginMethod
    public void requestPhonePermissions(PluginCall call) {
        requestPermissionForAlias("phoneLine", call, "phonePermissionsResult");
    }

    @PermissionCallback
    private void phonePermissionsResult(PluginCall call) {
        if (controller != null) {
            controller.ensureTelephonyFallbackRegistered();
        }
        call.resolve(phonePermissionsObject());
    }

    @PluginMethod
    public void getCallState(PluginCall call) {
        try {
            PhoneLineCallState.Snapshot snap = controller.currentCallState();
            call.resolve(JSObject.fromJSONObject(snap.toProtocolJson()));
        } catch (JSONException error) {
            call.reject("Failed to serialize call state", "INTERNAL", error);
        }
    }

    @PluginMethod
    public void configureAutoAnswer(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled", false);
        Integer rings = call.getInt("answerRingDelay", PhoneLineAutoAnswerScheduler.DEFAULT_ANSWER_RING_DELAY);
        PhoneLineAutoAnswerScheduler.Snapshot snap = controller.configureAutoAnswer(
            Boolean.TRUE.equals(enabled),
            rings != null ? rings : PhoneLineAutoAnswerScheduler.DEFAULT_ANSWER_RING_DELAY
        );
        JSObject result = new JSObject();
        result.put("enabled", snap.enabled());
        result.put("answerRingDelay", snap.answerRingDelay());
        result.put("delayMs", snap.delayMs());
        result.put("pendingCallId", snap.pendingCallId());
        call.resolve(result);
    }

    @PluginMethod
    public void getNativeAudioStatus(PluginCall call) {
        try {
            PhoneLineNativeAudioCapability.Status status = controller.getNativeAudioStatus();
            call.resolve(JSObject.fromJSONObject(status.toPluginJson()));
        } catch (JSONException error) {
            call.reject("Failed to serialize native audio status", "INTERNAL", error);
        }
    }

    @PluginMethod
    public void requestShizukuPermission(PluginCall call) {
        main.post(() -> controller.requestShizukuPermission(status -> {
            try {
                call.resolve(JSObject.fromJSONObject(status.toPluginJson()));
            } catch (JSONException error) {
                call.reject("Failed to serialize native audio status", "INTERNAL", error);
            }
        }));
    }

    /** Opens Shizuku, or its page in the store if this phone does not have it yet. */
    @PluginMethod
    public void openShizuku(PluginCall call) {
        main.post(() -> {
            Activity activity = getActivity();
            if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
                call.reject("Open Overseer first.", "UNAVAILABLE");
                return;
            }
            String shizuku = PhoneLineNativeAudioCapability.SHIZUKU_MANAGER_PACKAGE;
            Intent open = activity.getPackageManager().getLaunchIntentForPackage(shizuku);
            if (open == null) {
                open = new Intent(
                    Intent.ACTION_VIEW,
                    Uri.parse("https://play.google.com/store/apps/details?id=" + shizuku)
                );
            }
            try {
                activity.startActivity(open);
                call.resolve();
            } catch (ActivityNotFoundException | SecurityException error) {
                call.reject("Shizuku could not be opened.", "UNAVAILABLE", error);
            }
        });
    }

    @PluginMethod
    public void openAirplaneModeSettings(PluginCall call) {
        main.post(() -> {
            Activity activity = getActivity();
            try {
                if (activity == null) throw new ActivityNotFoundException();
                activity.startActivity(new Intent(Settings.ACTION_AIRPLANE_MODE_SETTINGS));
                call.resolve();
            } catch (ActivityNotFoundException | SecurityException error) {
                call.reject("The settings could not be opened.", "UNAVAILABLE", error);
            }
        });
    }

    @PluginMethod
    public void configureAudioBackend(PluginCall call) {
        String backend = call.getString("backend", PhoneLineNativeAudioCapability.BACKEND_AUTO);
        try {
            PhoneLineNativeAudioCapability.Status status = controller.configureAudioBackend(backend);
            call.resolve(JSObject.fromJSONObject(status.toPluginJson()));
        } catch (JSONException error) {
            call.reject("Failed to serialize native audio status", "INTERNAL", error);
        }
    }

    @PluginMethod
    public void getCompanionStatus(PluginCall call) {
        call.resolve(companionStatusObject(controller.getCompanionStatus()));
    }

    @PluginMethod
    public void getDeviceHealth(PluginCall call) {
        try {
            PhoneLineReadinessGate.ReadinessSnapshot health = controller.getDeviceHealthSnapshot();
            call.resolve(JSObject.fromJSONObject(health.toDeviceHealthJson()));
        } catch (JSONException error) {
            call.reject("Failed to serialize device health status", "INTERNAL", error);
        }
    }

    @PluginMethod
    public void getLastCallLatencyMetrics(PluginCall call) {
        PhoneLineDuplexMonitor.LatencyMetricsSnapshot metrics = controller.lastCallLatencyMetrics();
        if (metrics == null) {
            call.resolve(new JSObject().put("metrics", JSONObject.NULL));
            return;
        }
        try {
            call.resolve(new JSObject().put("metrics", JSObject.fromJSONObject(metrics.toProtocolJson())));
        } catch (JSONException error) {
            call.reject("Failed to serialize call latency metrics", "INTERNAL", error);
        }
    }

    @PluginMethod
    public void followDeviceRole(PluginCall call) {
        controller.applyRemoteDeviceRole(call.getString("role"));
        call.resolve(companionStatusObject(controller.getCompanionStatus()));
    }

    @PluginMethod
    public void configureAllowBluetoothListenIn(PluginCall call) {
        Boolean allow = call.getBoolean("allow", false);
        boolean applied = controller.configureAllowBluetoothListenIn(Boolean.TRUE.equals(allow));
        call.resolve(new JSObject().put("allowBluetoothListenIn", applied));
    }

    private BooleanSupplier currentPairing() {
        String pairing = SecureCredentialPlugin.pairing(getContext());
        return () -> controller.daemonTransport().current(pairing);
    }

    private Runnable pairedCommand(PluginCall call, Supplier<PhoneLineCallController.CommandOutcome> command) {
        BooleanSupplier current = currentPairing();
        return () -> resolveOutcome(call, current.getAsBoolean()
            ? command.get()
            : PhoneLineCallController.CommandOutcome.failure("Pairing changed"));
    }

    @PluginMethod
    public void takeOverCall(PluginCall call) {
        String callId = call.getString("callId");
        String reason = call.getString("reason");
        controller.executeControlAsync(pairedCommand(call, () -> controller.takeOverCall(callId, reason)));
    }

    @PluginMethod
    public void answer(PluginCall call) {
        String callId = call.getString("callId");
        controller.executeControlAsync(pairedCommand(call, () -> controller.answerCall(callId, false)));
    }

    @PluginMethod
    public void endCall(PluginCall call) {
        String callId = call.getString("callId");
        String reason = call.getString("reason");
        controller.executeControlAsync(pairedCommand(call, () -> controller.endCall(callId, reason, false)));
    }

    @PluginMethod
    public void placeCall(PluginCall call) {
        String phoneNumber = call.getString("phoneNumber");
        controller.executeControlAsync(pairedCommand(call, () -> controller.placeCall(phoneNumber, false)));
    }

    @PluginMethod
    public void sendDtmf(PluginCall call) {
        String callId = call.getString("callId");
        String digits = call.getString("digits");
        Integer pauseMs = call.getInt("pauseMs", PhoneLineDtmfPlayer.DEFAULT_PAUSE_MS);
        int resolvedPause = pauseMs != null ? pauseMs : PhoneLineDtmfPlayer.DEFAULT_PAUSE_MS;
        boolean asTone = PhoneLineDtmfPlayer.SENT_AS_AUDIO_TONE.equals(call.getString("sendAs"));
        controller.executeDtmfAsync(callId, digits, resolvedPause, asTone, currentPairing(), result -> {
            JSObject out = new JSObject();
            out.put("ok", result.ok());
            if (!result.digitsSent().isEmpty()) {
                out.put("dtmfDigitsSent", result.digitsSent());
            }
            if (result.sentAs() != null) {
                out.put("dtmfSentAs", result.sentAs());
            }
            if (result.error() != null) {
                out.put("error", PhoneLineDaemonTransport.sanitizeError(result.error()));
            }
            out.put("timestamp", Instant.now().toString());
            call.resolve(out);
        });
    }

    @PluginMethod
    public void routeAudioToUsbHeadset(PluginCall call) {
        String route = call.getString("route", PhoneLineAudioRouteSelector.ROUTE_USB_HEADSET);
        // Dedicated audio-route executor so 3 s CallEndpoint waits never block endCall/answer.
        controller.executeAudioRouteAsync(pairedCommand(call, () -> controller.routeAudio(route, false)));
    }

    @PluginMethod
    public void postCallStateToDaemon(PluginCall call) {
        String pairing = SecureCredentialPlugin.pairing(getContext());
        JSObject data = call.getData();
        stateUploadExecutor.execute(() -> {
            try {
                JSONObject response = controller.daemonTransport().postCallStateSync(pairing, new JSONObject(data.toString()));
                call.resolve(JSObject.fromJSONObject(response));
            } catch (Exception error) {
                call.reject("Failed to post call state to daemon", "TRANSPORT_ERROR", error);
            }
        });
    }

    @PluginMethod
    public void postCommandAckToDaemon(PluginCall call) {
        String pairing = SecureCredentialPlugin.pairing(getContext());
        JSObject data = call.getData();
        ackUploadExecutor.execute(() -> {
            try {
                JSONObject response = controller.daemonTransport().postCommandAckSync(pairing, new JSONObject(data.toString()));
                call.resolve(JSObject.fromJSONObject(response));
            } catch (Exception error) {
                call.reject("Failed to post command ack to daemon", "TRANSPORT_ERROR", error);
            }
        });
    }

    @PluginMethod
    public void connectCommandStream(PluginCall call) {
        if (!controller.isPhoneLineTransportEligible()) {
            call.reject(
                "ROLE_DIALER or Outbound Companion mode is required to connect the phone-line command stream.",
                "DIALER_ROLE_REQUIRED"
            );
            return;
        }
        controller.daemonTransport().start();
        // Signal to TypeScript PhoneLineController that native PhoneLineDaemonTransport owns
        // call-state uploads and command execution so JS never sends duplicate competing POSTs.
        call.resolve(new JSObject().put("started", true).put("nativeManaged", true));
    }

    @PluginMethod
    public void disconnectCommandStream(PluginCall call) {
        controller.daemonTransport().stop();
        call.resolve(new JSObject().put("stopped", true));
    }

    private void resolveOutcome(PluginCall call, PhoneLineCallController.CommandOutcome outcome) {
        JSObject out = new JSObject();
        out.put("ok", outcome.ok());
        if (outcome.callId() != null) out.put("callId", outcome.callId());
        if (outcome.error() != null) out.put("error", PhoneLineDaemonTransport.sanitizeError(outcome.error()));
        out.put("timestamp", Instant.now().toString());
        call.resolve(out);
    }

    private JSObject dialerRoleStatusObject() {
        PhoneLineCallController.DialerRoleStatus status = controller.dialerRoleStatus();
        JSObject out = new JSObject();
        out.put("available", status.available());
        out.put("held", status.held());
        out.put("inCallServiceBound", status.inCallServiceBound());
        out.put("defaultDialerPackage", status.defaultDialerPackage());
        return out;
    }

    private JSObject companionStatusObject(PhoneLineCallController.CompanionStatus status) {
        JSObject out = new JSObject();
        out.put("companionModeEnabled", status.companionModeEnabled());
        out.put("deviceRole", status.deviceRole());
        out.put("roleConflict", status.roleConflict());
        out.put("allowBluetoothListenIn", status.allowBluetoothListenIn());
        out.put("activeCompanionCall", status.activeCompanionCall());
        if (status.activeCompanionCallId() != null) {
            out.put("activeCompanionCallId", status.activeCompanionCallId());
        } else {
            out.put("activeCompanionCallId", JSONObject.NULL);
        }
        out.put("waitingDeviceRole", status.waitingDeviceRole());
        out.put("manualFallbackActive", status.manualFallbackActive());
        if (status.manualFallbackReason() != null) {
            out.put("manualFallbackReason", status.manualFallbackReason());
        } else {
            out.put("manualFallbackReason", JSONObject.NULL);
        }
        return out;
    }

    private JSObject phonePermissionsObject() {
        JSObject out = new JSObject();
        for (String[] entry : List.of(
            new String[] {"readPhoneState", Manifest.permission.READ_PHONE_STATE},
            new String[] {"callPhone", Manifest.permission.CALL_PHONE},
            new String[] {"answerPhoneCalls", Manifest.permission.ANSWER_PHONE_CALLS},
            new String[] {"readCallLog", Manifest.permission.READ_CALL_LOG}
        )) {
            boolean granted = getContext().checkSelfPermission(entry[1]) == PackageManager.PERMISSION_GRANTED;
            out.put(entry[0], granted);
        }
        return out;
    }
}
