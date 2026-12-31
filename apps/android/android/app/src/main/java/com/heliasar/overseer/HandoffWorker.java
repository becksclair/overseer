package com.heliasar.overseer;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ResolveInfo;
import android.database.sqlite.SQLiteException;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.OutOfQuotaPolicy;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import com.google.android.gms.tasks.Tasks;
import com.google.firebase.FirebaseApp;
import com.google.firebase.messaging.FirebaseMessaging;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.BiFunction;
import java.util.function.BooleanSupplier;
import java.util.function.IntSupplier;
import java.util.function.Predicate;
import okhttp3.OkHttpClient;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

public final class HandoffWorker extends Worker {
    private static final String DEVICE = "/v1/android/devices/self";
    private static final String HANDOFFS = DEVICE + "/handoffs";
    private static final String CHANNEL = "walking_directions";
    private static final String LIST = "list";
    private static final String TOKEN = "token";
    private static final String INBOX = "inbox";
    private static final String INBOX_NOTIFICATIONS = DEVICE + "/inbox-notifications";
    /** This app shows the cards of the whole conversation, so a tap leads to any of them. */
    private static final String SHOWS_CARDS = "?cards=1";
    /** This app can read the calendar for the days that the computer asks for, and change any event in it. */
    private static final String ANSWERS = "?days=1&saves=any";
    /** The same app, which takes no more changes with this upload. */
    private static final String ANSWERS_DAYS = "?days=1&saves=later";
    /** With exponential backoff from 30 seconds, about four hours of a network that cannot reach Overseer. */
    private static final int INBOX_ATTEMPTS = 10;
    /** Room for as many entries as the inbox can hold, with the full title of every due reminder. */
    private static final int MAX_RESPONSE_BYTES = 1024 * 1024;
    private static final int INBOX_READS = 5;
    private static final long LATER_SLOT_MS = 15 * 60_000;
    // Scheduling a handoff should not initialize TLS on the Activity's main thread.
    private static final class Network {
        static final OkHttpClient HTTP = new OkHttpClient.Builder().followRedirects(false)
            .callTimeout(15, TimeUnit.SECONDS).build();
        /** A video on a slow connection takes longer. The computer waits no longer than this either. */
        static final OkHttpClient FILES = HTTP.newBuilder().callTimeout(2, TimeUnit.MINUTES)
            .readTimeout(30, TimeUnit.SECONDS).writeTimeout(30, TimeUnit.SECONDS).build();
    }

    public HandoffWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    static void sync(Context context) {
        enqueue(context, LIST, false);
        fetchInbox(context, false);
        if (!FirebaseApp.getApps(context).isEmpty()) refreshToken(context);
    }

    static void refreshToken(Context context) {
        enqueue(context, TOKEN, false);
    }

    static void fetch(Context context, String id, boolean urgent) {
        // The previous computer might still have the push token. Never forward a pushed ID
        // to the current computer. Discover its own pending handoffs instead.
        if (PhoneAction.validId(id)) enqueue(context, LIST, urgent);
    }

    /** Each wake restarts the fetch, so it never waits for an earlier attempt's backoff. */
    static void fetchInbox(Context context, boolean urgent) {
        enqueue(context, INBOX, urgent);
    }

    static void enqueue(Context context, String operation, boolean urgent) {
        enqueue(context, operation, urgent, SecureCredentialPlugin.pairing(context));
    }

    private static String workName(String pairing, String operation) {
        return "walking-handoff-" + pairing + "-" + operation;
    }

    static void cancelLocation(Context context) {
        String pairing = SecureCredentialPlugin.pairing(context);
        if (pairing != null)
            WorkManager.getInstance(context).cancelUniqueWork(workName(pairing, PhoneReading.LOCATION));
    }

    /** Those that fall in the same quarter of an hour are one. */
    static void enqueueLater(Context context, String operation, long delayMs) {
        String pairing = SecureCredentialPlugin.pairing(context);
        if (pairing == null) return;
        long now = System.currentTimeMillis();
        long quarter = (now + delayMs) / LATER_SLOT_MS + 1;
        WorkManager.getInstance(context).enqueueUniqueWork(workName(pairing, operation + quarter),
            ExistingWorkPolicy.KEEP, request(operation, false, pairing)
                .setInitialDelay(quarter * LATER_SLOT_MS - now, TimeUnit.MILLISECONDS).build());
    }

    private static OneTimeWorkRequest.Builder request(String operation, boolean urgent, String pairing) {
        OneTimeWorkRequest.Builder work = new OneTimeWorkRequest.Builder(HandoffWorker.class)
            .setInputData(new Data.Builder().putString("operation", operation).putString("pairing", pairing)
                .putBoolean("urgent", urgent).build())
            .setConstraints(new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build());
        if (urgent) {
            work.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST);
        }
        return work;
    }

    private static void enqueue(Context context, String operation, boolean urgent, String pairing) {
        if (pairing == null) return;
        WorkManager.getInstance(context).enqueueUniqueWork(workName(pairing, operation),
            ExistingWorkPolicy.REPLACE, request(operation, urgent, pairing).build());
    }

    @Override @NonNull public Result doWork() {
        Context context = getApplicationContext();
        String operation = getInputData().getString("operation");
        String pairing = getInputData().getString("pairing");
        if (!SecureCredentialPlugin.samePairing(pairing, SecureCredentialPlugin.pairing(context)))
            return Result.success();
        Result result = run(context, operation, pairing);
        // Right after a reboot the first attempt often fails because the network is still coming up.
        boolean checkAgainFirst = Result.retry().equals(result) && getRunAttemptCount() == 0;
        if (INBOX.equals(operation) && !checkAgainFirst && pairing.equals(SecureCredentialPlugin.pairing(context)))
            PhoneInboxNotifications.restoreFollowed(context);
        return result;
    }

    private Result run(Context context, String operation, String pairing) {
        BooleanSupplier current = () -> !isStopped() && pairing.equals(SecureCredentialPlugin.pairing(context));
        try {
            SecureCredentialPlugin.DeviceConfig device = SecureCredentialPlugin.config(context, pairing);
            if (isKept(operation)) {
                if (PhoneMedia.SYNC.equals(operation)) {
                    PhoneMedia.run(context, current, new Files(device));
                    return Result.success();
                }
                PhoneTexts.Transport computer =
                    (path, method, body) -> request(Network.HTTP, device, DEVICE + path, method, body);
                if (PhoneContacts.SYNC.equals(operation)) PhoneContacts.run(context, current, computer);
                else PhoneTexts.run(context, operation, current, computer);
                return Result.success();
            }
            if (PhoneReading.CALENDAR.equals(operation) || PhoneReading.LOCATION.equals(operation)
                    || PhoneReading.LAST.equals(operation)) {
                JSONObject update = PhoneReading.read(context, pairing, operation, getRunAttemptCount() == 0);
                if (!current.getAsBoolean()) return Result.success();
                return share(Network.HTTP, device, update,
                    () -> PhoneReading.read(context, pairing, operation, false), () -> current.getAsBoolean() && CallCalendar.enabled(context),
                    asked -> PhoneReading.days(context, asked), new CalendarChange() {
                        @Override public JSONObject answer(JSONObject asked) throws JSONException {
                            return PhoneAppointments.run(context, asked);
                        }

                        @Override public void told(JSONObject answer) throws JSONException {
                            PhoneAppointments.told(context, answer);
                        }
                    });
            }
            if (INBOX.equals(operation)) {
                boolean delivered = deliverInbox(Network.HTTP, device, PhoneInboxNotifications::beginRead,
                    (pending, read) -> pairing.equals(SecureCredentialPlugin.pairing(context))
                        ? PhoneInboxNotifications.show(context, pending, read) : List.of());
                return delivered ? Result.success() : retryTransient();
            }
            boolean enabled = walkingDirectionsEnabled(context);
            if (TOKEN.equals(operation)) {
                boolean canNotify = !FirebaseApp.getApps(context).isEmpty() &&
                    context.getSystemService(NotificationManager.class).areNotificationsEnabled();
                String token = canNotify
                    ? Tasks.await(FirebaseMessaging.getInstance().getToken(), 15, TimeUnit.SECONDS) : null;
                if (!pairing.equals(SecureCredentialPlugin.pairing(context))) return Result.success();
                register(Network.HTTP, device, token, enabled &&
                    PhoneAction.mapsIntent("google.navigation:q=0,0&mode=w").resolveActivity(context.getPackageManager()) != null);
            } else if (enabled && LIST.equals(operation)) {
                JSONArray ids = request(Network.HTTP, device, HANDOFFS, "GET", null).getJSONArray("ids");
                boolean urgent = getInputData().getBoolean("urgent", false);
                for (int i = 0; i < ids.length(); i++) {
                    String id = ids.optString(i);
                    // This successful fetch supersedes any older attempt waiting for network backoff.
                    if (PhoneAction.validId(id)) enqueue(context, id, urgent, pairing);
                }
            } else if (enabled) {
                deliver(Network.HTTP, device, operation, handoff -> post(context, pairing, handoff));
            }
            return Result.success();
        } catch (SecureCredentialPlugin.HttpStatusException status) {
            // This phone no longer receives the owner's results, so what it still shows is not for it either.
            if (pairing.equals(SecureCredentialPlugin.pairing(context)) && INBOX.equals(operation)
                    && (status.code == 401 || status.code == 403)) {
                PhoneInboxNotifications.clearFollowed(context);
            }
            // Includes revoked enrollment (401), expired/acknowledged handoffs (404) and older servers.
            return status.code >= 500 || status.code == 429 ? retryTransient() : Result.success();
        } catch (IOException | ExecutionException | TimeoutException temporary) {
            return retryTransient();
        } catch (IllegalStateException | SQLiteException busy) {
            // A message store or an address book that did not answer. Nothing else starts this again.
            if (isKept(operation)) return Result.retry();
            // A first launch can precede pairing. Let subsequent enrollment work run.
            return Result.success();
        } catch (InterruptedException stopped) {
            return isKept(operation) ? Result.retry() : Result.failure();
        } catch (Exception unavailable) {
            // Unreadable enrollment, invalid response, or notification permission revoked.
            return Result.failure();
        }
    }

    /**
     * Every kind of push needs the token, and each checks its own notification channel on arrival.
     * Walking directions also need this phone to be able to show a route.
     */
    static void register(OkHttpClient client, SecureCredentialPlugin.DeviceConfig device, String token,
            boolean walkingDirections) throws Exception {
        request(client, device, DEVICE + "/handoff-token", "PUT", new JSONObject()
            .put("token", token == null ? JSONObject.NULL : token)
            .put("walkingDirections", token != null && walkingDirections));
    }

    interface CalendarWork { JSONObject answer(JSONObject asked) throws JSONException; }
    interface CalendarChange extends CalendarWork {
        /** The computer has this answer. */
        default void told(JSONObject answer) throws JSONException {}
    }
    interface CalendarCopy { JSONObject read() throws Exception; }

    /**
     * The computer answers an upload of the calendar with the changes to make in it and the days that
     * somebody waits for. A query can outlast the owner's choice to share, the pairing or this work, so
     * `mayAnswer` is asked again after it. What is not answered stays open there for the next upload.
     */
    static Result share(OkHttpClient client, SecureCredentialPlugin.DeviceConfig device, JSONObject reading,
            CalendarCopy changed, BooleanSupplier mayAnswer, CalendarWork days, CalendarChange appointments) throws Exception {
        boolean isCalendar = "calendar".equals(reading.getString("kind"));
        try {
            JSONObject work = request(client, device, DEVICE + "/reading" + (isCalendar ? ANSWERS : ""), "PUT", reading);
            JSONArray toSave = work.optJSONArray("appointments");
            List<JSONObject> done = new ArrayList<>();
            for (int i = 0; toSave != null && i < toSave.length() && mayAnswer.getAsBoolean(); i++)
                done.add(appointments.answer(toSave.getJSONObject(i)));
            // The calendar can be looked at as soon as it is said to have changed.
            if (!done.isEmpty() && mayAnswer.getAsBoolean())
                work = request(client, device, DEVICE + "/reading" + ANSWERS_DAYS, "PUT", changed.read());
            // What was done is true whatever changed meanwhile.
            for (JSONObject outcome : done) {
                request(client, device, DEVICE + "/appointment", "POST", outcome);
                appointments.told(outcome);
            }
            JSONArray asked = work.optJSONArray("asked");
            for (int i = 0; asked != null && i < asked.length() && mayAnswer.getAsBoolean(); i++) {
                JSONObject answer = days.answer(asked.getJSONObject(i));
                if (mayAnswer.getAsBoolean()) request(client, device, DEVICE + "/calendar-days", "POST", answer);
            }
            return Result.success();
        } catch (IOException | ExecutionException | TimeoutException failure) {
            // WorkManager persists this network-constrained job, with backoff, across process
            // death and reboot. Never exhaust the ordinary handoff attempts on a withdrawal.
            // Each attempt checks the pairing and reads today's sharing choice again.
            if (reading.has("reading") && reading.isNull("reading")) {
                if (failure instanceof SecureCredentialPlugin.HttpStatusException status
                        && status.code < 500 && status.code != 429 && status.code != 408)
                    return Result.success(); // Permanent refusal, revoked pairing or older daemon.
                return Result.retry();
            }
            throw failure;
        }
    }

    static void deliver(OkHttpClient client, SecureCredentialPlugin.DeviceConfig device, String id,
            Predicate<WalkingHandoff> post) throws Exception {
        if (!PhoneAction.validId(id)) throw new IllegalArgumentException("Invalid handoff ID");
        String path = HANDOFFS + "/" + id;
        WalkingHandoff handoff = WalkingHandoff.parse(id, request(client, device, path, "GET", null));
        if (handoff.expiresAt() > System.currentTimeMillis() && post.test(handoff)) {
            request(client, device, path + "/ack", "POST", new JSONObject());
        }
    }

    /**
     * Reports only the notifications this phone posted. Anything else stays pending at the daemon.
     * Returns false if other updates kept overtaking the responses.
     */
    static boolean deliverInbox(OkHttpClient client, SecureCredentialPlugin.DeviceConfig device,
            IntSupplier beginRead, BiFunction<JSONObject, Integer, List<String>> show) throws Exception {
        for (int attempt = 0; attempt < INBOX_READS; attempt++) {
            int read = beginRead.getAsInt();
            List<String> posted = show.apply(
                request(client, device, INBOX_NOTIFICATIONS + SHOWS_CARDS, "GET", null), read);
            if (posted == null) continue;
            if (!posted.isEmpty()) {
                request(client, device, INBOX_NOTIFICATIONS + "/ack", "POST",
                    new JSONObject().put("keys", new JSONArray(posted)));
            }
            return true;
        }
        return false;
    }

    private record Files(SecureCredentialPlugin.DeviceConfig device) implements PhoneMedia.Computer {
        @Override public JSONObject send(String path, String method, JSONObject body) throws Exception {
            return request(Network.HTTP, device, DEVICE + path, method, body);
        }

        @Override public void upload(String path, JSONObject about, RequestBody file) throws Exception {
            SecureCredentialPlugin.executeBytes(Network.FILES, device, DEVICE + path, "PUT", file, about).close();
        }

        @Override public Response download(String path) throws Exception {
            return SecureCredentialPlugin.executeBytes(Network.FILES, device, DEVICE + path, "GET", null, null);
        }
    }

    /** What the owner shares of texts, contacts and files. The computer has to hear of a change. */
    private static boolean isKept(String operation) {
        return PhoneTexts.SYNC.equals(operation) || PhoneTexts.ARRIVED.equals(operation)
            || PhoneTexts.LATER.equals(operation) || PhoneContacts.SYNC.equals(operation)
            || PhoneMedia.SYNC.equals(operation);
    }

    /** These wait for the computer for as long as it takes, with ever longer pauses. */
    private Result retryTransient() {
        if (isKept(getInputData().getString("operation"))) return Result.retry();
        int attempts = INBOX.equals(getInputData().getString("operation")) ? INBOX_ATTEMPTS : 4;
        return getRunAttemptCount() < attempts ? Result.retry() : Result.failure();
    }

    private static JSONObject request(OkHttpClient client, SecureCredentialPlugin.DeviceConfig device,
            String path, String method, JSONObject body) throws Exception {
        return SecureCredentialPlugin.executeRequest(client, device, path, method, body, MAX_RESPONSE_BYTES);
    }

    private static boolean walkingDirectionsEnabled(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (!manager.areNotificationsEnabled()) return false;
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, CallPersona.language(context).text(
            "Walking directions", "Indicaciones a pie", "Indicazioni a piedi"
        ),
            NotificationManager.IMPORTANCE_DEFAULT));
        return manager.getNotificationChannel(CHANNEL).getImportance() != NotificationManager.IMPORTANCE_NONE;
    }

    static void forgetPairing(Context context) {
        Network.HTTP.dispatcher().cancelAll();
        CalendarChanges.sync(context);
        PhoneTexts.forget(context);
        PhoneContacts.forget(context);
        PhoneMedia.forget(context);
        MessageStoreChanges.sync(context);
        PhoneReading.forget();
        clearDirections(context);
    }

    private static synchronized void clearDirections(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        for (var entry : manager.getActiveNotifications()) {
            if (CHANNEL.equals(entry.getNotification().getChannelId()))
                manager.cancel(entry.getTag(), entry.getId());
        }
    }

    private static synchronized boolean post(Context context, String pairing, WalkingHandoff handoff) {
        if (!pairing.equals(SecureCredentialPlugin.pairing(context))) return false;
        PhoneAction action = handoff.action();
        Intent maps = action.mapsIntent().addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        ResolveInfo target = context.getPackageManager().resolveActivity(maps, 0);
        if (target == null) return false;
        maps.setClassName(target.activityInfo.packageName, target.activityInfo.name);
        PendingIntent open = PendingIntent.getActivity(context, action.id().hashCode(), maps,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        long remaining = handoff.expiresAt() - System.currentTimeMillis();
        if (remaining <= 0 || !walkingDirectionsEnabled(context)) return false;
        NotificationCompat.Builder notification = new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_walking_directions)
            .setContentTitle(action.label()).setContentText(CallPersona.language(context).text(
                "Tap for walking directions in Google Maps", "Toca para ver la ruta a pie en Google Maps", "Tocca per vedere il percorso a piedi su Google Maps"
            ))
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setOnlyAlertOnce(true)
            .setAutoCancel(true).setTimeoutAfter(remaining).setContentIntent(open);
        context.getSystemService(NotificationManager.class).notify(action.id(), 1, notification.build());
        return true;
    }
}
