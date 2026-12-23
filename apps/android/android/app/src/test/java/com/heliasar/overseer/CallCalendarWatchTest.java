package com.heliasar.overseer;

import static org.junit.Assert.*;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;

public class CallCalendarWatchTest {
    /** Runs scheduled tasks on a virtual clock. */
    private static final class FakeDevice implements CallCalendarWatch.Device {
        final Map<Runnable, Long> tasks = new LinkedHashMap<>();
        final List<String> plans = new ArrayList<>(List.of("Lunch"));
        long now;
        long midnight = 36_000_000;
        String zone = "Europe/Madrid";
        String scope = "both";
        boolean sharing = true;
        boolean permitted = true;
        boolean sending = true;
        boolean closed;
        int reads;
        int registrations;
        Runnable observer;
        Runnable duringRead;

        @Override public void schedule(Runnable task, long delayMillis) { tasks.put(task, now + delayMillis); }
        @Override public void cancel(Runnable task) { tasks.remove(task); }
        @Override public long elapsedMillis() { return now; }
        @Override public long millisToMidnight() { return midnight - now; }
        @Override public boolean sharing() { return sharing; }
        @Override public void observe(Runnable changed) {
            if (!permitted) throw new SecurityException();
            assertNull("one observer at a time", observer);
            observer = changed;
            registrations++;
        }
        @Override public void ignore() { observer = null; }
        @Override public JSONObject read() {
            reads++;
            if (!permitted) return null;
            try {
                JSONArray events = new JSONArray();
                for (String plan : plans) events.put(new JSONObject().put("title", plan));
                JSONObject calendar = CallCalendar.calendar(scope, ZoneId.of(zone), events);
                if (duringRead != null) duringRead.run();
                return calendar;
            } catch (JSONException impossible) {
                throw new AssertionError(impossible);
            }
        }
        @Override public void close() { closed = true; }

        void advance(long millis) {
            long end = now + millis;
            while (true) {
                var next = tasks.entrySet().stream().filter(task -> task.getValue() <= end)
                    .min(Map.Entry.comparingByValue()).orElse(null);
                if (next == null) break;
                now = Math.max(now, next.getValue());
                tasks.remove(next.getKey());
                next.getKey().run();
            }
            now = end;
        }
    }

    private final FakeDevice device = new FakeDevice();
    private final List<JSONObject> sent = new ArrayList<>();
    private final CallCalendarWatch watch = watch(1);

    private CallCalendarWatch watch(int epoch) {
        return new CallCalendarWatch(device, "thread", epoch, (frame, shared) -> {
            if (!device.sending) return false;
            JSONObject value = parse(frame);
            assertEquals("call.calendar", value.optString("type"));
            assertEquals("thread", value.optString("sessionId"));
            assertEquals(shared, value.optBoolean("shared", true));
            sent.add(value);
            return true;
        });
    }

    private static JSONObject parse(String frame) {
        try {
            return new JSONObject(frame);
        } catch (JSONException invalid) {
            throw new AssertionError(invalid);
        }
    }

    private void start() {
        watch.update();
        device.advance(0);
        assertEquals(1, sent.size());
    }

    private String titles() {
        JSONArray events = sent.get(sent.size() - 1).optJSONArray("events");
        List<String> titles = new ArrayList<>();
        for (int i = 0; i < events.length(); i++) titles.add(events.optJSONObject(i).optString("title"));
        return String.join(",", titles);
    }

    @Test public void aBurstReadsAndSendsOnlyTheFinalState() {
        start();
        for (int i = 0; i < 40; i++) {
            device.plans.set(0, "Lunch " + i);
            device.observer.run();
            device.advance(20);
        }
        assertEquals(1, device.reads);
        device.advance(CallCalendarWatch.SETTLE_MS);
        assertEquals(2, device.reads);
        assertEquals(2, sent.size());
        assertEquals("Lunch 39", titles());
    }

    @Test public void changesThatNeverSettleStillArriveWithinTheLimit() {
        start();
        for (int i = 0; i < 100; i++) {
            device.plans.set(0, "Lunch " + i);
            device.observer.run();
            device.advance(100);
        }
        device.advance(CallCalendarWatch.SETTLE_MS);
        assertEquals(6, sent.size());
        assertEquals("Lunch 99", titles());
    }

    @Test public void anUnchangedCalendarIsNotSentAgain() {
        start();
        device.observer.run();
        device.advance(5_000);
        assertEquals(2, device.reads);
        assertEquals(1, sent.size());
    }

    @Test public void deletingTheLastEventIsAnEmptySharedCalendar() {
        start();
        device.plans.clear();
        device.observer.run();
        device.advance(CallCalendarWatch.SETTLE_MS);
        assertEquals("", titles());
        assertFalse(sent.get(1).has("shared"));
    }

    @Test public void hidingACalendarIsNotTheSameAsCancellingItsEvents() {
        device.plans.add("Review");
        start();
        device.plans.remove("Review");
        device.observer.run();
        device.advance(CallCalendarWatch.SETTLE_MS);
        assertEquals("Lunch", titles());
        assertEquals("both", sent.get(1).optString("scope"));

        device.scope = "home"; // The other calendar is empty by now, so only the scope changes.
        device.observer.run();
        device.advance(CallCalendarWatch.SETTLE_MS);
        assertEquals(3, sent.size());
        assertEquals("Lunch", titles());
        assertEquals("home", sent.get(2).optString("scope"));

        device.sharing = false;
        watch.update();
        device.advance(0);
        assertFalse(sent.get(3).has("scope"));
    }

    @Test public void aChangeDuringTheReadIsReadAgain() {
        device.duringRead = () -> {
            device.duringRead = null;
            device.plans.set(0, "Dinner");
            device.observer.run();
        };
        start();
        assertEquals("Lunch", titles());
        device.advance(CallCalendarWatch.SETTLE_MS);
        assertEquals("Dinner", titles());
    }

    @Test public void optOutWithdrawsAtOnceAndStopsObserving() {
        start();
        device.sharing = false;
        watch.update();
        device.advance(0);
        assertEquals(2, sent.size());
        assertFalse(sent.get(1).optBoolean("shared", true));
        assertEquals("", titles());
        assertNull(device.observer);
        assertTrue(device.tasks.isEmpty());
        device.advance(100_000_000);
        assertEquals(1, device.reads);

        device.sharing = true;
        watch.update();
        device.advance(0);
        assertEquals("Lunch", titles());
        assertNotNull(device.observer);
    }

    @Test public void optOutDuringTheReadSendsOnlyTheWithdrawal() {
        device.duringRead = () -> device.sharing = false;
        start();
        assertFalse(sent.get(0).optBoolean("shared", true));
    }

    @Test public void aCallWithoutSharingNeverReadsOrObserves() {
        device.sharing = false;
        start();
        device.advance(100_000_000);
        assertFalse(sent.get(0).optBoolean("shared", true));
        assertEquals(1, sent.size());
        assertEquals(0, device.reads + device.registrations);
    }

    @Test public void lostPermissionWithdrawsWhetherItFailsTheReadOrTheObserver() {
        start();
        device.permitted = false;
        device.observer.run();
        device.advance(CallCalendarWatch.SETTLE_MS);
        assertFalse(sent.get(1).optBoolean("shared", true));

        watch.stop();
        device.advance(0);
        sent.clear();
        watch(2).update();
        device.advance(0);
        assertEquals(1, sent.size());
        assertFalse(sent.get(0).optBoolean("shared", true));
        assertNull(device.observer);
    }

    @Test public void midnightRefreshesOnceAndSchedulesTheNextOne() {
        start();
        device.plans.set(0, "New day");
        device.advance(device.midnight - device.now - 1);
        assertEquals(1, device.reads);
        device.advance(0);
        long first = device.midnight;
        device.advance(1);
        device.midnight = first + 86_400_000;
        device.advance(CallCalendarWatch.SETTLE_MS);
        assertEquals("New day", titles());
        assertEquals(2, device.reads);
        assertEquals(List.of(first + 86_400_000), List.copyOf(device.tasks.values()));
    }

    @Test public void aNewTimeZoneIsAChange() {
        start();
        device.zone = "America/New_York";
        device.observer.run();
        device.advance(CallCalendarWatch.SETTLE_MS);
        assertEquals(2, sent.size());
        assertEquals("America/New_York", sent.get(1).optString("timeZone"));
    }

    @Test public void aFrameThatCouldNotBeSentIsNotRememberedAsSent() {
        start();
        device.sending = false;
        device.plans.set(0, "Dinner");
        device.observer.run();
        device.advance(CallCalendarWatch.SETTLE_MS);
        assertEquals(1, sent.size());
        device.sending = true;
        device.observer.run();
        device.advance(CallCalendarWatch.SETTLE_MS);
        assertEquals("Dinner", titles());
    }

    @Test public void stoppingLeavesNothingBehindAndAReconnectSendsOnce() {
        start();
        Runnable stale = device.observer;
        stale.run();
        watch.stop();
        device.advance(100_000_000);
        assertNull(device.observer);
        assertTrue(device.closed);
        assertTrue(device.tasks.isEmpty());
        assertEquals(1, device.reads);
        stale.run();
        watch.update();
        assertTrue(device.tasks.isEmpty());

        watch(2).update();
        device.advance(5_000);
        assertEquals(2, sent.size());
        assertEquals(2, sent.get(1).optInt("connectionEpoch"));
        assertEquals("Lunch", titles());
    }
}
