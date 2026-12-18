package com.heliasar.overseer;

import android.Manifest;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Log;
import com.getcapacitor.JSObject;
import com.google.android.gms.location.ActivityRecognition;
import com.google.android.gms.location.ActivityTransition;
import com.google.android.gms.location.ActivityTransitionEvent;
import com.google.android.gms.location.ActivityTransitionRequest;
import com.google.android.gms.location.ActivityTransitionResult;
import com.google.android.gms.location.DetectedActivity;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONObject;

/** Phone motion ambient context backed by Google Play Services Activity Transition updates. */
final class CallMotion {
    private static final String TAG = "OverseerMotion";
    private static final String PREFS = "phone-motion";
    private static final String KEY_ENABLED = "during-calls";
    private static final String KEY_OFFERED = "offered";
    private static final String KEY_SNAPSHOT = "snapshot";
    private static final int TRANSITION_REQUEST_CODE = 4302;
    static final String ACTION_TRANSITION = "com.heliasar.overseer.action.CALL_MOTION_TRANSITION";

    private CallMotion() {}

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static boolean isEnabled(Context c) {
        return prefs(c).getBoolean(KEY_ENABLED, true);
    }

    static void setEnabled(Context c, boolean enabled) {
        Context app = c.getApplicationContext();
        boolean hadSnapshot = !enabled && prefs(app).contains(KEY_SNAPSHOT);
        prefs(app).edit().putBoolean(KEY_ENABLED, enabled).apply();
        if (!enabled) prefs(app).edit().remove(KEY_SNAPSHOT).apply();
        syncRegistration(app);
        if (hadSnapshot) {
            SecureCredentialPlugin.motionChanged(null);
            WearPhoneService.motionChanged(null);
        }
    }

    static boolean hasPermission(Context c) {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.Q
            || c.checkSelfPermission(Manifest.permission.ACTIVITY_RECOGNITION) == PackageManager.PERMISSION_GRANTED;
    }

    static JSObject preferences(Context c) {
        return new JSObject().put("enabled", isEnabled(c))
            .put("permission", hasPermission(c) ? "allowed" : "off");
    }

    static boolean wasOffered(Context c) {
        return prefs(c).getBoolean(KEY_OFFERED, false);
    }

    static void markOffered(Context c) {
        prefs(c).edit().putBoolean(KEY_OFFERED, true).apply();
    }

    static JSONObject currentSnapshot(Context c) {
        Context app = c.getApplicationContext();
        if (!isEnabled(app) || !hasPermission(app)) return null;
        String raw = prefs(app).getString(KEY_SNAPSHOT, null);
        if (raw == null) return null;
        CallMotionState.Snapshot snapshot = CallMotionState.decode(raw);
        if (snapshot == null) return null;
        return CallMotionState.toWireJson(snapshot, System.currentTimeMillis(),
            SystemClock.elapsedRealtime(), bootCount(app));
    }

    private static int bootCount(Context c) {
        try {
            return Settings.Global.getInt(c.getContentResolver(), Settings.Global.BOOT_COUNT, -1);
        } catch (RuntimeException unavailable) {
            return -1;
        }
    }

    private static PendingIntent pendingIntent(Context app) {
        Intent intent = new Intent(app, CallMotionReceiver.class)
            .setAction(ACTION_TRANSITION)
            .setPackage(app.getPackageName());
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) flags |= PendingIntent.FLAG_MUTABLE;
        return PendingIntent.getBroadcast(app, TRANSITION_REQUEST_CODE, intent, flags);
    }

    private static List<ActivityTransition> transitions() {
        int[] activityTypes = {
            DetectedActivity.WALKING, DetectedActivity.RUNNING, DetectedActivity.ON_BICYCLE,
            DetectedActivity.IN_VEHICLE, DetectedActivity.STILL
        };
        List<ActivityTransition> transitions = new ArrayList<>();
        for (int activityType : activityTypes) {
            transitions.add(new ActivityTransition.Builder().setActivityType(activityType)
                .setActivityTransition(ActivityTransition.ACTIVITY_TRANSITION_ENTER).build());
            transitions.add(new ActivityTransition.Builder().setActivityType(activityType)
                .setActivityTransition(ActivityTransition.ACTIVITY_TRANSITION_EXIT).build());
        }
        return transitions;
    }

    static void syncRegistration(Context c) {
        Context app = c.getApplicationContext();
        if (isEnabled(app) && hasPermission(app)) {
            try {
                ActivityRecognition.getClient(app)
                    .requestActivityTransitionUpdates(new ActivityTransitionRequest(transitions()), pendingIntent(app))
                    .addOnFailureListener(error -> Log.w(TAG, "Could not register activity transitions", error));
            } catch (Exception | LinkageError error) {
                Log.w(TAG, "Could not register activity transitions", error);
            }
            return;
        }
        try {
            ActivityRecognition.getClient(app).removeActivityTransitionUpdates(pendingIntent(app))
                .addOnFailureListener(error -> Log.w(TAG, "Could not remove activity transitions", error));
        } catch (Exception | LinkageError error) {
            Log.w(TAG, "Could not remove activity transitions", error);
        }
        prefs(app).edit().remove(KEY_SNAPSHOT).apply();
    }

    static void handleTransitionIntent(Context c, Intent intent) {
        Context app = c.getApplicationContext();
        if (intent == null || !ActivityTransitionResult.hasResult(intent)) return;
        if (!isEnabled(app) || !hasPermission(app)) {
            syncRegistration(app);
            return;
        }
        ActivityTransitionResult result;
        try {
            result = ActivityTransitionResult.extractResult(intent);
        } catch (RuntimeException malformed) {
            return;
        }
        if (result == null || result.getTransitionEvents() == null) return;
        List<CallMotionState.Event> events = new ArrayList<>();
        for (ActivityTransitionEvent event : result.getTransitionEvents()) {
            if (event == null) continue;
            String activity = activityName(event.getActivityType());
            if (activity == null) continue;
            boolean enter = event.getTransitionType() == ActivityTransition.ACTIVITY_TRANSITION_ENTER;
            boolean exit = event.getTransitionType() == ActivityTransition.ACTIVITY_TRANSITION_EXIT;
            if (!enter && !exit) continue;
            events.add(new CallMotionState.Event(activity, enter, event.getElapsedRealTimeNanos()));
        }
        if (events.isEmpty()) return;

        long nowWallMs = System.currentTimeMillis();
        long nowElapsedNanos = SystemClock.elapsedRealtimeNanos();
        int bootCount = bootCount(app);
        CallMotionState.Snapshot prior = CallMotionState.decode(prefs(app).getString(KEY_SNAPSHOT, null));
        CallMotionState.Snapshot next = CallMotionState.apply(prior, events, nowWallMs, nowElapsedNanos, bootCount);
        if (next == null) prefs(app).edit().remove(KEY_SNAPSHOT).apply();
        else prefs(app).edit().putString(KEY_SNAPSHOT, CallMotionState.encode(next)).apply();

        JSONObject wire = CallMotionState.toWireJson(next, nowWallMs, nowElapsedNanos / 1_000_000L, bootCount);
        if (wire != null && (prior == null
                || !prior.activity().equals(next.activity())
                || prior.sinceMs() != next.sinceMs())) {
            SecureCredentialPlugin.motionChanged(wire);
            WearPhoneService.motionChanged(wire);
        } else if (wire == null && prior != null) {
            SecureCredentialPlugin.motionChanged(null);
            WearPhoneService.motionChanged(null);
        }
    }

    private static String activityName(int activityType) {
        return switch (activityType) {
            case DetectedActivity.WALKING, DetectedActivity.ON_FOOT -> "walking";
            case DetectedActivity.RUNNING -> "running";
            case DetectedActivity.ON_BICYCLE -> "cycling";
            case DetectedActivity.IN_VEHICLE -> "in_vehicle";
            case DetectedActivity.STILL -> "still";
            default -> null;
        };
    }
}
