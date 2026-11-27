package com.heliasar.overseer;

import android.Manifest;
import android.app.KeyguardManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationManager;
import android.os.Build;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import androidx.core.app.NotificationCompat;
import androidx.core.location.LocationManagerCompat;
import com.getcapacitor.JSObject;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

/** Runs on the Activity thread. Only the native socket owner may submit a request. */
final class PhoneActions {
    private static final String CHANNEL = "phone-actions";
    private final MainActivity activity;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final LinkedHashMap<String, JSObject> completed = new LinkedHashMap<>();
    private LocationRequest location;
    // A timed-out dialog may still deliver a permission result; don't assign it to a new request.
    boolean permissionDialog;
    boolean resumed;
    private boolean permissionReturned;

    PhoneActions(MainActivity activity) { this.activity = activity; }

    void run(String sessionId, PhoneAction action, BooleanSupplier current, Consumer<JSObject> reply) {
        if (!current.getAsBoolean()) return;
        String key = sessionId + ":" + action.id();
        JSObject previous = completed.get(key);
        if (previous != null) {
            reply.accept(previous);
            return;
        }
        Consumer<JSObject> finish = result -> {
            completed.put(key, result);
            if (completed.size() > 128) completed.remove(completed.keySet().iterator().next());
            if (current.getAsBoolean()) reply.accept(result);
        };
        if (!"location".equals(action.kind())) {
            try {
                finish.accept(open(action));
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
        location = new LocationRequest(key, current, finish);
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

    private boolean canOpenActivity() {
        return resumed && !activity.getSystemService(KeyguardManager.class).isKeyguardLocked()
            && !activity.isFinishing() && !activity.isDestroyed();
    }

    private JSObject open(PhoneAction action) {
        Intent destination = action.webIntent();
        boolean walking = "walk_to".equals(action.kind());
        if (walking && action.mapsIntent().resolveActivity(activity.getPackageManager()) != null)
            destination = action.mapsIntent();
        if (canOpenActivity()) {
            activity.startActivity(destination);
            return new JSObject().put("status", "opened");
        }
        if (destination.resolveActivity(activity.getPackageManager()) == null)
            return unavailable("No app is available to open the destination.");
        NotificationManager notifications = activity.getSystemService(NotificationManager.class);
        if (!notifications.areNotificationsEnabled())
            return unavailable("Allow Overseer notifications or bring the app to the foreground.");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            notifications.createNotificationChannel(new NotificationChannel(
                CHANNEL, "Requested phone actions", NotificationManager.IMPORTANCE_DEFAULT));
            if (notifications.getNotificationChannel(CHANNEL).getImportance() == NotificationManager.IMPORTANCE_NONE)
                return unavailable("Enable notifications for requested phone actions.");
        }
        PendingIntent open = PendingIntent.getActivity(activity, action.id().hashCode(), destination,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_ONE_SHOT);
        notifications.notify(action.id(), 1, new NotificationCompat.Builder(activity, CHANNEL)
            .setSmallIcon(R.drawable.ic_voice_call)
            .setContentTitle(walking ? "Walk to " + action.label() : "Open link on " + action.label())
            .setContentText("Tap to open").setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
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
        permissionReturned = location != null;
        resumeLocationIfReady();
    }

    void resumeLocationIfReady() {
        if (!permissionReturned || !resumed) return;
        permissionReturned = false;
        if (location == null) return;
        if (hasLocationPermission() && location.current.getAsBoolean()) location.find();
        else location.end(unavailable("Foreground location permission is unavailable."));
    }

    void destroy() {
        if (location != null) location.end(unavailable("The phone activity closed."));
    }

    private final class LocationRequest {
        final String id;
        final BooleanSupplier current;
        final Consumer<JSObject> finish;
        final long deadline = SystemClock.elapsedRealtime() + 30_000;
        final ArrayList<CancellationSignal> signals = new ArrayList<>();
        final Runnable timeout = () -> end(unavailable("Timed out waiting for a current phone location."));
        int remaining;
        LocationRequest(String id, BooleanSupplier current, Consumer<JSObject> finish) {
            this.id = id;
            this.current = current;
            this.finish = finish;
        }
        void find() {
            main.removeCallbacks(timeout);
            main.postDelayed(timeout, Math.max(0, Math.min(15_000, deadline - SystemClock.elapsedRealtime())));
            LocationManager manager = activity.getSystemService(LocationManager.class);
            for (String provider : manager.getProviders(true)) {
                if (!(LocationManager.NETWORK_PROVIDER.equals(provider) || LocationManager.GPS_PROVIDER.equals(provider)
                    || "fused".equals(provider))) continue;
                try {
                    CancellationSignal cancel = new CancellationSignal();
                    LocationManagerCompat.getCurrentLocation(manager, provider, cancel, main::post, this::received);
                    signals.add(cancel);
                    remaining++;
                } catch (SecurityException | IllegalArgumentException ignored) {
                    // An approximate-only grant or a provider disabled during dispatch can reduce the set.
                }
            }
            if (remaining == 0) end(unavailable("No location provider is available. Check Android location settings."));
        }
        void received(Location fix) {
            if (location != this) return;
            long age = fix == null ? Long.MAX_VALUE : SystemClock.elapsedRealtimeNanos() - fix.getElapsedRealtimeNanos();
            if (fix != null && age >= 0 && age <= TimeUnit.SECONDS.toNanos(60)) {
                JSObject result = new JSObject().put("status", "location").put("latitude", fix.getLatitude())
                    .put("longitude", fix.getLongitude());
                if (fix.hasAccuracy()) result.put("accuracyMeters", (double) fix.getAccuracy());
                end(result);
            } else if (--remaining == 0) end(unavailable("No fresh location fix was available."));
        }
        void end(JSObject result) {
            if (location != this) return;
            cancel();
            if (current.getAsBoolean()) finish.accept(result);
        }
        void cancel() {
            location = null;
            permissionReturned = false;
            main.removeCallbacks(timeout);
            for (CancellationSignal signal : signals) signal.cancel();
        }
    }
}
