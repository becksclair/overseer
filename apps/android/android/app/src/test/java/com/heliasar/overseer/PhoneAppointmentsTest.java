package com.heliasar.overseer;

import static org.junit.Assert.*;

import com.heliasar.overseer.PhoneAppointments.Target;
import java.util.List;
import org.json.JSONObject;
import org.junit.Test;

public class PhoneAppointmentsTest {
    private static final Target PHONE = new Target(1, "My calendar", "My calendar", true);
    private static final Target HOLIDAYS = new Target(2, "Holidays", "ana@example.com", false);
    private static final Target READ_ONLY = new Target(3, "Ana", "ana@example.com", false);
    private static final Target OLD = new Target(4, "Old", "old@example.org", true);
    private static final Target MAIN = new Target(5, "Ana", "ana@example.org", true);
    private static final Target FAMILY = new Target(6, "Family", "ana@example.org", true);
    private static final Target OTHER_FAMILY = new Target(7, "Family", "club@example.org", true);

    private static Target choose(List<Target> calendars, String wanted) {
        return PhoneAppointments.choose(calendars, wanted);
    }

    @Test public void withoutANameItIsTheOnlyOneThatCanBeWritten() {
        assertEquals(MAIN, choose(List.of(HOLIDAYS, READ_ONLY, MAIN), null));
        // No main one goes before the others, as the event can belong in any of them.
        assertNull(choose(List.of(HOLIDAYS, MAIN, FAMILY), null));
        assertNull(choose(List.of(PHONE, MAIN), null));
        assertNull(choose(List.of(FAMILY, OTHER_FAMILY), null));
        assertEquals(FAMILY, choose(List.of(READ_ONLY, FAMILY), null));
        assertEquals(PHONE, choose(List.of(PHONE, READ_ONLY), null));
        assertNull(choose(List.of(HOLIDAYS, READ_ONLY), null));
    }

    @Test public void aNamedOneIsUsedIfThatIsClear() {
        var all = List.of(HOLIDAYS, READ_ONLY, FAMILY, OTHER_FAMILY, MAIN);
        assertEquals(MAIN, choose(all, "ana"));
        assertNull(choose(all, "Holidays"));
        assertNull(choose(all, "Work"));
        assertNull(choose(all, "Family"));
        var names = PhoneAppointments.names(all);
        assertEquals(List.of("Family (ana@example.org)", "Family (club@example.org)", "Ana"), names);
        assertEquals(OTHER_FAMILY, choose(all, names.get(1)));
        assertEquals(List.of(), PhoneAppointments.names(List.of(HOLIDAYS, READ_ONLY)));
    }

    private static CalendarTime time(String json, CalendarTime now) throws Exception {
        return CalendarTime.wanted(new JSONObject(json), now);
    }

    @Test public void aNewTimeKeepsWhatIsNotNamed() throws Exception {
        // From four to half past five in the afternoon in Madrid, as an event that repeats is stored.
        long begin = 1_799_247_600_000L;
        CalendarTime now = CalendarTime.stored(begin, begin, null, "PT1H30M", false, "Europe/Madrid");
        assertEquals("P5400S", now.duration());
        assertEquals("P5400S", CalendarTime.stored(begin, begin, null, "P5400S", false, "Europe/Madrid").duration());
        CalendarTime moved = time("{\"start\":\"2027-07-08T18:00:00+02:00\"}", now);
        assertEquals("2027-07-08T18:00", moved.start().toString());
        assertEquals("P5400S", moved.duration());
        assertSame(now, time("{\"title\":\"Dentist\"}", now));

        CalendarTime whole = time("{\"start\":\"2027-07-08\",\"end\":\"2027-07-10\"}", now);
        assertEquals("P3D", whole.duration());
        assertEquals("2027-07-10", whole.endText());
        assertEquals("P1D", time("{\"start\":\"2027-07-08\"}", now).duration());
        assertEquals("P3600S", time("{\"start\":\"2027-07-08T18:00:00+02:00\"}", whole).duration());

        assertNull(time("{\"end\":\"2020-01-01T10:00:00Z\"}", now));
        assertNull(time("{\"end\":\"2030-01-01\"}", now));
    }

    @Test public void aRuleFollowsItsSeries() throws Exception {
        assertEquals("FREQ=WEEKLY;WKST=MO;BYDAY=WE,SU",
            CalendarRule.moved("FREQ=WEEKLY;BYDAY=TU,SA;WKST=MO", 1));
        assertEquals("FREQ=WEEKLY;BYDAY=MO", CalendarRule.moved("FREQ=WEEKLY;BYDAY=TU", -8));
        assertEquals("FREQ=YEARLY", CalendarRule.moved("FREQ=YEARLY", 3));
        assertNull(CalendarRule.moved("FREQ=MONTHLY;BYDAY=2TU", 1));
        assertNull(CalendarRule.moved("FREQ=MONTHLY;BYMONTHDAY=5", 1));

        assertEquals("FREQ=DAILY;COUNT=7", CalendarRule.rest("FREQ=DAILY;COUNT=10", () -> 3));
        CalendarTime day = time("{\"start\":\"2027-07-08T18:00:00+02:00\"}", null);
        assertEquals("FREQ=DAILY;UNTIL=20270708T155959Z", CalendarRule.until("FREQ=DAILY;COUNT=10", day));
        assertEquals("FREQ=DAILY;UNTIL=20270707",
            CalendarRule.until("FREQ=DAILY;UNTIL=20280101", time("{\"start\":\"2027-07-08\"}", null)));

        CalendarTime next = day.on(day.start().toLocalDate().plusDays(1));
        String without = CalendarRule.without(CalendarRule.without(null, day), next);
        assertEquals("20270708T160000Z,20270709T160000Z", without);
        assertEquals(List.of(day.start().toLocalDate(), next.start().toLocalDate()), CalendarRule.leftOut(without, day));
        assertEquals("Europe/Madrid;20270701T180000\n20270708T160000Z",
            CalendarRule.without("Europe/Madrid;20270701T180000", day));
    }

    private static CalendarTime madrid(String json) throws Exception {
        return time(new JSONObject(json).put("timeZone", "Europe/Madrid").toString(), null);
    }

    @Test public void aSeriesChangesAsTheDayOfItThatWasNamed() throws Exception {
        CalendarTime monday = madrid("{\"start\":\"2027-07-05T10:00:00+02:00\"}");
        CalendarTime wednesday = madrid("{\"start\":\"2027-07-07T12:00:00+02:00\"}");
        assertSame(monday, monday.changedAs(wednesday, wednesday));
        assertEquals(wednesday, monday.changedAs(monday, wednesday));
        // At another hour, on another day, and longer.
        assertEquals("2027-07-05T18:00", monday.changedAs(wednesday,
            madrid("{\"start\":\"2027-07-07T18:00:00+02:00\"}")).start().toString());
        assertEquals("2027-07-06T10:00", monday.changedAs(wednesday,
            madrid("{\"start\":\"2027-07-08T12:00:00+02:00\"}")).start().toString());
        assertEquals("P7200S", monday.changedAs(wednesday,
            madrid("{\"start\":\"2027-07-07T12:00:00+02:00\",\"end\":\"2027-07-07T14:00:00+02:00\"}")).duration());
    }

    @Test public void theEndOfASeriesAndTheDaysItLeavesOutMoveWithIt() throws Exception {
        CalendarTime monday = madrid("{\"start\":\"2027-07-05T18:00:00+02:00\"}");
        CalendarTime tuesday = madrid("{\"start\":\"2027-07-06T20:00:00+02:00\"}");
        // The last one is on Monday the 26th, however the end is written.
        for (String until : List.of("20270726T160000Z", "20270726T215959Z", "20270727T155959Z", "20270726"))
            assertEquals("FREQ=WEEKLY;UNTIL=20270727T215959Z",
                CalendarRule.ending("FREQ=WEEKLY;UNTIL=" + until, monday, tuesday));
        assertEquals("FREQ=WEEKLY;UNTIL=20270727", CalendarRule.ending("FREQ=WEEKLY;UNTIL=20270726T160000Z", monday,
            time("{\"start\":\"2027-07-06\"}", null)));
        assertEquals("FREQ=WEEKLY;COUNT=4", CalendarRule.ending("FREQ=WEEKLY;COUNT=4", monday, tuesday));

        var out = CalendarRule.leftOut("Europe/Madrid;20270712T180000\n20270719T160000Z", monday);
        assertEquals("[2027-07-12, 2027-07-19]", out.toString());
        assertEquals("20270712T180000Z,20270719T180000Z", CalendarRule.leavingOut(out, tuesday));
        assertNull(CalendarRule.leavingOut(List.of(), tuesday));
    }
}
