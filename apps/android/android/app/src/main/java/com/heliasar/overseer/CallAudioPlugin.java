package com.heliasar.overseer;

import android.Manifest;
import android.app.Service;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import androidx.lifecycle.Lifecycle;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(name = "CallAudio", permissions =
    @Permission(alias = "notifications", strings = Manifest.permission.POST_NOTIFICATIONS))
public final class CallAudioPlugin extends Plugin {
    // The service and activity are in the same process. All ownership transitions run on its main looper.
    private static volatile CallAudioPlugin current;
    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile String callId;
    private String awaitingRendererStop;
    private PluginCall pendingStart;
    private volatile VoiceCallService service;
    private CallAudioDevices devices;
    private boolean interrupted;

    @Override public void load() { current = this; }

    static boolean protectsVoice() {
        CallAudioPlugin owner = current;
        return owner != null && owner.service != null;
    }
    static boolean callInProgress() {
        CallAudioPlugin owner = current;
        return owner != null && (owner.callId != null || owner.awaitingRendererStop != null);
    }

    static boolean owns(VoiceCallService service) { return current != null && current.service == service; }

    static boolean ownsCall(String id) {
        CallAudioPlugin owner = current;
        return id != null && owner != null && owner.service != null && id.equals(owner.callId);
    }

    static void controlRefused(String id) {
        CallAudioPlugin owner = current;
        if (id != null && owner != null)
            owner.main.post(() -> {
                if (current == owner && id.equals(owner.callId)) owner.endExternally();
            });
    }

    static boolean isInterrupted(String id) { return ownsCall(id) && current.interrupted; }

    @PluginMethod public void start(PluginCall call) {
        main.post(() -> {
            if (!BuildConfig.DEBUG && ReleaseUpdates.installInProgress(getContext())) {
                call.reject("Overseer is installing an update");
                return;
            }
            String id = call.getString("id");
            if (id == null || id.isBlank() || callId != null || awaitingRendererStop != null ||
                !getActivity().getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED)) {
                call.reject("Start call audio with the app open");
                return;
            }
            if (getContext().checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                call.reject("Microphone access is required for call audio");
                return;
            }
            callId = id;
            pendingStart = call;
            try {
                // The visible activity starts this service. It promotes itself before granting background ownership.
                getContext().startService(new Intent(getContext(), VoiceCallService.class).putExtra("callId", id));
            } catch (RuntimeException error) {
                release("Unable to start Android call audio");
            }
        });
    }

    static void serviceStarted(VoiceCallService service, String id) {
        CallAudioPlugin owner = current;
        if (owner == null || id == null || !id.equals(owner.callId) || owner.pendingStart == null) return;
        if (!owner.getActivity().getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED)) {
            owner.release("Return to Overseer to start call audio");
            return;
        }
        try {
            service.promote(id);
            owner.service = service;
            owner.devices = new CallAudioDevices(service, change -> {
                if (id.equals(owner.callId)) owner.focusChanged(change);
            }, () -> {
                if (id.equals(owner.callId)) owner.emitState();
            });
            owner.devices.start();
            JSObject initial = owner.state();
            PluginCall started = owner.pendingStart;
            owner.pendingStart = null;
            started.resolve(initial);
        } catch (RuntimeException error) {
            owner.release("Android call audio failed: " + error.getMessage());
        }
    }

    @PluginMethod public void offerNotifications(PluginCall call) {
        main.post(() -> {
            if (Build.VERSION.SDK_INT < 33 ||
                getContext().checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED ||
                getContext().getSharedPreferences("call-audio", 0).getBoolean("offered-notifications", false)) {
                call.resolve();
                return;
            }
            getContext().getSharedPreferences("call-audio", 0).edit().putBoolean("offered-notifications", true).apply();
            requestPermissionForAlias("notifications", call, "notificationDecision");
        });
    }

    @PermissionCallback private void notificationDecision(PluginCall call) {
        HandoffWorker.sync(getContext());
        call.resolve();
    }

    @PluginMethod public void selectRoute(PluginCall call) {
        main.post(() -> {
            if (callId == null || !callId.equals(call.getString("id")) || devices == null) {
                call.reject("Call audio has ended");
                return;
            }
            try {
                devices.select(call.getString("route"));
                call.resolve(state());
            } catch (RuntimeException error) {
                emitState();
                call.reject(error.getMessage());
            }
        });
    }

    @PluginMethod public void stop(PluginCall call) {
        main.post(() -> {
            String id = call.getString("id");
            if (id != null && id.equals(awaitingRendererStop)) awaitingRendererStop = null;
            if (id != null && id.equals(callId)) release("Call ended while starting audio");
            call.resolve();
        });
    }

    private JSObject state() {
        JSObject result = devices.snapshot();
        result.put("id", callId);
        result.put("interrupted", interrupted);
        return result;
    }

    private void emitState() {
        if (devices != null) notifyListeners("state", state());
    }

    private void focusChanged(int change) {
        if (change == AudioManager.AUDIOFOCUS_LOSS) {
            endExternally();
        } else {
            interrupted = change != AudioManager.AUDIOFOCUS_GAIN;
            NativeOpenAiMediaPlugin.focusChanged(callId);
            emitState();
        }
    }

    static void endFromSystem(VoiceCallService service, String id) {
        if (owns(service) && id != null && id.equals(current.callId)) current.endExternally();
    }

    static void serviceLost(VoiceCallService service) {
        if (owns(service)) current.endExternally();
    }

    private void endExternally() {
        String endedId = callId;
        if (endedId == null) return;
        awaitingRendererStop = endedId;
        release("Call ended by Android");
        SecureCredentialPlugin.endVoiceFromSystem();
        JSObject result = new JSObject();
        result.put("id", endedId);
        notifyListeners("ended", result);
        // release() closes native OpenAI media. A frozen renderer can still own Gemini capture.
        // Finishing the Activity releases that WebView if the renderer never acknowledges stop().
        main.postDelayed(() -> {
            if (endedId.equals(awaitingRendererStop)) getActivity().finish();
        }, 3000);
    }

    private void release(String reason) {
        String endedId = callId;
        NativeOpenAiMediaPlugin.endFromAudio(endedId);
        callId = null;
        interrupted = false;
        if (devices != null) {
            devices.close();
            devices = null;
        }
        if (service != null) {
            VoiceCallService ending = service;
            service = null;
            ending.stopForeground(Service.STOP_FOREGROUND_REMOVE);
            ending.stopSelf();
            SecureCredentialPlugin.callServiceReleased(endedId);
        }
        if (pendingStart != null) {
            pendingStart.reject(reason);
            pendingStart = null;
        }
    }

    @Override protected void handleOnDestroy() {
        awaitingRendererStop = null;
        release("Activity destroyed");
        if (current == this) current = null;
    }
}
