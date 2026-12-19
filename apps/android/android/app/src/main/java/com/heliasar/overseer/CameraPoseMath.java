package com.heliasar.overseer;

import java.util.List;
import org.json.JSONArray;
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

    /**
     * Optional 6DoF camera pose in AR world coordinates (right-handed Y-up meters, unit quaternion).
     */
    public record WorldPose(
            double x,
            double y,
            double z,
            double qx,
            double qy,
            double qz,
            double qw,
            String tracking) {
        public static WorldPose fromArCorePose(
                float[] translation3, float[] rotationQuaternion4, String tracking) {
            if (translation3 == null || translation3.length < 3
                    || rotationQuaternion4 == null || rotationQuaternion4.length < 4) {
                throw new IllegalArgumentException("ARCore pose requires 3D translation and 4D quaternion");
            }
            return new WorldPose(
                translation3[0],
                translation3[1],
                translation3[2],
                rotationQuaternion4[0],
                rotationQuaternion4[1],
                rotationQuaternion4[2],
                rotationQuaternion4[3],
                tracking
            );
        }
    }

    /** Optional tracked AR plane summary (floor, table, wall, ceiling) in world meters. */
    public record SpatialPlane(
            String id,
            String orientation,
            double centerX,
            double centerY,
            double centerZ,
            double extentX,
            double extentZ,
            Double normalX,
            Double normalY,
            Double normalZ) {
        public SpatialPlane(
                String id,
                String orientation,
                double centerX,
                double centerY,
                double centerZ,
                double extentX,
                double extentZ) {
            this(id, orientation, centerX, centerY, centerZ, extentX, extentZ, null, null, null);
        }
    }

    /** Optional tracked 3D spatial anchor in AR world coordinates. */
    public record SpatialAnchor(
            String id,
            String label,
            double x,
            double y,
            double z,
            Double qx,
            Double qy,
            Double qz,
            Double qw,
            Double confidence) {
        public SpatialAnchor(String id, String label, double x, double y, double z) {
            this(id, label, x, y, z, null, null, null, null, null);
        }
    }

    /** Optional compact depth-map statistics in meters. */
    public record DepthSummary(
            Double centerM,
            Double minM,
            Double medianM,
            Double maxM,
            Double validRatio,
            String source) {}

    public record FramePoseSnapshot(
            String facing,
            Double headingDeg,
            Double pitchDeg,
            Double rollDeg,
            Double angularVelDegPerSec,
            LocationFix location,
            WorldPose worldPose,
            List<SpatialPlane> planes,
            List<SpatialAnchor> anchors,
            DepthSummary depth) {
        public FramePoseSnapshot(
                String facing,
                Double headingDeg,
                Double pitchDeg,
                Double rollDeg,
                Double angularVelDegPerSec,
                LocationFix location) {
            this(
                facing,
                headingDeg,
                pitchDeg,
                rollDeg,
                angularVelDegPerSec,
                location,
                null,
                null,
                null,
                null
            );
        }
    }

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

        WorldPose worldPose = pose.worldPose();
        if (worldPose != null) {
            JSONObject worldPoseJson = worldPoseToJson(worldPose);
            if (worldPoseJson != null) {
                put(json, "worldPose", worldPoseJson);
            }
        }

        List<SpatialPlane> planes = pose.planes();
        if (planes != null && !planes.isEmpty()) {
            JSONArray planesJson = new JSONArray();
            for (SpatialPlane plane : planes) {
                JSONObject planeJson = spatialPlaneToJson(plane);
                if (planeJson != null) {
                    planesJson.put(planeJson);
                }
            }
            if (planesJson.length() > 0) {
                put(json, "planes", planesJson);
            }
        }

        List<SpatialAnchor> anchors = pose.anchors();
        if (anchors != null && !anchors.isEmpty()) {
            JSONArray anchorsJson = new JSONArray();
            for (SpatialAnchor anchor : anchors) {
                JSONObject anchorJson = spatialAnchorToJson(anchor);
                if (anchorJson != null) {
                    anchorsJson.put(anchorJson);
                }
            }
            if (anchorsJson.length() > 0) {
                put(json, "anchors", anchorsJson);
            }
        }

        DepthSummary depth = pose.depth();
        if (depth != null) {
            JSONObject depthJson = depthSummaryToJson(depth);
            if (depthJson != null) {
                put(json, "depth", depthJson);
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

    private static final double MIN_NORM_SQ = 1e-12;
    private static final double MAX_DEPTH_M = 100.0;

    private static JSONObject worldPoseToJson(WorldPose pose) {
        if (!Double.isFinite(pose.x())
                || !Double.isFinite(pose.y())
                || !Double.isFinite(pose.z())
                || !Double.isFinite(pose.qx())
                || !Double.isFinite(pose.qy())
                || !Double.isFinite(pose.qz())
                || !Double.isFinite(pose.qw())) {
            return null;
        }
        String tracking = pose.tracking();
        if (!"normal".equals(tracking) && !"limited".equals(tracking) && !"none".equals(tracking)) {
            return null;
        }
        double normSq = pose.qx() * pose.qx()
            + pose.qy() * pose.qy()
            + pose.qz() * pose.qz()
            + pose.qw() * pose.qw();
        if (!Double.isFinite(normSq) || normSq < MIN_NORM_SQ) {
            return null;
        }
        double invNorm = 1.0 / Math.sqrt(normSq);

        JSONObject json = new JSONObject();
        put(json, "x", round3(pose.x()));
        put(json, "y", round3(pose.y()));
        put(json, "z", round3(pose.z()));
        put(json, "qx", round4(pose.qx() * invNorm));
        put(json, "qy", round4(pose.qy() * invNorm));
        put(json, "qz", round4(pose.qz() * invNorm));
        put(json, "qw", round4(pose.qw() * invNorm));
        put(json, "tracking", tracking);
        return json;
    }

    private static JSONObject spatialPlaneToJson(SpatialPlane plane) {
        if (plane == null) return null;
        String orientation = plane.orientation();
        if (!"horizontal_up".equals(orientation)
                && !"horizontal_down".equals(orientation)
                && !"vertical".equals(orientation)) {
            return null;
        }
        if (!Double.isFinite(plane.centerX())
                || !Double.isFinite(plane.centerY())
                || !Double.isFinite(plane.centerZ())
                || !Double.isFinite(plane.extentX())
                || !Double.isFinite(plane.extentZ())
                || plane.extentX() < 0.0
                || plane.extentZ() < 0.0) {
            return null;
        }

        JSONObject json = new JSONObject();
        if (plane.id() != null && !plane.id().isBlank()) {
            put(json, "id", plane.id());
        }
        put(json, "orientation", orientation);
        JSONObject center = new JSONObject();
        put(center, "x", round3(plane.centerX()));
        put(center, "y", round3(plane.centerY()));
        put(center, "z", round3(plane.centerZ()));
        put(json, "center", center);
        put(json, "extentX", round3(plane.extentX()));
        put(json, "extentZ", round3(plane.extentZ()));

        if (plane.normalX() != null && plane.normalY() != null && plane.normalZ() != null
                && Double.isFinite(plane.normalX())
                && Double.isFinite(plane.normalY())
                && Double.isFinite(plane.normalZ())) {
            double normSq = plane.normalX() * plane.normalX()
                + plane.normalY() * plane.normalY()
                + plane.normalZ() * plane.normalZ();
            if (Double.isFinite(normSq) && normSq >= MIN_NORM_SQ) {
                double invNorm = 1.0 / Math.sqrt(normSq);
                JSONObject normal = new JSONObject();
                put(normal, "x", round4(plane.normalX() * invNorm));
                put(normal, "y", round4(plane.normalY() * invNorm));
                put(normal, "z", round4(plane.normalZ() * invNorm));
                put(json, "normal", normal);
            }
        }
        return json;
    }

    private static JSONObject spatialAnchorToJson(SpatialAnchor anchor) {
        if (anchor == null || anchor.id() == null || anchor.id().isBlank()) return null;
        if (!Double.isFinite(anchor.x())
                || !Double.isFinite(anchor.y())
                || !Double.isFinite(anchor.z())) {
            return null;
        }

        JSONObject json = new JSONObject();
        put(json, "id", anchor.id());
        if (anchor.label() != null && !anchor.label().isBlank()) {
            put(json, "label", anchor.label());
        }
        put(json, "x", round3(anchor.x()));
        put(json, "y", round3(anchor.y()));
        put(json, "z", round3(anchor.z()));

        if (anchor.qx() != null && anchor.qy() != null && anchor.qz() != null && anchor.qw() != null
                && Double.isFinite(anchor.qx())
                && Double.isFinite(anchor.qy())
                && Double.isFinite(anchor.qz())
                && Double.isFinite(anchor.qw())) {
            double normSq = anchor.qx() * anchor.qx()
                + anchor.qy() * anchor.qy()
                + anchor.qz() * anchor.qz()
                + anchor.qw() * anchor.qw();
            if (Double.isFinite(normSq) && normSq >= MIN_NORM_SQ) {
                double invNorm = 1.0 / Math.sqrt(normSq);
                put(json, "qx", round4(anchor.qx() * invNorm));
                put(json, "qy", round4(anchor.qy() * invNorm));
                put(json, "qz", round4(anchor.qz() * invNorm));
                put(json, "qw", round4(anchor.qw() * invNorm));
            }
        }
        if (anchor.confidence() != null
                && Double.isFinite(anchor.confidence())
                && anchor.confidence() >= 0.0
                && anchor.confidence() <= 1.0) {
            put(json, "confidence", round3(anchor.confidence()));
        }
        return json;
    }

    private static JSONObject depthSummaryToJson(DepthSummary depth) {
        JSONObject json = new JSONObject();
        boolean hasMetric = false;
        if (isValidDepthMeters(depth.centerM())) {
            put(json, "centerM", round3(depth.centerM()));
            hasMetric = true;
        }
        if (isValidDepthMeters(depth.minM())) {
            put(json, "minM", round3(depth.minM()));
            hasMetric = true;
        }
        if (isValidDepthMeters(depth.medianM())) {
            put(json, "medianM", round3(depth.medianM()));
            hasMetric = true;
        }
        if (isValidDepthMeters(depth.maxM())) {
            put(json, "maxM", round3(depth.maxM()));
            hasMetric = true;
        }
        if (!hasMetric) return null;

        if (depth.validRatio() != null
                && Double.isFinite(depth.validRatio())
                && depth.validRatio() >= 0.0
                && depth.validRatio() <= 1.0) {
            put(json, "validRatio", round3(depth.validRatio()));
        }
        String source = depth.source();
        if ("tof".equals(source)
                || "arcore_depth".equals(source)
                || "arcore_raw_depth".equals(source)
                || "stereo".equals(source)
                || "lidar".equals(source)) {
            put(json, "source", source);
        }
        return json;
    }

    private static boolean isValidDepthMeters(Double value) {
        return value != null && Double.isFinite(value) && value > 0.0 && value <= MAX_DEPTH_M;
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

    private static double round3(double value) {
        double rounded = Math.round(value * 1_000.0) / 1_000.0;
        return rounded == 0.0 ? 0.0 : rounded;
    }

    private static double round4(double value) {
        double rounded = Math.round(value * 10_000.0) / 10_000.0;
        return rounded == 0.0 ? 0.0 : rounded;
    }

    private static double clamp(double value, double min, double max) {
        return Math.max(min, Math.min(max, value));
    }
}
