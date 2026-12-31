package com.heliasar.overseer.wear;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInstaller;
import android.os.Build;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import org.json.JSONException;
import org.json.JSONObject;

/** Replaces this app with the version that the phone sent. Android checks its signature. */
public final class WatchInstaller extends BroadcastReceiver {
    private static final String CHANNEL = "update";
    private static final int NOTICE = 41;
    private static volatile long received;

    /** How the last update went, for the phone to ask. The attempt is the phone's name for it. */
    static JSONObject state(Context context) throws JSONException {
        SharedPreferences saved = context.getSharedPreferences("update", 0);
        return new JSONObject()
            .put("attempt", saved.getString("attempt", ""))
            .put("state", saved.getString("state", ""))
            .put("received", received)
            .put("status", saved.getInt("status", 0))
            .put("detail", saved.getString("detail", ""));
    }

    static void begin(Context context, String attempt) {
        context.getSharedPreferences("update", 0).edit().putString("attempt", attempt).commit();
        received = 0;
        save(context, "receiving", 0, null);
    }

    private static void save(Context context, String state, int status, String detail) {
        context.getSharedPreferences("update", 0).edit()
            .putString("state", state).putInt("status", status)
            .putString("detail", detail == null ? "" : detail).commit();
    }

    static void failed(Context context, Exception failure) {
        save(context, "failed", failure instanceof SecurityException
            ? PackageInstaller.STATUS_FAILURE_BLOCKED : PackageInstaller.STATUS_FAILURE,
            failure.getMessage());
    }

    static void install(Context context, InputStream apk, long size) throws IOException {
        PackageInstaller installer = context.getPackageManager().getPackageInstaller();
        // An interrupted transfer leaves its copy behind.
        for (PackageInstaller.SessionInfo left : installer.getMySessions())
            installer.abandonSession(left.getSessionId());

        PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(
            PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(context.getPackageName());
        params.setSize(size);
        if (Build.VERSION.SDK_INT >= 31)
            params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
        int id = installer.createSession(params);
        try (PackageInstaller.Session session = installer.openSession(id)) {
            try (OutputStream out = session.openWrite("base.apk", 0, size)) {
                byte[] buffer = new byte[64 * 1024];
                for (int count; (count = apk.read(buffer)) != -1; received += count)
                    out.write(buffer, 0, count);
                if (received != size) throw new EOFException("The phone stopped sending");
                session.fsync(out);
            }
            save(context, "installing", 0, null);
            int flags = Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0;
            session.commit(PendingIntent.getBroadcast(context, id,
                new Intent(context, WatchInstaller.class), flags).getIntentSender());
        } catch (IOException | RuntimeException failure) {
            installer.abandonSession(id);
            throw failure;
        }
    }

    @Override public void onReceive(Context context, Intent intent) {
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        // Then this process is about to end, and the new version answers the phone.
        if (status == PackageInstaller.STATUS_SUCCESS) return;
        if (status != PackageInstaller.STATUS_PENDING_USER_ACTION) {
            save(context, "failed", status,
                intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE));
            return;
        }
        Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
        if (confirm == null) return;
        save(context, "confirm", status, null);
        askOwner(context, confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
    }

    /** Android only lets an app that is open show the question itself. */
    private static void askOwner(Context context, Intent confirm) {
        NotificationManager notices = context.getSystemService(NotificationManager.class);
        notices.createNotificationChannel(new NotificationChannel(CHANNEL,
            context.getString(R.string.update_channel), NotificationManager.IMPORTANCE_HIGH));
        notices.notify(NOTICE, new Notification.Builder(context, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle(context.getString(R.string.update_ready))
            .setContentText(context.getString(R.string.update_confirm))
            .setAutoCancel(true)
            .setContentIntent(PendingIntent.getActivity(context, 0, confirm,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT))
            .build());
        context.startActivity(confirm);
    }
}
