package com.heliasar.overseer;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.pm.ServiceInfo;
import android.net.Uri;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingWorkPolicy;
import androidx.work.ForegroundInfo;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkInfo;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.function.BooleanSupplier;
import java.util.function.LongConsumer;
import okhttp3.Call;
import okhttp3.OkHttpClient;
import okhttp3.RequestBody;
import org.json.JSONObject;

/** One picked original. The outbox alone sends the message, even after a process restart. */
public final class ChatUploadWorker extends Worker {
    private static final String CHANNEL = "chat_uploads";
    private static final String ROOT = "/v1/android/devices/self/uploads/";
    // An ordinary tunnel accepts 100 MB. Retry at most one small part on a mobile connection.
    static final int PART = 8 * 1024 * 1024;
    private volatile Call active;

    public ChatUploadWorker(@NonNull Context app, @NonNull WorkerParameters parameters) {
        super(app, parameters);
    }

    static JSONObject status(Context app, String id, String uri, String filename, boolean start) throws Exception {
        WorkManager manager = WorkManager.getInstance(app);
        String pairing = SecureCredentialPlugin.pairing(app);
        String name = CHANNEL + pairing + id;
        var jobs = manager.getWorkInfosForUniqueWork(name).get();
        if (start || jobs.isEmpty()) {
            var job = new OneTimeWorkRequest.Builder(ChatUploadWorker.class)
                .setInputData(new Data.Builder().putString("pairing", pairing).putString("id", id)
                    .putString("uri", uri).putString("filename", filename).build())
                .setConstraints(new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build();
            manager.enqueueUniqueWork(name, ExistingWorkPolicy.KEEP, job).getResult().get();
            return new JSONObject();
        }
        WorkInfo job = jobs.get(0);
        if (job.getState() == WorkInfo.State.SUCCEEDED)
            return new JSONObject().put("hash", job.getOutputData().getString("hash"));
        if (job.getState().isFinished()) throw new IOException(job.getOutputData().getString("error"));
        return new JSONObject().put("sent", job.getProgress().getLong("sent", 0))
            .put("total", job.getProgress().getLong("total", -1));
    }

    static void release(Context app, SecureCredentialPlugin.DeviceConfig device, String id) throws Exception {
        WorkManager.getInstance(app).cancelUniqueWork(CHANNEL + SecureCredentialPlugin.pairing(app) + id)
            .getResult().get();
        try (var ignored = SecureCredentialPlugin.executeBytes(SecureCredentialPlugin.Clients.UPLOAD,
                device, ROOT + id, "DELETE", null, null)) { }
    }

    @Override public void onStopped() {
        Call call = active;
        if (call != null) call.cancel();
    }

    @Override @NonNull public Result doWork() {
        Context app = getApplicationContext();
        Data data = getInputData();
        String pairing = data.getString("pairing");
        try {
            var device = SecureCredentialPlugin.config(app, pairing);
            String filename = data.getString("filename");
            Uri uri = Uri.parse(data.getString("uri"));
            long total = PhoneMedia.content(app, uri, null).contentLength();
            var notifications = app.getSystemService(NotificationManager.class);
            notifications.createNotificationChannel(new NotificationChannel(CHANNEL, "Chat uploads",
                NotificationManager.IMPORTANCE_LOW));
            int notificationId = getId().hashCode();
            var notice = new NotificationCompat.Builder(app, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_sys_upload).setOngoing(true)
                .setContentTitle(filename).setProgress(100, 0, true);
            try {
                setForegroundAsync(new ForegroundInfo(notificationId, notice.build(),
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)).get();
            } catch (java.util.concurrent.ExecutionException error) {
                // Android can deny foreground promotion on a background retry. Ordinary work
                // still has a time slice, and a later attempt picks up its last byte.
                if (!(error.getCause() instanceof android.app.ForegroundServiceStartNotAllowedException)) throw error;
            }
            try (InputStream source = app.getContentResolver().openInputStream(uri)) {
                if (source == null) throw new FileNotFoundException();
                String hash = transfer(SecureCredentialPlugin.Clients.UPLOAD, device, data.getString("id"),
                    source, total, () -> isStopped() || !pairing.equals(SecureCredentialPlugin.pairing(app)),
                    sent -> {
                        setProgressAsync(new Data.Builder().putLong("sent", sent).putLong("total", total).build());
                        int percent = total > 0 ? (int) (100 * sent / total) : 0;
                        notifications.notify(notificationId, notice.setProgress(100, percent, total <= 0).build());
                    }, call -> active = call);
                return Result.success(new Data.Builder().putString("hash", hash).build());
            }
        } catch (FileNotFoundException | SecurityException error) {
            return failed("FILE_UNAVAILABLE");
        } catch (SecureCredentialPlugin.HttpStatusException error) {
            if (error.code == 404) return Result.success(new Data.Builder().putString("hash", "legacy").build());
            if (error.code == 507 || (error.code < 500 && error.code != 409 && error.code != 429))
                return failed(error.getMessage());
            return Result.retry();
        } catch (Exception error) {
            return SecureCredentialPlugin.samePairing(pairing, SecureCredentialPlugin.pairing(app))
                ? Result.retry() : Result.failure();
        }
    }

    private static Result failed(String error) {
        return Result.failure(new Data.Builder().putString("error", error).build());
    }

    static String transfer(OkHttpClient http, SecureCredentialPlugin.DeviceConfig device, String id,
            InputStream source, long total, BooleanSupplier stopped, LongConsumer progress,
            java.util.function.Consumer<Call> current) throws Exception {
        String path = ROOT + id;
        long offset;
        try (var response = SecureCredentialPlugin.executeBytes(http, device, path, "GET", null, null)) {
            offset = new JSONObject(response.body().string()).getLong("offset");
        }
        // Re-hash the prefix locally. A changed original must not produce a splice.
        MessageDigest hash = MessageDigest.getInstance("SHA-256");
        byte[] part = new byte[PART];
        long position = 0;
        progress.accept(offset);
        for (;;) {
            if (stopped.getAsBoolean()) throw new IOException("Stopped");
            int length = position < offset ? (int) Math.min(PART, offset - position) : PART;
            int count = source.readNBytes(part, 0, length);
            if (count == 0) break;
            hash.update(part, 0, count);
            if (position == offset) {
                Call call = http.newCall(SecureCredentialPlugin.authenticated(device, path)
                    .header("X-Upload-Offset", Long.toString(offset))
                    .put(RequestBody.create(part, null, 0, count)).build());
                current.accept(call);
                if (stopped.getAsBoolean()) throw new IOException("Stopped");
                try (var response = call.execute()) {
                    if (!response.isSuccessful()) throw new SecureCredentialPlugin.HttpStatusException(response.code());
                    offset = new JSONObject(response.body().string()).getLong("offset");
                    if (offset != position + count) throw new IOException("Unexpected position");
                }
                progress.accept(offset);
            }
            position += count;
        }
        if (offset != position || (total >= 0 && position != total)) throw new FileNotFoundException("File changed");
        return HexFormat.of().formatHex(hash.digest());
    }
}
