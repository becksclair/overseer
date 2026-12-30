package com.heliasar.overseer;

import android.Manifest;
import android.content.ContentProviderOperation;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.content.OperationApplicationException;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.RemoteException;
import android.provider.CalendarContract;
import android.provider.CalendarContract.Calendars;
import android.provider.CalendarContract.Events;
import java.time.OffsetDateTime;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.List;
import java.util.stream.Stream;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Puts appointments that the paired computer asks for into the owner's calendar. It touches no other event. */
final class PhoneAppointments {
    /** Marks an event as one of these, with its ID, so that asking again never adds it twice. */
    private static final String MARK = "overseer:appointment/";

    /** A calendar that is shown on this phone. */
    record Target(long id, String name, String account, boolean main, boolean writable) {
        private boolean called(String wanted) {
            return wanted.equalsIgnoreCase(name) || wanted.equalsIgnoreCase(account) || wanted.equalsIgnoreCase(full());
        }

        String full() { return name + " (" + account + ")"; }
    }

    private record Entry(long id, long calendar, String location, String notes) {}

    static boolean permitted(Context app) {
        return app.checkSelfPermission(Manifest.permission.WRITE_CALENDAR) == PackageManager.PERMISSION_GRANTED;
    }

    /** The ID of an event that was added here, or null for any other. */
    static String entry(String mark) {
        return mark != null && mark.startsWith(MARK) ? mark.substring(MARK.length()) : null;
    }

    /** The one with this name, or the main one if none was named. Null if it cannot be written or is not clear. */
    static Target choose(List<Target> calendars, String wanted) {
        Stream<Target> usable = calendars.stream().filter(Target::writable);
        if (wanted == null) return usable.filter(Target::main).findFirst().orElse(null);
        List<Target> named = usable.filter(calendar -> calendar.called(wanted)).toList();
        return named.size() == 1 ? named.get(0) : null;
    }

    /** The names by which each calendar that can be written is found again. */
    static List<String> names(List<Target> calendars) {
        List<Target> usable = calendars.stream().filter(Target::writable).toList();
        return usable.stream().map(calendar -> choose(usable, calendar.name()) == null
            ? calendar.full() : calendar.name()).toList();
    }

    /** Does what was asked, and says what became of it. Work that was replaced can still be at it. */
    static synchronized JSONObject run(Context app, JSONObject asked) throws JSONException {
        JSONObject outcome;
        try {
            outcome = permitted(app) ? change(app, asked) : kind("notAllowed");
        } catch (SecurityException refused) {
            outcome = kind("notAllowed");
        } catch (RuntimeException | RemoteException | OperationApplicationException unavailable) {
            outcome = kind("failed");
        }
        return new JSONObject().put("id", asked.getString("id")).put("revision", asked.getInt("revision"))
            .put("outcome", outcome);
    }

    private static JSONObject kind(String kind) throws JSONException {
        return new JSONObject().put("kind", kind);
    }

    private static JSONObject change(Context app, JSONObject asked)
            throws JSONException, RemoteException, OperationApplicationException {
        String mark = MARK + asked.getString("id");
        Entry before = find(app, mark);
        JSONObject wanted = asked.optJSONObject("appointment");
        if (wanted == null) {
            if (before != null) app.getContentResolver().delete(event(before), null, null);
            return kind(find(app, mark) == null ? "removed" : "failed");
        }
        if (before == null && asked.optBoolean("isKnown")) return kind("gone");

        List<Target> calendars = calendars(app);
        String name = wanted.isNull("calendar") ? null : wanted.getString("calendar");
        Target target = name == null && before != null
            ? calendars.stream().filter(one -> one.id() == before.calendar() && one.writable()).findFirst().orElse(null)
            : choose(calendars, name);
        if (target == null)
            return kind(name == null ? "notMain" : "notThat").put("calendars", new JSONArray(names(calendars)));

        ContentValues values = values(wanted);
        var changes = new ArrayList<ContentProviderOperation>();
        if (before != null && before.calendar() == target.id()) {
            changes.add(ContentProviderOperation.newUpdate(event(before)).withValues(values).withExpectedCount(1).build());
        } else {
            if (before != null) {
                // Android does not move an event to another calendar, so it goes there with all it had.
                if (!values.containsKey(Events.EVENT_LOCATION)) values.put(Events.EVENT_LOCATION, before.location());
                if (!values.containsKey(Events.DESCRIPTION)) values.put(Events.DESCRIPTION, before.notes());
                changes.add(ContentProviderOperation.newDelete(event(before)).withExpectedCount(1).build());
            }
            values.put(Events.CALENDAR_ID, target.id());
            values.put(Events.CUSTOM_APP_PACKAGE, app.getPackageName());
            values.put(Events.CUSTOM_APP_URI, mark);
            changes.add(ContentProviderOperation.newInsert(Events.CONTENT_URI).withValues(values).build());
        }
        app.getContentResolver().applyBatch(CalendarContract.AUTHORITY, changes);
        return kind("saved").put("calendar", target.name());
    }

    private static ContentValues values(JSONObject wanted) throws JSONException {
        ContentValues values = new ContentValues();
        values.put(Events.TITLE, wanted.getString("title"));
        values.put(Events.DTSTART, OffsetDateTime.parse(wanted.getString("start")).toInstant().toEpochMilli());
        values.put(Events.DTEND, OffsetDateTime.parse(wanted.getString("end")).toInstant().toEpochMilli());
        values.put(Events.EVENT_TIMEZONE, wanted.optString("timeZone", ZoneId.systemDefault().getId()));
        if (wanted.has("location")) values.put(Events.EVENT_LOCATION, wanted.getString("location"));
        if (wanted.has("notes")) values.put(Events.DESCRIPTION, wanted.getString("notes"));
        return values;
    }

    private static Uri event(Entry entry) {
        return ContentUris.withAppendedId(Events.CONTENT_URI, entry.id());
    }

    private static Entry find(Context app, String mark) {
        String[] columns = {Events._ID, Events.CALENDAR_ID, Events.EVENT_LOCATION, Events.DESCRIPTION};
        try (Cursor rows = query(app, Events.CONTENT_URI, columns,
                Events.CUSTOM_APP_URI + " = ? AND " + Events.DELETED + " = 0", mark)) {
            return rows.moveToNext()
                ? new Entry(rows.getLong(0), rows.getLong(1), rows.getString(2), rows.getString(3)) : null;
        }
    }

    /** Those that the owner sees, as only their events are read. Without syncing, an account would lose the event. */
    private static List<Target> calendars(Context app) {
        String[] columns = {Calendars._ID, Calendars.CALENDAR_DISPLAY_NAME, Calendars.ACCOUNT_NAME,
            Calendars.IS_PRIMARY, Calendars.CALENDAR_ACCESS_LEVEL};
        List<Target> calendars = new ArrayList<>();
        try (Cursor rows = query(app, Calendars.CONTENT_URI, columns, Calendars.VISIBLE + " = 1 AND "
                + Calendars.DELETED + " = 0 AND (" + Calendars.SYNC_EVENTS + " = 1 OR "
                + Calendars.ACCOUNT_TYPE + " = ?)", CalendarContract.ACCOUNT_TYPE_LOCAL)) {
            while (rows.moveToNext()) {
                String account = rows.getString(2) == null ? "" : rows.getString(2);
                calendars.add(new Target(rows.getLong(0), rows.isNull(1) ? account : rows.getString(1), account,
                    rows.getInt(3) != 0, rows.getInt(4) >= Calendars.CAL_ACCESS_CONTRIBUTOR));
            }
        }
        return calendars;
    }

    private static Cursor query(Context app, Uri uri, String[] columns, String where, String argument) {
        Cursor rows = app.getContentResolver().query(uri, columns, where, new String[] {argument}, "_id ASC");
        if (rows == null) throw new IllegalStateException("Calendar provider is unavailable");
        return rows;
    }
}
