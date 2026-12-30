package com.heliasar.overseer;

import android.content.ContentValues;
import android.provider.CalendarContract.Events;
import java.time.DateTimeException;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.LocalTime;
import java.time.OffsetDateTime;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.time.temporal.ChronoUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONException;
import org.json.JSONObject;

/** When an event is. CalendarContract stores an all-day one from midnight to midnight UTC, wherever the phone is. */
record CalendarTime(LocalDateTime start, Duration length, ZoneId zone, boolean allDay) {
    private static final Pattern LENGTH = Pattern.compile("P(?:(\\d+)W)?(?:(\\d+)D)?T?(?:(\\d+)H)?(?:(\\d+)M)?(?:(\\d+)S)?");
    private static final long[] SECONDS = {604_800, 86_400, 3_600, 60, 1};
    private static final Duration DAY = Duration.ofDays(1);

    /** An event that repeats has a duration in place of an end. */
    static CalendarTime stored(long begin, long first, Long end, String duration, boolean allDay, String zone) {
        ZoneId in = allDay ? ZoneOffset.UTC : zone(zone);
        long seconds = 0;
        Matcher parts = LENGTH.matcher(duration == null ? "" : duration);
        if (end != null) seconds = (end - first) / 1_000;
        else if (parts.matches())
            for (int i = 0; i < SECONDS.length; i++)
                if (parts.group(i + 1) != null) seconds += Long.parseLong(parts.group(i + 1)) * SECONDS[i];
        return new CalendarTime(local(begin, in), Duration.ofSeconds(seconds), in, allDay);
    }

    /** What is asked for, where {@code now} answers for what is left out. Null if it would end before it starts. */
    static CalendarTime wanted(JSONObject wanted, CalendarTime now) throws JSONException {
        String start = wanted.optString("start");
        String end = wanted.optString("end");
        if (start.isEmpty() && end.isEmpty()) return now;
        boolean allDay = !(start.isEmpty() ? end : start).contains("T");
        ZoneId zone = allDay ? ZoneOffset.UTC : wanted.has("timeZone") ? zone(wanted.getString("timeZone"))
            : now != null && !now.allDay ? now.zone : ZoneId.systemDefault();

        LocalDateTime from = start.isEmpty() ? now.start : at(start, zone);
        Duration length = now != null && now.allDay == allDay ? now.length : allDay ? DAY : Duration.ofHours(1);
        if (!end.isEmpty()) {
            if (end.contains("T") == allDay || start.isEmpty() && now.allDay != allDay) return null;
            LocalDateTime to = at(end, zone);
            length = allDay ? Duration.between(from, to.plusDays(1)) : Duration.between(from.atZone(zone), to.atZone(zone));
        }
        return length.isNegative() || length.isZero() && !end.isEmpty() ? null : new CalendarTime(from, length, zone, allDay);
    }

    private static LocalDateTime at(String text, ZoneId zone) {
        return text.contains("T") ? LocalDateTime.ofInstant(OffsetDateTime.parse(text).toInstant(), zone)
            : LocalDate.parse(text).atStartOfDay();
    }

    static LocalDateTime local(long millis, ZoneId zone) {
        return LocalDateTime.ofInstant(Instant.ofEpochMilli(millis), zone);
    }

    private static ZoneId zone(String name) {
        try {
            return name == null || name.isEmpty() ? ZoneId.systemDefault() : ZoneId.of(name);
        } catch (DateTimeException unknown) {
            return ZoneId.systemDefault();
        }
    }

    long daysTo(CalendarTime later) {
        return ChronoUnit.DAYS.between(start.toLocalDate(), later.start.toLocalDate());
    }

    /** This time, changed as another one was from {@code was} to {@code now}. */
    CalendarTime changedAs(CalendarTime was, CalendarTime now) {
        if (was.equals(now)) return this;
        LocalTime hour = was.allDay == now.allDay && was.start.toLocalTime().equals(now.start.toLocalTime())
            ? start.toLocalTime() : now.start.toLocalTime();
        return new CalendarTime(start.toLocalDate().plusDays(was.daysTo(now)).atTime(hour),
            was.length.equals(now.length) ? length : now.length, now.zone, now.allDay);
    }

    /** The same hours on another day. */
    CalendarTime on(LocalDate day) {
        return new CalendarTime(day.atTime(start.toLocalTime()), length, zone, allDay);
    }

    long begin() { return start.atZone(zone).toInstant().toEpochMilli(); }

    String duration() {
        return allDay ? "P" + length.toDays() + "D" : "P" + length.toSeconds() + "S";
    }

    void put(ContentValues values, boolean repeats) {
        values.put(Events.DTSTART, begin());
        values.put(Events.ALL_DAY, allDay ? 1 : 0);
        values.put(Events.EVENT_TIMEZONE, allDay ? "UTC" : zone.getId());
        values.put(Events.DURATION, repeats ? duration() : null);
        values.put(Events.DTEND, repeats ? null : begin() + length.toMillis());
    }

    String startText() { return text(begin()); }

    /** For an all-day event this is its last day, as it is asked for. */
    String endText() { return text(begin() + (allDay ? length.minusDays(1) : length).toMillis()); }

    private String text(long millis) {
        return allDay ? local(millis, zone).toLocalDate().toString()
            : Instant.ofEpochMilli(millis).atZone(ZoneId.systemDefault()).format(DateTimeFormatter.ISO_OFFSET_DATE_TIME);
    }
}
