package com.heliasar.overseer;

import android.Manifest;
import android.app.role.RoleManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.ContentObserver;
import android.database.Cursor;
import android.provider.Telephony.Sms;
import android.telephony.SubscriptionManager;
import android.telephony.TelephonyManager;
import java.text.Normalizer;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import java.util.function.Supplier;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Sends each new text to the paired computer, and answers what it asks about others. Android's own
 * message store is the queue: a text counts as sent once the computer has confirmed it, so no
 * signal, a restart or a closed app only delays it. RCS chats are not in that store.
 */
final class PhoneTexts {
    /** A text has just come in. The messages app may still be about to save it. */
    static final String ARRIVED = "textArrived";
    static final String SYNC = "phoneTexts";
    /** Looks once more when Android shows what it held back at an earlier run. */
    static final String LATER = "phoneTextsLater";

    private static final String PREFERENCES = "phone-texts";
    private static final String[] COLUMNS =
        {Sms._ID, Sms.DATE, Sms.ADDRESS, Sms.BODY, Sms.TYPE, Sms.SUBSCRIPTION_ID};
    private static final long SAVED_WITHIN_MS = 8_000;
    /** Until Android shows it, with a few minutes for its own rounding. */
    private static final long LATER_MS = TextQueue.HELD_BACK_MS + 5 * 60_000;
    /** Whoever has one of these gets every text at once. */
    private static final List<String> TRUSTED_ROLES =
        List.of(RoleManager.ROLE_SMS, RoleManager.ROLE_ASSISTANT, RoleManager.ROLE_DIALER);
    private static final int BATCH = 100;
    /** A page as the computer shows it. A text is never cut, and the rest is on the next page. */
    private static final int PAGE_CHARS = 16_384;
    /** Shorter numbers are those of services, which are complete as they are. */
    private static final int LOCAL_DIGITS = 7;

    interface Transport { JSONObject send(String path, String method, JSONObject body) throws Exception; }

    /** Guards the starting point. A run holds its own lock while it waits for the computer. */
    private static final Object START = new Object();

    private PhoneTexts() {}

    /** The messages app can still be saving it, so this only starts the work that reads the store. */
    public static final class Arrival extends BroadcastReceiver {
        @Override public void onReceive(Context context, Intent intent) {
            if (Sms.Intents.SMS_RECEIVED_ACTION.equals(intent.getAction()) && active(context))
                HandoffWorker.enqueue(context, ARRIVED, true);
        }
    }

    private static SharedPreferences preferences(Context app) {
        return app.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE);
    }

    private static boolean granted(Context app, String permission) {
        return app.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean available(Context app) {
        return app.getPackageManager().hasSystemFeature(PackageManager.FEATURE_TELEPHONY_MESSAGING);
    }

    static boolean permitted(Context app) {
        return granted(app, Manifest.permission.READ_SMS) && granted(app, Manifest.permission.RECEIVE_SMS);
    }

    static boolean wanted(Context app) { return preferences(app).getBoolean("enabled", false); }

    static boolean active(Context app) { return available(app) && wanted(app) && permitted(app); }

    /** The choice stands while Android withholds the permission, so granting it later is enough. */
    static void enable(Context app, boolean enabled) {
        preferences(app).edit().putBoolean("enabled", enabled).putBoolean("offered", true).commit();
        MessageStoreChanges.sync(app);
    }

    /** Whether Android can hold back a text with a code from this app for some hours. */
    static boolean codesHeldBack(Context app) {
        RoleManager roles = app.getSystemService(RoleManager.class);
        return roles == null || TRUSTED_ROLES.stream().noneMatch(roles::isRoleHeld);
    }

    /**
     * Notes on the phone from when on texts are sent, however long the computer is out of reach. That
     * is the last time that they were known not to be allowed, since nothing tells of the grant itself.
     * If the message store does not answer, the run that sends them tries again.
     */
    static void start(Context app) {
        try {
            note(app);
        } catch (RuntimeException unavailable) {
            // Nothing is sent without it, or every text on the phone would be.
        }
    }

    private static void note(Context app) {
        if (!available(app)) return;
        synchronized (START) {
            SharedPreferences saved = preferences(app);
            boolean active = wanted(app) && permitted(app);
            SharedPreferences.Editor edit = saved.edit();
            if (!active) edit.remove("since").remove("id").remove("checked").remove("sent");
            if (wanted(app) && (!active || !saved.contains("since")))
                edit.putLong("since", System.currentTimeMillis());
            edit.commit();
            if (active && !saved.contains("id"))
                saved.edit().putLong("id", newestBefore(app, saved.getLong("since", 0))).commit();
        }
    }

    private static TextQueue queue(Context app) {
        SharedPreferences saved = preferences(app);
        long since = saved.getLong("since", 0);
        return new TextQueue(since, saved.getLong("id", 0), saved.getLong("checked", since),
            saved.getStringSet("sent", Set.of()));
    }

    /** Leaves alone what the owner has turned off or started anew in the meantime. */
    private static void save(Context app, TextQueue queue) {
        synchronized (START) {
            SharedPreferences saved = preferences(app);
            if (saved.getLong("since", 0) == queue.since)
                saved.edit().putLong("id", queue.id).putLong("checked", queue.checked)
                    .putStringSet("sent", queue.sent).commit();
        }
    }

    /** True the first time that this computer could be given texts. */
    static boolean offer(Context app) {
        if (!available(app) || active(app) || preferences(app).getBoolean("offered", false)) return false;
        return preferences(app).edit().putBoolean("offered", true).commit();
    }

    /** Whether Android has to be asked again once the owner is back from its settings. */
    static void askAgain(Context app, boolean again) {
        preferences(app).edit().putBoolean("askAgain", again).commit();
    }

    static boolean shouldAskAgain(Context app) { return preferences(app).getBoolean("askAgain", false); }

    /** Another computer has to be allowed anew. */
    static void forget(Context app) {
        synchronized (START) { preferences(app).edit().clear().commit(); }
    }

    static String state(boolean wanted, boolean permitted) {
        return !wanted ? "off" : permitted ? "on" : "notAllowed";
    }

    /** One upload at a time, so that an earlier one cannot move the mark back. */
    static synchronized void run(Context app, String operation, BooleanSupplier current, Transport computer)
            throws Exception {
        if (!available(app)) return;
        try {
            share(app, operation, current, computer);
        } catch (SecurityException refused) {
            computer.send("/texts", "PUT", update(app, "notAllowed", null, new JSONArray()));
        }
    }

    private static void share(Context app, String operation, BooleanSupplier current, Transport computer)
            throws Exception {
        note(app);
        String state = state(wanted(app), permitted(app));
        MessageStoreChanges.watch(app, MessageStoreChanges.TEXTS, "on".equals(state));
        if (!"on".equals(state)) {
            computer.send("/texts", "PUT", update(app, state, null, new JSONArray()));
            return;
        }
        // The store does not say that it holds something back. One later run is enough for each of these.
        if (!LATER.equals(operation) && codesHeldBack(app)) HandoffWorker.enqueueLater(app, LATER, LATER_MS);
        if (ARRIVED.equals(operation)) awaitSaved(app);

        Lookup lookup = new Lookup(app);
        while (current.getAsBoolean()) {
            TextQueue queue = queue(app);
            long now = System.currentTimeMillis();
            JSONArray texts = new JSONArray();
            try (Cursor rows = candidates(app, queue, now)) {
                while (texts.length() < BATCH && rows.moveToNext()) {
                    long id = rows.getLong(0);
                    long date = rows.getLong(1);
                    if (!queue.lacks(id, date, now)) continue;
                    texts.put(lookup.text(rows));
                    queue.confirm(id, date);
                }
            }
            JSONArray asked = computer.send("/texts", "PUT",
                update(app, state, Instant.ofEpochMilli(queue.since).toString(), texts)).optJSONArray("asked");
            if (!current.getAsBoolean()) return;
            boolean more = texts.length() == BATCH;
            if (!more) queue.complete(now);
            save(app, queue);
            if (more) continue;
            for (int i = 0; asked != null && i < asked.length(); i++)
                computer.send("/texts/answer", "POST", answer(app, lookup, asked.getJSONObject(i)));
            return;
        }
    }

    private static JSONObject update(Context app, String state, String since, JSONArray texts)
            throws JSONException {
        return new JSONObject().put("revision", PhoneReading.revision(app)).put("state", state)
            .put("codesHeldBack", codesHeldBack(app)).put("since", since).put("texts", texts);
    }

    private static Cursor query(Context app, String where, String[] values, String order) {
        Cursor rows = app.getContentResolver().query(Sms.CONTENT_URI, COLUMNS, where, values, order);
        if (rows == null) throw new IllegalStateException("The message store did not answer");
        return rows;
    }

    private static long newestBefore(Context app, long time) {
        try (Cursor rows = query(app, Sms.DATE + "<?", new String[] {"" + time}, Sms._ID + " DESC")) {
            return rows.moveToFirst() ? rows.getLong(0) : 0;
        }
    }

    private static Cursor candidates(Context app, TextQueue queue, long now) {
        return query(app, Sms.TYPE + "=" + Sms.MESSAGE_TYPE_INBOX + " AND (" + Sms.DATE + ">=? OR " + Sms._ID + ">? AND " + Sms.DATE + ">=?)",
            new String[] {"" + queue.from(now), "" + queue.id, "" + queue.earliest()}, Sms._ID + " ASC");
    }

    private static boolean hasUnsent(Context app) {
        TextQueue queue = queue(app);
        long now = System.currentTimeMillis();
        try (Cursor rows = candidates(app, queue, now)) {
            while (rows.moveToNext()) if (queue.lacks(rows.getLong(0), rows.getLong(1), now)) return true;
        }
        return false;
    }

    private static void awaitSaved(Context app) throws InterruptedException {
        Semaphore changed = new Semaphore(0);
        ContentObserver observer = new ContentObserver(null) {
            @Override public void onChange(boolean self) { changed.release(); }
        };
        app.getContentResolver().registerContentObserver(Sms.CONTENT_URI, true, observer);
        try {
            long until = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(SAVED_WITHIN_MS);
            while (true) {
                if (hasUnsent(app)) return;
                // Another run may have sent it. If not, MessageStoreChanges starts one once it is saved.
                if (!changed.tryAcquire(until - System.nanoTime(), TimeUnit.NANOSECONDS)) return;
                changed.drainPermits();
            }
        } finally {
            app.getContentResolver().unregisterContentObserver(observer);
        }
    }

    /** The texts that the computer asks for, newest first. */
    private static JSONObject answer(Context app, Lookup lookup, JSONObject asked) throws JSONException {
        String from = asked.optString("from");
        var numbers = new ArrayList<String>();
        JSONArray saved = asked.optJSONArray("numbers");
        for (int i = 0; saved != null && i < saved.length(); i++) numbers.add(saved.getString(i));
        long after = asked.has("after") ? Instant.parse(asked.getString("after")).toEpochMilli() : 0;
        long before = asked.has("before") ? Instant.parse(asked.getString("before")).toEpochMilli() : Long.MAX_VALUE;
        JSONArray texts = new JSONArray();
        boolean more = false;
        int room = PAGE_CHARS;
        try (Cursor rows = query(app, Sms.TYPE + " IN (" + Sms.MESSAGE_TYPE_INBOX + "," + Sms.MESSAGE_TYPE_SENT + ") AND " +
                Sms.DATE + ">=? AND (" + Sms.DATE + "<? OR (" + Sms.DATE + "=? AND " + Sms._ID + "<?))",
                new String[] {"" + after, "" + before, "" + before, "" + asked.optLong("beforeId", 0)},
                Sms.DATE + " DESC, " + Sms._ID + " DESC")) {
            while (!more && rows.moveToNext()) {
                if (!from.isEmpty() && !matches(from, numbers, address(rows))) continue;
                JSONObject text = lookup.text(rows);
                int size = text.toString().length();
                if (size > room && texts.length() > 0) more = true;
                else texts.put(text);
                room -= size;
            }
        }
        return new JSONObject().put("id", asked.getString("id")).put("texts", texts).put("more", more);
    }

    private static String address(Cursor row) {
        String address = row.getString(2);
        return address == null ? "" : address;
    }

    /** The same as `isFrom` in phone-texts.ts. The computer adds the numbers saved for a name. */
    static boolean matches(String wanted, List<String> numbers, String address) {
        boolean isName = hasLetter(wanted);
        // The digits in a name, such as O2, are no number.
        if (!hasLetter(address))
            return !isName && isSameNumber(wanted, address)
                || numbers.stream().anyMatch(number -> isSameNumber(number, address));
        return isName && Arrays.stream(fold(wanted.trim()).split("\\s+")).allMatch(fold(address)::contains);
    }

    private static boolean hasLetter(String value) { return value.codePoints().anyMatch(Character::isLetter); }

    private static boolean isSameNumber(String one, String other) {
        String a = digits(one);
        String b = digits(other);
        if (a.equals(b)) return !a.isEmpty();
        // What only says how a number is dialled from somewhere is left out.
        a = a.replaceAll("^0+", "");
        b = b.replaceAll("^0+", "");
        return Math.min(a.length(), b.length()) >= LOCAL_DIGITS && (a.endsWith(b) || b.endsWith(a));
    }

    private static String fold(String value) {
        return Normalizer.normalize(value, Normalizer.Form.NFD).replaceAll("\\p{M}", "").toLowerCase(Locale.ROOT);
    }

    private static String digits(String value) { return value.replaceAll("\\D", ""); }

    /** Which SIM a text came to. Each is looked up once in a run. */
    private static final class Lookup {
        private final Context app;
        private final Map<Integer, String[]> sims = new HashMap<>();

        Lookup(Context app) { this.app = app; }

        JSONObject text(Cursor row) throws JSONException {
            String body = row.getString(3);
            String[] sim = sims.computeIfAbsent(row.getInt(5), this::sim);
            // Putting null adds nothing, which means unknown.
            return new JSONObject().put("id", row.getLong(0))
                .put("at", Instant.ofEpochMilli(row.getLong(1)).toString()).put("address", address(row))
                .put("text", body == null ? "" : body).put("number", sim[0]).put("sim", sim[1])
                .put("sent", row.getInt(4) == Sms.MESSAGE_TYPE_SENT ? true : null);
        }

        /** Its number and its name. A text that came to a SIM that Android does not name has neither. */
        private String[] sim(int id) {
            if (!SubscriptionManager.isValidSubscriptionId(id)) return new String[2];
            SubscriptionManager all = app.getSystemService(SubscriptionManager.class);
            TelephonyManager phone = app.getSystemService(TelephonyManager.class).createForSubscriptionId(id);
            return new String[] {
                first(() -> all.getPhoneNumber(id), phone::getLine1Number),
                first(() -> all.getActiveSubscriptionInfo(id).getDisplayName(), phone::getSimOperatorName)
            };
        }

        /** Each needs a permission of its own, and one that is missing says nothing about the other. */
        @SafeVarargs private static String first(Supplier<? extends CharSequence>... sources) {
            for (var source : sources) {
                try {
                    CharSequence value = source.get();
                    if (value != null && !value.toString().isBlank()) return value.toString();
                } catch (RuntimeException unknown) {
                    // The next one may know.
                }
            }
            return null;
        }
    }
}
