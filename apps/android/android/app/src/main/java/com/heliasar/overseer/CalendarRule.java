package com.heliasar.overseer;

import java.time.DayOfWeek;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.function.IntSupplier;

/** How an event repeats, as an RFC 5545 rule. */
final class CalendarRule {
    private static final DateTimeFormatter SECOND =
        DateTimeFormatter.ofPattern("yyyyMMdd'T'HHmmss'Z'").withZone(ZoneOffset.UTC);

    private static String part(String rule, String name) {
        for (String part : rule.split(";")) if (part.startsWith(name + "=")) return part.substring(name.length() + 1);
        return null;
    }

    /** The rule with this part, or without it if there is no value. */
    private static String with(String rule, String name, String value) {
        List<String> parts = new ArrayList<>();
        for (String part : rule.split(";"))
            if (!part.isEmpty() && !part.startsWith(name + "=")) parts.add(part);
        if (value != null) parts.add(name + "=" + value);
        return String.join(";", parts);
    }

    private static String date(CalendarTime day) {
        return day.start().toLocalDate().format(DateTimeFormatter.BASIC_ISO_DATE);
    }

    /** The days that a series leaves out, with this one. */
    static String without(String days, CalendarTime day) {
        String out = day.allDay() ? date(day) : SECOND.format(Instant.ofEpochMilli(day.begin()));
        // A list can begin with its time zone, which this one does not have.
        return days == null || days.isBlank() ? out : days + (days.contains(";") ? "\n" : ",") + out;
    }

    /** How many days before this one the series leaves out. */
    static int skipped(String days, CalendarTime day) {
        int skipped = 0;
        for (String one : (days == null ? "" : days).split("[,;\n]"))
            if (one.matches("\\d{8}.*") && one.substring(0, 8).compareTo(date(day)) < 0) skipped++;
        return skipped;
    }

    /** It ends before this day of it. */
    static String until(String rule, CalendarTime day) {
        String last = day.allDay() ? date(day.on(day.start().toLocalDate().minusDays(1)))
            : SECOND.format(Instant.ofEpochMilli(day.begin() - 1_000));
        return with(with(rule, "COUNT", null), "UNTIL", last);
    }

    /** What is left of it after so many days of it. */
    static String rest(String rule, IntSupplier before) {
        String count = part(rule, "COUNT");
        return count == null ? rule : with(rule, "COUNT", String.valueOf(Integer.parseInt(count) - before.getAsInt()));
    }

    /** The rule for a series that takes place so many days later. Null if that cannot be told from it. */
    static String moved(String rule, long days) {
        String on = part(rule, "BYDAY");
        if (on == null && !rule.contains(";BY")) return rule;
        if (!"WEEKLY".equals(part(rule, "FREQ")) || on == null) return null;
        List<String> moved = new ArrayList<>();
        for (String name : on.split(",")) {
            DayOfWeek day = null;
            for (DayOfWeek one : DayOfWeek.values()) if (one.name().startsWith(name)) day = one;
            if (day == null) return null;
            moved.add(day.plus(days).name().substring(0, 2));
        }
        return with(rule, "BYDAY", String.join(",", moved));
    }
}
