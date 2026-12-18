package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.time.Instant;
import java.util.List;
import org.json.JSONObject;
import org.junit.Test;

public class CallMotionStateTest {
    private static final String[] ACTIVITIES = {"walking", "running", "cycling", "in_vehicle", "still"};
    private static final long NOW_WALL = Instant.parse("2026-12-18T07:50:00.250Z").toEpochMilli();
    private static final long NOW_ELAPSED_MS = 10L * 24 * 60 * 60_000L;
    private static final long NOW_ELAPSED_NANOS = NOW_ELAPSED_MS * 1_000_000L;
    private static final long MINUTE = 60_000L;
    private static final long HOUR = 60 * MINUTE;
    private static final int BOOT = 7;

    private static CallMotionState.Event enter(String activity, long elapsedNanos) {
        return new CallMotionState.Event(activity, true, elapsedNanos);
    }

    private static CallMotionState.Event exit(String activity, long elapsedNanos) {
        return new CallMotionState.Event(activity, false, elapsedNanos);
    }

    private static long agoNanos(long ageMs) {
        return (NOW_ELAPSED_MS - ageMs) * 1_000_000L;
    }

    @Test
    public void enterAndExitTransitionsCoverAllSupportedActivities() {
        for (String activity : ACTIVITIES) {
            assertTrue(CallMotionState.isValidActivity(activity));
            CallMotionState.Snapshot snapshot = CallMotionState.apply(
                null, List.of(enter(activity, NOW_ELAPSED_NANOS)), NOW_WALL, NOW_ELAPSED_NANOS, BOOT);
            assertNotNull(snapshot);
            assertEquals(activity, snapshot.activity());
            assertEquals(NOW_WALL, snapshot.sinceMs());
            assertEquals(NOW_ELAPSED_MS, snapshot.updatedElapsedMs());
            assertEquals(BOOT, snapshot.bootCount());

            assertNull(CallMotionState.apply(
                snapshot, List.of(exit(activity, NOW_ELAPSED_NANOS + 1_000_000L)),
                NOW_WALL + 1_000L, NOW_ELAPSED_NANOS + 1_000_000L, BOOT));
        }
        assertFalse(CallMotionState.isValidActivity(null));
        assertFalse(CallMotionState.isValidActivity(""));
        assertFalse(CallMotionState.isValidActivity("on_foot"));
        assertFalse(CallMotionState.isValidActivity("unknown"));
    }

    @Test
    public void repeatedEnterPreservesSinceAndAdvancesUpdate() {
        CallMotionState.Snapshot first = CallMotionState.apply(
            null, List.of(enter("walking", NOW_ELAPSED_NANOS)), NOW_WALL, NOW_ELAPSED_NANOS, BOOT);
        long laterWall = NOW_WALL + 2 * MINUTE;
        long laterElapsedMs = NOW_ELAPSED_MS + 2 * MINUTE;
        long laterElapsedNanos = laterElapsedMs * 1_000_000L;

        CallMotionState.Snapshot repeated = CallMotionState.apply(
            first, List.of(enter("walking", laterElapsedNanos)), laterWall, laterElapsedNanos, BOOT);
        assertNotNull(repeated);
        assertEquals("walking", repeated.activity());
        assertEquals(first.sinceMs(), repeated.sinceMs());
        assertEquals(laterElapsedMs, repeated.updatedElapsedMs());

        // A delayed duplicate enter must not move updatedElapsedMs backwards.
        CallMotionState.Snapshot duplicate = CallMotionState.apply(
            repeated, List.of(enter("walking", agoNanos(10 * MINUTE))),
            laterWall + MINUTE, laterElapsedNanos + MINUTE * 1_000_000L, BOOT);
        assertNotNull(duplicate);
        assertEquals(first.sinceMs(), duplicate.sinceMs());
        assertEquals(laterElapsedMs, duplicate.updatedElapsedMs());
    }

    @Test
    public void exitClearsOnlyMatchingActivityAndNewEnterReplacesPrevious() {
        CallMotionState.Snapshot walking = CallMotionState.apply(
            null, List.of(enter("walking", NOW_ELAPSED_NANOS)), NOW_WALL, NOW_ELAPSED_NANOS, BOOT);

        CallMotionState.Snapshot unchanged = CallMotionState.apply(
            walking, List.of(exit("running", NOW_ELAPSED_NANOS + 1_000_000L)),
            NOW_WALL + 1_000L, NOW_ELAPSED_NANOS + 1_000_000L, BOOT);
        assertEquals(walking, unchanged);

        CallMotionState.Snapshot switchedAtSameTick = CallMotionState.apply(
            walking,
            List.of(enter("still", NOW_ELAPSED_NANOS + 2_000_000L), exit("walking", NOW_ELAPSED_NANOS + 2_000_000L)),
            NOW_WALL + 2_000L, NOW_ELAPSED_NANOS + 2_000_000L, BOOT);
        assertNotNull(switchedAtSameTick);
        assertEquals("still", switchedAtSameTick.activity());

        assertNull(CallMotionState.apply(
            walking, List.of(exit("walking", NOW_ELAPSED_NANOS + 2_000_000L)),
            NOW_WALL + 2_000L, NOW_ELAPSED_NANOS + 2_000_000L, BOOT));

        long laterWall = NOW_WALL + 5 * MINUTE;
        long laterElapsedNanos = (NOW_ELAPSED_MS + 5 * MINUTE) * 1_000_000L;
        CallMotionState.Snapshot running = CallMotionState.apply(
            walking, List.of(enter("running", laterElapsedNanos)), laterWall, laterElapsedNanos, BOOT);
        assertNotNull(running);
        assertEquals("running", running.activity());
        assertEquals(laterWall, running.sinceMs());
        assertEquals(NOW_ELAPSED_MS + 5 * MINUTE, running.updatedElapsedMs());
    }

    @Test
    public void eventsAreProcessedChronologicallyAndInvalidActivitiesIgnored() {
        long t1 = (NOW_ELAPSED_MS - 10 * MINUTE) * 1_000_000L;
        long t2 = (NOW_ELAPSED_MS - 5 * MINUTE) * 1_000_000L;
        CallMotionState.Snapshot snapshot = CallMotionState.apply(
            null,
            List.of(
                enter("teleport", NOW_ELAPSED_NANOS),
                enter("running", t2),
                exit("walking", t1),
                enter("walking", t1)),
            NOW_WALL, NOW_ELAPSED_NANOS, BOOT);
        assertNotNull(snapshot);
        assertEquals("running", snapshot.activity());
        assertEquals(NOW_WALL - 5 * MINUTE, snapshot.sinceMs());
        assertEquals(NOW_ELAPSED_MS - 5 * MINUTE, snapshot.updatedElapsedMs());

        CallMotionState.Snapshot onlyInvalid = CallMotionState.apply(
            snapshot, List.of(enter("teleport", NOW_ELAPSED_NANOS), exit("teleport", NOW_ELAPSED_NANOS)),
            NOW_WALL, NOW_ELAPSED_NANOS, BOOT);
        assertEquals(snapshot, onlyInvalid);
    }

    @Test
    public void rebootInvalidatesStateOnBootCountMismatchOrElapsedRegression() {
        CallMotionState.Snapshot snapshot = new CallMotionState.Snapshot(
            "walking", NOW_WALL - MINUTE, NOW_ELAPSED_MS, BOOT);

        assertNull(CallMotionState.apply(snapshot, List.of(), NOW_WALL, NOW_ELAPSED_NANOS, BOOT + 1));
        assertNull(CallMotionState.apply(snapshot, null, NOW_WALL, NOW_ELAPSED_NANOS, BOOT + 1));
        assertNull(CallMotionState.apply(
            snapshot, List.of(), NOW_WALL, (NOW_ELAPSED_MS - 1) * 1_000_000L, BOOT));
        assertEquals(snapshot, CallMotionState.apply(snapshot, List.of(), NOW_WALL, NOW_ELAPSED_NANOS, BOOT));

        assertNull(CallMotionState.toWireJson(snapshot, NOW_WALL, NOW_ELAPSED_MS, BOOT + 1));
        assertNull(CallMotionState.toWireJson(snapshot, NOW_WALL, NOW_ELAPSED_MS - 1, BOOT));
        assertNotNull(CallMotionState.toWireJson(snapshot, NOW_WALL, NOW_ELAPSED_MS, BOOT));
        // An unknown boot count cannot prove a reboot.
        assertNotNull(CallMotionState.toWireJson(snapshot, NOW_WALL, NOW_ELAPSED_MS, -1));

        // After a reboot, a fresh transition starts a new snapshot under the new boot count.
        CallMotionState.Snapshot restarted = CallMotionState.apply(
            snapshot, List.of(enter("walking", NOW_ELAPSED_NANOS)), NOW_WALL, NOW_ELAPSED_NANOS, BOOT + 1);
        assertNotNull(restarted);
        assertEquals(BOOT + 1, restarted.bootCount());
        assertEquals(NOW_WALL, restarted.sinceMs());
    }

    @Test
    public void maxTtlEnforcesMovingAndStillLimits() throws Exception {
        CallMotionState.Snapshot recentWalking = CallMotionState.apply(
            null, List.of(enter("walking", agoNanos(20 * MINUTE))),
            NOW_WALL, NOW_ELAPSED_NANOS, BOOT);
        JSONObject wire = CallMotionState.toWireJson(recentWalking, NOW_WALL, NOW_ELAPSED_MS, BOOT);
        assertNotNull(wire);
        assertEquals("walking", wire.getString("activity"));
        assertEquals("2026-12-18T07:30:00.250Z", wire.getString("since"));
        assertEquals("2026-12-18T07:50:00.250Z", wire.getString("observedAt"));
        assertEquals(NOW_WALL - 20 * MINUTE, Instant.parse(wire.getString("since")).toEpochMilli());
        assertEquals(NOW_WALL, Instant.parse(wire.getString("observedAt")).toEpochMilli());

        CallMotionState.Snapshot staleMoving = new CallMotionState.Snapshot(
            "walking", NOW_WALL - 6 * HOUR - MINUTE, NOW_ELAPSED_MS - 6 * HOUR - MINUTE, BOOT);
        assertNull(CallMotionState.toWireJson(staleMoving, NOW_WALL, NOW_ELAPSED_MS, BOOT));

        CallMotionState.Snapshot boundaryMoving = new CallMotionState.Snapshot(
            "cycling", NOW_WALL - 6 * HOUR, NOW_ELAPSED_MS - 6 * HOUR, BOOT);
        assertNotNull(CallMotionState.toWireJson(boundaryMoving, NOW_WALL, NOW_ELAPSED_MS, BOOT));

        CallMotionState.Snapshot staleStill = new CallMotionState.Snapshot(
            "still", NOW_WALL - 24 * HOUR - MINUTE, NOW_ELAPSED_MS - 24 * HOUR - MINUTE, BOOT);
        assertNull(CallMotionState.toWireJson(staleStill, NOW_WALL, NOW_ELAPSED_MS, BOOT));

        CallMotionState.Snapshot oldStill = new CallMotionState.Snapshot(
            "still", NOW_WALL - 23 * HOUR, NOW_ELAPSED_MS - 23 * HOUR, BOOT);
        assertNotNull(CallMotionState.toWireJson(oldStill, NOW_WALL, NOW_ELAPSED_MS, BOOT));

        CallMotionState.Snapshot future = new CallMotionState.Snapshot(
            "running", NOW_WALL + 2 * MINUTE, NOW_ELAPSED_MS, BOOT);
        assertNull(CallMotionState.toWireJson(future, NOW_WALL, NOW_ELAPSED_MS, BOOT));

        CallMotionState.Snapshot slightlyFuture = new CallMotionState.Snapshot(
            "running", NOW_WALL + 30_000L, NOW_ELAPSED_MS, BOOT);
        JSONObject clamped = CallMotionState.toWireJson(slightlyFuture, NOW_WALL, NOW_ELAPSED_MS, BOOT);
        assertNotNull(clamped);
        assertEquals(clamped.getString("since"), clamped.getString("observedAt"));
    }

    @Test
    public void freshEnterReplacesExpiredPriorSnapshotOfSameActivity() {
        CallMotionState.Snapshot expiredStill = new CallMotionState.Snapshot(
            "still", NOW_WALL - 25 * HOUR, NOW_ELAPSED_MS - 25 * HOUR, BOOT);
        CallMotionState.Snapshot refreshedStill = CallMotionState.apply(
            expiredStill, List.of(enter("still", NOW_ELAPSED_NANOS)), NOW_WALL, NOW_ELAPSED_NANOS, BOOT);
        assertNotNull(refreshedStill);
        assertEquals(NOW_WALL, refreshedStill.sinceMs());
        assertNotNull(CallMotionState.toWireJson(refreshedStill, NOW_WALL, NOW_ELAPSED_MS, BOOT));

        CallMotionState.Snapshot expiredWalk = new CallMotionState.Snapshot(
            "walking", NOW_WALL - 7 * HOUR, NOW_ELAPSED_MS - 7 * HOUR, BOOT);
        CallMotionState.Snapshot refreshedWalk = CallMotionState.apply(
            expiredWalk, List.of(enter("walking", NOW_ELAPSED_NANOS)), NOW_WALL, NOW_ELAPSED_NANOS, BOOT);
        assertNotNull(refreshedWalk);
        assertEquals(NOW_WALL, refreshedWalk.sinceMs());
        assertNotNull(CallMotionState.toWireJson(refreshedWalk, NOW_WALL, NOW_ELAPSED_MS, BOOT));

        CallMotionState.Snapshot futureWalk = new CallMotionState.Snapshot(
            "walking", NOW_WALL + 2 * MINUTE, NOW_ELAPSED_MS - MINUTE, BOOT);
        CallMotionState.Snapshot refreshedFuture = CallMotionState.apply(
            futureWalk, List.of(enter("walking", NOW_ELAPSED_NANOS)), NOW_WALL, NOW_ELAPSED_NANOS, BOOT);
        assertNotNull(refreshedFuture);
        assertEquals(NOW_WALL, refreshedFuture.sinceMs());
        assertNotNull(CallMotionState.toWireJson(refreshedFuture, NOW_WALL, NOW_ELAPSED_MS, BOOT));
    }

    @Test
    public void ancientEventClockAnomalyClampsDeltaToNow() {
        CallMotionState.Snapshot snapshot = CallMotionState.apply(
            null, List.of(enter("walking", agoNanos(25 * HOUR))), NOW_WALL, NOW_ELAPSED_NANOS, BOOT);
        assertNotNull(snapshot);
        assertEquals(NOW_WALL, snapshot.sinceMs());
        assertEquals(NOW_ELAPSED_MS - 25 * HOUR, snapshot.updatedElapsedMs());
    }

    @Test
    public void encodeDecodeRoundTripAndMalformedInputHandling() {
        CallMotionState.Snapshot snapshot = new CallMotionState.Snapshot(
            "in_vehicle", NOW_WALL - 123, NOW_ELAPSED_MS - 123, BOOT);
        String encoded = CallMotionState.encode(snapshot);
        assertNotNull(encoded);
        assertEquals(snapshot, CallMotionState.decode(encoded));

        CallMotionState.Snapshot unknownBoot = new CallMotionState.Snapshot("still", 0L, 0L, -1);
        assertEquals(unknownBoot, CallMotionState.decode(CallMotionState.encode(unknownBoot)));

        assertNull(CallMotionState.encode(null));
        assertNull(CallMotionState.decode(null));
        assertNull(CallMotionState.decode(""));
        assertNull(CallMotionState.decode("not json"));
        assertNull(CallMotionState.decode("{}"));
        assertNull(CallMotionState.decode("{\"activity\":\"teleport\",\"sinceMs\":1,\"updatedElapsedMs\":1,\"bootCount\":1}"));
        assertNull(CallMotionState.decode("{\"activity\":\"walking\",\"sinceMs\":1,\"updatedElapsedMs\":1}"));
        assertNull(CallMotionState.decode("{\"activity\":\"walking\",\"since\":1,\"updatedElapsedMs\":1,\"bootCount\":1}"));
        assertNull(CallMotionState.decode("{\"activity\":\"walking\",\"sinceMs\":\"1\",\"updatedElapsedMs\":1,\"bootCount\":1}"));
        assertNull(CallMotionState.decode("{\"activity\":\"walking\",\"sinceMs\":-1,\"updatedElapsedMs\":1,\"bootCount\":1}"));
        assertNull(CallMotionState.decode("[]"));
    }
}
