package com.heliasar.overseer;

import android.app.Activity;
import android.app.role.RoleManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.provider.Settings;
import com.getcapacitor.JSObject;

/** Reads ROLE_ASSISTANT status and opens Android's digital assistant settings screen. */
final class DefaultAssistantAccess {
    private static final String[] SETTINGS_ACTIONS = {
        Settings.ACTION_VOICE_INPUT_SETTINGS,
        Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS,
        Settings.ACTION_SETTINGS,
    };

    private DefaultAssistantAccess() {}

    static boolean isAssistantRoleHeld(Context context) {
        RoleManager roles = context.getSystemService(RoleManager.class);
        return roles != null
            && roles.isRoleAvailable(RoleManager.ROLE_ASSISTANT)
            && roles.isRoleHeld(RoleManager.ROLE_ASSISTANT);
    }

    static boolean unlockToCall(Context context) {
        return context.getSharedPreferences("assistant", Context.MODE_PRIVATE).getBoolean("unlockToCall", false);
    }

    static void setUnlockToCall(Context context, boolean enabled) {
        context.getSharedPreferences("assistant", Context.MODE_PRIVATE).edit().putBoolean("unlockToCall", enabled).apply();
    }

    static JSObject status(Context context) {
        RoleManager roles = context.getSystemService(RoleManager.class);
        boolean available = roles != null && roles.isRoleAvailable(RoleManager.ROLE_ASSISTANT);
        return new JSObject()
            .put("available", available)
            .put("unlockToCall", unlockToCall(context))
            .put("enabled", available && isAssistantRoleHeld(context));
    }

    static boolean openSettings(Activity activity) {
        for (String action : SETTINGS_ACTIONS) {
            try {
                activity.startActivity(new Intent(action));
                return true;
            } catch (ActivityNotFoundException | SecurityException ignored) {
                // Try the next settings fallback.
            }
        }
        return false;
    }
}
