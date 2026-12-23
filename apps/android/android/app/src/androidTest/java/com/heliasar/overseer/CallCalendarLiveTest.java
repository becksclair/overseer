package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

import android.os.Build;
import android.content.Context;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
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
        shell("content insert --uri " + CALENDARS + " --bind account_name:s:" + ACCOUNT
            + " --bind account_type:s:LOCAL --bind name:s:test --bind calendar_displayName:s:test"
            + " --bind calendar_access_level:i:700 --bind ownerAccount:s:" + ACCOUNT
            + " --bind visible:i:1 --bind sync_events:i:1 --bind calendar_timezone:s:UTC");
        calendar = id("calendars", "account_name='" + ACCOUNT + "'");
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

        watch = CallCalendar.watch(app, "thread", 7, (frame, shared) -> {
            try {
                return frames.add(new JSONObject(frame));
            } catch (org.json.JSONException invalid) {
                throw new AssertionError(invalid);
            }
        });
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
