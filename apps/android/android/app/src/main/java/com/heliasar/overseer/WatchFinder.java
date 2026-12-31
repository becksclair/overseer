package com.heliasar.overseer;

import android.content.Context;
import android.net.Network;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.SystemClock;
import android.util.Log;
import java.io.Closeable;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.SocketException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executor;

/**
 * Knows which devices offer wireless debugging nearby, on Wi-Fi and on this phone's hotspot. Both
 * ports change each time, so they are never kept.
 */
final class WatchFinder implements Closeable {
    private static final String PAIRING = "_adb-tls-pairing._tcp";
    private static final String CONNECT = "_adb-tls-connect._tcp";
    private static final long RENEW = 8_000;

    private final NsdManager nsd;
    private final Runnable changed;
    // Android still calls back after a search has ended, so this must not be one that shuts down.
    private final Executor callbacks = Runnable::run;
    private Search pairing;
    private Search connectable;

    WatchFinder(Context context, Runnable changed) {
        nsd = context.getSystemService(NsdManager.class);
        this.changed = changed;
        pairing = new Search(PAIRING);
        connectable = new Search(CONNECT);
    }

    /**
     * Android asks for a direct answer only when a search starts, and Wi-Fi often loses the others.
     * The owner may take minutes to get there, so a search without a result starts anew.
     */
    void renew() {
        if (pairing.isStale()) {
            pairing.stop();
            pairing = new Search(PAIRING);
        }
        if (connectable.isStale()) {
            connectable.stop();
            connectable = new Search(CONNECT);
        }
    }

    /** Devices that show a code right now. */
    List<InetSocketAddress> pairing() { return pairing.addresses(); }

    /** Devices with wireless debugging switched on. */
    List<InetSocketAddress> connectable() { return connectable.addresses(); }

    @Override public void close() {
        pairing.stop();
        connectable.stop();
    }

    private final class Search implements NsdManager.DiscoveryListener {
        private final Map<String, Service> found = new HashMap<>();
        private final long since = SystemClock.elapsedRealtime();
        private boolean isRunning;
        private boolean isOver;

        Search(String type) {
            nsd.discoverServices(type, NsdManager.PROTOCOL_DNS_SD, (Network) null, callbacks, this);
        }

        synchronized boolean isStale() {
            return found.isEmpty() && SystemClock.elapsedRealtime() - since > RENEW;
        }

        synchronized List<InetSocketAddress> addresses() {
            List<InetSocketAddress> all = new ArrayList<>();
            for (Service service : found.values()) all.addAll(service.addresses);
            return all;
        }

        private synchronized void stop() {
            isOver = true;
            if (isRunning) nsd.stopServiceDiscovery(this);
            for (Service service : found.values()) service.stop();
            found.clear();
        }

        @Override public void onServiceFound(NsdServiceInfo info) {
            Service service = new Service(this);
            synchronized (this) {
                if (isOver || found.putIfAbsent(info.getServiceName(), service) != null) return;
                nsd.registerServiceInfoCallback(info, callbacks, service);
            }
        }

        @Override public void onServiceLost(NsdServiceInfo info) {
            synchronized (this) {
                Service service = found.remove(info.getServiceName());
                if (service != null) service.stop();
            }
            changed.run();
        }

        @Override public synchronized void onDiscoveryStarted(String type) {
            isRunning = true;
            if (isOver) nsd.stopServiceDiscovery(this);
        }

        @Override public synchronized void onDiscoveryStopped(String type) { isRunning = false; }
        @Override public void onStopDiscoveryFailed(String type, int error) {}
        @Override public void onStartDiscoveryFailed(String type, int error) {
            Log.w("OverseerWatch", "Cannot search for " + type + ": " + error);
        }
    }

    private final class Service implements NsdManager.ServiceInfoCallback {
        private final Search search;
        private List<InetSocketAddress> addresses = List.of();
        private boolean isWatched = true;

        Service(Search search) { this.search = search; }

        void stop() {
            if (isWatched) nsd.unregisterServiceInfoCallback(this);
            isWatched = false;
        }

        @Override public void onServiceUpdated(NsdServiceInfo info) {
            List<InetSocketAddress> now = new ArrayList<>();
            for (InetAddress host : info.getHostAddresses())
                if (!isOwn(host)) now.add(new InetSocketAddress(host, info.getPort()));
            now.sort(Comparator.comparing(address -> address.getAddress().getAddress().length));
            synchronized (search) { addresses = now; }
            changed.run();
        }

        /** This phone may have wireless debugging on as well. */
        private static boolean isOwn(InetAddress host) {
            try {
                return NetworkInterface.getByInetAddress(host) != null;
            } catch (SocketException unknown) {
                return false;
            }
        }

        @Override public void onServiceLost() {
            synchronized (search) { addresses = List.of(); }
            changed.run();
        }

        @Override public void onServiceInfoCallbackRegistrationFailed(int error) { isWatched = false; }
        @Override public void onServiceInfoCallbackUnregistered() {}
    }
}
