package com.heliasar.overseer;

import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.drawable.Icon;
import org.json.JSONObject;

/** Who the owner talks to. A call says its name before the daemon has answered. */
record CallPersona(String id, String name) {
    private static final String STORE = "call-persona";
    private static final String PLAIN = "base";
    private static Bitmap portrait;

    static CallPersona load(Context context) {
        SharedPreferences saved = context.getSharedPreferences(STORE, Context.MODE_PRIVATE);
        return of(saved.getString("id", ""), saved.getString("name", ""));
    }

    static CallPersona of(String id, String name) {
        String shown = name.trim();
        // The page falls back to the same name.
        return new CallPersona(id, PLAIN.equals(id) ? "Overseer" : shown.isEmpty() ? "Kate" : shown);
    }

    /** Remembers whom a `session` frame names. */
    static void save(Context context, JSONObject session) {
        JSONObject persona = session.optJSONObject("persona");
        if (persona == null) return;
        CallPersona named = of(persona.optString("id"), persona.optString("displayName"));
        if (named.equals(load(context))) return;
        context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit()
            .putString("id", named.id).putString("name", named.name).apply();
        CallWindow.refresh();
        VoiceCallService.refresh();
    }

    boolean hasPortrait() { return !PLAIN.equals(id); }

    static synchronized Bitmap portrait(Context context) {
        if (portrait == null) {
            BitmapFactory.Options half = new BitmapFactory.Options();
            half.inSampleSize = 2;
            portrait = BitmapFactory.decodeResource(context.getResources(), R.drawable.persona_portrait, half);
        }
        return portrait;
    }

    Icon icon(Context context) {
        return hasPortrait() ? Icon.createWithAdaptiveBitmap(portrait(context))
            : Icon.createWithResource(context, R.drawable.ic_voice_call);
    }
}
