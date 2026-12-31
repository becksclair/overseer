package com.heliasar.overseer;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInstaller;
import android.content.res.AssetFileDescriptor;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.TetheringInterface;
import android.net.TetheringManager;
import android.os.SystemClock;
import android.util.Log;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetSocketAddress;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CancellationException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Brings the watch app that this app carries onto the watch. An Overseer that is there already gets
 * it over Android's own link and installs it itself. Without one, or if the watch refuses, it goes
 * through wireless debugging, for which the owner has to do a few things on the watch.
 */
final class WatchUpdate {
    enum Phase { IDLE, CHECKING, GUIDE, PAIRING, CONNECTING, SENDING, INSTALLING, CONFIRM, STARTING, DONE, FAILED }

    /** What only the owner can do. */
    enum Step {
        // Shown one after another, as nothing tells when they are done.
        DEVELOPER, OPTIONS, NETWORK, DEBUGGING,
        // Shown when what the phone sees calls for them.
        PAIR, CODE, HOTSPOT
    }

    enum Net { NONE, WIFI, HOTSPOT }

    /** Ends the update with something that the owner is told. */
    private static final class Stopped extends RuntimeException {
        final String reason;

        Stopped(String reason, String detail) {
            super(detail);
            this.reason = reason;
        }
    }

    private static final String LOG = "OverseerWatch";
    private static final String APK = "watch.apk";
    private static final Pattern VERSION = Pattern.compile("versionCode=(\\d+)");
    private static final long FIRST_LOOK = 4_000;
    /** How long the watch may take to show up once the owner says that wireless debugging is on. */
    private static final long LOOK = 25_000;
    private static final long INSTALL = 5 * 60_000;
    /** The app is there by then. It only may not have reached this phone yet. */
    private static final long LINK = 20_000;
    private static WatchUpdate current;

    private final Context app;
    private final WatchLink link;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final ExecutorService sender = Executors.newCachedThreadPool();

    // Guarded by this. The worker waits on it for the owner and for the network.
    private Runnable listener = () -> {};
    private Phase phase = Phase.IDLE;
    private Step step;
    private boolean isLooking;
    private boolean isCancelled;
    private boolean isHotspotOn;
    private boolean isOverWifi;
    private boolean isMissing;
    private boolean isWrongCode;
    private boolean isApart;
    private WatchLink.Watch watch;
    private int percent = -1;
    private String reason;
    private String detail;
    private String code;
    private Step manual;
    private long saidDoneAt;
    private int unreachable;

    private WatchUpdate(Context context) {
        app = context.getApplicationContext();
        link = new WatchLink(app);
        app.getSystemService(TetheringManager.class).registerTetheringEventCallback(Runnable::run,
            new TetheringManager.TetheringEventCallback() {
                @Override public void onTetheredInterfacesChanged(Set<TetheringInterface> interfaces) {
                    boolean isOn = interfaces.stream()
                        .anyMatch(one -> one.getType() == TetheringManager.TETHERING_WIFI);
                    synchronized (WatchUpdate.this) {
                        isHotspotOn = isOn;
                        WatchUpdate.this.notifyAll();
                    }
                }
            });
    }

    static synchronized WatchUpdate of(Context context) {
        if (current == null) current = new WatchUpdate(context);
        return current;
    }

    /** An update of this app would end the one of the watch. */
    static synchronized boolean isRunning() {
        return current != null && current.isBusy();
    }

    synchronized boolean isBusy() {
        return phase != Phase.IDLE && phase != Phase.DONE && phase != Phase.FAILED;
    }

    synchronized void listen(Runnable changed) { listener = changed; }

    // What the settings page asks for

    /** Asks the watch for its version, without changing anything. */
    void look() {
        synchronized (this) {
            if (isBusy() || isLooking) return;
            isLooking = true;
            if (phase == Phase.DONE) phase = Phase.IDLE;
        }
        changed();
        worker.execute(() -> {
            WatchLink.Watch found = link.find();
            synchronized (this) {
                isLooking = false;
                watch = found;
            }
            changed();
        });
    }

    void start() {
        synchronized (this) {
            if (isBusy()) return;
            phase = Phase.CHECKING;
            step = null;
            isCancelled = isOverWifi = isMissing = isWrongCode = isApart = false;
            percent = -1;
            reason = detail = code = null;
            manual = preferences().getBoolean("paired", false) ? Step.NETWORK : Step.DEVELOPER;
            saidDoneAt = 0;
            unreachable = 0;
        }
        changed();
        worker.execute(this::run);
    }

    synchronized void cancel() {
        isCancelled = true;
        notifyAll();
    }

    /** The owner says that they did the step on the screen. */
    synchronized void next() {
        if (step != manual) return;
        if (manual == Step.DEBUGGING) {
            saidDoneAt = SystemClock.elapsedRealtime();
            isMissing = false;
        } else {
            manual = Step.values()[manual.ordinal() + 1];
        }
        notifyAll();
    }

    synchronized void back() {
        // The hotspot is only a suggestion on a Wi-Fi. The watch may just have been slow.
        if (step == Step.HOTSPOT) manual = Step.NETWORK;
        else if (step == manual && manual != Step.DEVELOPER) manual = Step.values()[manual.ordinal() - 1];
        saidDoneAt = 0;
        unreachable = 0;
        isMissing = isApart = false;
        notifyAll();
    }

    synchronized void enter(String digits) {
        code = digits;
        isWrongCode = false;
        notifyAll();
    }

    synchronized JSONObject state() {
        try {
            WatchLink.Info info = watch == null ? null : watch.info();
            return new JSONObject()
                .put("phase", phase.name().toLowerCase(java.util.Locale.ROOT))
                .put("step", step == null ? null : step.name().toLowerCase(java.util.Locale.ROOT))
                .put("available", hasApk() ? BuildConfig.VERSION_NAME : null)
                .put("watch", watch == null ? null : watch.name())
                .put("installed", info == null ? null : info.versionName())
                .put("isCurrent", info != null && info.versionCode() == BuildConfig.VERSION_CODE)
                .put("isLooking", isLooking)
                .put("isOverWifi", isOverWifi)
                .put("isHotspot", isHotspotOn)
                .put("isApart", isApart)
                .put("isMissing", isMissing)
                .put("isWaiting", saidDoneAt != 0 && !isMissing)
                .put("isWrongCode", isWrongCode)
                .put("percent", percent)
                .put("reason", reason)
                .put("detail", detail);
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    // The worker

    private void run() {
        try {
            update();
            show(Phase.DONE);
        } catch (CancellationException cancelled) {
            show(Phase.IDLE);
        } catch (Stopped stopped) {
            fail(stopped.reason, stopped.getMessage());
        } catch (Exception failure) {
            Log.w(LOG, "Could not update the watch", failure);
            fail("unknown", failure.toString());
        }
    }

    private void fail(String why, String what) {
        synchronized (this) {
            reason = why;
            detail = what;
        }
        show(Phase.FAILED);
    }

    private void update() throws Exception {
        stopForCall();
        WatchLink.Watch found = link.find();
        boolean hasOverseer = found != null && found.info() != null;
        boolean hasAnswered;
        synchronized (this) {
            hasAnswered = watch != null && watch.info() != null;
            watch = found;
        }
        changed();
        stopIfCancelled();
        // Its Overseer is only out of reach. That is no reason to install it anew.
        if (hasAnswered && !hasOverseer) throw new Stopped("link_lost", "The watch did not answer");

        if (hasOverseer) {
            WatchLink.Info info = found.info();
            if (info.versionCode() == BuildConfig.VERSION_CODE) return;
            if (info.versionCode() > BuildConfig.VERSION_CODE) throw new Stopped("newer", info.versionName());
            if (info.canInstall() && isDoneByWatch(found)) return;
        }
        WatchLink.Debugging debugging = hasOverseer
            ? link.turnOnDebugging(found.node()) : new WatchLink.Debugging(false, false);
        try {
            installThroughDebugging(debugging);
        } finally {
            if (debugging.isOpenedHere())
                sender.execute(() -> link.turnOffDebugging(found.node()));
        }
    }

    /** Sends the app over Android's link. False if the watch does not let its Overseer install it. */
    private boolean isDoneByWatch(WatchLink.Watch to) throws Exception {
        String attempt = UUID.randomUUID().toString();
        show(Phase.SENDING, 0);
        long size;
        try (AssetFileDescriptor apk = app.getAssets().openFd(APK)) { size = apk.getLength(); }
        Future<?> sending = sender.submit(() -> {
            try (InputStream apk = app.getAssets().open(APK)) {
                link.send(to.node(), attempt, apk, size);
            }
            return null;
        });

        boolean isDone = false;
        try {
            isDone = isInstalledByWatch(to, attempt, size, sending);
            return isDone;
        } finally {
            if (!isDone) link.stopSending(to.node(), attempt);
        }
    }

    private boolean isInstalledByWatch(WatchLink.Watch to, String attempt, long size, Future<?> sending)
        throws Exception {
        long deadline = SystemClock.elapsedRealtime() + INSTALL;
        long isCutSince = 0;
        while (SystemClock.elapsedRealtime() < deadline) {
            pause(1_500);
            WatchLink.Info info = answer(to.node());
            if (info != null && info.versionCode() == BuildConfig.VERSION_CODE) {
                synchronized (this) { watch = new WatchLink.Watch(to.node(), to.name(), info); }
                return true;
            }
            if (info != null && attempt.equals(info.attempt())) {
                switch (info.state()) {
                    // It counts what arrived. What left the phone may still wait for Bluetooth.
                    case "receiving" -> {
                        stopForCall();
                        int now = (int) (info.received() * 100 / size);
                        if (now > percentNow()) deadline = SystemClock.elapsedRealtime() + INSTALL;
                        show(Phase.SENDING, now);
                    }
                    case "installing" -> show(Phase.INSTALLING);
                    case "confirm" -> show(Phase.CONFIRM);
                    case "failed" -> {
                        if (info.status() == PackageInstaller.STATUS_FAILURE_STORAGE)
                            throw new Stopped("storage", info.detail());
                        if (info.status() == PackageInstaller.STATUS_FAILURE_ABORTED)
                            throw new Stopped("declined", info.detail());
                        Log.w(LOG, "The watch did not install it: " + info.status() + " " + info.detail());
                        return false;
                    }
                    default -> {}
                }
            }
            if (!sending.isDone()) continue;
            try {
                sending.get();
            } catch (Exception cut) {
                // The watch may be about to say why it hung up.
                if (isCutSince == 0) isCutSince = SystemClock.elapsedRealtime();
                else if (SystemClock.elapsedRealtime() - isCutSince > 10_000)
                    throw new Stopped("link_lost", cut.toString());
            }
        }
        throw new Stopped("silent", null);
    }

    private synchronized int percentNow() { return percent; }

    private WatchLink.Info answer(String node) {
        try {
            return link.info(node);
        } catch (Exception silent) {
            return null;
        }
    }

    private void installThroughDebugging(WatchLink.Debugging debugging) throws Exception {
        synchronized (this) {
            isOverWifi = true;
            if (debugging.isOn()) {
                manual = Step.DEBUGGING;
                saidDoneAt = SystemClock.elapsedRealtime();
            }
        }
        AdbIdentity identity = AdbIdentity.load();
        Set<InetSocketAddress> unpaired = new HashSet<>();
        Set<InetSocketAddress> others = new HashSet<>();
        // A watch that has just opened this way itself may have to join the Wi-Fi first.
        long patientUntil = SystemClock.elapsedRealtime() + (debugging.isOn() ? LOOK : FIRST_LOOK);
        Net before = null;
        int lost = 0;
        show(Phase.CHECKING);

        try (WatchFinder finder = new WatchFinder(app, this::wake)) {
            while (true) {
                Net net = network();
                synchronized (this) {
                    // A watch that changes the network has to switch on wireless debugging again.
                    if (before != null && before != net) {
                        isApart = isMissing = false;
                        saidDoneAt = 0;
                        unreachable = 0;
                        if (manual == Step.DEBUGGING) manual = Step.NETWORK;
                    }
                    before = net;
                }

                // One that is gone can no longer show a code.
                unpaired.retainAll(finder.connectable());
                for (InetSocketAddress address : finder.connectable()) {
                    if (unpaired.contains(address) || others.contains(address)) continue;
                    show(Phase.CONNECTING);
                    AdbClient adb;
                    try {
                        adb = AdbClient.connect(address, identity);
                    } catch (AdbClient.NotPaired unknown) {
                        unpaired.add(address);
                        continue;
                    } catch (IOException silent) {
                        Log.i(LOG, "Could not reach a device that offers wireless debugging", silent);
                        synchronized (this) { unreachable++; }
                        continue;
                    }
                    try (adb) {
                        // Other phones nearby can offer the same.
                        if (!adb.run("getprop ro.build.characteristics").contains("watch")) {
                            others.add(address);
                            continue;
                        }
                        preferences().edit().putBoolean("paired", true).apply();
                        install(adb, debugging.isOpenedHere());
                        return;
                    } catch (IOException cut) {
                        Log.w(LOG, "Lost the watch while installing", cut);
                        if (++lost == 3) throw new Stopped("wifi_lost", cut.toString());
                    }
                }

                String digits;
                synchronized (this) {
                    digits = code;
                    code = null;
                }
                if (digits != null) {
                    show(Phase.PAIRING);
                    if (isPaired(finder.pairing(), digits, identity)) {
                        unpaired.clear();
                        patientUntil = SystemClock.elapsedRealtime() + 3 * FIRST_LOOK;
                        show(Phase.CONNECTING);
                    } else {
                        synchronized (this) { isWrongCode = true; }
                    }
                }

                boolean hasCode = !finder.pairing().isEmpty();
                boolean isPatient = SystemClock.elapsedRealtime() < patientUntil
                    && !hasCode && unpaired.isEmpty() && net != Net.NONE;
                if (!isPatient) guide(net, hasCode, !unpaired.isEmpty());
                pause(1_000);
                finder.renew();
            }
        }
    }

    private void guide(Net net, boolean hasCode, boolean isUnpaired) {
        synchronized (this) {
            boolean isLate = manual == Step.DEBUGGING && saidDoneAt != 0
                && SystemClock.elapsedRealtime() - saidDoneAt > LOOK;
            isMissing = isLate && net == Net.HOTSPOT;
            isApart = isApart || (net == Net.WIFI && (isLate || unreachable > 2));
            step = next(net, isApart, hasCode, isUnpaired, manual);
            if (step != Step.CODE && step != Step.PAIR) isWrongCode = false;
        }
        show(Phase.GUIDE);
    }

    /** What to ask of the owner, from what the phone can see. */
    static Step next(Net net, boolean isApart, boolean hasCode, boolean isUnpaired, Step manual) {
        if (hasCode) return Step.CODE;
        if (isUnpaired) return Step.PAIR;
        if (net == Net.NONE || (net == Net.WIFI && isApart)) return Step.HOTSPOT;
        return manual;
    }

    private boolean isPaired(List<InetSocketAddress> addresses, String digits, AdbIdentity identity)
        throws Exception {
        for (InetSocketAddress address : addresses) {
            try {
                AdbPairing.pair(address, digits, identity);
                return true;
            } catch (IOException refused) {
                Log.i(LOG, "Could not pair", refused);
            }
        }
        return false;
    }

    private void install(AdbClient adb, boolean isOpenedByWatch) throws Exception {
        String name = app.getPackageName();
        show(Phase.SENDING, 0);
        String said;
        try (AssetFileDescriptor apk = app.getAssets().openFd(APK); InputStream input = apk.createInputStream()) {
            long size = apk.getLength();
            said = adb.run("cmd package install -r -S " + size, input, sent -> {
                stopIfCancelled();
                stopForCall();
                if (sent == size) show(Phase.INSTALLING);
                else show(Phase.SENDING, (int) (sent * 100 / size));
            });
        }
        if (!said.startsWith("Success"))
            throw new Stopped(said.contains("INSUFFICIENT_STORAGE") ? "storage" : "refused", said);

        // From now on the app on the watch installs what this phone sends, and can open this way again.
        adb.run("appops set " + name + " REQUEST_INSTALL_PACKAGES allow");
        adb.run("pm grant " + name + " android.permission.WRITE_SECURE_SETTINGS");
        Matcher version = VERSION.matcher(adb.run("dumpsys package " + name));
        if (!version.find() || Long.parseLong(version.group(1)) != BuildConfig.VERSION_CODE)
            throw new Stopped("refused", "The watch still reports another version");

        // Android passes nothing on to an app that was never opened.
        show(Phase.STARTING);
        adb.run("am start -n " + name + "/com.heliasar.overseer.wear.WearActivity");
        if (isOpenedByWatch) {
            closeDebugging(adb);
            // Then nothing is left on that the owner might want to switch off again.
            synchronized (this) { isOverWifi = false; }
        }
        long deadline = SystemClock.elapsedRealtime() + LINK;
        while (SystemClock.elapsedRealtime() < deadline) {
            WatchLink.Watch found = link.find();
            synchronized (this) { watch = found; }
            if (found != null && found.info() != null
                && found.info().versionCode() == BuildConfig.VERSION_CODE) return;
            pause(1_000);
        }
    }

    private static void closeDebugging(AdbClient adb) {
        try {
            adb.run("settings put global adb_wifi_enabled 0");
        } catch (IOException closed) {
            // This ends the connection that asked for it.
        }
    }

    private Net network() {
        synchronized (this) {
            if (isHotspotOn) return Net.HOTSPOT;
        }
        ConnectivityManager connectivity = app.getSystemService(ConnectivityManager.class);
        for (Network network : connectivity.getAllNetworks()) {
            NetworkCapabilities has = connectivity.getNetworkCapabilities(network);
            if (has != null && has.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                && has.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)) return Net.WIFI;
        }
        return Net.NONE;
    }

    private boolean hasApk() {
        try (AssetFileDescriptor apk = app.getAssets().openFd(APK)) {
            return apk.getLength() > 0;
        } catch (IOException missing) {
            return false;
        }
    }

    private SharedPreferences preferences() { return app.getSharedPreferences("watch-update", 0); }

    private synchronized void wake() { notifyAll(); }

    private synchronized void stopIfCancelled() {
        if (isCancelled) throw new CancellationException();
    }

    /** The watch app ends when it is replaced, and a call through it as well. */
    private void stopForCall() {
        if (WearPhoneService.binding(app) != null) throw new Stopped("in_call", null);
    }

    private void pause(long millis) throws InterruptedException {
        synchronized (this) {
            stopIfCancelled();
            wait(millis);
            stopIfCancelled();
        }
    }

    private void show(Phase now) { show(now, -1); }

    private void show(Phase now, int done) {
        synchronized (this) {
            if (now == phase && done == percent && now != Phase.GUIDE) return;
            phase = now;
            percent = done;
            if (now != Phase.GUIDE) step = null;
        }
        changed();
    }

    private void changed() {
        Runnable listening;
        synchronized (this) { listening = listener; }
        listening.run();
    }
}
