package com.heliasar.overseer;

import android.Manifest;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.provider.ContactsContract.CommonDataKinds.Email;
import android.provider.ContactsContract.CommonDataKinds.Event;
import android.provider.ContactsContract.CommonDataKinds.Nickname;
import android.provider.ContactsContract.CommonDataKinds.Note;
import android.provider.ContactsContract.CommonDataKinds.Organization;
import android.provider.ContactsContract.CommonDataKinds.Phone;
import android.provider.ContactsContract.CommonDataKinds.StructuredName;
import android.provider.ContactsContract.CommonDataKinds.StructuredPostal;
import android.provider.ContactsContract.Data;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.function.BooleanSupplier;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Keeps a copy of the address book on the paired computer, so that it can be read while the phone
 * is asleep. The copy is sent only when it changed. Overseer never edits a contact.
 */
final class PhoneContacts {
    static final String SYNC = "phoneContacts";

    /** What the computer calls each kind of entry. An event is one only if it is a birthday. */
    private static final Map<String, String> KINDS = Map.of(
        Phone.CONTENT_ITEM_TYPE, "numbers", Email.CONTENT_ITEM_TYPE, "emails",
        StructuredPostal.CONTENT_ITEM_TYPE, "addresses", Event.CONTENT_ITEM_TYPE, "birthdays",
        Note.CONTENT_ITEM_TYPE, "notes", Nickname.CONTENT_ITEM_TYPE, "nicknames",
        Organization.CONTENT_ITEM_TYPE, "organizations");
    // A fixed order, or the same address book would look changed.
    private static final String ORDER = Data.LOOKUP_KEY + " ASC, " + Data.MIMETYPE + " ASC, " + Data.DATA1 + " ASC";

    private PhoneContacts() {}

    private static SharedPreferences preferences(Context app) {
        return app.getSharedPreferences("phone-contacts", Context.MODE_PRIVATE);
    }

    static boolean permitted(Context app) {
        return app.checkSelfPermission(Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean wanted(Context app) { return preferences(app).getBoolean("enabled", false); }

    static boolean active(Context app) { return wanted(app) && permitted(app); }

    /** The choice stands while Android withholds the permission, so granting it later is enough. */
    static void enable(Context app, boolean enabled) {
        preferences(app).edit().putBoolean("enabled", enabled).commit();
        MessageStoreChanges.sync(app);
    }

    static void forget(Context app) { preferences(app).edit().clear().commit(); }

    static synchronized void run(Context app, BooleanSupplier current, PhoneTexts.Transport computer)
            throws Exception {
        try {
            share(app, current, computer);
        } catch (SecurityException refused) {
            computer.send("/contacts", "PUT", update(app, "notAllowed"));
        }
    }

    private static void share(Context app, BooleanSupplier current, PhoneTexts.Transport computer)
            throws Exception {
        String state = PhoneTexts.state(wanted(app), permitted(app));
        MessageStoreChanges.watch(app, MessageStoreChanges.CONTACTS, "on".equals(state));
        if (!"on".equals(state)) {
            computer.send("/contacts", "PUT", update(app, state));
            return;
        }
        String readAt = Instant.now().toString();
        JSONArray contacts = read(app);
        JSONObject update = update(app, state).put("readAt", readAt).put("version", version(contacts));
        if (current.getAsBoolean() && computer.send("/contacts", "PUT", update).optBoolean("needed")
                && current.getAsBoolean())
            computer.send("/contacts", "PUT",
                update.put("revision", PhoneReading.revision(app)).put("contacts", contacts));
    }

    private static JSONObject update(Context app, String state) throws JSONException {
        return new JSONObject().put("revision", PhoneReading.revision(app)).put("state", state);
    }

    private static String version(JSONArray contacts) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
            .digest(contacts.toString().getBytes(StandardCharsets.UTF_8)));
    }

    /** Android already joins what several accounts say about one person. */
    private static JSONArray read(Context app) throws JSONException {
        // The row of the name is asked for too, or somebody saved with nothing else would be missing.
        String kinds = "'" + StructuredName.CONTENT_ITEM_TYPE + "','"
            + String.join("','", KINDS.keySet().stream().sorted().toList()) + "'";
        Map<String, JSONObject> people = new LinkedHashMap<>();
        try (Cursor rows = app.getContentResolver().query(Data.CONTENT_URI,
                new String[] {Data.LOOKUP_KEY, Data.DISPLAY_NAME_PRIMARY, Data.MIMETYPE, Data.DATA1, Data.DATA2},
                Data.MIMETYPE + " IN (" + kinds + ")", null, ORDER)) {
            if (rows == null) throw new IllegalStateException("The address book did not answer");
            while (rows.moveToNext()) {
                String mimetype = rows.getString(2);
                String value = rows.getString(3);
                if (value == null || value.isBlank() || Event.CONTENT_ITEM_TYPE.equals(mimetype)
                        && rows.getInt(4) != Event.TYPE_BIRTHDAY) continue;
                String key = rows.getString(0);
                JSONObject person = people.get(key);
                if (person == null) {
                    String name = rows.getString(1);
                    people.put(key, person = new JSONObject().put("name", name == null ? "" : name));
                }
                String kind = KINDS.get(mimetype);
                if (kind == null) continue;
                JSONArray values = person.optJSONArray(kind);
                if (values == null) person.put(kind, values = new JSONArray());
                // Several accounts hold the same one, and the order puts them next to each other.
                if (!value.equals(values.optString(values.length() - 1))) values.put(value);
            }
        }
        return new JSONArray(people.values());
    }
}
