package com.heliasar.overseer;

import org.json.JSONException;
import org.json.JSONObject;

/**
 * Pure-Java IMU device pose math and JSON serialization matching the camera pose contract in
 * {@code packages/camera-vision/src/pose.ts} and {@code packages/camera-affect/src/device-pose.ts}.
 *
 * <p>All math is free of Android framework imports so unit tests run directly on the JVM.
 */
public final class CameraPoseMath {
    private static final double MIN_HEADING_HORIZONTAL = 0.05;
    private static final double MIN_ROLL_PROJECTION = 1e-4;

    private CameraPoseMath() {}

    public record Orientation(double headingDeg, double pitchDeg, double rollDeg) {}

    public record LocationFix(
            double latitude,
            double longitude,
            Double accuracyM,
            Double altitudeM,
            Double headingAccuracyDeg,
            String source,
            Long ageMs) {}

    public record FramePoseSnapshot(
            String facing,
            Double headingDeg,
            Double pitchDeg,
            Double rollDeg,
            Double angularVelDegPerSec,
            LocationFix location) {}

    /**
     * Computes camera orientation from the Android rotation matrix
     * ({@code SensorManager.getRotationMatrixFromVector}).
     *
     * <p>{@code rotationMatrix9} is row-major and maps device coordinates into ENU world
     * coordinates (East, North, Up). Its columns are the device axes expressed in ENU.
     */
    public static Orientation fromRotationMatrix(
            float[] rotationMatrix9, int displayRotationDeg, String facing) {
        if (rotationMatrix9 == null || rotationMatrix9.length < 9) {
            throw new IllegalArgumentException("rotationMatrix9 must contain at least 9 elements");
        }
        for (int i = 0; i < 9; i++) {
            if (!Float.isFinite(rotationMatrix9[i])) {
                throw new IllegalArgumentException("rotationMatrix9 must contain finite values");
            }
        }

        double r00 = rotationMatrix9[0];
        double r01 = rotationMatrix9[1];
        double r02 = rotationMatrix9[2];
        double r10 = rotationMatrix9[3];
        double r11 = rotationMatrix9[4];
        double r12 = rotationMatrix9[5];
        double r20 = rotationMatrix9[6];
        double r21 = rotationMatrix9[7];
        double r22 = rotationMatrix9[8];

        int rotation = normalizeDisplayRotation(displayRotationDeg);

        // Displayed screen UP and RIGHT axes in device coordinates.
        // Android Surface.ROTATION_90 is a 90° CCW physical rotation (top of phone on the left,
        // so physical +X_dev points to screen UP and physical -Y_dev points to screen RIGHT).
        double upX;
        double upY;
        double rightX;
        double rightY;
        switch (rotation) {
            case 90 -> {
                upX = 1.0;
                upY = 0.0;
                rightX = 0.0;
                rightY = -1.0;
            }
            case 180 -> {
                upX = 0.0;
                upY = -1.0;
                rightX = -1.0;
                rightY = 0.0;
            }
            case 270 -> {
                upX = -1.0;
                upY = 0.0;
                rightX = 0.0;
                rightY = 1.0;
            }
            default -> {
                upX = 0.0;
                upY = 1.0;
                rightX = 1.0;
                rightY = 0.0;
            }
        }

        boolean frontCamera = "user".equals(facing);
        double optZ = frontCamera ? 1.0 : -1.0;

        // Optical axis in ENU: R * (0, 0, optZ).
        double optEast = r02 * optZ;
        double optNorth = r12 * optZ;
        double optUp = r22 * optZ;

        double horizontal = Math.hypot(optEast, optNorth);
        if (horizontal < MIN_HEADING_HORIZONTAL) {
            // Nearly vertical optical axis: fall back to the horizontal projection of image up
            // (negated for the front camera) so the compass never collapses to NaN.
            double sign = frontCamera ? -1.0 : 1.0;
            double fallbackEast = sign * (r00 * upX + r01 * upY);
            double fallbackNorth = sign * (r10 * upX + r11 * upY);
            if (Math.hypot(fallbackEast, fallbackNorth) < 1e-9) {
                optEast = 0.0;
                optNorth = 0.0;
            } else {
                optEast = fallbackEast;
                optNorth = fallbackNorth;
            }
        }
        double headingDeg = normalizeHeadingDeg(Math.toDegrees(Math.atan2(optEast, optNorth)));

        double pitchDeg = Math.toDegrees(Math.asin(clamp(optUp, -1.0, 1.0)));

        // World Up in device coordinates is the third row of R.
        // In MediaPipe's right-handed camera frame (-Z_cam = optical axis, +Y_cam = image up,
        // +X_cam = +Y_cam x +Z_cam), +X_cam is +right for the rear camera (opt = -Z_dev) and
        // -right for the unmirrored front camera (opt = +Z_dev), matching device-pose.ts's
        // camToWorld = Rx(devicePitch) * Rz(-deviceRoll).
        double upDotRight = (r20 * rightX + r21 * rightY) * (frontCamera ? -1.0 : 1.0);
        double upDotUp = r20 * upX + r21 * upY;
        double rollDeg = 0.0;
        if (Math.hypot(upDotRight, upDotUp) >= MIN_ROLL_PROJECTION) {
            rollDeg = Math.toDegrees(Math.atan2(-upDotRight, upDotUp));
            if (rollDeg == 0.0) rollDeg = 0.0;
        }

        return new Orientation(headingDeg, pitchDeg, rollDeg);
    }

    /** Rotational speed magnitude in degrees per second; returns 0 for non-finite input. */
    public static double angularVelocityDegPerSec(double wxRad, double wyRad, double wzRad) {
        if (!Double.isFinite(wxRad) || !Double.isFinite(wyRad) || !Double.isFinite(wzRad)) {
            return 0.0;
        }
        return Math.toDegrees(Math.sqrt(wxRad * wxRad + wyRad * wyRad + wzRad * wzRad));
    }

    /** Wraps any finite angle in degrees into {@code [0, 360)}; returns NaN for non-finite input. */
    public static double normalizeHeadingDeg(double deg) {
        if (!Double.isFinite(deg)) return Double.NaN;
        if (deg == 0.0) return 0.0;
        if (deg > 0.0 && deg < 360.0) return deg;
        double wrapped = ((deg % 360.0) + 360.0) % 360.0;
        if (wrapped == 360.0 || wrapped == 0.0) return 0.0;
        return wrapped;
    }

    /** Serializes a frame pose snapshot into compact JSON matching {@code FramePoseSchema}. */
    public static JSONObject toPoseJson(FramePoseSnapshot pose) {
        JSONObject json = new JSONObject();
        if (pose == null) return json;

        if ("user".equals(pose.facing()) || "environment".equals(pose.facing())) {
            put(json, "facing", pose.facing());
        }

        Double heading = pose.headingDeg();
        if (heading != null && Double.isFinite(heading)) {
            double rounded = round2(heading);
            // Keep the wire heading inside [0, 360) even when rounding 359.999 up to 360.
            rounded = normalizeHeadingDeg(rounded);
            put(json, "headingDeg", rounded);
        }

        Double pitch = pose.pitchDeg();
        if (pitch != null && Double.isFinite(pitch)) {
            put(json, "pitchDeg", round2(clamp(pitch, -90.0, 90.0)));
        }

        Double roll = pose.rollDeg();
        if (roll != null && Double.isFinite(roll)) {
            put(json, "rollDeg", round2(clamp(roll, -180.0, 180.0)));
        }

        Double angularVel = pose.angularVelDegPerSec();
        if (angularVel != null && Double.isFinite(angularVel) && angularVel >= 0.0) {
            put(json, "angularVelDegPerSec", round2(clamp(angularVel, 0.0, 3_600.0)));
        }

        LocationFix location = pose.location();
        if (location != null) {
            JSONObject locationJson = locationToJson(location);
            if (locationJson != null) {
                put(json, "location", locationJson);
            }
        }

        return json;
    }

    /** Serializes one pose-track JSONL line: {@code {"atMs":...,"pose":{...}}}. */
    public static String toPoseTrackJsonLine(long atMs, FramePoseSnapshot pose) {
        JSONObject record = new JSONObject();
        put(record, "atMs", atMs);
        put(record, "pose", toPoseJson(pose));
        return record.toString();
    }

    private static final long MAX_LOCATION_AGE_MS = 86_400_000L;

    private static JSONObject locationToJson(LocationFix location) {
        if (!Double.isFinite(location.latitude())
                || !Double.isFinite(location.longitude())
                || location.latitude() < -90.0
                || location.latitude() > 90.0
                || location.longitude() < -180.0
                || location.longitude() > 180.0) {
            return null;
        }
        String source = location.source();
        if (!"gps".equals(source) && !"vps".equals(source)) {
            return null;
        }
        if (location.ageMs() != null
                && (location.ageMs() < 0L || location.ageMs() > MAX_LOCATION_AGE_MS)) {
            return null;
        }

        JSONObject json = new JSONObject();
        put(json, "latitude", location.latitude());
        put(json, "longitude", location.longitude());
        if (location.accuracyM() != null
                && Double.isFinite(location.accuracyM())
                && location.accuracyM() >= 0.0
                && location.accuracyM() <= 100_000.0) {
            put(json, "accuracyM", location.accuracyM());
        }
        if (location.altitudeM() != null
                && Double.isFinite(location.altitudeM())
                && location.altitudeM() >= -1_000.0
                && location.altitudeM() <= 100_000.0) {
            put(json, "altitudeM", location.altitudeM());
        }
        if (location.headingAccuracyDeg() != null
                && Double.isFinite(location.headingAccuracyDeg())
                && location.headingAccuracyDeg() >= 0.0
                && location.headingAccuracyDeg() <= 180.0) {
            put(json, "headingAccuracyDeg", round2(location.headingAccuracyDeg()));
        }
        put(json, "source", source);
        if (location.ageMs() != null) {
            put(json, "ageMs", location.ageMs());
        }
        return json;
    }

    private static void put(JSONObject json, String key, Object value) {
        try {
            json.put(key, value);
        } catch (JSONException error) {
            throw new IllegalStateException("Failed to serialize pose field " + key, error);
        }
    }

    private static int normalizeDisplayRotation(int deg) {
        int normalized = Math.floorMod(deg, 360);
        return switch (normalized) {
            case 90, 180, 270 -> normalized;
            default -> 0;
        };
    }

    private static double round2(double value) {
        double rounded = Math.round(value * 100.0) / 100.0;
        return rounded == 0.0 ? 0.0 : rounded;
    }

    private static double clamp(double value, double min, double max) {
        return Math.max(min, Math.min(max, value));
    }
}
