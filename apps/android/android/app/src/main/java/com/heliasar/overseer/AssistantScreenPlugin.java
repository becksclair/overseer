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
        return preferences(context).getBoolean("enabled", false);
    }

    private static boolean available(Context context) {
        return Build.VERSION.SDK_INT >= 31 && VoiceInteractionService.isActiveService(context,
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
        if (capture) main.postDelayed(() -> {
            state.clear(ticket);
            // A status read may already have observed expiry. Still wake the bound socket.
            changed();
        }, AssistantScreenState.TTL_MS);
        changed();
        return ticket;
    }

    static void clearCapture(String ticket) {
        if (state.clear(ticket)) changed();
    }

    static void changed() {
        SecureCredentialPlugin.screenCaptureChanged();
        AssistantVoice.screenChanged();
        main.post(() -> {
            if (current != null) current.notifyListeners("changed", new JSObject());
        });
    }

    static String takeText(Context context, String captureId) {
        if (captureId == null) return null;
        if (!mayCapture(context)) {
            clearCapture(captureId);
            return null;
        }
        return state.take(captureId, SystemClock.elapsedRealtime());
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
        if (Build.VERSION.SDK_INT >= 31 && !active && DefaultAssistantAccess.isAssistantRoleHeld(context))
            result.put("needsReselection", true);
        boolean granted = active && systemAllowed(context);
        if (Build.VERSION.SDK_INT >= 37) result.put("systemAllowed", granted);
        if (!on || !active || !granted) clearCapture(null);
        var meta = state.metadata(SystemClock.elapsedRealtime());
        if (meta != null) {
            result.put("captureId", meta.id()).put("appName", meta.appName())
                .put("expiresAt", System.currentTimeMillis() + meta.remainingMs());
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
