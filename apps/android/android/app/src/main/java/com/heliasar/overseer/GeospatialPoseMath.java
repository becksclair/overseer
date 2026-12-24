package com.heliasar.overseer;

/**
 * Pure-Java ARCore Geospatial (EUS quaternion) math, VPS-to-IMU pose fusion, and adaptive burst
 * localization policy. Free of Android/ARCore framework imports so all math and state transitions
 * are unit-tested directly on the JVM.
 */
public final class GeospatialPoseMath {
    private static final double MIN_HEADING_HORIZONTAL = 0.05;
    private static final double MIN_ROLL_PROJECTION = 1e-4;
    private static final double EARTH_RADIUS_M = 6_371_000.0;

    static final double MAX_ACCEPTABLE_HORIZONTAL_ACCURACY_M = 5.0;
    static final double MAX_ACCEPTABLE_YAW_ACCURACY_DEG = 15.0;
    /** The daemon refuses an older position (DEFAULT_MAX_LOCATION_AGE_MS in look-ray.ts). */
    static final long MAX_VPS_LOCK_AGE_MS = 30_000L;
    /** Each refresh pauses the camera, so an expired lock gives way to GPS until then. */
    static final long VPS_REFRESH_INTERVAL_MS = 60_000L;
    static final double MAX_VPS_DRIFT_METERS = 25.0;
    static final long MIN_SUCCESS_REBURST_COOLDOWN_MS = 12_000L;
    static final long FAILURE_COOLDOWN_MS = 30_000L;
    static final double MAX_OUTDOOR_GPS_ACCURACY_M = 100.0;
    static final long MAX_OUTDOOR_GPS_AGE_MS = 30_000L;

    private GeospatialPoseMath() {}

    /**
     * Captured ARCore VPS lock alongside the live IMU heading and GPS baseline observed at lock
     * time so urban-canyon GPS multipath offsets do not prematurely expire the VPS lock.
     */
    public record VpsLock(
            double latitude,
            double longitude,
            Double altitudeM,
            double horizontalAccuracyM,
            double headingDeg,
            double headingAccuracyDeg,
            Double imuHeadingAtLockDeg,
            Double gpsLatAtLock,
            Double gpsLonAtLock,
            long lockedAtMs) {}

    public record FusedPose(double headingDeg, CameraPoseMath.LocationFix location) {}

    /**
     * Converts ARCore {@code GeospatialPose.getEastUpSouthQuaternion()} {@code [x, y, z, w]} into
     * compass heading, pitch, and roll matching {@link CameraPoseMath}.
     *
     * <p>The EUS quaternion maps OpenGL camera coordinates ({@code +X} right, {@code +Y} up,
     * {@code -Z} forward optical axis) into East-Up-South ({@code +X} East, {@code +Y} Up,
     * {@code +Z} South).
     */
    public static CameraPoseMath.Orientation fromEastUpSouthQuaternion(float[] q4) {
        if (q4 == null || q4.length < 4) {
            throw new IllegalArgumentException("EUS quaternion must have 4 elements [x, y, z, w]");
        }
        double qx = q4[0];
        double qy = q4[1];
        double qz = q4[2];
        double qw = q4[3];
        if (!Double.isFinite(qx) || !Double.isFinite(qy) || !Double.isFinite(qz) || !Double.isFinite(qw)) {
            throw new IllegalArgumentException("EUS quaternion must contain finite values");
        }
        double norm = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
        if (norm < 1e-9) {
            throw new IllegalArgumentException("EUS quaternion must be non-zero");
        }
        double x = qx / norm;
        double y = qy / norm;
        double z = qz / norm;
        double w = qw / norm;

        // Forward optical axis in EUS is R(q) * (0, 0, -1) = (-R02, -R12, -R22).
        double optEast = -2.0 * (x * z + w * y);
        double optUp = 2.0 * (w * x - y * z);
        double optNorth = 1.0 - 2.0 * (x * x + y * y); // -optSouth = +R22

        double horizontal = Math.hypot(optEast, optNorth);
        if (horizontal < MIN_HEADING_HORIZONTAL) {
            // Nearly vertical optical axis: fall back to horizontal projection of camera +Y (image up).
            // R(q) * (0, 1, 0) = (R01, R11, R21), with North = -South = -R21.
            double fallbackEast = 2.0 * (x * y - w * z);
            double fallbackNorth = -2.0 * (y * z + w * x);
            if (Math.hypot(fallbackEast, fallbackNorth) >= 1e-9) {
                optEast = fallbackEast;
                optNorth = fallbackNorth;
            } else {
                optEast = 0.0;
                optNorth = 0.0;
            }
        }
        double headingDeg = CameraPoseMath.normalizeHeadingDeg(Math.toDegrees(Math.atan2(optEast, optNorth)));
        double pitchDeg = Math.toDegrees(Math.asin(clamp(optUp, -1.0, 1.0)));

        // World Up in EUS is (0, 1, 0). Dot with camera +X_cam (col 0) and +Y_cam (col 1):
        double upDotRight = 2.0 * (x * y + w * z); // R10
        double upDotUp = 1.0 - 2.0 * (x * x + z * z); // R11
        double rollDeg = 0.0;
        if (Math.hypot(upDotRight, upDotUp) >= MIN_ROLL_PROJECTION) {
            rollDeg = Math.toDegrees(Math.atan2(-upDotRight, upDotUp));
            if (rollDeg == 0.0) rollDeg = 0.0;
        }
        return new CameraPoseMath.Orientation(headingDeg, pitchDeg, rollDeg);
    }

    /** Returns true when a Geospatial pose is tight enough to end a VPS localization burst early. */
    public static boolean isLockAcceptable(double horizontalAccuracyM, double orientationYawAccuracyDeg) {
        return Double.isFinite(horizontalAccuracyM)
                && Double.isFinite(orientationYawAccuracyDeg)
                && horizontalAccuracyM >= 0.0
                && horizontalAccuracyM <= MAX_ACCEPTABLE_HORIZONTAL_ACCURACY_M
                && orientationYawAccuracyDeg >= 0.0
                && orientationYawAccuracyDeg <= MAX_ACCEPTABLE_YAW_ACCURACY_DEG;
    }

    /** Wraps an angle difference in degrees into {@code (-180, 180]}. */
    public static double wrapSignedDeg(double deg) {
        if (!Double.isFinite(deg)) return 0.0;
        double wrapped = ((deg + 180.0) % 360.0 + 360.0) % 360.0 - 180.0;
        return wrapped == -180.0 ? 180.0 : (wrapped == 0.0 ? 0.0 : wrapped);
    }

    /** Great-circle distance in meters between two WGS84 points. */
    public static double distanceMeters(double lat1, double lon1, double lat2, double lon2) {
        double dLat = Math.toRadians(lat2 - lat1);
        double dLon = Math.toRadians(lon2 - lon1);
        double a =
                Math.sin(dLat / 2.0) * Math.sin(dLat / 2.0)
                        + Math.cos(Math.toRadians(lat1))
                                * Math.cos(Math.toRadians(lat2))
                                * Math.sin(dLon / 2.0)
                                * Math.sin(dLon / 2.0);
        return 2.0 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0.0, 1.0 - a)));
    }

    /**
     * Measures user displacement from the lock's GPS baseline (falling back to the VPS coordinates
     * when no GPS baseline was recorded) so static urban-canyon GPS multipath does not trigger
     * false drift.
     */
    static double driftFromLockMeters(VpsLock lock, double liveGpsLat, double liveGpsLon) {
        double refLat = (lock.gpsLatAtLock() != null && Double.isFinite(lock.gpsLatAtLock()))
                ? lock.gpsLatAtLock()
                : lock.latitude();
        double refLon = (lock.gpsLonAtLock() != null && Double.isFinite(lock.gpsLonAtLock()))
                ? lock.gpsLonAtLock()
                : lock.longitude();
        return distanceMeters(refLat, refLon, liveGpsLat, liveGpsLon);
    }

    /**
     * Fuses a cached VPS lock with live IMU heading so subsequent CameraX frames retain
     * VPS-calibrated heading and sub-meter position without continuous ARCore SLAM drain.
     * Returns {@code null} when the lock has expired or the user moved beyond {@link #MAX_VPS_DRIFT_METERS}.
     */
    public static FusedPose fuseWithImu(
            VpsLock lock,
            Double liveImuHeadingDeg,
            Double liveGpsLat,
            Double liveGpsLon,
            long nowMs) {
        if (lock == null) return null;
        long ageMs = nowMs - lock.lockedAtMs();
        if (ageMs < 0L || ageMs > MAX_VPS_LOCK_AGE_MS) return null;
        if (liveGpsLat != null && liveGpsLon != null
                && Double.isFinite(liveGpsLat) && Double.isFinite(liveGpsLon)) {
            double movedM = driftFromLockMeters(lock, liveGpsLat, liveGpsLon);
            if (movedM > MAX_VPS_DRIFT_METERS) return null;
        }

        double headingDeg;
        if (liveImuHeadingDeg != null
                && Double.isFinite(liveImuHeadingDeg)
                && lock.imuHeadingAtLockDeg() != null
                && Double.isFinite(lock.imuHeadingAtLockDeg())) {
            double bias = wrapSignedDeg(lock.headingDeg() - lock.imuHeadingAtLockDeg());
            headingDeg = CameraPoseMath.normalizeHeadingDeg(liveImuHeadingDeg + bias);
        } else {
            headingDeg = CameraPoseMath.normalizeHeadingDeg(lock.headingDeg());
        }

        CameraPoseMath.LocationFix fix = new CameraPoseMath.LocationFix(
                lock.latitude(),
                lock.longitude(),
                lock.horizontalAccuracyM(),
                lock.altitudeM(),
                lock.headingAccuracyDeg(),
                "vps",
                ageMs);
        return new FusedPose(headingDeg, fix);
    }

    /** Adaptive burst controller governing when to trigger ARCore VPS localization. */
    public static final class BurstPolicy {
        private VpsLock activeLock;
        private boolean burstInProgress;
        private boolean permanentlyUnavailable;
        private long lastFailureAtMs = Long.MIN_VALUE;

        public synchronized boolean shouldStartBurst(
                String facing,
                boolean arCoreConfigured,
                boolean fineLocationGranted,
                Double gpsLat,
                Double gpsLon,
                Double gpsAccuracyM,
                Long gpsAgeMs,
                long nowMs) {
            if (!"environment".equals(facing)
                    || !arCoreConfigured
                    || !fineLocationGranted
                    || burstInProgress
                    || permanentlyUnavailable) {
                return false;
            }
            if (lastFailureAtMs != Long.MIN_VALUE && nowMs - lastFailureAtMs < FAILURE_COOLDOWN_MS) {
                return false;
            }
            // Require a fresh, reasonably accurate outdoor GPS fix before pausing CameraX.
            if (gpsLat == null || gpsLon == null || !Double.isFinite(gpsLat) || !Double.isFinite(gpsLon)) {
                return false;
            }
            if (gpsAccuracyM == null
                    || !Double.isFinite(gpsAccuracyM)
                    || gpsAccuracyM < 0.0
                    || gpsAccuracyM > MAX_OUTDOOR_GPS_ACCURACY_M) {
                return false;
            }
            if (gpsAgeMs == null || gpsAgeMs < 0L || gpsAgeMs > MAX_OUTDOOR_GPS_AGE_MS) {
                return false;
            }
            if (activeLock == null) return true;
            long ageMs = nowMs - activeLock.lockedAtMs();
            if (ageMs < MIN_SUCCESS_REBURST_COOLDOWN_MS) return false;
            if (ageMs >= VPS_REFRESH_INTERVAL_MS) return true;
            double movedM = driftFromLockMeters(activeLock, gpsLat, gpsLon);
            return movedM >= MAX_VPS_DRIFT_METERS;
        }

        public synchronized boolean tryBeginBurst() {
            if (burstInProgress || permanentlyUnavailable) return false;
            burstInProgress = true;
            return true;
        }

        public synchronized void recordBurstSucceeded(VpsLock lock) {
            burstInProgress = false;
            activeLock = lock;
            lastFailureAtMs = Long.MIN_VALUE;
        }

        public synchronized void recordBurstFailed(boolean permanent, long nowMs) {
            burstInProgress = false;
            if (permanent) {
                permanentlyUnavailable = true;
            } else {
                lastFailureAtMs = nowMs;
            }
        }

        public synchronized void recordBurstCancelled() {
            burstInProgress = false;
        }

        public synchronized void clearLock() {
            activeLock = null;
        }

        public synchronized boolean isBurstInProgress() {
            return burstInProgress;
        }

        public synchronized FusedPose fuse(
                Double liveImuHeadingDeg,
                Double liveGpsLat,
                Double liveGpsLon,
                long nowMs) {
            return fuseWithImu(activeLock, liveImuHeadingDeg, liveGpsLat, liveGpsLon, nowMs);
        }
    }

    private static double clamp(double value, double min, double max) {
        return Math.max(min, Math.min(max, value));
    }
}
