package com.heliasar.overseer;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.util.Log;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantLock;
import okhttp3.Call;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

/** Interruptible work: Android can stop a transfer at any point and resume it in another job. */
public final class ReleaseUpdateWorker extends Worker {
    private static final String CHANNEL = "release-updates";
    private static final String RETRY = CHANNEL + "-retry";
    private static final Constraints NETWORK = new Constraints.Builder()
        .setRequiredNetworkType(NetworkType.CONNECTED).build();
    private static final int NOTICE = 7301;
    private static final OkHttpClient HTTP = ReleaseUpdates.ADDRESSES.client()
        .followRedirects(false).readTimeout(2, TimeUnit.MINUTES).build();
    private static final ReentrantLock TRANSFER = new ReentrantLock();
    private volatile Call call;
    private NotificationCompat.Builder notification;
    private int lastPercent = -2;

    public ReleaseUpdateWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    static void schedule(Context context) {
        WorkManager manager = WorkManager.getInstance(context);
        manager.enqueueUniquePeriodicWork(CHANNEL + "-poll", ExistingPeriodicWorkPolicy.KEEP,
            new PeriodicWorkRequest.Builder(ReleaseUpdateWorker.class, 1, TimeUnit.HOURS)
                .setInitialDelay(1, TimeUnit.HOURS).setConstraints(NETWORK).build());
        wake(context);
    }

    // Opening the app or regaining a network can bypass backoff without cancelling an active transfer.
    static void wake(Context context) {
        WorkManager.getInstance(context).enqueueUniqueWork(CHANNEL, ExistingWorkPolicy.KEEP,
            new OneTimeWorkRequest.Builder(ReleaseUpdateWorker.class).setConstraints(NETWORK).build());
    }

    private Result complete(Context context) {
        if (!getTags().contains(RETRY)) WorkManager.getInstance(context).cancelUniqueWork(RETRY);
        return Result.success();
    }

    private Result retry(boolean advanced) {
        if (!advanced && getTags().contains(RETRY)) return Result.retry();
        // Only consecutive failures with no progress should accumulate exponential backoff.
        WorkManager.getInstance(getApplicationContext()).enqueueUniqueWork(RETRY,
            advanced ? ExistingWorkPolicy.REPLACE : ExistingWorkPolicy.KEEP,
            new OneTimeWorkRequest.Builder(ReleaseUpdateWorker.class).addTag(RETRY)
                .setConstraints(NETWORK).setInitialDelay(advanced ? 10 : 30, TimeUnit.SECONDS).build());
        return Result.success();
    }

    @Override public void onStopped() {
        Call active = call;
        if (active != null) active.cancel();
    }

    private Response get(Request request) throws IOException {
        call = HTTP.newCall(request);
        if (isStopped()) throw new IOException("Update stopped");
        return call.execute();
    }

    @Override @NonNull public Result doWork() {
        HttpUrl root = ReleaseUpdates.ROOT;
        if (root == null || !TRANSFER.tryLock()) return Result.success();
        Context context = getApplicationContext();
        File directory = ReleaseUpdates.directory(context);
        ReleaseApk next = null;
        long offset = 0;
        try {
            File[] legacy = context.getCacheDir().listFiles((dir, name) ->
                name.equals("overseer-system-update.apk") || (name.startsWith("overseer-update-") && name.endsWith(".apk")));
            if (legacy != null) for (File file : legacy) file.delete();

            ReleaseApk ready = ReleaseUpdates.staged(context);
            String feed;
            try (Response response = get(new Request.Builder().url(root.resolve("stable/android.json")).build())) {
                if (response.code() != 200) throw new IOException("Release server returned " + response.code());
                feed = response.peekBody(16 * 1024).string();
                next = ReleaseApk.parse(root, feed);
            }
            if (next.version() <= BuildConfig.VERSION_CODE || (ready != null && ready.version() >= next.version())) {
                ReleaseApk.clean(directory, ready, null);
                if (ready == null) clear(context);
                return complete(context);
            }

            Files.createDirectories(directory.toPath());
            ReleaseApk.clean(directory, ready, next);
            File apk = next.file(directory);
            offset = apk.length();
            progress(offset, -1);
            File installed = new File(context.getApplicationInfo().sourceDir);
            ApkBlocks.update(next, feed, installed, directory, this::get, this::progress,
                () -> show("Verifying update…", -1, true),
                (file, version, name) -> ReleaseUpdates.verifyPackage(context, file, version, name));
            ReleaseApk.clean(directory, next, null);
            show(ReleaseUpdates.READY, -1, false);
            ReleaseUpdates.downloaded();
            return complete(context);
        } catch (Exception e) {
            Log.w("OverseerUpdates", "Will retry update", e);
            if (next != null) {
                String saved = lastPercent > 0 && lastPercent < 100 ? " at " + lastPercent + "%" : "";
                show("Update paused" + saved + " · Will retry", lastPercent, false);
            }
            return retry(next != null && next.file(directory).length() > offset);
        } finally {
            TRANSFER.unlock();
        }
    }

    private void progress(long bytes, long total) throws IOException {
        if (isStopped()) throw new IOException("Update stopped");
        int percent = total > 0 ? (int) (bytes * 100 / total) : -1;
        if (lastPercent == percent) return;
        lastPercent = percent;
        show("Downloading update" + (percent < 0 ? "…" : " · " + percent + "%"), percent, true);
    }

    static void clear(Context context) {
        context.getSystemService(NotificationManager.class).cancel(NOTICE);
        ReleaseUpdates.status(context, "");
    }

    private void show(String text, int percent, boolean ongoing) {
        Context context = getApplicationContext();
        ReleaseUpdates.status(context, text);
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (!manager.areNotificationsEnabled()) return;
        if (notification == null) {
            manager.createNotificationChannel(new NotificationChannel(CHANNEL, "Updates", NotificationManager.IMPORTANCE_LOW));
            PendingIntent open = PendingIntent.getActivity(context, 0,
                new Intent(context, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
            notification = new NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle("Overseer").setContentIntent(open).setOnlyAlertOnce(true);
        }
        manager.notify(NOTICE, notification.setContentText(text).setOngoing(ongoing)
            .setProgress(percent >= 0 ? 100 : 0, Math.max(0, percent), ongoing && percent < 0)
            .build());
    }
}
