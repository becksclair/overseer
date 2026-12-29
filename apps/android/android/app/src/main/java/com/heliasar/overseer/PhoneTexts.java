package com.heliasar.overseer;

import android.Manifest;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.ContentObserver;
import android.database.Cursor;
import android.net.Uri;
import android.provider.ContactsContract.PhoneLookup;
import android.provider.Telephony.Sms;
import android.telephony.SubscriptionInfo;
import android.telephony.SubscriptionManager;
import android.telephony.TelephonyManager;
import java.text.Normalizer;
import java.time.Instant;
import java.util.Arrays;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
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

    private static final String PREFERENCES = "phone-texts";
    private static final String[] COLUMNS =
        {Sms._ID, Sms.DATE, Sms.ADDRESS, Sms.BODY, Sms.TYPE, Sms.SUBSCRIPTION_ID};
    private static final long SAVED_WITHIN_MS = 8_000;
    private static final int BATCH = 100;
    /** A page as the computer shows it. A text is never cut, and the rest is on the next page. */
    private static final int PAGE_CHARS = 16_384;
    /** Shorter numbers are those of services, which are complete as they are. */
    private static final int LOCAL_DIGITS = 7;

    interface Transport { JSONObject send(String path, String method, JSONObject body) throws Exception; }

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

    /** True the first time that this computer could be given texts. */
    static boolean offer(Context app) {
        if (!available(app) || active(app) || preferences(app).getBoolean("offered", false)) return false;
        return preferences(app).edit().putBoolean("offered", true).commit();
    }

    /** Another computer has to be allowed anew. */
    static void forget(Context app) { preferences(app).edit().clear().commit(); }

    static String state(boolean wanted, boolean permitted) {
        return !wanted ? "off" : permitted ? "on" : "notAllowed";
    }

    /** One upload at a time, so that an earlier one cannot move the mark back. */
    static synchronized void run(Context app, String operation, BooleanSupplier current, Transport computer)
            throws Exception {
        if (!available(app)) return;
        SharedPreferences saved = preferences(app);
        String state = state(wanted(app), permitted(app));
        MessageStoreChanges.watch(app, MessageStoreChanges.TEXTS, "on".equals(state));
        if (!"on".equals(state)) {
            saved.edit().remove("since").remove("id").remove("date").commit();
            computer.send("/texts", "PUT", update(app, state, null, new JSONArray()));
            return;
        }
        if (!saved.contains("since")) {
            // Read before the time is taken, so that nothing falls between the two.
            long id = newest(app, Sms._ID);
            long date = newest(app, Sms.DATE);
            saved.edit().putLong("id", id).putLong("date", date)
                .putString("since", Instant.now().toString()).commit();
        } else if (ARRIVED.equals(operation)) awaitSaved(app);

        Lookup lookup = new Lookup(app);
        while (current.getAsBoolean()) {
            JSONArray texts = new JSONArray();
            long id = saved.getLong("id", 0);
            long date = saved.getLong("date", 0);
            try (Cursor rows = unsent(app)) {
                while (texts.length() < BATCH && rows.moveToNext()) {
                    texts.put(lookup.text(rows));
                    id = rows.getLong(0);
                    date = Math.max(date, rows.getLong(1));
                }
            }
            JSONArray asked = computer.send("/texts", "PUT",
                update(app, state, saved.getString("since", null), texts)).optJSONArray("asked");
            if (!current.getAsBoolean()) return;
            saved.edit().putLong("id", id).putLong("date", date).commit();
            if (texts.length() == BATCH) continue;
            for (int i = 0; asked != null && i < asked.length(); i++)
                computer.send("/texts/answer", "POST", answer(app, lookup, asked.getJSONObject(i)));
            return;
        }
    }

    private static JSONObject update(Context app, String state, String since, JSONArray texts)
            throws JSONException {
        return new JSONObject().put("revision", PhoneReading.revision(app)).put("state", state)
            .put("names", PhoneContacts.active(app)).put("since", since).put("texts", texts);
    }

    private static Cursor query(Context app, String where, String[] values, String order) {
        Cursor rows = app.getContentResolver().query(Sms.CONTENT_URI, COLUMNS, where, values, order);
        if (rows == null) throw new IllegalStateException("The message store did not answer");
        return rows;
    }

    private static long newest(Context app, String column) {
        try (Cursor rows = query(app, null, null, column + " DESC")) {
            return rows.moveToFirst() ? rows.getLong(Sms._ID.equals(column) ? 0 : 1) : 0;
        }
    }

    /** By time too, because the numbers start again if Android ever rebuilds its store. */
    private static Cursor unsent(Context app) {
        SharedPreferences saved = preferences(app);
        return query(app, Sms.TYPE + "=" + Sms.MESSAGE_TYPE_INBOX + " AND (" + Sms._ID + ">? OR " + Sms.DATE + ">?)",
            new String[] {"" + saved.getLong("id", 0), "" + saved.getLong("date", 0)}, Sms._ID + " ASC");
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
                try (Cursor rows = unsent(app)) {
                    if (rows.getCount() > 0) return;
                }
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
                String address = address(rows);
                if (!from.isEmpty() && !matches(from, address, lookup.name(address))) continue;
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

    /** The same as `isFrom` in phone-texts.ts. */
    static boolean matches(String wanted, String address, String name) {
        if (wanted.codePoints().anyMatch(Character::isLetter)) {
            List<String> words = Arrays.asList(fold(wanted.trim()).split("\\s+"));
            return words.stream().allMatch(fold(address)::contains)
                || name != null && words.stream().allMatch(fold(name)::contains);
        }
        String a = digits(wanted);
        String b = digits(address);
        if (a.isEmpty() || address.codePoints().anyMatch(Character::isLetter)) return false;
        return a.equals(b) || Math.min(a.length(), b.length()) >= LOCAL_DIGITS && (a.endsWith(b) || b.endsWith(a));
    }

    private static String fold(String value) {
        return Normalizer.normalize(value, Normalizer.Form.NFD).replaceAll("\\p{M}", "").toLowerCase(Locale.ROOT);
    }

    /** Without what only says how a number is dialled from somewhere. */
    private static String digits(String value) {
        return value.replaceAll("\\D", "").replaceAll("^0+", "");
    }

    /** Whose number it is and which SIM a text came to. Each is looked up once in a run. */
    private static final class Lookup {
        private final Context app;
        private final Map<String, String> names = new HashMap<>();
        private final Map<Integer, String[]> sims = new HashMap<>();

        Lookup(Context app) { this.app = app; }

        JSONObject text(Cursor row) throws JSONException {
            String address = address(row);
            String body = row.getString(3);
            String[] sim = sims.computeIfAbsent(row.getInt(5), this::sim);
            // Putting null adds nothing, which means unknown.
            return new JSONObject().put("id", row.getLong(0))
                .put("at", Instant.ofEpochMilli(row.getLong(1)).toString()).put("address", address)
                .put("name", name(address)).put("text", body == null ? "" : body)
                .put("number", sim[0]).put("sim", sim[1])
                .put("sent", row.getInt(4) == Sms.MESSAGE_TYPE_SENT ? true : null);
        }

        /** Every name saved for the number, or null. */
        String name(String address) {
            if (address.isEmpty() || !PhoneContacts.active(app)) return null;
            String known = names.computeIfAbsent(address, this::savedAs);
            return known.isEmpty() ? null : known;
        }

        private String savedAs(String address) {
            var found = new LinkedHashSet<String>();
            try (Cursor rows = app.getContentResolver().query(
                    Uri.withAppendedPath(PhoneLookup.CONTENT_FILTER_URI, Uri.encode(address)),
                    new String[] {PhoneLookup.DISPLAY_NAME}, null, null, null)) {
                while (rows != null && rows.moveToNext())
                    if (rows.getString(0) != null) found.add(rows.getString(0));
            } catch (RuntimeException unavailable) {
                // The text matters more than the name beside it.
            }
            return String.join(" / ", found);
        }

        private String[] sim(int id) {
            try {
                SubscriptionManager all = app.getSystemService(SubscriptionManager.class);
                int sim = SubscriptionManager.isValidSubscriptionId(id)
                    ? id : SubscriptionManager.getDefaultSmsSubscriptionId();
                String number = null;
                String label = null;
                if (granted(app, Manifest.permission.READ_PHONE_NUMBERS)) number = all.getPhoneNumber(sim);
                TelephonyManager phone = app.getSystemService(TelephonyManager.class).createForSubscriptionId(sim);
                if (number == null || number.isBlank()) number = phone.getLine1Number();
                if (granted(app, Manifest.permission.READ_PHONE_STATE)) {
                    SubscriptionInfo info = all.getActiveSubscriptionInfo(sim);
                    if (info != null && info.getDisplayName() != null) label = info.getDisplayName().toString();
                }
                if (label == null || label.isBlank()) label = phone.getSimOperatorName();
                return new String[] {blankToNull(number), blankToNull(label)};
            } catch (RuntimeException unknown) {
                return new String[2];
            }
        }

        private static String blankToNull(String value) { return value == null || value.isBlank() ? null : value; }
    }
}
