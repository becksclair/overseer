package com.heliasar.overseer;

import android.Manifest;
import android.app.KeyguardManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.location.LocationManager;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import androidx.core.app.NotificationCompat;
import com.getcapacitor.JSObject;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

/** Runs on the Activity thread. Only the native socket owner may submit a request. */
final class PhoneActions {
    private static final String CHANNEL = "phone-actions";
    private final MainActivity activity;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final LinkedHashMap<String, JSObject> completed = new LinkedHashMap<>();
    private record IntentChoice(String session, long expires, AndroidIntentCatalog.Candidate candidate) {}
    private record PendingPlayback(String callId, String sessionId, String requestId, Intent destination, String title) {}
    private PendingPlayback pendingPlayback;
    private final LinkedHashMap<String, IntentChoice> intentChoices = new LinkedHashMap<>();
    private final ExecutorService intentDiscovery = Executors.newSingleThreadExecutor();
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

    void run(String sessionId, String voiceCallId, PhoneAction action, BooleanSupplier current, Consumer<JSObject> reply) {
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
        boolean locationAction = "location".equals(action.kind());
        if (locationAction && voiceCallId != null && !contextEnabled()) {
            reply.accept(unavailable("Call location is off."));
            return;
        }
        JSObject previous = completed.get(key);
        if (previous != null) {
            reply.accept(previous);
            return;
        }
        Consumer<JSObject> finish = result -> {
            if (!locationAction) completed.put(key, result);
            if (completed.size() > 128) completed.remove(completed.keySet().iterator().next());
            if (current.getAsBoolean()) reply.accept(result);
        };
        if ("cancel_after_call_playback".equals(action.kind())) {
            if (!hasPlayback(voiceCallId) || !pendingPlayback.sessionId().equals(sessionId)) {
                finish.accept(unavailable("There is no playback waiting for this call to end."));
            } else {
                pendingPlayback = null;
                finish.accept(new JSObject().put("status", "cancelled"));
            }
            return;
        }
        if ("find_intents".equals(action.kind())) {
            if (intentDiscovery.isShutdown()) {
                finish.accept(unavailable("The phone activity closed."));
                return;
            }
            var request = action.intentRequest();
            intentDiscovery.execute(() -> {
                try {
                    var candidates = AndroidIntentCatalog.find(activity.getApplicationContext(), request.app(), request.query());
                    main.post(() -> {
                        if (!intentDiscovery.isShutdown() && current.getAsBoolean()) finish.accept(rememberIntents(sessionId, candidates));
                    });
                } catch (Exception failure) {
                    main.post(() -> {
                        if (current.getAsBoolean()) finish.accept(unavailable("Could not read the app’s available actions."));
                    });
                }
            });
            return;
        }
        if (!"location".equals(action.kind())) {
            try {
                finish.accept("run_intent".equals(action.kind()) ? runIntent(sessionId, voiceCallId, action) : open(action));
            } catch (ActivityNotFoundException | SecurityException error) {
                finish.accept(unavailable("No permitted app can open this destination."));
            }
            return;
        }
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

    private JSObject rememberIntents(String sessionId, List<AndroidIntentCatalog.Candidate> candidates) {
        long now = SystemClock.elapsedRealtime();
        intentChoices.values().removeIf(choice -> choice.expires() <= now);
        JSONArray items = new JSONArray();
        for (var candidate : candidates) {
            String id = UUID.randomUUID().toString();
            intentChoices.put(id, new IntentChoice(sessionId, now + 15 * 60_000L, candidate));
            items.put(new JSObject().put("id", id).put("app", candidate.app()).put("label", candidate.label())
                .put("action", candidate.action()).put("description", candidate.description()));
        }
        while (intentChoices.size() > 256) intentChoices.remove(intentChoices.keySet().iterator().next());
        return new JSObject().put("status", "intents").put("candidates", items);
    }

    private JSObject runIntent(String sessionId, String voiceCallId, PhoneAction action) {
        var request = action.intentRequest();
        var choice = intentChoices.get(request.candidateId());
        if (choice == null || !sessionId.equals(choice.session()) || choice.expires() <= SystemClock.elapsedRealtime())
            return unavailable("Search this phone for the app action again.");
        var candidate = choice.candidate();
        Intent destination;
        try {
            destination = candidate.intent(request.query(), request.mediaType(), request.artist());
        } catch (IllegalArgumentException invalid) {
            return unavailable("Those arguments do not match the selected app action.");
        }
        if (destination.resolveActivity(activity.getPackageManager()) == null)
            return unavailable("The app no longer offers that action.");
        boolean playback = "play_from_search".equals(candidate.action());
        String title = (playback ? "Play in " : "Open ") + candidate.label();
        if (playback && voiceCallId != null) {
            if (!CallAudioPlugin.ownsCall(voiceCallId)) return unavailable("The voice call is no longer active.");
            pendingPlayback = new PendingPlayback(voiceCallId, sessionId, action.id(), destination, title);
            return new JSObject().put("status", "after_call");
        }
        return playback ? requestPlayback(action.id(), destination, title, false)
            : launch(action.id(), destination, title, "opened");
    }

    boolean hasPlayback(String callId) {
        return callId != null && pendingPlayback != null && callId.equals(pendingPlayback.callId());
    }

    void discardPlayback() { pendingPlayback = null; }

    JSObject playAfterCall(String callId) {
        if (!hasPlayback(callId)) return unavailable("No playback is waiting for that call.");
        PendingPlayback playback = pendingPlayback;
        pendingPlayback = null;
        try {
            return requestPlayback(playback.requestId(), playback.destination(), playback.title(), true);
        } catch (ActivityNotFoundException | SecurityException e) {
            return unavailable("The music app could not open the request.");
        }
    }

    private JSObject requestPlayback(String requestId, Intent destination, String title, boolean afterCall) {
        boolean foreground = canOpenActivity();
        if ((foreground || afterCall) && MusicPlaybackAccess.playFromSearch(activity, destination)) {
            if (foreground) {
                try {
                    Intent launcher = activity.getPackageManager().getLaunchIntentForPackage(destination.getPackage());
                    if (launcher != null) activity.startActivity(launcher);
                } catch (ActivityNotFoundException | SecurityException ignored) {
                    // Playback was already requested. Opening the player is optional.
                }
            }
            return new JSObject().put("status", "requested");
        }
        return launch(requestId, destination, title, "requested");
    }

    private JSObject open(PhoneAction action) {
        Intent destination = action.webIntent();
        boolean walking = "walk_to".equals(action.kind());
        if (walking && action.mapsIntent().resolveActivity(activity.getPackageManager()) != null)
            destination = action.mapsIntent();
        var language = CallPersona.language(activity);
        String prefix = walking
            ? language.text("Walk to ", "Ir a pie a ", "Vai a piedi a ")
            : language.text("Open link on ", "Abrir enlace en ", "Apri link su ");
        return launch(action.id(), destination, prefix + action.label(), "opened");
    }

    private JSObject launch(String requestId, Intent destination, String title, String status) {
        if (canOpenActivity()) {
            activity.startActivity(destination);
            return new JSObject().put("status", status);
        }
        if (destination.resolveActivity(activity.getPackageManager()) == null)
            return unavailable("No app is available to open the destination.");
        NotificationManager notifications = activity.getSystemService(NotificationManager.class);
        if (!notifications.areNotificationsEnabled())
            return unavailable("Allow Overseer notifications or bring the app to the foreground.");
        notifications.createNotificationChannel(new NotificationChannel(
            CHANNEL, CallPersona.language(activity).text(
                "Requested phone actions", "Acciones solicitadas en el teléfono", "Azioni richieste sul telefono"
            ), NotificationManager.IMPORTANCE_DEFAULT));
        if (notifications.getNotificationChannel(CHANNEL).getImportance() == NotificationManager.IMPORTANCE_NONE)
            return unavailable("Enable notifications for requested phone actions.");
        PendingIntent open = PendingIntent.getActivity(activity, requestId.hashCode(), destination,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_ONE_SHOT);
        notifications.notify(requestId, 1, new NotificationCompat.Builder(activity, CHANNEL)
            .setSmallIcon(R.drawable.ic_voice_call)
            .setContentTitle(title)
            .setContentText(CallPersona.language(activity).text(
                "Tap to open", "Toca para abrir", "Tocca per aprire"
            )).setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setContentIntent(open).setAutoCancel(true).setTimeoutAfter(5 * 60_000L).build());
        return new JSObject().put("status", "awaiting_tap");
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
        discardPlayback();
        intentDiscovery.shutdownNow();
        intentChoices.clear();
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
