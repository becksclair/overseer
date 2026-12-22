package com.heliasar.overseer;

import android.content.Context;
import android.location.Address;
import android.location.Geocoder;
import android.location.Location;
import android.location.LocationManager;
import android.os.Build;
import android.os.Handler;
import android.os.SystemClock;
import com.getcapacitor.JSObject;
import java.io.IOException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;

/** Activity-scoped locality cache. A startup warm-up and a concurrent call share one lookup. */
final class CallLocality {
    // The preference and its consumers live on the main looper. Permission prompts are
    // owned by PhoneActions, so a camera also needs the result of an in-call grant.
    private static final LinkedHashSet<Runnable> observers = new LinkedHashSet<>();

    static android.content.SharedPreferences preferences(Context context) {
        return context.getSharedPreferences("phone-location", Context.MODE_PRIVATE);
    }

    static boolean enabled(Context context) {
        return preferences(context).getBoolean("during-calls", true);
    }

    static void setEnabled(Context context, boolean enabled) {
        preferences(context).edit().putBoolean("during-calls", enabled).apply();
        notifyChanged();
    }

    static JSObject sharingFrame(String session, int epoch, boolean enabled) {
        return new JSObject().put("type", "call.location").put("sessionId", session)
            .put("connectionEpoch", epoch).put("enabled", enabled);
    }

    static void observe(Runnable listener) { observers.add(listener); }
    static void removeObserver(Runnable listener) { observers.remove(listener); }
    static void notifyChanged() {
        for (Runnable listener : new ArrayList<>(observers)) listener.run();
    }

    private final Context context;
    private final Handler main;
    private final ExecutorService legacyGeocoder = Executors.newSingleThreadExecutor();
    private final ArrayList<Consumer<JSObject>> listeners = new ArrayList<>();
    private Lookup pending;
    private JSObject cached;
    private long cachedUntil;

    CallLocality(Context context, Handler main) {
        this.context = context;
        this.main = main;
    }

    void get(Consumer<JSObject> listener) {
        if (cached != null && SystemClock.elapsedRealtime() < cachedUntil) {
            if (listener != null) listener.accept(cached);
            return;
        }
        if (listener != null) listeners.add(listener);
        if (pending != null) return;
        pending = new Lookup();
        pending.start();
    }

    static String localityName(String city, String district, String region, String country) {
        String settlement = city == null || city.trim().isEmpty() ? district : city;
        if (settlement == null || settlement.trim().isEmpty()) return "";
        LinkedHashSet<String> parts = new LinkedHashSet<>();
        for (String part : new String[] {settlement, region, country}) {
            if (part != null && !part.trim().isEmpty()) parts.add(part.trim());
        }
        return String.join(", ", parts);
    }

    static JSObject weatherCenter(double latitude, double longitude) {
        return new JSObject().put("latitude", Math.round(latitude * 10) / 10d)
            .put("longitude", Math.round(longitude * 10) / 10d);
    }

    void clear() {
        cached = null;
        cachedUntil = 0;
        if (pending != null) pending.finish(PhoneActions.unavailable("Foreground call location is unavailable."));
    }

    void destroy() {
        clear();
        legacyGeocoder.shutdownNow();
    }

    private final class Lookup {
        private final PhoneLocationFix fix = new PhoneLocationFix(main, this::received);
        private JSObject weatherCenter;
        private final Runnable timeout = () -> finish(PhoneActions.unavailable("Timed out resolving the phone's locality."));

        void start() {
            if (!Geocoder.isPresent()) {
                finish(PhoneActions.unavailable("No locality service is available on this phone."));
                return;
            }
            main.postDelayed(timeout, 22_000);
            fix.start(context.getSystemService(LocationManager.class), 15_000);
        }

        @SuppressWarnings("deprecation")
        private void received(Location value, String error) {
            if (value == null) {
                finish(PhoneActions.unavailable(error));
                return;
            }
            Geocoder geocoder = new Geocoder(context, Locale.getDefault());
            double latitude = value.getLatitude(), longitude = value.getLongitude();
            weatherCenter = weatherCenter(latitude, longitude);
            long observedAt = value.getTime();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                try {
                    geocoder.getFromLocation(latitude, longitude, 1, new Geocoder.GeocodeListener() {
                        @Override public void onGeocode(List<Address> addresses) {
                            main.post(() -> resolved(addresses, observedAt));
                        }
                        @Override public void onError(String ignored) {
                            main.post(() -> resolved(null, observedAt));
                        }
                    });
                } catch (RuntimeException unavailable) {
                    resolved(null, observedAt);
                }
            } else {
                legacyGeocoder.execute(() -> {
                    try {
                        List<Address> addresses = geocoder.getFromLocation(latitude, longitude, 1);
                        main.post(() -> resolved(addresses, observedAt));
                    } catch (IOException | RuntimeException unavailable) {
                        main.post(() -> resolved(null, observedAt));
                    }
                });
            }
        }

        void resolved(List<Address> addresses, long observedAt) {
            if (pending != this) return;
            Address a = addresses == null || addresses.isEmpty() ? null : addresses.get(0);
            String name = a == null ? "" : localityName(a.getLocality(), a.getSubAdminArea(), a.getAdminArea(), a.getCountryName());
            if (name.isEmpty() || name.length() > 256) {
                finish(PhoneActions.unavailable("The phone could not resolve its current locality."));
                return;
            }
            cached = new JSObject().put("status", "local_context").put("locality", name)
                .put("observedAt", Instant.ofEpochMilli(observedAt).toString()).put("weatherCenter", weatherCenter);
            cachedUntil = SystemClock.elapsedRealtime() + 60_000;
            finish(cached);
        }

        void finish(JSObject result) {
            if (pending != this) return;
            pending = null;
            main.removeCallbacks(timeout);
            fix.cancel();
            var waiting = new ArrayList<>(listeners);
            listeners.clear();
            for (var listener : waiting) listener.accept(result);
        }
    }
}
