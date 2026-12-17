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
        // Identity: camera -Z points North (0 deg), +X East, +Y Up.
        CameraPoseMath.Orientation north =
                GeospatialPoseMath.fromEastUpSouthQuaternion(new float[] {0f, 0f, 0f, 1f});
        assertEquals(0.0, north.headingDeg(), EPS);
        assertEquals(0.0, north.pitchDeg(), EPS);
        assertEquals(0.0, north.rollDeg(), EPS);

        // Rotate -90 deg around +Y (Up): look East (90 deg).
        CameraPoseMath.Orientation east =
                GeospatialPoseMath.fromEastUpSouthQuaternion(axisAngle(0, 1, 0, -90.0));
        assertEquals(90.0, east.headingDeg(), EPS);
        assertEquals(0.0, east.pitchDeg(), EPS);
        assertEquals(0.0, east.rollDeg(), EPS);

        // Rotate 180 deg around +Y (Up): look South (180 deg).
        CameraPoseMath.Orientation south =
                GeospatialPoseMath.fromEastUpSouthQuaternion(axisAngle(0, 1, 0, 180.0));
        assertEquals(180.0, south.headingDeg(), EPS);

        // Rotate +90 deg around +Y (Up): look West (270 deg).
        CameraPoseMath.Orientation west =
                GeospatialPoseMath.fromEastUpSouthQuaternion(axisAngle(0, 1, 0, 90.0));
        assertEquals(270.0, west.headingDeg(), EPS);
    }

    @Test
    public void eusQuaternionPitchAndRollMatchCameraPoseMathConventions() {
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
    public void vpsImuFusionAppliesCompassBiasAndExpiresOnAgeOrDrift() {
        // VPS locked at heading 10 deg when raw IMU compass read 355 deg (+15 deg bias).
        GeospatialPoseMath.VpsLock lock = new GeospatialPoseMath.VpsLock(
                41.3870, 2.1700, 18.5, 1.1, 10.0, 3.5, 355.0, 10_000L);

        // User turns right by 30 deg on IMU (355 -> 25 deg): fused heading should be 40 deg.
        GeospatialPoseMath.FusedPose fused =
                GeospatialPoseMath.fuseWithImu(lock, 25.0, 41.38705, 2.17005, 25_000L);
        assertNotNull(fused);
        assertEquals(40.0, fused.headingDeg(), EPS);
        assertEquals("vps", fused.location().source());
        assertEquals(1.1, fused.location().accuracyM(), EPS);
        assertEquals(3.5, fused.location().headingAccuracyDeg(), EPS);
        assertEquals(Long.valueOf(15_000L), fused.location().ageMs());

        // Expired after 60s -> returns null so caller falls back to GPS+IMU.
        assertNull(GeospatialPoseMath.fuseWithImu(lock, 25.0, 41.3870, 2.1700, 71_000L));

        // Moved >25m away -> returns null so caller falls back to GPS+IMU and triggers re-burst.
        assertNull(GeospatialPoseMath.fuseWithImu(lock, 25.0, 41.3875, 2.1700, 25_000L));
    }

    @Test
    public void burstPolicyEnforcesOutdoorFacingCooldownAndRefreshTriggers() {
        GeospatialPoseMath.BurstPolicy policy = new GeospatialPoseMath.BurstPolicy();

        // Never bursts on front camera, unconfigured key, missing fine location, or coarse indoor GPS.
        assertFalse(policy.shouldStartBurst("user", true, true, 41.387, 2.170, 8.0, 1_000L));
        assertFalse(policy.shouldStartBurst("environment", false, true, 41.387, 2.170, 8.0, 1_000L));
        assertFalse(policy.shouldStartBurst("environment", true, false, 41.387, 2.170, 8.0, 1_000L));
        assertFalse(policy.shouldStartBurst("environment", true, true, 41.387, 2.170, 150.0, 1_000L));

        // Outdoor rear camera with good GPS triggers initial burst.
        assertTrue(policy.shouldStartBurst("environment", true, true, 41.387, 2.170, 12.0, 1_000L));
        assertTrue(policy.tryBeginBurst());
        assertFalse(policy.shouldStartBurst("environment", true, true, 41.387, 2.170, 12.0, 2_000L));

        // Transient indoor/VPS failure triggers 30s cooldown.
        policy.recordBurstFailed(false, 5_000L);
        assertFalse(policy.shouldStartBurst("environment", true, true, 41.387, 2.170, 12.0, 20_000L));
        assertTrue(policy.shouldStartBurst("environment", true, true, 41.387, 2.170, 12.0, 36_000L));

        // Successful VPS lock suppresses bursts until 60s elapsed or 25m moved.
        assertTrue(policy.tryBeginBurst());
        policy.recordBurstSucceeded(new GeospatialPoseMath.VpsLock(
                41.3870, 2.1700, 20.0, 1.0, 90.0, 4.0, 88.0, 38_000L));
        assertFalse(policy.shouldStartBurst("environment", true, true, 41.38705, 2.17005, 10.0, 60_000L));
        assertTrue(policy.shouldStartBurst("environment", true, true, 41.3874, 2.1700, 10.0, 60_000L));
        assertTrue(policy.shouldStartBurst("environment", true, true, 41.3870, 2.1700, 10.0, 98_000L));

        // Permanent failure (ARCore unsupported on device) disables future bursts cleanly.
        assertTrue(policy.tryBeginBurst());
        policy.recordBurstFailed(true, 100_000L);
        assertFalse(policy.shouldStartBurst("environment", true, true, 41.387, 2.170, 5.0, 200_000L));
    }
}
