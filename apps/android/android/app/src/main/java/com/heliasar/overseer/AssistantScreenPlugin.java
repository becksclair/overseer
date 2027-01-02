package com.heliasar.overseer;

import android.app.KeyguardManager;
import android.app.voiceinteraction.VoiceInteractionManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.service.voice.VoiceInteractionService;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "AssistantScreen")
public final class AssistantScreenPlugin extends Plugin {
    static final AssistantScreenState state = new AssistantScreenState();
    private static final Handler main = new Handler(Looper.getMainLooper());
    private static AssistantScreenPlugin current;

    static SharedPreferences preferences(Context context) {
        return context.getSharedPreferences("assistant_screen", Context.MODE_PRIVATE);
    }

    static boolean enabled(Context context) {
        return preferences(context).getBoolean("enabled", true);
    }

    private static boolean available(Context context) {
        return VoiceInteractionService.isActiveService(context,
            new ComponentName(context, OverseerVoiceInteractionService.class));
    }

    private static boolean systemAllowed(Context context) {
        if (Build.VERSION.SDK_INT < 37) return true; // The session checks user-disabled flags at delivery.
        VoiceInteractionManager manager = context.getSystemService(VoiceInteractionManager.class);
        return manager != null && manager.canReadScreenContext();
    }

    static boolean mayCapture(Context context) {
        KeyguardManager keys = context.getSystemService(KeyguardManager.class);
        return enabled(context) && available(context) && systemAllowed(context)
            && keys != null && !keys.isKeyguardLocked();
    }

    static String begin(boolean capture) {
        String ticket = state.begin(capture, SystemClock.elapsedRealtime());
        changed();
        return ticket;
    }

    static void clearCapture(String ticket) {
        if (state.clear(ticket)) changed();
    }

    static void callEnded(String callId) {
        String id = state.forCall(callId);
        if (id != null) clearCapture(id);
    }

    static void changed() {
        SecureCredentialPlugin.screenCaptureChanged();
        AssistantVoice.screenChanged();
        main.post(() -> {
            CallWindow.screenChanged();
            if (current != null) current.notifyListeners("changed", new JSObject());
        });
    }

    static boolean result(org.json.JSONObject frame, String id, String requestId, boolean picture) throws org.json.JSONException {
        var meta = state.metadata();
        var snapshot = state.read(id);
        if (meta == null || snapshot == null || !meta.id().equals(id)) return false;
        frame.put("requestId", requestId).put("text", snapshot.text()).put("capturedAt", meta.capturedAt());
        if (picture) {
            frame.put("jpeg", snapshot.jpeg());
            frame.put("protectedWindow", snapshot.protectedWindow());
        }
        return true;
    }

    @Override public void load() { current = this; }

    @Override protected void handleOnDestroy() {
        if (current == this) current = null;
    }

    @Override protected void handleOnResume() { changed(); }

    @PluginMethod public void status(PluginCall call) {
        Context context = getContext();
        boolean active = available(context);
        boolean on = enabled(context);
        JSObject result = new JSObject().put("available", active).put("enabled", on);
        if (!active && DefaultAssistantAccess.isAssistantRoleHeld(context))
            result.put("needsReselection", true);
        boolean granted = active && systemAllowed(context);
        if (Build.VERSION.SDK_INT >= 37) result.put("systemAllowed", granted);
        if (!on || !active || !granted) clearCapture(null);
        var meta = state.metadata();
        if (meta != null) {
            result.put("captureId", meta.id()).put("appName", meta.appName())
                .put("capturedAt", meta.capturedAt()).put("protectedWindow", meta.protectedWindow());
        }
        call.resolve(result);
    }

    @PluginMethod public void setEnabled(PluginCall call) {
        Boolean value = call.getBoolean("enabled");
        if (value == null) {
            call.reject("Missing screen sharing preference");
            return;
        }
        preferences(getContext()).edit().putBoolean("enabled", value).apply();
        if (!value) clearCapture(null);
        changed();
        call.resolve();
    }

    @PluginMethod public void requestAccess(PluginCall call) {
        if (Boolean.TRUE.equals(call.getBoolean("offer"))) {
            var prefs = preferences(getContext());
            if (!enabled(getContext()) || prefs.getBoolean("asked", false)
                    || (available(getContext()) && Build.VERSION.SDK_INT >= 37 && systemAllowed(getContext()))) {
                call.resolve();
                return;
            }
            prefs.edit().putBoolean("asked", true).apply();
        }
        main.post(() -> {
            if (!(getActivity() instanceof MainActivity activity)) {
                call.reject("Android assistant settings unavailable");
                return;
            }
            try {
                if (Build.VERSION.SDK_INT >= 37 && available(activity)) {
                    VoiceInteractionManager manager = activity.getSystemService(VoiceInteractionManager.class);
                    if (manager != null && manager.getReadScreenContextRequestState()
                            == VoiceInteractionManager.READ_SCREEN_CONTEXT_REQUEST_STATE_REQUESTABLE) {
                        activity.requestScreenAccess(manager.createRequestReadScreenContextIntent());
                        call.resolve();
                        return;
                    }
                }
                if (DefaultAssistantAccess.openSettings(activity)) call.resolve();
                else call.reject("Android assistant settings unavailable");
            } catch (RuntimeException unavailable) {
                call.reject("Android screen access settings unavailable");
            }
        });
    }

    @PluginMethod public void clear(PluginCall call) {
        clearCapture(call.getString("captureId"));
        call.resolve();
    }
}
