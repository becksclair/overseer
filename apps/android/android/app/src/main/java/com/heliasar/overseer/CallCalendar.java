package com.heliasar.overseer;

import android.Manifest;
import android.content.ContentUris;
import android.content.Context;
import android.content.pm.PackageManager;
import android.provider.CalendarContract.Attendees;
import android.provider.CalendarContract.Instances;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.function.Consumer;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** One read of expanded occurrences. No observer, cache or access to event descriptions. */
final class CallCalendar {
    private static final String PREFERENCES = "call-calendar";

    static boolean permitted(Context app) {
        return app.checkSelfPermission(Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean enabled(Context app) {
        return app.getSharedPreferences(PREFERENCES, 0).getBoolean("enabled", false) && permitted(app);
    }

    static void enable(Context app, boolean enabled) {
        app.getSharedPreferences(PREFERENCES, 0).edit().putBoolean("enabled", enabled && permitted(app)).apply();
    }

    // CalendarContract stores all-day dates at midnight UTC, independent of the device zone.
    record Window(long start, long end, long dateStart, long dateEnd) {
        static Window around(LocalDate today, ZoneId zone) {
            LocalDate first = today.minusDays(2);
            LocalDate after = today.plusDays(4);
            return new Window(first.atStartOfDay(zone).toInstant().toEpochMilli(),
                after.atStartOfDay(zone).toInstant().toEpochMilli(),
                first.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli(),
                after.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli());
        }

        JSONObject event(String title, long begin, long finish, boolean allDay, int status, int response)
                throws JSONException {
            if (status == Instances.STATUS_CANCELED || response == Attendees.ATTENDEE_STATUS_DECLINED ||
                finish <= begin || finish <= (allDay ? dateStart : start) || begin >= (allDay ? dateEnd : end))
                return null;
            return new JSONObject().put("title", title == null ? "" : title)
                .put("start", format(begin, allDay)).put("endExclusive", format(finish, allDay))
                .put("allDay", allDay);
        }

        private static String format(long millis, boolean allDay) {
            Instant instant = Instant.ofEpochMilli(millis);
            return allDay ? instant.atOffset(ZoneOffset.UTC).toLocalDate().toString() : instant.toString();
        }
    }

    private static JSONArray read(Context app) throws JSONException {
        ZoneId zone = ZoneId.systemDefault();
        Window window = Window.around(LocalDate.now(zone), zone);
        var uri = Instances.CONTENT_URI.buildUpon();
        ContentUris.appendId(uri, Math.min(window.start, window.dateStart));
        ContentUris.appendId(uri, Math.max(window.end, window.dateEnd));
        String[] columns = {Instances.TITLE, Instances.BEGIN, Instances.END, Instances.ALL_DAY,
            Instances.STATUS, Instances.SELF_ATTENDEE_STATUS};
        JSONArray events = new JSONArray();
        try (var rows = app.getContentResolver().query(uri.build(), columns,
                Instances.VISIBLE + " = 1", null, Instances.BEGIN + " ASC")) {
            while (rows != null && rows.moveToNext()) {
                JSONObject event = window.event(rows.getString(0), rows.getLong(1), rows.getLong(2),
                    rows.getInt(3) != 0, rows.getInt(4), rows.getInt(5));
                if (event != null) events.put(event);
            }
        }
        return events;
    }

    static String frame(String sessionId, int epoch, JSONArray events) throws JSONException {
        JSONObject frame = new JSONObject().put("type", "call.calendar").put("sessionId", sessionId)
            .put("connectionEpoch", epoch).put("events", events);
        String text = frame.toString();
        if (text.getBytes(StandardCharsets.UTF_8).length <= SecureCredentialPlugin.MAX_CONTROL_BYTES) return text;
        return frame.put("events", new JSONArray()).put("overflow", true).toString();
    }

    static void snapshot(Context app, String sessionId, int epoch, Consumer<String> send) {
        new Thread(() -> {
            JSONArray events = new JSONArray();
            try {
                if (enabled(app)) events = read(app);
            } catch (RuntimeException | JSONException unavailable) {
                // Permission or the provider can disappear during the query. Clear the snapshot.
            }
            try {
                String text = frame(sessionId, epoch, events);
                send.accept(events.length() > 0 && !enabled(app) ? frame(sessionId, epoch, new JSONArray()) : text);
            } catch (JSONException ignored) {
            }
        }, "call-calendar").start();
    }
}
