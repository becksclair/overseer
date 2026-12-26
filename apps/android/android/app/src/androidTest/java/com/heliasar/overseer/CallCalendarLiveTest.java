package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

import android.os.Build;
import android.content.Context;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.provider.CalendarContract.Attendees;
import androidx.test.platform.app.InstrumentationRegistry;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

/** Changes a synthetic calendar from another process and checks what a live watch sends. Emulator only. */
public class CallCalendarLiveTest {
    private static final String ACCOUNT = "overseer-calendar-test";
    private static final String CALENDARS = "content://com.android.calendar/calendars?caller_is_syncadapter=true"
        + "\\&account_name=" + ACCOUNT + "\\&account_type=LOCAL";

    private final Context app = InstrumentationRegistry.getInstrumentation().getTargetContext().getApplicationContext();
    private final LinkedBlockingQueue<JSONObject> frames = new LinkedBlockingQueue<>();
    private final long now = System.currentTimeMillis();
    private boolean emulator;
    private CallCalendarWatch watch;
    private String calendar;

    @Before public void createCalendar() throws Exception {
        emulator = Build.HARDWARE.equals("ranchu") || Build.HARDWARE.equals("goldfish");
        assumeTrue("Synthetic calendars belong on an emulator", emulator);
        shell("pm grant " + app.getPackageName() + " android.permission.READ_CALENDAR");
        deleteCalendar();
        calendar = createCalendar("home");
        insert("Synthetic lunch");
        CallCalendar.enable(app, true);
    }

    @After public void removeCalendar() throws Exception {
        if (!emulator) return;
        if (watch != null) watch.stop();
        CallCalendar.enable(app, false);
        deleteCalendar();
    }

    @Test public void sendsProviderChangesOnlyWhileTheCallIsLiveAndShared() throws Exception {
        change("title:s:Synthetic\\ breakfast");
        assertIdle();

        startWatch();
        String before = next().toString();
        assertTrue(before.contains("Synthetic breakfast"));
        assertTrue(observed());

        change("dtstart:l:" + (now + 7_200_000) + " --bind dtend:l:" + (now + 10_800_000));
        String moved = next().toString();
        assertTrue(moved.contains("Synthetic breakfast"));
        assertFalse(before.equals(moved));

        for (int i = 0; i < 5; i++) change("title:s:Synthetic\\ " + i);
        JSONObject settled = next();
        while (!settled.toString().contains("Synthetic 4")) settled = next();
        assertNothingSent();

        delete();
        JSONObject empty = next();
        assertEquals(0, empty.getJSONArray("events").length());
        assertFalse(empty.has("shared"));

        insert("Synthetic dinner");
        assertTrue(next().toString().contains("Synthetic dinner"));
        CallCalendar.enable(app, false);
        assertFalse(next().getBoolean("shared"));
        assertFalse(observed());
        change("title:s:Synthetic\\ secret");
        assertNothingSent();

        CallCalendar.enable(app, true);
        assertTrue(next().toString().contains("Synthetic secret"));
        watch.stop();
        change("title:s:Synthetic\\ late");
        assertNothingSent();
        assertIdle();
    }

    @Test public void hidingACalendarChangesTheScopeAndCancellingAnEventDoesNot() throws Exception {
        String home = calendar;
        String work = calendar = createCalendar("work");
        insert("Synthetic review");
        insert("Synthetic standup");
        startWatch();
        JSONObject both = next();
        assertEquals(3, both.getJSONArray("events").length());

        delete();
        JSONObject cancelled = next();
        assertEquals(2, cancelled.getJSONArray("events").length());
        assertEquals(both.getString("scope"), cancelled.getString("scope"));

        show(work, false);
        JSONObject hidden = next();
        assertEquals(1, hidden.getJSONArray("events").length());
        assertTrue(hidden.toString().contains("Synthetic lunch"));
        assertNotEquals(both.getString("scope"), hidden.getString("scope"));

        calendar = home;
        delete();
        assertEquals(hidden.getString("scope"), next().getString("scope"));
        show(work, true);
        assertEquals(both.getString("scope"), next().getString("scope"));
        calendar = work;
        delete();
        JSONObject empty = next();
        show(work, false); // Nothing is planned in either calendar, so only the scope differs.
        JSONObject scopeOnly = next();
        assertEquals(0, empty.getJSONArray("events").length() + scopeOnly.getJSONArray("events").length());
        assertEquals(hidden.getString("scope"), scopeOnly.getString("scope"));
    }

    @Test public void anAnswerAndAFreeEventAreSentOnlyToAServerThatReadsThem() throws Exception {
        change("availability:i:1");
        startWatch();
        JSONObject free = next().getJSONArray("events").getJSONObject(0);
        assertEquals("free", free.getString("availability"));
        assertFalse(free.has("responseStatus"));

        answer(ACCOUNT, Attendees.ATTENDEE_STATUS_DECLINED);
        JSONObject declined = next().getJSONArray("events").getJSONObject(0);
        assertEquals("Synthetic lunch", declined.getString("title"));
        assertEquals("declined", declined.getString("responseStatus"));
        watch.stop();

        startWatch(false);
        assertEquals(0, next().getJSONArray("events").length());
    }

    @Test public void anAnswerInACalendarThatSomebodySharesIsNotSent() throws Exception {
        String partner = "partner@example.invalid";
        calendar = createCalendar("shared", partner);
        insert("Synthetic dinner");
        answer(partner, Attendees.ATTENDEE_STATUS_ACCEPTED);
        startWatch();
        String both = next().getJSONArray("events").toString();
        assertTrue(both, both.contains("Synthetic lunch") && both.contains("Synthetic dinner"));
        assertFalse(both, both.contains("responseStatus"));

        shell("content update --uri content://com.android.calendar/attendees --bind attendeeStatus:i:"
            + Attendees.ATTENDEE_STATUS_DECLINED + " --where \"event_id=" + event() + "\"");
        String own = next().getJSONArray("events").toString();
        assertTrue(own, own.contains("Synthetic lunch"));
        assertFalse(own, own.contains("Synthetic dinner"));
    }

    private void answer(String attendee, int status) throws Exception {
        shell("content insert --uri content://com.android.calendar/attendees --bind event_id:i:" + event()
            + " --bind attendeeEmail:s:" + attendee + " --bind attendeeStatus:i:" + status
            + " --bind attendeeRelationship:i:1 --bind attendeeType:i:1");
    }

    private void startWatch() { startWatch(true); }

    private void startWatch(boolean answers) {
        watch = CallCalendar.watch(app, "thread", 7, answers, (frame, shared) -> {
            try {
                return frames.add(new JSONObject(frame));
            } catch (org.json.JSONException invalid) {
                throw new AssertionError(invalid);
            }
        });
    }

    private String createCalendar(String name) throws Exception { return createCalendar(name, ACCOUNT); }

    private String createCalendar(String name, String owner) throws Exception {
        shell("content insert --uri " + CALENDARS + " --bind account_name:s:" + ACCOUNT
            + " --bind account_type:s:LOCAL --bind name:s:" + name + " --bind calendar_displayName:s:" + name
            + " --bind calendar_access_level:i:700 --bind ownerAccount:s:" + owner
            + " --bind visible:i:1 --bind sync_events:i:1 --bind calendar_timezone:s:UTC");
        return id("calendars", "account_name='" + ACCOUNT + "' AND name='" + name + "'");
    }

    private void show(String calendar, boolean visible) throws Exception {
        shell("content update --uri content://com.android.calendar/calendars/" + calendar
            + " --bind visible:i:" + (visible ? 1 : 0));
    }

    private JSONObject next() throws Exception {
        JSONObject frame = frames.poll(6, TimeUnit.SECONDS);
        assertTrue("a calendar frame arrives", frame != null);
        return frame;
    }

    private void assertNothingSent() throws Exception {
        assertEquals(null, frames.poll(3, TimeUnit.SECONDS));
    }

    private void assertIdle() throws Exception {
        assertFalse(observed());
        assertFalse(Thread.getAllStackTraces().keySet().stream().anyMatch(thread -> thread.getName().equals("call-calendar")));
    }

    private boolean observed() throws Exception {
        SystemClock.sleep(200);
        String pid = "pid=" + android.os.Process.myPid() + " ";
        return shell("dumpsys content").lines()
            .anyMatch(line -> line.contains("com.android.calendar") && line.contains(pid));
    }

    private void insert(String title) throws Exception {
        shell("content insert --uri content://com.android.calendar/events --bind calendar_id:i:" + calendar
            + " --bind title:s:" + title.replace(" ", "\\ ") + " --bind dtstart:l:" + (now + 3_600_000)
            + " --bind dtend:l:" + (now + 7_200_000) + " --bind eventTimezone:s:UTC");
    }

    private void change(String values) throws Exception {
        shell("content update --uri content://com.android.calendar/events/" + event() + " --bind " + values);
    }

    private void delete() throws Exception {
        shell("content delete --uri content://com.android.calendar/events/" + event());
    }

    private String event() throws Exception { return id("events", "calendar_id=" + calendar + " AND deleted=0"); }

    private void deleteCalendar() throws Exception {
        shell("content delete --uri " + CALENDARS + " --where \"account_name='" + ACCOUNT + "'\"");
    }

    private static String id(String table, String where) throws Exception {
        String rows = shell("content query --uri content://com.android.calendar/" + table
            + " --projection _id --where \"" + where + "\"");
        var match = java.util.regex.Pattern.compile("_id=(\\d+)").matcher(rows);
        assertTrue(rows, match.find());
        return match.group(1);
    }

    private static String shell(String command) throws Exception {
        // executeShellCommand does not parse quotes, so hand the command to a shell on stdin.
        var pipes = InstrumentationRegistry.getInstrumentation().getUiAutomation().executeShellCommandRw("sh");
        try (var input = new ParcelFileDescriptor.AutoCloseOutputStream(pipes[1])) {
            input.write((command + " 2>&1\n").getBytes(StandardCharsets.UTF_8));
        }
        try (var output = new ParcelFileDescriptor.AutoCloseInputStream(pipes[0])) {
            return new String(output.readAllBytes(), StandardCharsets.UTF_8);
        }
    }
}
