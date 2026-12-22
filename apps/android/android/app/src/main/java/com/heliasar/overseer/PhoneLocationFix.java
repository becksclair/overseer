package com.heliasar.overseer;

import android.location.Location;
import android.location.LocationManager;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.SystemClock;
import androidx.core.location.LocationManagerCompat;
import java.util.ArrayList;
import java.util.concurrent.TimeUnit;
import java.util.function.BiConsumer;

/** One bounded foreground sample. Consumers own their requests and can cancel them independently. */
final class PhoneLocationFix {
    private final Handler main;
    private final BiConsumer<Location, String> complete;
    private final ArrayList<CancellationSignal> signals = new ArrayList<>();
    private final Runnable timeout = () -> finish(null, "Timed out waiting for a current phone location.");
    private int remaining;
    private boolean active = true;

    PhoneLocationFix(Handler main, BiConsumer<Location, String> complete) {
        this.main = main;
        this.complete = complete;
    }

    void start(LocationManager manager, long timeoutMs) {
        main.postDelayed(timeout, timeoutMs);
        for (String provider : manager.getProviders(true)) {
            if (!(LocationManager.NETWORK_PROVIDER.equals(provider) || LocationManager.GPS_PROVIDER.equals(provider)
                    || "fused".equals(provider))) continue;
            try {
                CancellationSignal signal = new CancellationSignal();
                LocationManagerCompat.getCurrentLocation(manager, provider, signal, main::post, this::received);
                signals.add(signal);
                remaining++;
            } catch (SecurityException | IllegalArgumentException ignored) {
                // Approximate access or a newly disabled provider can reduce the available sources.
            }
        }
        if (remaining == 0) finish(null, "No location provider is available. Check Android location settings.");
    }

    private void received(Location fix) {
        if (!active) return;
        long age = fix == null ? Long.MAX_VALUE : SystemClock.elapsedRealtimeNanos() - fix.getElapsedRealtimeNanos();
        if (fix != null && age >= 0 && age <= TimeUnit.SECONDS.toNanos(60)) finish(fix, null);
        else if (--remaining == 0) finish(null, "No fresh location fix was available.");
    }

    private void finish(Location fix, String error) {
        if (!active) return;
        cancel();
        complete.accept(fix, error);
    }

    void unavailable() { finish(null, "Call location is off."); }

    void cancel() {
        active = false;
        main.removeCallbacks(timeout);
        for (CancellationSignal signal : signals) signal.cancel();
    }
}
