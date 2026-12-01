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
import android.provider.Settings;
import android.util.Log;
import android.widget.Toast;
import androidx.core.content.FileProvider;
import androidx.core.content.pm.PackageInfoCompat;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.DigestInputStream;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import org.json.JSONObject;

/** Main-looper coordinator for the sideloaded release's foreground update checks. */
public final class ReleaseUpdates extends BroadcastReceiver {
    private static final String LOG = "OverseerUpdates";
    // Release builds require an origin. Other builds have none and never check for updates.
    private static final HttpUrl ROOT = BuildConfig.OVERSEER_UPDATES_ORIGIN.isEmpty()
        ? null : HttpUrl.get(BuildConfig.OVERSEER_UPDATES_ORIGIN + "/");
    private static final HttpUrl FEED = ROOT == null ? null : ROOT.resolve("stable/android.json");
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final ExecutorService IO = Executors.newSingleThreadExecutor();
    private static final OkHttpClient HTTP = new OkHttpClient.Builder().followRedirects(false).build();
    private static final long INTERVAL = 15 * 60 * 1000L;
    private static MainActivity foreground;
    private static AlertDialog updatePrompt;
    private static boolean checking;
    private static boolean systemInstallerOpen;
    private static final Runnable CHECK = ReleaseUpdates::check;

    static void resume(MainActivity activity) {
        foreground = activity;
        check();
    }

    static void resumeDeferred(MainActivity activity) {
        foreground = activity;
        schedule(15_000);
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
            if (context.getPackageName().equals(info.getAppPackageName()) && sealed(installer, info)) return true;
        }
        return false;
    }

    private static boolean sealed(PackageInstaller installer, PackageInstaller.SessionInfo info) {
        if (Build.VERSION.SDK_INT >= 26) return info.isSealed();
        // Android 7 permits getNames() only on uncommitted sessions.
        try (PackageInstaller.Session session = installer.openSession(info.getSessionId())) {
            try {
                session.getNames();
                return false;
            } catch (SecurityException sealedOrGone) {
                return installer.getSessionInfo(info.getSessionId()) != null;
            }
        } catch (SecurityException | IOException unavailable) {
            return false;
        }
    }

    private static void schedule(long delay) {
        MAIN.removeCallbacks(CHECK);
        if (foreground != null) MAIN.postDelayed(CHECK, delay);
    }

    private static boolean voiceOrAssistantBusy(MainActivity activity) {
        return CallAudioPlugin.callInProgress()
            || SecureCredentialPlugin.isVoiceConnecting()
            || (activity != null && activity.hasPendingAssistantLaunch());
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
                JSONObject metadata;
                try (Response response = get(FEED)) {
                    metadata = new JSONObject(response.peekBody(16 * 1024).string());
                }
                long version = metadata.getLong("versionCode");
                PackageInfo running = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
                if (version <= PackageInfoCompat.getLongVersionCode(running)) {
                    MAIN.post(() -> finished(INTERVAL));
                    return;
                }
                String name = metadata.getString("versionName");
                if (Build.VERSION.SDK_INT >= 26 && !context.getPackageManager().canRequestPackageInstalls()) {
                    MAIN.post(() -> offerPermission(name));
                    return;
                }
                HttpUrl apk = HttpUrl.get(metadata.getString("url"));
                if (!ROOT.scheme().equals(apk.scheme()) || !ROOT.host().equals(apk.host())
                    || ROOT.port() != apk.port() || !apk.encodedPath().startsWith(ROOT.encodedPath()))
                    throw new IOException("Unexpected APK origin or path");
                File verified = downloadVerified(context, apk, version, name, metadata.getString("sha256"));
                if ("Xiaomi".equalsIgnoreCase(Build.MANUFACTURER)) {
                    MAIN.post(() -> offerSystemInstaller(verified, name));
                } else {
                    try {
                        int session = prepareSession(context, verified);
                        MAIN.post(() -> install(context, session));
                    } finally {
                        verified.delete();
                    }
                }
            } catch (Exception e) {
                Log.w(LOG, "Update check failed", e);
                MAIN.post(() -> finished(60_000));
            }
        });
    }

    private static Response get(HttpUrl url) throws IOException {
        Response response = HTTP.newCall(new Request.Builder().url(url).build()).execute();
        if (response.isSuccessful()) return response;
        response.close();
        throw new IOException("Release server returned " + response.code());
    }

    private static void finished(long delay) {
        checking = false;
        schedule(delay);
    }

    private static void offerPermission(String version) {
        finished(INTERVAL);
        MainActivity activity = foreground;
        if (activity == null) return;
        if (voiceOrAssistantBusy(activity)) {
            schedule(15_000);
            return;
        }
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

    private static void snooze(Context context) {
        context.getSharedPreferences("release-updates", 0).edit()
            .putLong("remind-after", System.currentTimeMillis() + INTERVAL).apply();
        schedule(INTERVAL);
    }

    private static void offerSystemInstaller(File apk, String version) {
        finished(INTERVAL);
        MainActivity activity = foreground;
        if (activity == null || voiceOrAssistantBusy(activity)) {
            apk.delete();
            schedule(15_000);
            return;
        }
        updatePrompt = new AlertDialog.Builder(activity)
            .setTitle("Update Overseer to " + version + "?")
            .setMessage("Open the system installer to apply the signed update from Vesper.")
            .setOnCancelListener(dialog -> snooze(activity))
            .setNegativeButton("Later", (dialog, which) -> snooze(activity))
            .setPositiveButton("Update", (dialog, which) -> {
                if (foreground != activity || voiceOrAssistantBusy(activity)) return;
                // Keep one private file readable for the lifetime of the installer's URI grant.
                File ready = installerApk(activity);
                try {
                    if (!apk.renameTo(ready)) throw new IOException("Could not stage verified APK");
                    Uri uri = FileProvider.getUriForFile(activity, activity.getPackageName() + ".fileprovider", ready);
                    Intent install = new Intent(Intent.ACTION_VIEW)
                        .setDataAndType(uri, "application/vnd.android.package-archive")
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        .putExtra(Intent.EXTRA_RETURN_RESULT, true);
                    systemInstallerOpen = true;
                    activity.openUpdateInstaller(install);
                    Log.i(LOG, "Opened system installer for verified version " + version);
                } catch (RuntimeException | IOException e) {
                    systemInstallerOpen = false;
                    ready.delete();
                    Log.w(LOG, "Could not open system installer", e);
                    Toast.makeText(activity, "Could not open the system installer", Toast.LENGTH_LONG).show();
                }
            })
            .setOnDismissListener(dialog -> {
                updatePrompt = null;
                apk.delete();
            })
            .show();
    }

    private static File installerApk(Context context) {
        return new File(context.getCacheDir(), "overseer-system-update.apk");
    }

    static void installerClosed(Context context) {
        systemInstallerOpen = false;
        installerApk(context).delete();
        snooze(context);
    }

    private static void copy(InputStream source, OutputStream destination) throws IOException {
        byte[] buffer = new byte[64 * 1024];
        int count;
        while ((count = source.read(buffer)) != -1) destination.write(buffer, 0, count);
    }

    private static File downloadVerified(Context context, HttpUrl url, long version, String name, String sha256)
            throws Exception {
        File apk = File.createTempFile("overseer-update-", ".apk", context.getCacheDir());
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            try (Response response = get(url);
                 InputStream in = new DigestInputStream(response.body().byteStream(), digest);
                 OutputStream out = new FileOutputStream(apk)) {
                copy(in, out);
            }
            StringBuilder hex = new StringBuilder();
            for (byte value : digest.digest()) hex.append(String.format(java.util.Locale.ROOT, "%02x", value));
            if (!sha256.equalsIgnoreCase(hex.toString())) throw new IOException("Incorrect APK digest");
            verifyPackage(context, apk, version, name);

            return apk;
        } catch (Exception e) {
            apk.delete();
            throw e;
        }
    }

    private static int prepareSession(Context context, File apk) throws Exception {
        PackageInstaller installer = context.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(
            PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(context.getPackageName());
        params.setSize(apk.length());
        if (Build.VERSION.SDK_INT >= 31)
            params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
        int id = installer.createSession(params);
        try (PackageInstaller.Session session = installer.openSession(id);
             InputStream in = new FileInputStream(apk);
             OutputStream out = session.openWrite("base.apk", 0, apk.length())) {
            copy(in, out);
            session.fsync(out);
        } catch (Exception e) {
            installer.abandonSession(id);
            throw e;
        }
        return id;
    }

    @SuppressWarnings("deprecation")
    private static void verifyPackage(Context context, File apk, long version, String name) throws Exception {
        PackageManager pm = context.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo candidate = pm.getPackageArchiveInfo(apk.toString(), flags);
        PackageInfo installed = pm.getPackageInfo(context.getPackageName(), flags);
        if (candidate == null || !installed.packageName.equals(candidate.packageName) ||
            version != PackageInfoCompat.getLongVersionCode(candidate) ||
            !name.equals(candidate.versionName))
            throw new IOException("Incorrect APK package or version");
        Signature[] expected = Build.VERSION.SDK_INT >= 28 ? installed.signingInfo.getApkContentsSigners() : installed.signatures;
        Signature[] actual = Build.VERSION.SDK_INT >= 28 ? candidate.signingInfo.getApkContentsSigners() : candidate.signatures;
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
            int flags = Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0;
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
                foreground.startActivity(confirm);
            } else {
                context.getPackageManager().getPackageInstaller().abandonSession(id);
            }
            return;
        }
        Log.i(LOG, "PackageInstaller status " + status + " for session " + id);
        if (status != PackageInstaller.STATUS_SUCCESS && foreground != null)
            Toast.makeText(foreground, "Overseer update was not installed", Toast.LENGTH_SHORT).show();
        schedule(INTERVAL);
    }
}
