package com.heliasar.overseer;

import android.Manifest;
import android.app.KeyguardManager;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.location.LocationManager;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import com.getcapacitor.JSObject;
import java.util.ArrayList;
import org.json.JSONObject;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

/** What needs the visible app, such as asking for a permission. Runs on the Activity thread. */
final class PhoneActions {
    private final MainActivity activity;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final CallLocality locality;
    private final ArrayList<Consumer<JSObject>> startupOffers = new ArrayList<>();
    private final ArrayList<Consumer<JSObject>> motionOffers = new ArrayList<>();
    private LocationRequest location;
    // A timed-out dialog may still deliver a permission result; don't assign it to a new request.
    boolean permissionDialog;
    boolean resumed;
    private boolean permissionReturned;

    PhoneActions(MainActivity activity) {
        this.activity = activity;
        this.locality = new CallLocality(activity, main);
    }

    private SharedPreferences preferences() { return CallLocality.preferences(activity); }

    private boolean contextEnabled() { return CallLocality.enabled(activity); }

    JSObject locationPreferences() {
        return new JSObject().put("enabled", contextEnabled()).put("permission",
            granted(Manifest.permission.ACCESS_FINE_LOCATION) ? "precise" : hasLocationPermission() ? "approximate" : "off");
    }

    JSObject enableCallLocation(boolean enabled) {
        CallLocality.setEnabled(activity, enabled);
        PhoneReading.syncLocation(activity);
        SecureCredentialPlugin.locationChanged(enabled);
        WearPhoneService.locationChanged(enabled);
        AssistantVoice.locationChanged(enabled);
        if (!enabled) {
            locality.clear();
            if (location != null && location.inCall) location.end(unavailable("Call location is off."));
        }
        return locationPreferences();
    }

    void offerCallLocation(Consumer<JSObject> done) {
        startupOffers.add(done);
        resumeLocationIfReady();
    }

    JSObject motionPreferences() {
        return CallMotion.preferences(activity);
    }

    JSObject enableCallMotion(boolean enabled) {
        CallMotion.setEnabled(activity, enabled);
        return motionPreferences();
    }

    void offerCallMotion(Consumer<JSObject> done) {
        motionOffers.add(done);
        resumeMotionIfReady();
    }

    void stopped() {
        // A late geocoder callback must never deliver a result for a departed activity.
        locality.clear();
    }

    void run(String sessionId, String voiceCallId, int connectionEpoch, PhoneAction action, BooleanSupplier current,
            Consumer<JSObject> reply) {
        if (LiveCameraPlugin.handles(action) && (action.photo().off() || canOpenActivity())) {
            LiveCameraPlugin.photo(sessionId, connectionEpoch, action, current, reply);
            return;
        }
        if (PhoneApps.handles(action)) {
            PhoneApps.of(activity).run(sessionId, voiceCallId, action, current, reply);
            return;
        }
        if (!current.getAsBoolean()) return;
        if ("local_context".equals(action.kind())) {
            JSONObject motion = CallMotion.currentSnapshot(activity);
            if (contextEnabled() && hasLocationPermission() && canOpenActivity()) {
                locality.get(result -> {
                    if (!current.getAsBoolean()) return;
                    JSONObject latestMotion = CallMotion.currentSnapshot(activity);
                    if (contextEnabled() && hasLocationPermission() && canOpenActivity()
                            && "local_context".equals(result.optString("status"))) {
                        JSObject combined = copy(result);
                        if (latestMotion != null) combined.put("motion", latestMotion);
                        reply.accept(combined);
                    } else if (latestMotion != null) {
                        reply.accept(new JSObject().put("status", "local_context").put("motion", latestMotion));
                    } else {
                        reply.accept(unavailable("Foreground call location is unavailable."));
                    }
                });
            } else if (motion != null) {
                reply.accept(new JSObject().put("status", "local_context").put("motion", motion));
            } else {
                reply.accept(unavailable("Foreground call location is unavailable."));
            }
            return;
        }
        String key = sessionId + ":" + action.id();
        if (voiceCallId != null && !contextEnabled()) {
            reply.accept(unavailable("Call location is off."));
            return;
        }
        Consumer<JSObject> finish = result -> {
            if (current.getAsBoolean()) reply.accept(result);
        };
        if (location != null && !location.current.getAsBoolean()) location.cancel();
        if (location != null && location.id.equals(key)) return;
        if (location != null || permissionDialog) {
            finish.accept(unavailable("Another phone location request is in progress."));
            return;
        }
        if (!canOpenActivity()) {
            finish.accept(unavailable("Bring Overseer to the foreground to get your location."));
            return;
        }
        location = new LocationRequest(key, voiceCallId != null, current, finish);
        if (hasLocationPermission()) {
            location.find();
        } else {
            permissionDialog = true;
            main.postDelayed(location.timeout, 30_000);
            activity.requestPhoneLocation();
        }
    }

    static JSObject unavailable(String reason) {
        return new JSObject().put("status", "unavailable").put("message", reason);
    }

    private static JSObject copy(JSObject source) {
        JSObject copy = new JSObject();
        for (var keys = source.keys(); keys.hasNext();) {
            String key = keys.next();
            copy.put(key, source.opt(key));
        }
        return copy;
    }

    private boolean canOpenActivity() {
        return resumed && !activity.getSystemService(KeyguardManager.class).isKeyguardLocked()
            && !activity.isFinishing() && !activity.isDestroyed();
    }

    private boolean granted(String permission) {
        return activity.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasLocationPermission() {
        return granted(Manifest.permission.ACCESS_COARSE_LOCATION) || granted(Manifest.permission.ACCESS_FINE_LOCATION);
    }

    void permissionResult() {
        permissionDialog = false;
        permissionReturned = true;
        CallLocality.notifyChanged();
        PhoneReading.syncLocation(activity);
        resumeLocationIfReady();
        resumeMotionIfReady();
    }

    void motionPermissionResult() {
        permissionDialog = false;
        resumeMotionIfReady();
        resumeLocationIfReady();
    }

    void resumeMotionIfReady() {
        if (!resumed || permissionDialog) return;
        CallMotion.syncRegistration(activity);
        if (motionOffers.isEmpty()) return;
        if (CallMotion.isEnabled(activity) && !CallMotion.hasPermission(activity)
                && !CallMotion.wasOffered(activity) && canOpenActivity()) {
            CallMotion.markOffered(activity);
            permissionDialog = true;
            activity.requestActivityRecognition();
            return;
        }
        var waiting = new ArrayList<>(motionOffers);
        motionOffers.clear();
        for (var done : waiting) done.accept(motionPreferences());
    }

    void resumeLocationIfReady() {
        if (!resumed || permissionDialog) return;
        if (permissionReturned) {
            permissionReturned = false;
            if (location != null) {
                if (hasLocationPermission() && location.current.getAsBoolean()) location.find();
                else location.end(unavailable("Foreground location permission is unavailable."));
            }
        }
        if (startupOffers.isEmpty()) return;
        if (contextEnabled() && !hasLocationPermission() && !preferences().getBoolean("offered", false)
                && canOpenActivity()) {
            preferences().edit().putBoolean("offered", true).apply();
            permissionDialog = true;
            activity.requestPhoneLocation();
            return;
        }
        if (contextEnabled() && hasLocationPermission() && canOpenActivity()) {
            if (!granted(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
                    && !preferences().getBoolean("background-offered", false)) {
                preferences().edit().putBoolean("background-offered", true).apply();
                permissionDialog = true;
                activity.offerBackgroundLocation();
                return;
            }
            locality.get(null);
        }
        var waiting = new ArrayList<>(startupOffers);
        startupOffers.clear();
        for (var done : waiting) done.accept(locationPreferences());
    }

    void destroy() {
        if (location != null) location.end(unavailable("The phone activity closed."));
        locality.clear();
        for (var done : startupOffers) done.accept(locationPreferences());
        startupOffers.clear();
        for (var done : motionOffers) done.accept(motionPreferences());
        motionOffers.clear();
    }

    private final class LocationRequest {
        final String id;
        final boolean inCall;
        final BooleanSupplier current;
        final Consumer<JSObject> finish;
        final long deadline = SystemClock.elapsedRealtime() + 30_000;
        final Runnable timeout = () -> end(unavailable("Timed out waiting for a current phone location."));
        final String pairing = SecureCredentialPlugin.pairing(activity);
        final PhoneLocationFix fix = new PhoneLocationFix(main, (value, error) -> {
            if (value == null) { end(unavailable(error)); return; }
            PhoneReading.observed(activity, pairing, value);
            JSObject result = new JSObject().put("status", "location").put("latitude", value.getLatitude())
                .put("longitude", value.getLongitude());
            if (value.hasAccuracy()) result.put("accuracyMeters", (double) value.getAccuracy());
            end(result);
        });
        LocationRequest(String id, boolean inCall, BooleanSupplier current, Consumer<JSObject> finish) {
            this.id = id;
            this.inCall = inCall;
            this.current = current;
            this.finish = finish;
        }
        void find() {
            main.removeCallbacks(timeout);
            fix.start(activity.getSystemService(LocationManager.class),
                Math.max(0, Math.min(15_000, deadline - SystemClock.elapsedRealtime())));
        }
        void end(JSObject result) {
            if (location != this) return;
            cancel();
            if (current.getAsBoolean()) finish.accept(result);
        }
        void cancel() {
            location = null;
            main.removeCallbacks(timeout);
            fix.cancel();
        }
    }
}
