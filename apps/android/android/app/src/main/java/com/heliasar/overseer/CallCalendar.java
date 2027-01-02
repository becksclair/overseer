package com.heliasar.overseer;

import android.Manifest;
import android.content.BroadcastReceiver;
import android.content.ContentUris;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.database.ContentObserver;
import android.database.Cursor;
import android.net.Uri;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;
import android.provider.CalendarContract;
import android.provider.CalendarContract.Attendees;
import android.provider.CalendarContract.Calendars;
import android.provider.CalendarContract.Instances;
import android.provider.Settings;
import android.util.Log;
import androidx.core.content.ContextCompat;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Reads expanded occurrences. What a call and the copy on the computer get has no descriptions. */
final class CallCalendar {
    private static final String PREFERENCES = "call-calendar";
    private static final Set<CallCalendarWatch> LIVE = ConcurrentHashMap.newKeySet();

    // Ties need a fixed order, or the same calendar would look changed.
    private static final String ORDER = Instances.BEGIN + " ASC, " + Instances.END + " ASC, " +
        Instances.ALL_DAY + " ASC, " + Instances.TITLE + " ASC, " + Instances.SELF_ATTENDEE_STATUS + " ASC, " +
        Instances.AVAILABILITY + " ASC";

    static boolean permitted(Context app) {
        return app.checkSelfPermission(Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean enabled(Context app) {
        return app.getSharedPreferences(PREFERENCES, 0).getBoolean("enabled", false) && permitted(app);
    }

    static void enable(Context app, boolean enabled) {
        // Unlike apply(), commit() returns once the choice is on disk, so it survives the app being killed.
        app.getSharedPreferences(PREFERENCES, 0).edit().putBoolean("enabled", enabled && permitted(app)).commit();
        for (CallCalendarWatch watch : LIVE) watch.update();
    }

    // CalendarContract stores all-day dates at midnight UTC, independent of the device zone.
    record Window(long start, long end, long dateStart, long dateEnd) {
        static Window around(LocalDate today, ZoneId zone) {
            return of(today.minusDays(2), today.plusDays(3), zone);
        }

        static Window of(LocalDate first, LocalDate last, ZoneId zone) {
            LocalDate after = last.plusDays(1);
            return new Window(first.atStartOfDay(zone).toInstant().toEpochMilli(),
                after.atStartOfDay(zone).toInstant().toEpochMilli(),
                first.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli(),
                after.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli());
        }

        /**
         * {@code own} says whether the calendar is the account's own. In one that somebody shares with the owner,
         * the answer is that person's and is not sent. A declined event is sent only with the owner's own answer,
         * because without it the event would be told as one they go to.
         */
        JSONObject event(String title, long begin, long finish, boolean allDay, int status, int response, boolean own,
                Integer availability, boolean answers) throws JSONException {
            if (status == Instances.STATUS_CANCELED ||
                !(answers && own) && response == Attendees.ATTENDEE_STATUS_DECLINED ||
                finish <= begin || finish <= (allDay ? dateStart : start) || begin >= (allDay ? dateEnd : end))
                return null;
            JSONObject event = new JSONObject().put("title", title == null ? "" : title)
                .put("start", format(begin, allDay)).put("endExclusive", format(finish, allDay))
                .put("allDay", allDay);
            // Putting null adds nothing, which means unknown.
            return answers
                ? event.put("responseStatus", own ? answer(response) : null).put("availability", time(availability))
                : event;
        }

        private static String answer(int response) {
            return switch (response) {
                case Attendees.ATTENDEE_STATUS_ACCEPTED -> "accepted";
                case Attendees.ATTENDEE_STATUS_DECLINED -> "declined";
                case Attendees.ATTENDEE_STATUS_INVITED -> "needsAction";
                case Attendees.ATTENDEE_STATUS_TENTATIVE -> "tentative";
                default -> null;
            };
        }

        private static String time(Integer availability) {
            if (availability == null) return null;
            return switch (availability) {
                case Instances.AVAILABILITY_BUSY -> "busy";
                case Instances.AVAILABILITY_FREE -> "free";
                default -> null;
            };
        }

        private static String format(long millis, boolean allDay) {
            Instant instant = Instant.ofEpochMilli(millis);
            return allDay ? instant.atOffset(ZoneOffset.UTC).toLocalDate().toString() : instant.toString();
        }
    }

    interface Query<T> { T run() throws JSONException; }

    /** The scope must cover exactly the calendars the events came from, so a changed set reads again. */
    static JSONObject read(String device, ZoneId zone, Query<List<Long>> visible, Query<JSONArray> events)
            throws JSONException {
        List<Long> covered = visible.run();
        while (true) {
            JSONArray found = events.run();
            List<Long> now = visible.run();
            if (now.equals(covered)) return calendar(scope(device, covered), zone, found);
            covered = now;
        }
    }

    /** Tells a calendar that is no longer shared from cancelled plans, without naming any calendar. */
    static String scope(String device, List<Long> calendars) {
        // Calendar IDs are row numbers that repeat on other phones.
        String covered = device + calendars.stream().sorted().map(id -> "\n" + id).collect(Collectors.joining());
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(covered.getBytes(StandardCharsets.UTF_8));
            return String.format("%016x", ByteBuffer.wrap(digest).getLong());
        } catch (NoSuchAlgorithmException impossible) {
            throw new AssertionError(impossible);
        }
    }

    private static Cursor query(Context app, Uri uri, String[] columns, String where, String order) {
        Cursor rows = app.getContentResolver().query(uri, columns, where, null, order);
        if (rows == null) throw new IllegalStateException("Calendar provider is unavailable");
        return rows;
    }

    /** The days around today. */
    static JSONObject read(Context app, boolean answers) throws JSONException {
        ZoneId zone = ZoneId.systemDefault();
        return read(app, zone, answers, false, () -> Window.around(LocalDate.now(zone), zone));
    }

    /** These days, with what each event says and the ID by which {@link PhoneAppointments} finds it again. */
    static JSONObject read(Context app, LocalDate first, LocalDate last) throws JSONException {
        ZoneId zone = ZoneId.systemDefault();
        return read(app, zone, true, true, () -> Window.of(first, last, zone));
    }

    private static JSONObject read(Context app, ZoneId zone, boolean answers, boolean details,
            Supplier<Window> window) throws JSONException {
        String device = Settings.Secure.getString(app.getContentResolver(), Settings.Secure.ANDROID_ID);
        return read(device, zone, () -> visible(app), () -> events(app, window.get(), answers, details));
    }

    private static List<Long> visible(Context app) {
        List<Long> calendars = new ArrayList<>();
        try (Cursor rows = query(app, Calendars.CONTENT_URI, new String[] {Calendars._ID},
                Calendars.VISIBLE + " = 1 AND " + Calendars.DELETED + " = 0", Calendars._ID + " ASC")) {
            while (rows.moveToNext()) calendars.add(rows.getLong(0));
        }
        return calendars;
    }

    /** Every calendar of the phone, also those whose events are left out. A call gets none of this. */
    static JSONArray calendars(Context app) throws JSONException {
        String[] columns = {Calendars.CALENDAR_DISPLAY_NAME, Calendars.ACCOUNT_NAME, Calendars.VISIBLE,
            Calendars.SYNC_EVENTS, Calendars.ACCOUNT_TYPE, Calendars.CALENDAR_ACCESS_LEVEL};
        JSONArray calendars = new JSONArray();
        try (Cursor rows = query(app, Calendars.CONTENT_URI, columns, Calendars.DELETED + " = 0",
                Calendars._ID + " ASC")) {
            while (rows.moveToNext()) {
                String account = rows.isNull(1) ? "" : rows.getString(1);
                // One that is only on the phone has nothing to sync with, so it lacks nothing.
                boolean isLocal = CalendarContract.ACCOUNT_TYPE_LOCAL.equals(rows.getString(4));
                calendars.put(new JSONObject().put("name", rows.isNull(0) ? account : rows.getString(0))
                    .put("account", account).put("isOn", rows.getInt(2) != 0)
                    .put("isSynced", isLocal || rows.getInt(3) != 0)
                    .put("canWrite", rows.getInt(5) >= Calendars.CAL_ACCESS_CONTRIBUTOR));
            }
        }
        return calendars;
    }

    private static JSONArray events(Context app, Window window, boolean answers, boolean details)
            throws JSONException {
        var uri = Instances.CONTENT_URI.buildUpon();
        ContentUris.appendId(uri, Math.min(window.start, window.dateStart));
        ContentUris.appendId(uri, Math.max(window.end, window.dateEnd));
        String[] columns = {Instances.TITLE, Instances.BEGIN, Instances.END, Instances.ALL_DAY,
            Instances.STATUS, Instances.SELF_ATTENDEE_STATUS, Instances.IS_PRIMARY,
            Instances.AVAILABILITY, Instances.EVENT_ID,
            Instances.CALENDAR_DISPLAY_NAME, Instances.EVENT_LOCATION, Instances.DESCRIPTION, Instances.RRULE,
            Instances.CUSTOM_APP_PACKAGE};
        JSONArray events = new JSONArray();
        try (Cursor rows = query(app, uri.build(), columns, Instances.VISIBLE + " = 1", ORDER)) {
            while (rows.moveToNext()) {
                JSONObject event = window.event(rows.getString(0), rows.getLong(1), rows.getLong(2),
                    rows.getInt(3) != 0, rows.getInt(4), rows.getInt(5), rows.getInt(6) != 0,
                    rows.isNull(7) ? null : rows.getInt(7), answers);
                if (event == null) continue;
                if (details) {
                    event.put("event", PhoneAppointments.ref(rows.getLong(8), rows.getLong(1)))
                        .put("calendar", rows.getString(9));
                    PhoneAppointments.details(event, rows.getString(10), rows.getString(11), rows.getString(12));
                    // The owner's assistant added it. A day that left its series keeps this.
                    if (app.getPackageName().equals(rows.getString(13))) event.put("madeByYou", true);
                }
                events.put(event);
            }
        }
        return events;
    }

    static JSONObject calendar(String scope, ZoneId zone, JSONArray events) throws JSONException {
        return new JSONObject().put("scope", scope).put("timeZone", zone.getId()).put("events", events);
    }

    /** Sharing ended or the calendar cannot be read. An empty event list alone means no plans are left. */
    static JSONObject withdrawn() {
        try {
            return new JSONObject().put("shared", false).put("events", new JSONArray());
        } catch (JSONException impossible) {
            throw new AssertionError(impossible);
        }
    }

    static String frame(String sessionId, int epoch, JSONObject calendar) {
        try {
            JSONObject frame = calendar.put("type", "call.calendar").put("sessionId", sessionId)
                .put("connectionEpoch", epoch);
            String text = frame.toString();
            if (text.getBytes(StandardCharsets.UTF_8).length <= SecureCredentialPlugin.MAX_CONTROL_BYTES) return text;
            return frame.put("events", new JSONArray()).put("overflow", true).toString();
        } catch (JSONException impossible) {
            throw new AssertionError(impossible);
        }
    }

    /** Runs until stopped. */
    static CallCalendarWatch watch(Context app, String sessionId, int epoch, boolean answers,
            CallCalendarWatch.Sender sender) {
        ProviderDevice device = new ProviderDevice(app, answers);
        CallCalendarWatch watch = new CallCalendarWatch(device, sessionId, epoch, sender);
        device.closed = () -> LIVE.remove(watch);
        LIVE.add(watch);
        watch.update();
        return watch;
    }

    private static final class ProviderDevice implements CallCalendarWatch.Device {
        private final Context app;
        private final boolean answers;
        private final HandlerThread thread = new HandlerThread("call-calendar");
        private final Handler handler;
        private ContentObserver events;
        private BroadcastReceiver clock;
        private Runnable closed;

        ProviderDevice(Context app, boolean answers) {
            this.app = app;
            this.answers = answers;
            thread.start();
            handler = new Handler(thread.getLooper());
        }

        @Override public void schedule(Runnable task, long delayMillis) {
            handler.removeCallbacks(task);
            handler.postDelayed(task, delayMillis);
        }

        @Override public void cancel(Runnable task) { handler.removeCallbacks(task); }

        @Override public long elapsedMillis() { return SystemClock.elapsedRealtime(); }

        @Override public long millisToMidnight() {
            ZonedDateTime now = ZonedDateTime.now();
            return Duration.between(now, now.toLocalDate().plusDays(1).atStartOfDay(now.getZone())).toMillis() + 1;
        }

        @Override public boolean sharing() { return enabled(app); }

        @Override public void observe(Runnable changed) {
            events = new ContentObserver(handler) {
                @Override public void onChange(boolean self) { changed.run(); }
            };
            app.getContentResolver().registerContentObserver(CalendarContract.CONTENT_URI, true, events);
            clock = new BroadcastReceiver() {
                @Override public void onReceive(Context context, Intent intent) { changed.run(); }
            };
            IntentFilter filter = new IntentFilter(Intent.ACTION_TIMEZONE_CHANGED);
            filter.addAction(Intent.ACTION_TIME_CHANGED);
            filter.addAction(Intent.ACTION_USER_PRESENT); // Assistant calls send nothing while locked.
            ContextCompat.registerReceiver(app, clock, filter, null, handler, ContextCompat.RECEIVER_NOT_EXPORTED);
        }

        @Override public void ignore() {
            app.getContentResolver().unregisterContentObserver(events);
            app.unregisterReceiver(clock);
        }

        @Override public JSONObject read() {
            try {
                return CallCalendar.read(app, answers);
            } catch (RuntimeException | JSONException unavailable) {
                Log.w("CallCalendar", "Calendar unavailable: " + unavailable.getClass().getSimpleName());
                return null;
            }
        }

        @Override public void close() {
            closed.run();
            thread.quit();
        }
    }
}
