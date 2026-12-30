package com.heliasar.overseer;

import android.Manifest;
import android.content.ContentProviderOperation;
import android.content.ContentProviderResult;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.content.OperationApplicationException;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.database.DatabaseUtils;
import android.net.Uri;
import android.os.RemoteException;
import android.provider.CalendarContract;
import android.provider.CalendarContract.Attendees;
import android.provider.CalendarContract.Calendars;
import android.provider.CalendarContract.Events;
import android.provider.CalendarContract.Instances;
import android.provider.CalendarContract.Reminders;
import java.time.Duration;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Adds, changes and removes events in the owner's calendar, as the paired computer asks for it. */
final class PhoneAppointments {
    /** Marks an event that was added here with the ID of the request, so that asking again adds no second one. */
    private static final String MARK = "overseer:appointment/";
    /** What was done and not yet told to the computer, which asks again until it knows. */
    private static final String DONE = "calendar-changes";

    /** What an event takes along when it is copied to another calendar or split from its series. */
    private static final String[] COPIED = {Events.CALENDAR_ID, Events.TITLE, Events.EVENT_LOCATION,
        Events.DESCRIPTION, Events.DTSTART, Events.DTEND, Events.DURATION, Events.ALL_DAY, Events.EVENT_TIMEZONE,
        Events.RRULE, Events.EXDATE, Events.AVAILABILITY, Events.ACCESS_LEVEL, Events.EVENT_COLOR_KEY, Events.GUESTS_CAN_MODIFY,
        Events.CUSTOM_APP_PACKAGE, Events.CUSTOM_APP_URI};
    private static final String[] ABOUT = {Events._ID, Events._SYNC_ID, Events.RDATE, Events.STATUS, Events.ORIGINAL_ID, Events.ORIGINAL_INSTANCE_TIME,
        Events.CALENDAR_DISPLAY_NAME, Events.CALENDAR_ACCESS_LEVEL, Events.ORGANIZER, Events.IS_ORGANIZER};
    private static final String[] GUEST = {Attendees.ATTENDEE_NAME, Attendees.ATTENDEE_EMAIL,
        Attendees.ATTENDEE_RELATIONSHIP, Attendees.ATTENDEE_TYPE, Attendees.ATTENDEE_STATUS};
    private static final String[] REMINDER = {Reminders.MINUTES, Reminders.METHOD};

    /** A calendar that is shown on this phone. */
    record Target(long id, String name, String account, boolean local, boolean main, boolean writable) {
        private boolean called(String wanted) {
            return wanted.equalsIgnoreCase(name) || wanted.equalsIgnoreCase(account) || wanted.equalsIgnoreCase(full());
        }

        String full() { return name + " (" + account + ")"; }
    }

    /** An event as it is stored. {@code begin} is the day that is meant if it repeats. */
    private record Event(ContentValues row, long begin) {
        long id() { return row.getAsLong(Events._ID); }
        long calendar() { return row.getAsLong(Events.CALENDAR_ID); }
        boolean repeats() { return !blank(row.getAsString(Events.RRULE)) || !blank(row.getAsString(Events.RDATE)); }
        /** One day of a series that was changed by itself has a row of its own. */
        boolean isCancelled() {
            Integer status = row.getAsInteger(Events.STATUS);
            return status != null && status == Events.STATUS_CANCELED;
        }
        /** The day on which its series has it. */
        LocalDate originalDay(CalendarTime series) {
            return CalendarTime.local(row.getAsLong(Events.ORIGINAL_INSTANCE_TIME), series.zone()).toLocalDate();
        }
        boolean isException() { return !blank(row.getAsString(Events.ORIGINAL_ID)); }
        /**
         * Android knows a changed day of a series only by the ID that the server gave the series. Without one,
         * as in a calendar of the phone or before the first sync, it would lose sight of all other days.
         */
        boolean takesExceptions() { return !blank(row.getAsString(Events._SYNC_ID)); }
        String ref() { return PhoneAppointments.ref(id(), begin); }
        Uri uri() { return ContentUris.withAppendedId(Events.CONTENT_URI, id()); }

        CalendarTime when() {
            return CalendarTime.stored(begin, row.getAsLong(Events.DTSTART), row.getAsLong(Events.DTEND),
                row.getAsString(Events.DURATION), row.getAsInteger(Events.ALL_DAY) != 0,
                row.getAsString(Events.EVENT_TIMEZONE));
        }
    }

    /** The day that was named as it is now and, if it is an event of its own since, a day of the series it left. */
    private record Changed(Event day, Event series) {
        Changed(Event day) { this(day, null); }
    }

    /** Why it was not done. */
    private static final class Refused extends Exception {
        final JSONObject outcome;
        Refused(JSONObject outcome) { this.outcome = outcome; }
    }

    static boolean permitted(Context app) {
        return app.checkSelfPermission(Manifest.permission.WRITE_CALENDAR) == PackageManager.PERMISSION_GRANTED;
    }

    /** By this an event is found again, and the day of it if it repeats. */
    static String ref(long id, long begin) { return id + "@" + begin; }

    /**
     * The one with this name, or null if that is not clear. Without a name, the one where the owner's events are:
     * the main one of an account before one that stays on this phone, and of several the one with the most in it.
     */
    static Target choose(List<Target> calendars, String wanted, Map<Long, Integer> events) {
        List<Target> usable = calendars.stream().filter(Target::writable).toList();
        if (wanted == null) return usable.stream().min(Comparator.comparing(Target::local)
            .thenComparing(calendar -> !calendar.main())
            .thenComparing(calendar -> -events.getOrDefault(calendar.id(), 0))).orElse(null);
        List<Target> named = usable.stream().filter(calendar -> calendar.called(wanted)).toList();
        return named.size() == 1 ? named.get(0) : null;
    }

    /** The names by which each calendar that can be written is found again. */
    static List<String> names(List<Target> calendars) {
        List<Target> usable = calendars.stream().filter(Target::writable).toList();
        return usable.stream().map(calendar -> choose(usable, calendar.name(), Map.of()) == null
            ? calendar.full() : calendar.name()).toList();
    }

    /** Does what was asked, and says what became of it. Work that was replaced can still be at it. */
    static synchronized JSONObject run(Context app, JSONObject asked) throws JSONException {
        String id = asked.getString("id");
        int revision = asked.getInt("revision");
        SharedPreferences done = app.getSharedPreferences(DONE, Context.MODE_PRIVATE);
        String before = done.getString(id, null);
        if (before != null && new JSONObject(before).getInt("revision") == revision) return new JSONObject(before);

        JSONObject outcome;
        try {
            outcome = permitted(app) ? change(app, asked) : kind("notAllowed");
        } catch (Refused refused) {
            outcome = refused.outcome;
        } catch (SecurityException refused) {
            outcome = kind("notAllowed");
        } catch (RuntimeException | RemoteException | OperationApplicationException unavailable) {
            outcome = kind("failed");
        }
        JSONObject answer = new JSONObject().put("id", id).put("revision", revision).put("outcome", outcome);
        if (List.of("saved", "removed").contains(outcome.getString("kind")))
            done.edit().putString(id, answer.toString()).commit();
        return answer;
    }

    /** The computer knows what became of it. */
    static synchronized void told(Context app, JSONObject answer) throws JSONException {
        app.getSharedPreferences(DONE, Context.MODE_PRIVATE).edit().remove(answer.getString("id")).commit();
    }

    private static JSONObject kind(String kind) throws JSONException {
        return new JSONObject().put("kind", kind);
    }

    private static JSONObject change(Context app, JSONObject asked)
            throws JSONException, RemoteException, OperationApplicationException, Refused {
        JSONObject wanted = asked.optJSONObject("appointment");
        String mark = MARK + asked.getString("id");
        Event event = asked.has("event") ? referred(app, asked.getString("event")) : marked(app, mark);
        if (event == null) {
            if (asked.has("event") || asked.optBoolean("isKnown")) return kind("gone");
            return wanted == null ? kind("removed") : add(app, wanted, mark);
        }

        Integer access = event.row().getAsInteger(Events.CALENDAR_ACCESS_LEVEL);
        if (access == null || access < Calendars.CAL_ACCESS_CONTRIBUTOR)
            return kind("readOnly").put("calendar", event.row().getAsString(Events.CALENDAR_DISPLAY_NAME));
        Event named = event;
        String which = "this";
        if (event.repeats() || event.isException()) {
            which = asked.optString("which");
            if (which.isEmpty()) return kind("repeats");
            Event series = which.equals("this") ? event : series(app, event);
            if (series == null) which = "this";
            else event = series;
            if (which.equals("later") && event.begin() <= event.row().getAsLong(Events.DTSTART)) which = "all";
        }

        // One day can be different from its series, and is still a day of it.
        if (named != event) named.row().put(Events.RRULE, event.row().getAsString(Events.RRULE));
        JSONObject was = about(app, named);
        var changes = new ArrayList<ContentProviderOperation>();
        if (wanted == null) {
            remove(changes, event, which);
            apply(app, changes);
            return kind("removed").put("was", was);
        }
        Changed changed = edit(app, changes, event, named, which, wanted);
        JSONObject outcome = saved(app, changed.day()).put("was", was);
        return changed.series() == null ? outcome : outcome.put("series", changed.series().ref());
    }

    private static JSONObject add(Context app, JSONObject wanted, String mark)
            throws JSONException, RemoteException, OperationApplicationException, Refused {
        Target target = target(app, wanted, null);
        CalendarTime time = CalendarTime.wanted(wanted, null);
        if (time == null) throw new Refused(kind("notAfter"));
        ContentValues values = texts(wanted);
        String rule = wanted.optString("repeat");
        if (!rule.isEmpty()) values.put(Events.RRULE, rule);
        time.put(values, !rule.isEmpty());
        values.put(Events.CALENDAR_ID, target.id());
        values.put(Events.CUSTOM_APP_PACKAGE, app.getPackageName());
        values.put(Events.CUSTOM_APP_URI, mark);

        var changes = new ArrayList<ContentProviderOperation>();
        changes.add(ContentProviderOperation.newInsert(Events.CONTENT_URI).withValues(values).build());
        for (ContentValues reminder : reminders(wanted)) changes.add(ofNew(Reminders.CONTENT_URI, reminder, 0));
        return saved(app, event(app, ContentUris.parseId(apply(app, changes)[0].uri), time.begin()));
    }

    /**
     * Changes only what is asked for, and gives the day that was named as it is then. {@code event} is the series
     * if it is about more than that day.
     */
    private static Changed edit(Context app, ArrayList<ContentProviderOperation> changes, Event event, Event named,
            String which, JSONObject wanted) throws JSONException, RemoteException, OperationApplicationException, Refused {
        boolean one = which.equals("this");
        boolean isOccurrence = one && event.repeats();
        CalendarTime before = event.when();
        CalendarTime asked = CalendarTime.wanted(wanted, named.when());
        if (asked == null) throw new Refused(kind("notAfter"));
        CalendarTime time = before.changedAs(named.when(), asked);
        String rule = one && !wanted.has("repeat") ? null : event.row().getAsString(Events.RRULE);
        long days = before.daysTo(time);
        if (wanted.has("repeat")) rule = wanted.getString("repeat");
        else if (which.equals("later")) rule = CalendarRule.rest(rule, () -> daysBefore(app, event));
        if (!blank(rule) && !wanted.has("repeat") && days != 0) {
            rule = CalendarRule.moved(rule, days);
            if (rule == null) throw new Refused(kind("needsRepeat").put("repeats", event.row().getAsString(Events.RRULE)));
        }
        boolean repeats = !blank(rule);
        ContentValues values = texts(wanted);
        Target target = target(app, wanted, event);

        if (repeats && !wanted.has("repeat")) rule = CalendarRule.ending(rule, before, time);

        // Android moves no event to another calendar, and part of a series can need an event of its own.
        boolean isCopy = target.id() != event.calendar() || which.equals("later")
            || isOccurrence && !event.takesExceptions();
        boolean isTimed = isCopy || wanted.has("start") || wanted.has("end") || wanted.has("repeat");
        CalendarTime first = which.equals("all") && event.repeats()
            ? time.on(CalendarTime.local(event.row().getAsLong(Events.DTSTART), before.zone()).toLocalDate().plusDays(days))
            : repeats ? time : asked;
        // The day of it that was meant, or where the one event is that is left.
        long begin = (repeats ? time : first).begin();
        if (isTimed) first.put(values, repeats);
        if (isCopy || isTimed && !isOccurrence) values.put(Events.RRULE, repeats ? rule : null);

        // All that differs in these days of the series, which is treated the same however the series changes.
        List<Event> own = one || !event.repeats() ? List.of() : ownDays(app, event, which.equals("later"));
        boolean isMoved = isCopy || !time.equals(before) || wanted.has("repeat");
        if (!one && event.repeats() && isMoved) {
            List<LocalDate> out = CalendarRule.leftOut(event.row().getAsString(Events.EXDATE), before);
            if (which.equals("later")) out.removeIf(day -> day.isBefore(before.start().toLocalDate()));
            for (Event day : own) out.add(day.originalDay(before));
            out.replaceAll(day -> day.plusDays(days));
            values.put(Events.EXDATE, repeats ? CalendarRule.leavingOut(out, time) : null);
        }
        List<ContentValues> usualReminders = reminders(app, event);

        if (isCopy) {
            values.put(Events.CALENDAR_ID, target.id());
            if (one) values.putNull(Events.EXDATE);
            // If it ends with the day that was named, that day is what is left of it.
            Event like = repeats || which.equals("all") ? event : named;
            copy(app, changes, like, values, wanted.has("reminders") ? reminders(wanted) : reminders(app, like));
        }
        int added = -1;
        if (repeats) for (Event day : own) {
            if (day.isCancelled()) continue;
            // What was changed for this day alone stays, and the rest follows the series. The one that was named gets
            // all that was asked for.
            boolean isNamed = day.id() == named.id();
            ContentValues now = new ContentValues();
            for (String text : List.of(Events.TITLE, Events.EVENT_LOCATION, Events.DESCRIPTION))
                if (values.containsKey(text) && (isNamed
                        || Objects.equals(day.row().getAsString(text), event.row().getAsString(text))))
                    now.put(text, values.getAsString(text));
            List<ContentValues> reminders = reminders(app, day);
            boolean hasNewReminders = wanted.has("reminders") && (isNamed || reminders.equals(usualReminders));
            if (hasNewReminders) reminders = reminders(wanted);

            if (!isMoved) {
                if (!now.isEmpty())
                    changes.add(ContentProviderOperation.newUpdate(day.uri()).withValues(now).withExpectedCount(1).build());
                if (hasNewReminders) remind(changes, day, reminders);
                continue;
            }
            // The series is not where it was, so this day is an event of its own from now on.
            CalendarTime usual = before.on(day.originalDay(before));
            boolean isUsual = day.when().begin() == usual.begin() && day.when().length().equals(usual.length());
            (isNamed ? asked : isUsual ? time.on(usual.start().toLocalDate().plusDays(days)) : day.when()).put(now, false);
            now.put(Events.CALENDAR_ID, target.id());
            now.putNull(Events.CUSTOM_APP_URI);
            if (isNamed) added = changes.size();
            copy(app, changes, day, now, reminders);
        }

        if (isCopy) {
            remove(changes, event, which);
            ContentProviderResult[] done = apply(app, changes);
            long id = ContentUris.parseId(done[0].uri);
            if (added >= 0) return new Changed(added(app, done[added]), dayOf(app, id, begin));
            Event day = event(app, id, begin);
            if (!one || !event.repeats() && !event.isException()) return new Changed(day);
            Event usual = series(app, event);
            return new Changed(day, usual == null ? null : dayOf(app, usual.id(), usual.begin()));
        }
        if (isOccurrence) {
            values.put(Events.ORIGINAL_INSTANCE_TIME, event.begin());
            values.remove(Events.DTEND); // Android works it out from the duration.
            if (isTimed) values.put(Events.DURATION, first.duration());
            changes.add(ContentProviderOperation.newInsert(exceptions(event)).withValues(values).build());
            if (wanted.has("reminders")) {
                changes.add(ContentProviderOperation.newDelete(Reminders.CONTENT_URI)
                    .withSelection(Reminders.EVENT_ID + " = ?", new String[] {""})
                    .withSelectionBackReference(0, 0).build());
                for (ContentValues reminder : reminders(wanted)) changes.add(ofNew(Reminders.CONTENT_URI, reminder, 0));
            }
            return new Changed(event(app, ContentUris.parseId(apply(app, changes)[0].uri), begin));
        }
        if (!values.isEmpty())
            changes.add(ContentProviderOperation.newUpdate(event.uri()).withValues(values).withExpectedCount(1).build());
        // The series leaves these days out by itself now.
        if (isMoved) for (Event day : own) changes.add(ContentProviderOperation.newDelete(day.uri()).build());
        if (wanted.has("reminders")) remind(changes, event, reminders(wanted));
        ContentProviderResult[] done = apply(app, changes);
        if (added >= 0) return new Changed(added(app, done[added]), dayOf(app, event.id(), begin));
        Event now = named.id() == event.id() ? null : event(app, named.id(), asked.begin());
        if (now != null && repeats) now.row().put(Events.RRULE, rule);
        return new Changed(now == null ? event(app, event.id(), begin) : now);
    }

    private static Event added(Context app, ContentProviderResult added) {
        return first(app, Events._ID + " = ?", null, String.valueOf(ContentUris.parseId(added.uri)));
    }

    /** The next day that this series has from this time on, or one before if none is left. */
    private static Event dayOf(Context app, long id, long from) {
        long years = Duration.ofDays(2 * 366).toMillis();
        List<Long> days = days(app, id, from, from + years);
        if (days.isEmpty()) days = days(app, id, from - years, from);
        return days.isEmpty() ? null : event(app, id, days.get(0));
    }

    /** Gives an event that is there these reminders in place of its own. */
    private static void remind(ArrayList<ContentProviderOperation> changes, Event event, List<ContentValues> reminders) {
        changes.add(ContentProviderOperation.newDelete(Reminders.CONTENT_URI)
            .withSelection(Reminders.EVENT_ID + " = ?", new String[] {String.valueOf(event.id())}).build());
        for (ContentValues reminder : reminders) {
            reminder.put(Reminders.EVENT_ID, event.id());
            changes.add(ContentProviderOperation.newInsert(Reminders.CONTENT_URI).withValues(reminder).build());
        }
    }

    private static void remove(ArrayList<ContentProviderOperation> changes, Event event, String which) {
        ContentValues values = new ContentValues();
        // Android looks at the days of a series again only with its times.
        ContentValues series = new ContentValues();
        for (String time : List.of(Events.DTSTART, Events.DURATION, Events.RRULE))
            series.put(time, event.row().getAsString(time));
        if (which.equals("later")) {
            values.putAll(series);
            values.put(Events.RRULE, CalendarRule.until(event.row().getAsString(Events.RRULE), event.when()));
            changes.add(ContentProviderOperation.newUpdate(event.uri()).withValues(values).withExpectedCount(1).build());
            changes.add(ContentProviderOperation.newDelete(Events.CONTENT_URI).withSelection(
                Events.ORIGINAL_ID + " = ? AND " + Events.ORIGINAL_INSTANCE_TIME + " >= ?",
                new String[] {String.valueOf(event.id()), String.valueOf(event.begin())}).build());
        } else if (which.equals("this") && event.repeats() && !event.takesExceptions()) {
            values.putAll(series);
            values.put(Events.EXDATE, CalendarRule.without(event.row().getAsString(Events.EXDATE), event.when()));
            changes.add(ContentProviderOperation.newUpdate(event.uri()).withValues(values).withExpectedCount(1).build());
        } else if (which.equals("this") && (event.repeats() || event.isException())) {
            // Without its row the usual day of the series would be back.
            values.put(Events.STATUS, Events.STATUS_CANCELED);
            if (event.repeats()) values.put(Events.ORIGINAL_INSTANCE_TIME, event.begin());
            changes.add((event.repeats() ? ContentProviderOperation.newInsert(exceptions(event))
                : ContentProviderOperation.newUpdate(event.uri())).withValues(values).build());
        } else {
            changes.add(ContentProviderOperation.newDelete(event.uri()).withExpectedCount(1).build());
        }
    }

    private static Uri exceptions(Event event) {
        return ContentUris.withAppendedId(Events.CONTENT_EXCEPTION_URI, event.id());
    }

    /** Something of the event that this change adds. */
    private static ContentProviderOperation ofNew(Uri uri, ContentValues values, int change) {
        return ContentProviderOperation.newInsert(uri).withValues(values)
            .withValueBackReference(Reminders.EVENT_ID, change).build();
    }

    /** Adds an event like this one, with its guests, but for these values. */
    private static void copy(Context app, ArrayList<ContentProviderOperation> changes, Event event,
            ContentValues values, List<ContentValues> reminders) {
        ContentValues copy = new ContentValues();
        for (String column : COPIED)
            if (event.row().get(column) != null) copy.put(column, event.row().getAsString(column));
        if (values.getAsLong(Events.CALENDAR_ID) != event.calendar()) copy.remove(Events.EVENT_COLOR_KEY);
        copy.putAll(values);

        int added = changes.size();
        changes.add(ContentProviderOperation.newInsert(Events.CONTENT_URI).withValues(copy).build());
        for (ContentValues reminder : reminders) changes.add(ofNew(Reminders.CONTENT_URI, reminder, added));
        for (ContentValues guest : rows(app, Attendees.CONTENT_URI, GUEST, Attendees.EVENT_ID, event.id()))
            changes.add(ofNew(Attendees.CONTENT_URI, guest, added));
    }

    private static ContentProviderResult[] apply(Context app, ArrayList<ContentProviderOperation> changes)
            throws RemoteException, OperationApplicationException {
        return app.getContentResolver().applyBatch(CalendarContract.AUTHORITY, changes);
    }

    private static ContentValues texts(JSONObject wanted) throws JSONException {
        ContentValues values = new ContentValues();
        for (var field : Map.of("title", Events.TITLE, "location", Events.EVENT_LOCATION,
                "notes", Events.DESCRIPTION).entrySet())
            if (wanted.has(field.getKey())) values.put(field.getValue(), wanted.getString(field.getKey()));
        return values;
    }

    private static List<ContentValues> reminders(Context app, Event event) {
        return rows(app, Reminders.CONTENT_URI, REMINDER, Reminders.EVENT_ID, event.id());
    }

    private static List<ContentValues> reminders(JSONObject wanted) throws JSONException {
        List<ContentValues> reminders = new ArrayList<>();
        JSONArray minutes = wanted.optJSONArray("reminders");
        for (int i = 0; minutes != null && i < minutes.length(); i++) {
            ContentValues reminder = new ContentValues();
            reminder.put(Reminders.MINUTES, minutes.getInt(i));
            reminder.put(Reminders.METHOD, Reminders.METHOD_ALERT);
            reminders.add(reminder);
        }
        return reminders;
    }

    /** The calendar that was named. Otherwise the one that the event is in, or the owner's main one. */
    private static Target target(Context app, JSONObject wanted, Event event) throws JSONException, Refused {
        List<Target> calendars = calendars(app);
        String name = wanted.has("calendar") ? wanted.getString("calendar") : null;
        Target here = event == null ? null
            : calendars.stream().filter(one -> one.id() == event.calendar()).findFirst()
                .orElse(new Target(event.calendar(), "", "", false, false, true));
        if (here != null && (name == null || here.called(name))) return here;
        Target target = choose(calendars, name, name == null ? eventsIn(app) : Map.of());
        if (target == null) throw new Refused(kind(name == null ? "notMain" : "notThat")
            .put("calendars", new JSONArray(names(calendars))));
        return target;
    }

    private static JSONObject saved(Context app, Event now) throws JSONException {
        if (now == null) return kind("failed");
        return kind("saved").put("calendar", now.row().getAsString(Events.CALENDAR_DISPLAY_NAME))
            .put("now", about(app, now));
    }

    /** An event in the words that a change of it is asked for with. */
    private static JSONObject about(Context app, Event event) throws JSONException {
        ContentValues row = event.row();
        CalendarTime time = event.when();
        JSONArray reminders = new JSONArray();
        for (ContentValues one : reminders(app, event))
            reminders.put(one.getAsInteger(Reminders.MINUTES));
        String title = row.getAsString(Events.TITLE);
        JSONObject about = new JSONObject().put("event", event.ref()).put("title", title == null ? "" : title)
            .put("start", time.startText()).put("end", time.endText())
            .put("calendar", row.getAsString(Events.CALENDAR_DISPLAY_NAME)).put("reminders", reminders);
        details(about, row.getAsString(Events.EVENT_LOCATION), row.getAsString(Events.DESCRIPTION),
            row.getAsString(Events.RRULE));
        Integer isOwn = row.getAsInteger(Events.IS_ORGANIZER);
        Integer mayChange = row.getAsInteger(Events.GUESTS_CAN_MODIFY);
        String organizer = row.getAsString(Events.ORGANIZER);
        if (!blank(organizer) && isOwn != null && isOwn == 0 && (mayChange == null || mayChange == 0))
            about.put("organizer", organizer);
        return about;
    }

    static JSONObject details(JSONObject event, String location, String notes, String rule) throws JSONException {
        if (!blank(location)) event.put("location", location);
        if (!blank(notes)) event.put("notes", notes);
        if (!blank(rule)) event.put("repeats", rule);
        return event;
    }

    private static boolean blank(String text) { return text == null || text.isBlank(); }

    /** The event with this row. */
    private static Event event(Context app, long id, long begin) {
        return first(app, Events._ID + " = ?", begin, String.valueOf(id));
    }

    private static Event marked(Context app, String mark) {
        return first(app, Events.CUSTOM_APP_URI + " = ?", null, mark);
    }

    private static Event referred(Context app, String ref) {
        long id = Long.parseLong(ref.substring(0, ref.indexOf('@')));
        long begin = Long.parseLong(ref.substring(ref.indexOf('@') + 1));
        Event event = event(app, id, begin);
        if (event == null || !event.repeats()) return event == null ? null
            : new Event(event.row(), event.row().getAsLong(Events.DTSTART));
        if (!days(app, id, begin, begin).isEmpty()) return event;
        // That day was changed by itself since.
        return first(app, Events.ORIGINAL_ID + " = ? AND " + Events.ORIGINAL_INSTANCE_TIME + " = ? AND ("
            + Events.STATUS + " IS NULL OR " + Events.STATUS + " != " + Events.STATUS_CANCELED + ")",
            null, String.valueOf(id), String.valueOf(begin));
    }

    /** The whole series that a day belongs to, with the day that the series has it on. */
    private static Event series(Context app, Event event) {
        return event.isException() ? event(app, event.row().getAsLong(Events.ORIGINAL_ID),
            event.row().getAsLong(Events.ORIGINAL_INSTANCE_TIME)) : event;
    }

    /** When this series takes place in this time. */
    private static List<Long> days(Context app, long id, long from, long to) {
        var uri = Instances.CONTENT_URI.buildUpon();
        ContentUris.appendId(uri, from);
        ContentUris.appendId(uri, to);
        try (Cursor rows = query(app, uri.build(), new String[] {Instances.BEGIN}, Instances.EVENT_ID + " = ? AND "
                + Instances.BEGIN + " >= ? AND " + Instances.BEGIN + " <= ?", Instances.BEGIN + " ASC",
                String.valueOf(id), String.valueOf(from), String.valueOf(to))) {
            List<Long> days = new ArrayList<>();
            while (rows.moveToNext()) days.add(rows.getLong(0));
            return days;
        }
    }

    /** How many days of the series come before this one, also those that were changed or taken out. */
    private static int daysBefore(Context app, Event event) {
        try (Cursor changed = query(app, Events.CONTENT_URI, new String[] {Events._ID}, Events.ORIGINAL_ID + " = ? AND "
                + Events.ORIGINAL_INSTANCE_TIME + " < ? AND " + Events.DELETED + " = 0", null,
                String.valueOf(event.id()), String.valueOf(event.begin()))) {
            return changed.getCount() + (int) CalendarRule.leftOut(event.row().getAsString(Events.EXDATE), event.when())
                    .stream().filter(day -> day.isBefore(event.when().start().toLocalDate())).count()
                + days(app, event.id(), event.row().getAsLong(Events.DTSTART), event.begin() - 1).size();
        }
    }

    /** The days of a series that were changed or taken out by themselves, or only those from this one on. */
    private static List<Event> ownDays(Context app, Event event, boolean later) {
        return events(app, Events.ORIGINAL_ID + " = ? AND " + Events.ORIGINAL_INSTANCE_TIME + " >= ?", null,
            String.valueOf(event.id()), String.valueOf(later ? event.begin() : Long.MIN_VALUE));
    }

    private static Event first(Context app, String where, Long begin, String... arguments) {
        List<Event> events = events(app, where, begin, arguments);
        return events.isEmpty() ? null : events.get(0);
    }

    private static List<Event> events(Context app, String where, Long begin, String... arguments) {
        List<String> columns = new ArrayList<>(List.of(COPIED));
        columns.addAll(List.of(ABOUT));
        try (Cursor rows = query(app, Events.CONTENT_URI, columns.toArray(String[]::new),
                where + " AND " + Events.DELETED + " = 0", Events._ID + " ASC", arguments)) {
            List<Event> events = new ArrayList<>();
            while (rows.moveToNext()) {
                ContentValues row = new ContentValues();
                DatabaseUtils.cursorRowToContentValues(rows, row);
                events.add(new Event(row, begin == null ? row.getAsLong(Events.DTSTART) : begin));
            }
            return events;
        }
    }

    private static List<ContentValues> rows(Context app, Uri uri, String[] columns, String key, long event) {
        List<ContentValues> found = new ArrayList<>();
        try (Cursor rows = query(app, uri, columns, key + " = ?", null, String.valueOf(event))) {
            while (rows.moveToNext()) {
                ContentValues row = new ContentValues();
                DatabaseUtils.cursorRowToContentValues(rows, row);
                found.add(row);
            }
        }
        return found;
    }

    private static Map<Long, Integer> eventsIn(Context app) {
        Map<Long, Integer> events = new HashMap<>();
        try (Cursor rows = query(app, Events.CONTENT_URI, new String[] {Events.CALENDAR_ID}, Events.DELETED + " = 0", null)) {
            while (rows.moveToNext()) events.merge(rows.getLong(0), 1, Integer::sum);
        }
        return events;
    }

    /** Those that the owner sees, as only their events are read. Without syncing, an account would lose the event. */
    private static List<Target> calendars(Context app) {
        String[] columns = {Calendars._ID, Calendars.CALENDAR_DISPLAY_NAME, Calendars.ACCOUNT_NAME,
            Calendars.IS_PRIMARY, Calendars.CALENDAR_ACCESS_LEVEL, Calendars.ACCOUNT_TYPE};
        List<Target> calendars = new ArrayList<>();
        try (Cursor rows = query(app, Calendars.CONTENT_URI, columns, Calendars.VISIBLE + " = 1 AND "
                + Calendars.DELETED + " = 0 AND (" + Calendars.SYNC_EVENTS + " = 1 OR "
                + Calendars.ACCOUNT_TYPE + " = ?)", Calendars._ID + " ASC", CalendarContract.ACCOUNT_TYPE_LOCAL)) {
            while (rows.moveToNext()) {
                String account = rows.getString(2) == null ? "" : rows.getString(2);
                calendars.add(new Target(rows.getLong(0), rows.isNull(1) ? account : rows.getString(1), account,
                    CalendarContract.ACCOUNT_TYPE_LOCAL.equals(rows.getString(5)), rows.getInt(3) != 0,
                    rows.getInt(4) >= Calendars.CAL_ACCESS_CONTRIBUTOR));
            }
        }
        return calendars;
    }

    private static Cursor query(Context app, Uri uri, String[] columns, String where, String order, String... arguments) {
        Cursor rows = app.getContentResolver().query(uri, columns, where, arguments, order);
        if (rows == null) throw new IllegalStateException("Calendar provider is unavailable");
        return rows;
    }
}
