package com.heliasar.overseer;

import static org.junit.Assert.*;
import android.provider.CalendarContract.Attendees;
import android.provider.CalendarContract.Instances;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.ArrayDeque;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class CallCalendarTest {
    private static final CallCalendar.Window WINDOW = CallCalendar.Window.around(
        LocalDate.of(2026, 3, 29), ZoneId.of("Europe/Madrid"));

    @Test public void sixCivilDaysSpanDstAndKeepOverlappingInstancesIntact() throws Exception {
        assertEquals(Instant.parse("2026-03-26T23:00:00Z").toEpochMilli(), WINDOW.start());
        assertEquals(Instant.parse("2026-04-01T22:00:00Z").toEpochMilli(), WINDOW.end());
        long first = WINDOW.start(), after = WINDOW.end();
        assertNull(WINDOW.event("past", first - 1, first, false, 0, 0));
        assertNull(WINDOW.event("future", after, after + 1, false, 0, 0));
        assertNull(WINDOW.event("canceled", first, after, false, Instances.STATUS_CANCELED, 0));
        assertNull(WINDOW.event("declined", first, after, false, 0, Attendees.ATTENDEE_STATUS_DECLINED));
        var event = WINDOW.event("overnight", first - 60_000, first + 60_000, false, 0, 0);
        assertEquals("2026-03-26T22:59:00Z", event.getString("start"));
        assertEquals("2026-03-26T23:01:00Z", event.getString("endExclusive"));
        assertEquals(4, event.length());
        assertEquals("overnight", event.getString("title"));
        assertFalse(event.getBoolean("allDay"));
    }

    @Test public void allDayUsesUtcDateBoundariesEvenWestOfUtc() throws Exception {
        var window = CallCalendar.Window.around(LocalDate.of(2026, 3, 29), ZoneId.of("America/New_York"));
        assertTrue(window.dateStart() < window.start());
        assertNull(window.event("past", window.dateStart() - 86400000, window.dateStart(), true, 0, 0));
        assertNull(window.event("future", window.dateEnd(), window.dateEnd() + 86400000, true, 0, 0));
        var event = window.event(null, window.dateStart(), window.dateEnd(), true, 0, 0);
        assertEquals("", event.getString("title"));
        assertEquals("2026-03-27", event.getString("start"));
        assertEquals("2026-04-02", event.getString("endExclusive"));
        assertTrue(event.getBoolean("allDay"));
    }

    @Test public void byteLimitIsExplicitAndNeverReturnsAPartialSchedule() throws Exception {
        var events = new JSONArray();
        for (int i = 0; i < 500; ++i)
            events.put(WINDOW.event("event " + i, WINDOW.start(), WINDOW.end(), false, 0, 0));
        var frame = new JSONObject(CallCalendar.frame("thread", 3, CallCalendar.calendar("ab12", ZoneId.of("Europe/Madrid"), events)));
        assertEquals("call.calendar", frame.getString("type"));
        assertEquals("thread", frame.getString("sessionId"));
        assertEquals(3, frame.getInt("connectionEpoch"));
        assertEquals(500, frame.getJSONArray("events").length());
        assertFalse(frame.has("overflow"));
        events.put(WINDOW.event("日".repeat(90_000), WINDOW.start(), WINDOW.end(), false, 0, 0));
        frame = new JSONObject(CallCalendar.frame("thread", 3, CallCalendar.calendar("ab12", ZoneId.of("Europe/Madrid"), events)));
        assertTrue(frame.getBoolean("overflow"));
        assertEquals("ab12", frame.getString("scope"));
        assertFalse(CallCalendar.withdrawn().has("scope"));
        assertEquals(0, frame.getJSONArray("events").length());
    }

    @Test public void scopeIsAStableFingerprintOfTheCoveredCalendars() {
        // A fixed value, so that a restart or an update cannot change it unnoticed.
        assertEquals("ba53548cadc45d55", CallCalendar.scope("device", List.of(3L, 12L)));
        assertEquals(CallCalendar.scope("device", List.of(3L, 12L)), CallCalendar.scope("device", List.of(12L, 3L)));
        assertNotEquals(CallCalendar.scope("device", List.of(3L, 12L)), CallCalendar.scope("device", List.of(3L)));
        assertNotEquals(CallCalendar.scope("device", List.of(3L, 12L)), CallCalendar.scope("device", List.of(31L, 2L)));
        assertNotEquals(CallCalendar.scope("device", List.of(3L)), CallCalendar.scope("other device", List.of(3L)));
        assertTrue(CallCalendar.scope("device", List.of()).matches("[0-9a-f]{16}"));
    }

    @Test public void aCalendarHiddenDuringTheReadIsReadAgain() throws Exception {
        var sets = new ArrayDeque<>(List.of(List.of(1L, 2L), List.of(1L), List.of(1L)));
        var events = new ArrayDeque<>(List.of(new JSONArray().put("home").put("work"), new JSONArray().put("home")));
        var calendar = CallCalendar.read("device", ZoneId.of("Europe/Madrid"), sets::remove, events::remove);
        assertEquals(CallCalendar.scope("device", List.of(1L)), calendar.getString("scope"));
        assertEquals("[\"home\"]", calendar.getJSONArray("events").toString());
        assertTrue(sets.isEmpty());
    }

    @Test public void calendarRequiresPrivateAuthorizationAndOneFreshReadyPerEpoch() throws Exception {
        var session = new JSONObject().put("owner", "android").put("sessionId", "thread")
            .put("provider", "openai").put("connectionEpoch", 1).put("recipientId", "android:owner");
        var call = new ControlResume("thread", "openai", "voice", 0);
        assertEquals(1, call.bootstrap("start", "phone", null).getInt("callCalendar"));
        assertEquals(1, AssistantVoiceControl.bootstrap("thread", "voice", "phone").getInt("callCalendar"));
        assertTrue(call.session(session, "android:owner"));
        call.ready("thread", 1, false);
        assertFalse(call.takeCalendarRequest());
        call.beginAttempt();
        assertTrue(call.session(session.put("callCalendar", 1).put("connectionEpoch", 2), "android:owner"));
        call.ready("thread", 2, true);
        call.ready("thread", 1, false);
        assertFalse(call.takeCalendarRequest());
        call.ready("thread", 2, false);
        assertTrue(call.takeCalendarRequest());
        call.ready("thread", 2, false);
        assertFalse(call.takeCalendarRequest());

        call.beginAttempt();
        assertTrue(call.session(session.put("connectionEpoch", 3), "android:other"));
        call.ready("thread", 3, false);
        assertFalse(call.takeCalendarRequest());

        for (var other : new ControlResume[] {new ControlResume("thread", "openai", null, 0),
                new ControlResume("thread", "other", "voice", 0)}) {
            assertFalse(other.bootstrap("resume", "phone", null).has("callCalendar"));
            assertTrue(other.session(session.put("provider", other.provider), "android:owner"));
            other.ready("thread", 3, false);
            assertFalse(other.takeCalendarRequest());
        }
    }
}
