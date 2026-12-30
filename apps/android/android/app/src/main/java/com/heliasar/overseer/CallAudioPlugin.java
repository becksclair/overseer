package com.heliasar.overseer;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioManager;
import android.os.Handler;
import android.os.Looper;
import androidx.activity.OnBackPressedCallback;
import androidx.lifecycle.Lifecycle;
import com.getcapacitor.JSArray;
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
    private volatile String awaitingRendererStop;
    private PluginCall pendingStart;
    private volatile VoiceCallService service;
    private CallAudioDevices devices;
    private boolean interrupted;
    /** It came from the assistant button, so it goes on without this page. */
    private boolean fromAssistant;
    private AssistantVoice.Successor takingOver;

    private final OnBackPressedCallback outputMenuBack = new OnBackPressedCallback(false) {
        @Override public void handleOnBackPressed() {
            setEnabled(false);
            getBridge().triggerWindowJSEvent("overseerDismissAudioOutput");
        }
    };

    @Override public void load() {
        current = this;
        getActivity().getOnBackPressedDispatcher().addCallback(getActivity(), outputMenuBack);
    }

    @PluginMethod public void setOutputMenuOpen(PluginCall call) {
        main.post(() -> {
            if (ownsCall(call.getString("id")))
                outputMenuBack.setEnabled(call.getBoolean("open", false));
            call.resolve();
        });
    }

    static boolean protectsVoice() {
        CallAudioPlugin owner = current;
        return owner != null && owner.service != null;
    }

    static String runningCall() {
        CallAudioPlugin owner = current;
        return owner == null || owner.service == null ? null : owner.callId;
    }

    static boolean callInProgress() {
        CallAudioPlugin owner = current;
        return AssistantVoice.hasCall() || (owner != null && (owner.callId != null || owner.awaitingRendererStop != null));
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
                if (current == owner && id.equals(owner.callId)) owner.endExternally(false);
            });
    }

    static CallAudioDevices audioDevices(String id) { return ownsCall(id) ? current.devices : null; }

    static boolean isInterrupted(String id) { return ownsCall(id) && current.interrupted; }

    static void setCameraActive(boolean active) {
        CallAudioPlugin owner = current;
        VoiceCallService svc = owner != null ? owner.service : null;
        if (active) {
            if (owner == null || svc == null || owner.callId == null) {
                throw new IllegalStateException("Active voice call foreground service is required");
            }
            svc.setCameraActive(true);
            return;
        }
        if (svc != null) svc.setCameraActive(false);
    }

    /** The page runs the call that the assistant button started, as soon as that call is up. */
    @PluginMethod public void takeOver(PluginCall call) {
        main.post(() -> {
            String id = call.getString("id");
            AssistantVoice.Successor next = new AssistantVoice.Successor() {
                @Override public void take(AssistantVoice.Running running) {
                    takingOver = null;
                    receive(running);
                    call.resolve(state().put("mediaId", running.peer().id)
                        .put("inputEnabled", running.peer().inputEnabled)
                        .put("connectionEpoch", running.binding().epoch())
                        .put("connectedForMs", Math.max(0, System.currentTimeMillis() - VoiceCallService.connectedAt())));
                }
                @Override public void ended(String reason) {
                    takingOver = null;
                    call.reject(reason, AssistantVoice.ENDED.equals(reason) ? "CALL_ENDED" : "CALL_FAILED");
                }
            };
            // An activity that is gone would take the call from the one that follows it.
            if (current != this || callId != null || awaitingRendererStop != null) {
                call.reject("Another call is active", "CALL_FAILED");
                return;
            }
            takingOver = next;
            if (!AssistantVoice.handOver(id, next)) {
                takingOver = null;
                call.reject(AssistantVoice.ENDED, "CALL_ENDED");
            }
        });
    }

    private void receive(AssistantVoice.Running running) {
        callId = running.binding().callId();
        fromAssistant = true;
        service = running.service();
        devices = running.devices();
        interrupted = !running.focused();
        listen(devices, callId);
        SecureCredentialPlugin.receiveCall(running.binding());
        NativeOpenAiMediaPlugin.receive(running.peer());
    }

    private void listen(CallAudioDevices target, String id) {
        target.listen(change -> { if (id.equals(callId)) focusChanged(change); }, this::emitState);
    }

    /**
     * The page of this activity goes, or with null, whichever page is there makes room for a new one.
     * Android may destroy an activity only after the next one runs the call.
     */
    static void pageGoes(MainActivity activity) {
        CallAudioPlugin owner = current;
        if (owner == null || (activity != null && owner.getActivity() != activity)) return;
        if (owner.takingOver != null) AssistantVoice.keep(owner.takingOver);
        owner.takingOver = null;
        giveBack();
    }

    /** True if the call that this page ran came from the assistant button and goes on without the page. */
    static boolean giveBack() {
        CallAudioPlugin owner = current;
        if (owner == null || owner.service == null || !owner.fromAssistant) return false;
        OpenAiMediaPeer peer = NativeOpenAiMediaPlugin.release(owner.callId);
        if (peer == null) return false;
        AssistantVoice.Binding binding = SecureCredentialPlugin.releaseCall(owner.callId);
        if (binding == null) {
            peer.close("The call has no session");
            return false;
        }
        int sequence = SecureCredentialPlugin.sequenceOf(binding);
        LiveCameraPlugin.stopFromSystem("page_gone");
        var running = new AssistantVoice.Running(binding, sequence, owner.service, owner.devices, peer, !owner.interrupted);
        owner.callId = null;
        owner.service = null;
        owner.devices = null;
        owner.interrupted = owner.fromAssistant = false;
        owner.outputMenuBack.setEnabled(false);
        if (AssistantVoice.takeBack(owner.getContext(), running)) return true;
        peer.close("Enrollment changed");
        running.devices().close();
        running.service().end();
        return true;
    }

    @PluginMethod public void start(PluginCall call) {
        main.post(() -> {
            if (!BuildConfig.DEBUG && ReleaseUpdates.installInProgress(getContext())) {
                call.reject("Overseer is installing an update");
                return;
            }
            if (AssistantVoice.hasCall()) {
                call.reject("End the assistant call first.");
                return;
            }
            if (WearPhoneService.binding(getContext()) != null) {
                WearPhoneService.recover(getContext());
                call.reject("End the call on your watch first.");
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
            ((MainActivity) getActivity()).phoneActions.discardPlayback();
            AssistantHangup.callStarted();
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
            owner.devices = new CallAudioDevices(service, change -> {}, () -> {});
            owner.listen(owner.devices, id);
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
            if ((getActivity() instanceof MainActivity activity && activity.phoneActions.permissionDialog) ||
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

    @PluginMethod public void stop(PluginCall call) {
        main.post(() -> {
            String id = call.getString("id");
            boolean rendererAcknowledged = id != null && id.equals(awaitingRendererStop);
            if (rendererAcknowledged) awaitingRendererStop = null;
            var actions = ((MainActivity) getActivity()).phoneActions;
            boolean play = actions.hasPlayback(id) && (rendererAcknowledged ||
                (id.equals(callId) && Boolean.TRUE.equals(call.getBoolean("playAfterCall"))));
            if (id != null && id.equals(callId)) release("Call ended while starting audio", play);
            else if (id != null && AssistantVoice.isCall(id)) AssistantVoice.end();
            call.resolve(new JSObject().put("pendingPlayback", play));
        });
    }

    @PluginMethod public void playAfterCall(PluginCall call) {
        main.post(() -> {
            if (callId != null) {
                call.reject("A new call is active");
                return;
            }
            var result = ((MainActivity) getActivity()).phoneActions.playAfterCall(call.getString("id"));
            if ("unavailable".equals(result.getString("status"))) call.reject(result.getString("message"));
            else call.resolve();
        });
    }

    @PluginMethod public void selectRoute(PluginCall call) {
        main.post(() -> {
            if (devices == null || !ownsCall(call.getString("id"))) {
                call.reject("Call audio is no longer active");
                return;
            }
            try {
                devices.selectRoute(call.getString("route"));
                call.resolve(state());
            } catch (RuntimeException error) {
                call.reject(error.getMessage());
            }
        });
    }

    private JSObject state() {
        JSObject result = new JSObject();
        result.put("id", callId);
        result.put("interrupted", interrupted);
        JSArray routes = new JSArray();
        devices.routes().forEach((id, label) -> {
            JSObject route = new JSObject();
            route.put("id", id);
            route.put("label", label);
            routes.put(route);
        });
        result.put("routes", routes);
        result.put("selection", devices.selection());
        return result;
    }

    private void emitState() {
        if (devices != null) notifyListeners("state", state());
    }

    private void focusChanged(int change) {
        if (change == AudioManager.AUDIOFOCUS_LOSS) {
            endExternally(false);
        } else {
            interrupted = change != AudioManager.AUDIOFOCUS_GAIN;
            devices.setFocused(!interrupted);
            NativeOpenAiMediaPlugin.focusChanged(callId);
            emitState();
        }
    }

    static void endFromSystem(VoiceCallService service, String id) {
        if (owns(service) && id != null && id.equals(current.callId)) current.endExternally(true);
    }

    static void endFromAssistant(String id) {
        if (ownsCall(id)) current.endExternally(false);
    }

    static void serviceLost(VoiceCallService service) {
        if (owns(service)) current.endExternally(false);
    }

    private void endExternally(boolean fromEndButton) {
        String endedId = callId;
        if (endedId == null) return;
        awaitingRendererStop = endedId;
        release("Call ended by Android", fromEndButton);
        SecureCredentialPlugin.endVoiceFromSystem();
        JSObject result = new JSObject();
        result.put("id", endedId);
        notifyListeners("ended", result);
        // release() closes the native media. Finish the Activity if a frozen renderer never
        // acknowledges stop().
        main.postDelayed(() -> {
            if (endedId.equals(awaitingRendererStop)) getActivity().finish();
        }, 3000);
    }

    private void release(String reason) { release(reason, false); }

    private void release(String reason, boolean keepPlayback) {
        LiveCameraPlugin.stopFromSystem("call_ended");
        if (!keepPlayback && getActivity() instanceof MainActivity activity) activity.phoneActions.discardPlayback();
        String endedId = callId;
        outputMenuBack.setEnabled(false);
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
            ending.end();
            SecureCredentialPlugin.callServiceReleased(endedId);
        }
        if (pendingStart != null) {
            pendingStart.reject(reason);
            pendingStart = null;
        }
        fromAssistant = false;
        AssistantVoice.warmEnded(endedId);
        CallWindow.refresh();
    }

    @Override protected void handleOnDestroy() {
        awaitingRendererStop = null;
        release("Activity destroyed");
        if (current == this) current = null;
    }
}
