package com.heliasar.overseer;

import android.app.AlertDialog;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Log;
import android.widget.Toast;
import androidx.core.content.FileProvider;
import androidx.core.content.pm.PackageInfoCompat;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import okhttp3.HttpUrl;
import okhttp3.Response;

/** Only the resumed activity may prompt for or commit a verified update. */
public final class ReleaseUpdates extends BroadcastReceiver {
    static final String READY = "Update ready";
    private static final String LOG = "OverseerUpdates";
    // Release builds require an origin. Other builds have none and never check for updates.
    static final HttpUrl ROOT = BuildConfig.OVERSEER_UPDATES_ORIGIN.isEmpty()
        ? null : HttpUrl.get(BuildConfig.OVERSEER_UPDATES_ORIGIN + "/");
    /** The same files on the internet, for a phone without Tailscale. */
    private static final HttpUrl PUBLIC = BuildConfig.OVERSEER_PUBLIC_UPDATES_ORIGIN.isEmpty()
        ? null : HttpUrl.get(BuildConfig.OVERSEER_PUBLIC_UPDATES_ORIGIN + "/");
    static final Addresses ADDRESSES = new Addresses(new Addresses.Service() {
        @Override public HttpUrl home(HttpUrl url) {
            return ROOT;
        }

        @Override public List<HttpUrl> known(HttpUrl home) {
            return PUBLIC == null ? List.of(ROOT) : List.of(PUBLIC, ROOT);
        }

        @Override public boolean isOwn(HttpUrl home, Response response) {
            return response.isSuccessful() || response.code() == 416;
        }
    }, SystemClock::elapsedRealtime);
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final ExecutorService IO = Executors.newSingleThreadExecutor();
    private static final long INTERVAL = 15 * 60 * 1000L;
    private static MainActivity foreground;
    private static AlertDialog updatePrompt;
    private static boolean checking;
    private static long deferredUntil;
    private static boolean systemInstallerOpen;
    private static final Runnable CHECK = ReleaseUpdates::check;

    static File directory(Context context) {
        return new File(context.getFilesDir(), "updates");
    }

    static void resume(MainActivity activity, boolean assistantLaunch) {
        foreground = activity;
        deferredUntil = assistantLaunch ? SystemClock.elapsedRealtime() + 15_000 : 0;
        ReleaseUpdateWorker.schedule(activity);
        activity.showUpdateStatus();
        check();
    }

    static void status(Context context, String text) {
        context.getSharedPreferences("release-updates", 0).edit().putString("status", text).apply();
        MAIN.post(() -> {
            if (foreground != null) foreground.showUpdateStatus();
        });
    }

    static ReleaseApk staged(Context context) throws Exception {
        synchronized (ReleaseApk.class) {
            ReleaseApk ready = ReleaseApk.ready(directory(context), ROOT, BuildConfig.VERSION_CODE);
            String saved = context.getSharedPreferences("release-updates", 0).getString("status", "");
            if (ready == null && READY.equals(saved)) ReleaseUpdateWorker.clear(context);
            if (ready != null && saved.isEmpty()) status(context, READY);
            return ready;
        }
    }

    static void downloaded() {
        // Deliver after any pending local lookup, so an earlier empty result cannot delay the install.
        IO.execute(() -> MAIN.post(CHECK));
    }

    static void pause(MainActivity activity) {
        if (foreground != activity) return;
        foreground = null;
        MAIN.removeCallbacks(CHECK);
        if (updatePrompt != null) updatePrompt.dismiss();
    }

    static boolean installInProgress(Context context) {
        if (systemInstallerOpen) return true;
        PackageInstaller installer = context.getPackageManager().getPackageInstaller();
        for (PackageInstaller.SessionInfo info : installer.getMySessions()) {
            if (context.getPackageName().equals(info.getAppPackageName()) && info.isSealed()) return true;
        }
        return false;
    }

    private static void schedule(long delay) {
        MAIN.removeCallbacks(CHECK);
        if (foreground != null) MAIN.postDelayed(CHECK, delay);
    }

    private static boolean voiceOrAssistantBusy(MainActivity activity) {
        return SystemClock.elapsedRealtime() < deferredUntil
            || activity.dictationHoldsUpdate
            || CallAudioPlugin.callInProgress()
            || WearPhoneService.binding(activity) != null
            || WatchUpdate.isRunning()
            || PhoneLineCallController.getInstance(activity).busyForUpdates()
            || SecureCredentialPlugin.isVoiceConnecting()
            || activity.hasPendingAssistantLaunch();
    }

    private static void check() {
        if (ROOT == null || foreground == null || checking || installInProgress(foreground)
            || updatePrompt != null) return;
        long snooze = foreground.getSharedPreferences("release-updates", 0)
            .getLong("remind-after", 0) - System.currentTimeMillis();
        if (snooze > 0) {
            schedule(Math.min(snooze, INTERVAL));
            return;
        }
        if (voiceOrAssistantBusy(foreground)) {
            schedule(15_000);
            return;
        }
        Context context = foreground.getApplicationContext();
        checking = true;
        IO.execute(() -> {
            try {
                PackageInstaller installer = context.getPackageManager().getPackageInstaller();
                // Process death can leave an uncommitted copy consuming another APK's worth of space.
                for (PackageInstaller.SessionInfo info : installer.getMySessions()) {
                    if (!info.isSealed() && context.getPackageName().equals(info.getAppPackageName()))
                        installer.abandonSession(info.getSessionId());
                }
                // A crash can lose the installer result. We are back in the app with no installer open.
                ReleaseApk.installerClosed(directory(context));
                ReleaseApk ready = staged(context);
                MAIN.post(() -> offer(context, ready));
            } catch (Exception e) {
                Log.w(LOG, "Could not read staged update", e);
                MAIN.post(() -> finished(60_000));
            }
        });
    }

    private static void offer(Context context, ReleaseApk ready) {
        if (ready == null) {
            finished(INTERVAL);
            return;
        }
        File apk = ready.file(directory(context));
        switch (ReleaseApk.action(foreground != null, foreground != null && voiceOrAssistantBusy(foreground),
                context.getPackageManager().canRequestPackageInstalls(), Build.MANUFACTURER)) {
            case WAIT -> finished(15_000);
            case PERMISSION -> offerPermission(ready.name());
            case SYSTEM_INSTALLER -> offerSystemInstaller();
            case SESSION -> IO.execute(() -> {
                try {
                    int session = prepareSession(context, apk);
                    MAIN.post(() -> install(context, session));
                } catch (Exception e) {
                    Log.w(LOG, "Could not prepare update", e);
                    MAIN.post(() -> finished(60_000));
                }
            });
        }
    }

    private static void finished(long delay) {
        checking = false;
        schedule(delay);
    }

    private static void offerPermission(String version) {
        finished(INTERVAL);
        MainActivity activity = foreground;
        updatePrompt = new AlertDialog.Builder(activity)
            .setTitle("Overseer " + version + " is available")
            .setMessage("Allow Overseer to install signed updates from Vesper on this device.")
            .setOnCancelListener(dialog -> snooze(activity))
            .setNegativeButton("Later", (dialog, which) -> snooze(activity))
            .setPositiveButton("Open settings", (dialog, which) ->
                activity.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + activity.getPackageName()))))
            .setOnDismissListener(dialog -> updatePrompt = null)
            .show();
    }

    static void installNow(MainActivity activity) {
        if (foreground != activity) return;
        activity.getSharedPreferences("release-updates", 0).edit().remove("remind-after").apply();
        check();
    }

    private static void snooze(Context context) {
        context.getSharedPreferences("release-updates", 0).edit()
            .putLong("remind-after", System.currentTimeMillis() + INTERVAL).apply();
        schedule(INTERVAL);
    }

    private static void offerSystemInstaller() {
        finished(INTERVAL);
        MainActivity activity = foreground;
        updatePrompt = new AlertDialog.Builder(activity)
            .setTitle("Update Overseer?")
            .setMessage("Open the system installer to apply the signed update from Vesper.")
            .setOnCancelListener(dialog -> snooze(activity))
            .setNegativeButton("Later", (dialog, which) -> snooze(activity))
            .setPositiveButton("Update", (dialog, which) -> {
                if (foreground != activity || voiceOrAssistantBusy(activity)) return;
                checking = true;
                IO.execute(() -> {
                    try {
                        File apk = ReleaseApk.forInstaller(directory(activity), ROOT, BuildConfig.VERSION_CODE);
                        Uri uri = FileProvider.getUriForFile(activity, activity.getPackageName() + ".fileprovider", apk);
                        MAIN.post(() -> openInstaller(activity, uri));
                    } catch (Exception e) {
                        MAIN.post(() -> installerFailed(activity, e));
                    }
                });
            })
            .setOnDismissListener(dialog -> updatePrompt = null)
            .show();
    }

    private static void openInstaller(MainActivity activity, Uri uri) {
        checking = false;
        if (foreground != activity || voiceOrAssistantBusy(activity)) {
            releaseInstallerFile(activity);
            schedule(15_000);
            return;
        }
        try {
            Intent install = new Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                .putExtra(Intent.EXTRA_RETURN_RESULT, true);
            systemInstallerOpen = true;
            activity.openUpdateInstaller(install);
        } catch (RuntimeException e) {
            installerFailed(activity, e);
        }
    }

    private static void installerFailed(MainActivity activity, Exception e) {
        systemInstallerOpen = false;
        releaseInstallerFile(activity);
        finished(60_000);
        Log.w(LOG, "Could not open system installer", e);
        if (foreground == activity)
            Toast.makeText(activity, "Could not open the system installer", Toast.LENGTH_LONG).show();
    }

    private static void releaseInstallerFile(Context context) {
        IO.execute(() -> ReleaseApk.installerClosed(directory(context)));
    }

    static void installerClosed(Context context) {
        systemInstallerOpen = false;
        releaseInstallerFile(context);
        snooze(context);
    }

    private static int prepareSession(Context context, File apk) throws Exception {
        PackageInstaller installer = context.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(
            PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(context.getPackageName());
        params.setSize(apk.length());
        params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
        int id = installer.createSession(params);
        try (PackageInstaller.Session session = installer.openSession(id);
             InputStream in = new FileInputStream(apk);
             OutputStream out = session.openWrite("base.apk", 0, apk.length())) {
            in.transferTo(out);
            session.fsync(out);
        } catch (Exception e) {
            installer.abandonSession(id);
            throw e;
        }
        return id;
    }

    @SuppressWarnings("deprecation")
    static void verifyPackage(Context context, File apk, long version, String name) throws Exception {
        PackageManager pm = context.getPackageManager();
        int flags = PackageManager.GET_SIGNING_CERTIFICATES;
        PackageInfo candidate = pm.getPackageArchiveInfo(apk.toString(), flags);
        PackageInfo installed = pm.getPackageInfo(context.getPackageName(), flags);
        if (candidate == null || !installed.packageName.equals(candidate.packageName) ||
            version != PackageInfoCompat.getLongVersionCode(candidate) ||
            !name.equals(candidate.versionName))
            throw new IOException("Incorrect APK package or version");
        Signature[] expected = installed.signingInfo.getApkContentsSigners();
        Signature[] actual = candidate.signingInfo.getApkContentsSigners();
        if (expected == null || expected.length == 0 || !Arrays.equals(expected, actual))
            throw new IOException("Incorrect APK signer");
    }

    private static void install(Context context, int id) {
        checking = false;
        PackageInstaller installer = context.getPackageManager().getPackageInstaller();
        if (foreground == null || voiceOrAssistantBusy(foreground)) {
            installer.abandonSession(id);
            schedule(15_000);
            return;
        }
        try (PackageInstaller.Session session = installer.openSession(id)) {
            Intent callback = new Intent(context, ReleaseUpdates.class);
            int flags = PendingIntent.FLAG_MUTABLE;
            PendingIntent status = PendingIntent.getBroadcast(context, id, callback, flags);
            session.commit(status.getIntentSender());
            Log.i(LOG, "Committed verified update session " + id);
        } catch (Exception e) {
            installer.abandonSession(id);
            Log.w(LOG, "Could not commit update", e);
            schedule(60_000);
        }
    }

    @Override public void onReceive(Context context, Intent intent) {
        int id = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1);
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
            if (foreground != null && !voiceOrAssistantBusy(foreground) && confirm != null) {
                // Cancel may resume the activity before the terminal status broadcast arrives.
                snooze(context);
                foreground.startActivity(confirm);
            } else {
                context.getPackageManager().getPackageInstaller().abandonSession(id);
                schedule(15_000);
            }
            return;
        }
        Log.i(LOG, "PackageInstaller status " + status + " for session " + id);
        if (status != PackageInstaller.STATUS_SUCCESS) {
            snooze(context);
            if (foreground != null && status != PackageInstaller.STATUS_FAILURE_ABORTED)
                Toast.makeText(foreground, "Overseer update was not installed", Toast.LENGTH_SHORT).show();
        }
    }
}
