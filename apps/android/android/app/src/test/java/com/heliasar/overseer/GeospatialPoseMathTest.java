package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class GeospatialPoseMathTest {
    private static final double EPS = 1e-3;

    /** Quaternion rotating around unit axis (ax, ay, az) by angleDeg (right-hand rule). */
    private static float[] axisAngle(double ax, double ay, double az, double angleDeg) {
        double half = Math.toRadians(angleDeg) / 2.0;
        double s = Math.sin(half);
        double c = Math.cos(half);
        return new float[] {(float) (ax * s), (float) (ay * s), (float) (az * s), (float) c};
    }

    @Test
    public void eusQuaternionCardinalHeadings() {
        CameraPoseMath.Orientation north =
                GeospatialPoseMath.fromEastUpSouthQuaternion(new float[] {0f, 0f, 0f, 1f});
        assertEquals(0.0, north.headingDeg(), EPS);
        assertEquals(0.0, north.pitchDeg(), EPS);
        assertEquals(0.0, north.rollDeg(), EPS);

        CameraPoseMath.Orientation east =
                GeospatialPoseMath.fromEastUpSouthQuaternion(axisAngle(0, 1, 0, -90.0));
        assertEquals(90.0, east.headingDeg(), EPS);
        assertEquals(0.0, east.pitchDeg(), EPS);
        assertEquals(0.0, east.rollDeg(), EPS);

        CameraPoseMath.Orientation south =
                GeospatialPoseMath.fromEastUpSouthQuaternion(axisAngle(0, 1, 0, 180.0));
        assertEquals(180.0, south.headingDeg(), EPS);

        CameraPoseMath.Orientation west =
                GeospatialPoseMath.fromEastUpSouthQuaternion(axisAngle(0, 1, 0, 90.0));
        assertEquals(270.0, west.headingDeg(), EPS);
    }

    @Test
    public void eusQuaternionPitchRollAndNearVerticalFallback() {
        // Pitch up +30 deg around +X (East): -Z (North) tilts upward toward +Y (Up).
        CameraPoseMath.Orientation pitchedUp =
                GeospatialPoseMath.fromEastUpSouthQuaternion(axisAngle(1, 0, 0, 30.0));
        assertEquals(0.0, pitchedUp.headingDeg(), EPS);
        assertEquals(30.0, pitchedUp.pitchDeg(), EPS);
        assertEquals(0.0, pitchedUp.rollDeg(), EPS);

        // Clockwise camera roll (+20 deg around forward -Z = -20 deg around +Z).
        CameraPoseMath.Orientation rolledCw =
                GeospatialPoseMath.fromEastUpSouthQuaternion(axisAngle(0, 0, 1, -20.0));
        assertEquals(0.0, rolledCw.headingDeg(), EPS);
        assertEquals(0.0, rolledCw.pitchDeg(), EPS);
        assertEquals(20.0, rolledCw.rollDeg(), EPS);

        // Near-vertical straight down (-90 deg pitch): +Y_cam points North (0 deg).
        CameraPoseMath.Orientation straightDown =
                GeospatialPoseMath.fromEastUpSouthQuaternion(axisAngle(1, 0, 0, -90.0));
        assertEquals(0.0, straightDown.headingDeg(), EPS);
        assertEquals(-90.0, straightDown.pitchDeg(), EPS);
        assertEquals(0.0, straightDown.rollDeg(), EPS);

        // Near-vertical straight up (+90 deg pitch): +Y_cam points South (180 deg).
        CameraPoseMath.Orientation straightUp =
                GeospatialPoseMath.fromEastUpSouthQuaternion(axisAngle(1, 0, 0, 90.0));
        assertEquals(180.0, straightUp.headingDeg(), EPS);
        assertEquals(90.0, straightUp.pitchDeg(), EPS);
        assertEquals(0.0, straightUp.rollDeg(), EPS);
    }

    @Test
    public void rejectsMalformedOrZeroQuaternion() {
        assertThrows(IllegalArgumentException.class,
                () -> GeospatialPoseMath.fromEastUpSouthQuaternion(null));
        assertThrows(IllegalArgumentException.class,
                () -> GeospatialPoseMath.fromEastUpSouthQuaternion(new float[] {0f, 0f, 0f}));
        assertThrows(IllegalArgumentException.class,
                () -> GeospatialPoseMath.fromEastUpSouthQuaternion(new float[] {0f, 0f, 0f, 0f}));
        assertThrows(IllegalArgumentException.class,
                () -> GeospatialPoseMath.fromEastUpSouthQuaternion(new float[] {Float.NaN, 0f, 0f, 1f}));
    }

    @Test
    public void vpsLockAcceptanceThresholds() {
        assertTrue(GeospatialPoseMath.isLockAcceptable(1.2, 4.5));
        assertTrue(GeospatialPoseMath.isLockAcceptable(5.0, 15.0));
        assertFalse(GeospatialPoseMath.isLockAcceptable(5.1, 4.5));
        assertFalse(GeospatialPoseMath.isLockAcceptable(1.2, 15.1));
        assertFalse(GeospatialPoseMath.isLockAcceptable(-1.0, 4.0));
        assertFalse(GeospatialPoseMath.isLockAcceptable(Double.NaN, 4.0));
    }

    @Test
    public void vpsImuFusionUsesGpsBaselineForUrbanCanyonMultipathAndExpiresOnAgeOrDrift() {
        // Urban canyon: true VPS position is 41.3870, while raw GPS sits ~45m north at 41.3874.
        GeospatialPoseMath.VpsLock lock = new GeospatialPoseMath.VpsLock(
                41.3870, 2.1700, 18.5, 1.1, 10.0, 3.5, 355.0, 41.3874, 2.1700, 10_000L);

        // User turns right 30 deg on IMU (355 -> 25) while GPS stays near multipath baseline (41.38745):
        // VPS lock must stay valid and report true VPS coordinates with calibrated heading 40 deg.
        GeospatialPoseMath.FusedPose fused =
                GeospatialPoseMath.fuseWithImu(lock, 25.0, 41.38745, 2.17005, 25_000L);
        assertNotNull(fused);
        assertEquals(40.0, fused.headingDeg(), EPS);
        assertEquals("vps", fused.location().source());
        assertEquals(41.3870, fused.location().latitude(), 1e-6);
        assertEquals(1.1, fused.location().accuracyM(), EPS);
        assertEquals(3.5, fused.location().headingAccuracyDeg(), EPS);
        assertEquals(Long.valueOf(15_000L), fused.location().ageMs());

        // Usable up to 30s. After that it returns null so the caller falls back to GPS+IMU.
        assertNotNull(GeospatialPoseMath.fuseWithImu(lock, 25.0, 41.3874, 2.1700, 39_999L));
        assertNotNull(GeospatialPoseMath.fuseWithImu(lock, 25.0, 41.3874, 2.1700, 40_000L));
        assertNull(GeospatialPoseMath.fuseWithImu(lock, 25.0, 41.3874, 2.1700, 40_001L));

        // Moved >25m away from the GPS baseline (41.3874 -> 41.3878) -> expires cleanly.
        assertNull(GeospatialPoseMath.fuseWithImu(lock, 25.0, 41.3878, 2.1700, 25_000L));
    }

    @Test
    public void burstPolicyEnforcesOutdoorFreshnessAccuracyCooldownAndRefreshTriggers() {
        GeospatialPoseMath.BurstPolicy policy = new GeospatialPoseMath.BurstPolicy();

        // Never bursts on front camera, unconfigured key, missing fine location, null/coarse accuracy, or stale GPS.
        assertFalse(policy.shouldStartBurst("user", true, true, 41.387, 2.170, 8.0, 1_000L, 1_000L));
        assertFalse(policy.shouldStartBurst("environment", false, true, 41.387, 2.170, 8.0, 1_000L, 1_000L));
        assertFalse(policy.shouldStartBurst("environment", true, false, 41.387, 2.170, 8.0, 1_000L, 1_000L));
        assertFalse(policy.shouldStartBurst("environment", true, true, 41.387, 2.170, null, 1_000L, 1_000L));
        assertFalse(policy.shouldStartBurst("environment", true, true, 41.387, 2.170, 150.0, 1_000L, 1_000L));
        assertFalse(policy.shouldStartBurst("environment", true, true, 41.387, 2.170, 10.0, 45_000L, 1_000L));

        // Outdoor rear camera with fresh accurate GPS triggers initial burst.
        assertTrue(policy.shouldStartBurst("environment", true, true, 41.3874, 2.170, 12.0, 1_000L, 1_000L));
        assertTrue(policy.tryBeginBurst());
        assertFalse(policy.shouldStartBurst("environment", true, true, 41.3874, 2.170, 12.0, 1_000L, 2_000L));

        // Transient indoor/VPS failure triggers 30s cooldown.
        policy.recordBurstFailed(false, 5_000L);
        assertFalse(policy.shouldStartBurst("environment", true, true, 41.3874, 2.170, 12.0, 1_000L, 20_000L));
        assertTrue(policy.shouldStartBurst("environment", true, true, 41.3874, 2.170, 12.0, 1_000L, 36_000L));

        // Successful urban-canyon VPS lock (GPS baseline 41.3874 vs VPS 41.3870):
        // must NOT immediately re-burst, respects 12s min cooldown even if GPS jumps, and refreshes after 25m drift or 60s.
        assertTrue(policy.tryBeginBurst());
        policy.recordBurstSucceeded(new GeospatialPoseMath.VpsLock(
                41.3870, 2.1700, 20.0, 1.0, 90.0, 4.0, 88.0, 41.3874, 2.1700, 38_000L));
        assertFalse(policy.shouldStartBurst("environment", true, true, 41.38745, 2.1700, 10.0, 1_000L, 42_000L));
        assertFalse(policy.shouldStartBurst("environment", true, true, 41.3880, 2.1700, 10.0, 1_000L, 45_000L));
        assertTrue(policy.shouldStartBurst("environment", true, true, 41.3878, 2.1700, 10.0, 1_000L, 55_000L));
        assertFalse(policy.shouldStartBurst("environment", true, true, 41.3874, 2.1700, 10.0, 1_000L, 97_999L));
        assertTrue(policy.shouldStartBurst("environment", true, true, 41.3874, 2.1700, 10.0, 1_000L, 98_000L));

        // The expired lock gives nothing. A new one at the same place is used again.
        assertNull(policy.fuse(88.0, 41.3874, 2.1700, 98_000L));
        assertTrue(policy.tryBeginBurst());
        policy.recordBurstSucceeded(new GeospatialPoseMath.VpsLock(
                41.3870, 2.1700, 20.0, 1.0, 90.0, 4.0, 88.0, 41.3874, 2.1700, 99_000L));
        assertEquals(Long.valueOf(500L), policy.fuse(88.0, 41.3874, 2.1700, 99_500L).location().ageMs());

        // Permanent failure (ARCore unsupported on device) disables future bursts cleanly.
        assertTrue(policy.tryBeginBurst());
        policy.recordBurstFailed(true, 160_000L);
        assertFalse(policy.shouldStartBurst("environment", true, true, 41.3874, 2.170, 5.0, 1_000L, 200_000L));
    }
}
