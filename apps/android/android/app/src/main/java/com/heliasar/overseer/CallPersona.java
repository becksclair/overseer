package com.heliasar.overseer;

import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.drawable.Icon;
import org.json.JSONObject;

/** Who the owner talks to. A call says its name before the daemon has answered. */
record CallPersona(String id, String name, Language language) {
    CallPersona(String id, String name) { this(id, name, Language.EN); }

    /** The same session cardLanguage as in the app, kept for notifications between calls. */
    enum Language {
        EN, ES, IT;

        static Language of(String tag) {
            return switch (tag) {
                case "es-ES" -> ES;
                case "it-IT" -> IT;
                default -> EN;
            };
        }

        String text(String english, String spanish, String italian) {
            return switch (this) {
                case EN -> english;
                case ES -> spanish;
                case IT -> italian;
            };
        }
    }

    static Language language(Context context) { return load(context).language; }

    private static final String STORE = "call-persona";
    private static final String PLAIN = "base";
    private static Bitmap portrait;

    static CallPersona load(Context context) {
        SharedPreferences saved = context.getSharedPreferences(STORE, Context.MODE_PRIVATE);
        return of(saved.getString("id", ""), saved.getString("name", ""), saved.getString("cardLanguage", ""));
    }

    static CallPersona of(String id, String name, String language) {
        String shown = name.trim();
        // The page falls back to the same name.
        return new CallPersona(id, PLAIN.equals(id) ? "Overseer" : shown.isEmpty() ? "Kate" : shown, Language.of(language));
    }

    /** Remembers whom a `session` frame names. */
    static void save(Context context, JSONObject session) {
        JSONObject persona = session.optJSONObject("persona");
        if (persona == null) return;
        String language = session.optString("cardLanguage", persona.optString("language"));
        CallPersona named = of(persona.optString("id"), persona.optString("displayName"), language);
        if (named.equals(load(context))) return;
        context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit()
            .putString("id", named.id).putString("name", named.name)
            .putString("cardLanguage", language).apply();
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
