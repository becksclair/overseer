package com.heliasar.overseer;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationManager;
import android.os.Handler;
import android.os.Looper;
import java.time.Instant;
import java.time.LocalDate;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.json.JSONException;
import org.json.JSONObject;

/** WorkManager keeps only a pairing and an operation. The phone keeps the fix in memory only. */
final class PhoneReading {
    static final String CALENDAR = "phoneCalendar";
    static final String LOCATION = "phoneLocation";
    static final String LAST = "lastLocation";

    private record Sample(String pairing, Location fix) {}
    private static Sample latest;

    private static synchronized void remember(String pairing, Location fix) {
        if (latest == null || !pairing.equals(latest.pairing())
                || fix.getElapsedRealtimeNanos() > latest.fix().getElapsedRealtimeNanos())
            latest = new Sample(pairing, fix);
    }

    static void observed(Context context, String pairing, Location fix) {
        if (!SecureCredentialPlugin.samePairing(pairing, SecureCredentialPlugin.pairing(context))
                || !shared(context)) return;
        remember(pairing, fix);
        HandoffWorker.enqueue(context, LAST, false);
    }

    static synchronized void forget() { latest = null; }

    static void syncLocation(Context context) {
        if (!shared(context)) {
            forget();
            HandoffWorker.cancelLocation(context);
        }
        HandoffWorker.enqueue(context, LAST, false);
    }

    private static boolean granted(Context context, String permission) {
        return context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    private static boolean shared(Context context) {
        return CallLocality.enabled(context) && (granted(context, Manifest.permission.ACCESS_COARSE_LOCATION)
            || granted(context, Manifest.permission.ACCESS_FINE_LOCATION));
    }

    // Concurrent workers may finish out of order. An earlier upload must not undo a withdrawal.
    static synchronized long revision(Context context) {
        var prefs = context.getSharedPreferences("phone-readings", Context.MODE_PRIVATE);
        long value = prefs.getLong("revision", 0) + 1;
        if (!prefs.edit().putLong("revision", value).commit())
            throw new IllegalStateException("Could not save reading revision");
        return value;
    }

    private static Location locate(Context context) throws Exception {
        Handler main = new Handler(Looper.getMainLooper());
        var result = new CompletableFuture<Location>();
        var fix = new PhoneLocationFix(main, (location, error) -> result.complete(location));
        Runnable changed = () -> {
            if (!shared(context) || !granted(context, Manifest.permission.ACCESS_BACKGROUND_LOCATION))
                fix.unavailable();
        };
        main.post(() -> {
            CallLocality.observe(changed);
            if (shared(context) && granted(context, Manifest.permission.ACCESS_BACKGROUND_LOCATION))
                fix.start(context.getSystemService(LocationManager.class), 4_000);
            else result.complete(null);
        });
        try {
            return result.get(5, TimeUnit.SECONDS);
        } finally {
            main.post(() -> {
                CallLocality.removeObserver(changed);
                fix.cancel();
            });
        }
    }

    static JSONObject update(String kind, long revision, boolean shared, boolean refresh, JSONObject reading)
            throws JSONException {
        // Missing keeps the last observation on a temporary failure. An explicit null erases it.
        return new JSONObject().put("kind", kind).put("revision", revision)
            .put("canRefresh", shared && refresh).put("reading", shared ? reading : JSONObject.NULL);
    }

    private static JSONObject observed(CallCalendar.Query<JSONObject> calendar) throws JSONException {
        Instant at = Instant.now();
        JSONObject reading = calendar.run();
        reading.remove("scope");
        return reading.put("observedAt", at.toString());
    }

    /** What the computer asked for in answer to an upload. Null once the calendar is no longer shared. */
    static JSONObject days(Context context, JSONObject asked) throws JSONException {
        if (!CallCalendar.enabled(context)) return null;
        JSONObject answer = new JSONObject().put("id", asked.getString("id"));
        LocalDate first = LocalDate.parse(asked.getString("from"));
        LocalDate last = LocalDate.parse(asked.getString("to"));
        try {
            return answer.put("reading", observed(() -> CallCalendar.read(context, first, last)));
        } catch (RuntimeException | JSONException unavailable) {
            // Without a reading it says that the calendar did not answer. That is not an empty day.
            return CallCalendar.enabled(context) ? answer : null;
        }
    }

    static JSONObject read(Context context, String pairing, String operation, boolean first) throws Exception {
        if (CALENDAR.equals(operation)) {
            long revision = revision(context);
            JSONObject reading = null;
            if (CallCalendar.enabled(context)) {
                try {
                    reading = observed(() -> CallCalendar.read(context, true));
                } catch (RuntimeException | JSONException unavailable) {
                    // A permission change is a withdrawal. A busy provider is not an empty calendar.
                }
            }
            return update("calendar", revision, CallCalendar.enabled(context), true, reading);
        }

        boolean requested = LOCATION.equals(operation);
        Location fix = requested && first && shared(context)
            && granted(context, Manifest.permission.ACCESS_BACKGROUND_LOCATION) ? locate(context) : null;
        return snapshot(context, pairing, fix).put("requested", requested);
    }

    // Give each upload its revision together with the fix it represents. A resume while GPS
    // is still looking cannot take the newer revision with an older fix.
    private static synchronized JSONObject snapshot(Context context, String pairing, Location location)
            throws JSONException {
        boolean enabled = shared(context);
        boolean refresh = granted(context, Manifest.permission.ACCESS_BACKGROUND_LOCATION);
        if (location != null && enabled && pairing.equals(SecureCredentialPlugin.pairing(context)))
            remember(pairing, location);
        long revision = revision(context);
        Sample sample = latest;
        JSONObject reading = null;
        if (sample != null && pairing.equals(sample.pairing())) {
            Location fix = sample.fix();
            reading = coordinates(fix.getTime(), fix.getLatitude(), fix.getLongitude(),
                fix.hasAccuracy() ? (double) fix.getAccuracy() : null);
        }
        return update("location", revision, enabled, refresh, reading);
    }

    static JSONObject coordinates(long at, double latitude, double longitude, Double accuracy) throws JSONException {
        return new JSONObject().put("observedAt", Instant.ofEpochMilli(at).toString())
            .put("latitude", latitude).put("longitude", longitude).put("accuracyMeters", accuracy);
    }
}
