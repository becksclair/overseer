package com.heliasar.overseer;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.SystemClock;
import androidx.annotation.NonNull;
import java.util.ArrayList;
import java.util.List;
import java.util.function.LongSupplier;
import java.util.function.Supplier;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Response;

/**
 * Every request to the paired computer goes through this. The computer says with each answer where
 * else it can be reached. What it said is kept under the address of the pairing, which stays as it
 * is, so another pairing never uses it.
 */
final class DaemonAddresses {
    /** On every answer of the daemon. One without it comes from something in front of it. */
    static final String OWN = "X-Overseer";
    static final String LIST = "X-Overseer-Addresses";
    private static volatile SharedPreferences store;

    private static final Addresses ADDRESSES = over(() -> store, SystemClock::elapsedRealtime);

    static Addresses over(Supplier<SharedPreferences> kept, LongSupplier now) {
        return new Addresses(new Addresses.Service() {
            @Override public HttpUrl home(HttpUrl url) {
                return url.resolve("/");
            }

            @Override public List<HttpUrl> known(HttpUrl home) {
                SharedPreferences saved = kept.get();
                return withHome(saved == null ? "" : saved.getString(home.toString(), ""), home);
            }

            @Override public void heard(HttpUrl home, Response response) {
                SharedPreferences saved = kept.get();
                if (saved == null || response.header(OWN) == null) return;
                String before = saved.getString(home.toString(), null);
                String list = response.header(LIST, before == null ? "" : before);
                if (!list.equals(before)) saved.edit().clear().putString(home.toString(), list).apply();
            }

            @Override public boolean isOwn(HttpUrl home, Response response) {
                if (response.header(OWN) != null || response.isSuccessful() || response.code() == 101
                    || response.code() == 304) return true;
                // An earlier version of the daemon does not sign. One that did once always does.
                SharedPreferences saved = kept.get();
                return saved == null || !saved.contains(home.toString());
            }
        }, now);
    }

    /** The address of the pairing stays the last resort if the computer no longer names it. */
    static List<HttpUrl> withHome(String list, HttpUrl home) {
        List<HttpUrl> known = new ArrayList<>();
        for (String address : list.split(" ")) {
            HttpUrl url = HttpUrl.parse(address);
            if (url != null && !known.contains(url)) known.add(url);
        }
        if (!known.contains(home)) known.add(home);
        return known;
    }

    static OkHttpClient.Builder client() {
        return ADDRESSES.client();
    }

    /** Whoever reads the pairing is about to send something, in the app or in the background. */
    static void use(Context context) {
        if (store != null) return;
        synchronized (DaemonAddresses.class) {
            if (store != null) return;
            Context app = context.getApplicationContext();
            store = app.getSharedPreferences("overseer-addresses", Context.MODE_PRIVATE);
            app.getSystemService(ConnectivityManager.class).registerDefaultNetworkCallback(
                new ConnectivityManager.NetworkCallback() {
                    @Override public void onAvailable(@NonNull Network network) {
                        ADDRESSES.startOver();
                    }
                });
        }
    }

    private DaemonAddresses() {}
}
