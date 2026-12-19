package com.heliasar.overseer;

import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Pure-Java IMU device pose math and JSON serialization matching the camera pose contract in
 * {@code packages/camera-vision/src/pose.ts}.
 *
 * <p>All math is free of Android framework imports so unit tests run directly on the JVM.
 */
public final class CameraPoseMath {
    private static final double MIN_HEADING_HORIZONTAL = 0.05;
    private static final double MIN_ROLL_PROJECTION = 1e-4;
    private static final int MAX_SPATIAL_PLANES = 32;
    private static final int MAX_SPATIAL_ANCHORS = 32;
    private static final int MAX_BOUNDED_TEXT_LENGTH = 64;
    private static final double MIN_QUAT_NORM = 1e-6;
    private static final double MAX_DEPTH_M = 10_000.0;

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

    /** 3D position vector in meters matching {@code Vec3Schema}. */
    public record Vec3(double x, double y, double z) {}

    /** Unit quaternion matching {@code QuatSchema}. */
    public record Quat(double x, double y, double z, double w) {}

    /** Plane half-extents along local X and Z axes in meters matching {@code SpatialPlaneSchema.halfExtentsM}. */
    public record HalfExtents2D(double x, double z) {}

    /**
     * Optional 6DoF camera pose in AR world coordinates matching {@code FrameWorldPoseSchema}.
     */
    public record WorldPose(
            String frame,
            Vec3 positionM,
            Quat rotation,
            String tracking,
            String source,
            Long timestampMs,
            Double confidence) {
        public static WorldPose fromArCorePose(
                float[] translation3, float[] rotationQuaternion4, String tracking) {
            return fromArCorePose(translation3, rotationQuaternion4, tracking, "arcore-geospatial");
        }

        public static WorldPose fromArCorePose(
                float[] translation3, float[] rotationQuaternion4, String tracking, String source) {
            if (translation3 == null || translation3.length < 3
                    || rotationQuaternion4 == null || rotationQuaternion4.length < 4) {
                throw new IllegalArgumentException("ARCore pose requires 3D translation and 4D quaternion");
            }
            return new WorldPose(
                "world",
                new Vec3(translation3[0], translation3[1], translation3[2]),
                new Quat(
                    rotationQuaternion4[0],
                    rotationQuaternion4[1],
                    rotationQuaternion4[2],
                    rotationQuaternion4[3]
                ),
                tracking,
                source,
                null,
                null
            );
        }
    }

    /** Optional tracked AR plane summary matching {@code SpatialPlaneSchema}. */
    public record SpatialPlane(
            String id,
            String type,
            Vec3 positionM,
            Quat rotation,
            HalfExtents2D halfExtentsM,
            String tracking,
            Long updatedAtMs) {
        public SpatialPlane(
                String id,
                String type,
                Vec3 positionM,
                HalfExtents2D halfExtentsM,
                String tracking) {
            this(id, type, positionM, null, halfExtentsM, tracking, null);
        }
    }

    /** Optional tracked 3D spatial anchor matching {@code SpatialAnchorSchema}. */
    public record SpatialAnchor(
            String id,
            String label,
            Vec3 positionM,
            Quat rotation,
            String tracking,
            Long updatedAtMs) {
        public SpatialAnchor(String id, String label, Vec3 positionM, String tracking) {
            this(id, label, positionM, null, tracking, null);
        }
    }

    /** Optional compact depth summary matching {@code FrameDepthSummarySchema}. */
    public record DepthSummary(
            boolean available,
            Double nearM,
            Double farM,
            Double confidence) {}

    public record FramePoseSnapshot(
            String facing,
            Double headingDeg,
            Double pitchDeg,
            Double rollDeg,
            Double angularVelDegPerSec,
            LocationFix location,
            WorldPose world,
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

        WorldPose world = pose.world();
        if (world != null) {
            JSONObject worldJson = worldPoseToJson(world);
            if (worldJson != null) {
                put(json, "world", worldJson);
            }
        }

        List<SpatialPlane> planes = pose.planes();
        if (planes != null && !planes.isEmpty()) {
            JSONArray planesJson = new JSONArray();
            for (SpatialPlane plane : planes) {
                if (planesJson.length() >= MAX_SPATIAL_PLANES) break;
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
                if (anchorsJson.length() >= MAX_SPATIAL_ANCHORS) break;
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

    private static boolean isValidPoseFrame(String frame) {
        return "enu".equals(frame)
            || "ecef".equals(frame)
            || "world".equals(frame)
            || "anchor".equals(frame);
    }

    private static boolean isValidPoseSource(String source) {
        return "gps".equals(source)
            || "vps".equals(source)
            || "arcore-geospatial".equals(source)
            || "arkit-world".equals(source)
            || "imu".equals(source);
    }

    private static boolean isValidTrackingState(String tracking) {
        return "normal".equals(tracking)
            || "limited".equals(tracking)
            || "none".equals(tracking);
    }

    private static boolean isValidPlaneType(String type) {
        return "horizontal".equals(type)
            || "vertical".equals(type)
            || "other".equals(type);
    }

    private static String sanitizeBoundedText(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        StringBuilder out = new StringBuilder(Math.min(raw.length(), MAX_BOUNDED_TEXT_LENGTH));
        boolean pendingSpace = false;
        int codePoints = 0;
        for (int i = 0; i < raw.length(); ) {
            int cp = raw.codePointAt(i);
            i += Character.charCount(cp);
            int type = Character.getType(cp);
            boolean ignoredOrSpace =
                Character.isISOControl(cp)
                    || type == Character.FORMAT
                    || Character.isWhitespace(cp);
            if (ignoredOrSpace) {
                if (codePoints > 0) {
                    pendingSpace = true;
                }
                continue;
            }
            if (pendingSpace) {
                if (codePoints + 1 >= MAX_BOUNDED_TEXT_LENGTH) break;
                out.append(' ');
                codePoints++;
                pendingSpace = false;
            }
            if (codePoints >= MAX_BOUNDED_TEXT_LENGTH) break;
            out.appendCodePoint(cp);
            codePoints++;
        }
        String trimmed = out.toString().trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    private static JSONObject vec3ToJson(Vec3 vec) {
        if (vec == null
                || !Double.isFinite(vec.x())
                || !Double.isFinite(vec.y())
                || !Double.isFinite(vec.z())) {
            return null;
        }
        JSONObject json = new JSONObject();
        put(json, "x", round4(vec.x()));
        put(json, "y", round4(vec.y()));
        put(json, "z", round4(vec.z()));
        return json;
    }

    private static JSONObject quatToJson(Quat quat) {
        if (quat == null
                || !Double.isFinite(quat.x())
                || !Double.isFinite(quat.y())
                || !Double.isFinite(quat.z())
                || !Double.isFinite(quat.w())) {
            return null;
        }
        double norm = Math.sqrt(
            quat.x() * quat.x()
                + quat.y() * quat.y()
                + quat.z() * quat.z()
                + quat.w() * quat.w()
        );
        if (!Double.isFinite(norm) || norm <= MIN_QUAT_NORM) {
            return null;
        }
        JSONObject json = new JSONObject();
        put(json, "x", round4(quat.x() / norm));
        put(json, "y", round4(quat.y() / norm));
        put(json, "z", round4(quat.z() / norm));
        put(json, "w", round4(quat.w() / norm));
        return json;
    }

    private static JSONObject worldPoseToJson(WorldPose pose) {
        if (pose == null
                || !isValidPoseFrame(pose.frame())
                || !isValidPoseSource(pose.source())
                || !isValidTrackingState(pose.tracking())) {
            return null;
        }
        JSONObject pos = vec3ToJson(pose.positionM());
        if (pos == null) return null;

        JSONObject json = new JSONObject();
        put(json, "frame", pose.frame());
        put(json, "positionM", pos);
        if (pose.rotation() != null) {
            JSONObject rot = quatToJson(pose.rotation());
            if (rot == null) return null;
            put(json, "rotation", rot);
        }
        put(json, "tracking", pose.tracking());
        put(json, "source", pose.source());
        if (pose.timestampMs() != null && pose.timestampMs() >= 0L) {
            put(json, "timestampMs", pose.timestampMs());
        }
        if (pose.confidence() != null
                && Double.isFinite(pose.confidence())
                && pose.confidence() >= 0.0
                && pose.confidence() <= 1.0) {
            put(json, "confidence", round4(pose.confidence()));
        }
        return json;
    }

    private static JSONObject spatialPlaneToJson(SpatialPlane plane) {
        if (plane == null) return null;
        String id = sanitizeBoundedText(plane.id());
        if (id == null
                || !isValidPlaneType(plane.type())
                || !isValidTrackingState(plane.tracking())) {
            return null;
        }
        JSONObject pos = vec3ToJson(plane.positionM());
        if (pos == null) return null;

        JSONObject json = new JSONObject();
        put(json, "id", id);
        put(json, "type", plane.type());
        put(json, "positionM", pos);
        if (plane.rotation() != null) {
            JSONObject rot = quatToJson(plane.rotation());
            if (rot == null) return null;
            put(json, "rotation", rot);
        }
        if (plane.halfExtentsM() != null) {
            HalfExtents2D ext = plane.halfExtentsM();
            if (!Double.isFinite(ext.x())
                    || !Double.isFinite(ext.z())
                    || ext.x() < 0.0
                    || ext.z() < 0.0) {
                return null;
            }
            JSONObject halfExtents = new JSONObject();
            put(halfExtents, "x", round4(ext.x()));
            put(halfExtents, "z", round4(ext.z()));
            put(json, "halfExtentsM", halfExtents);
        }
        put(json, "tracking", plane.tracking());
        if (plane.updatedAtMs() != null && plane.updatedAtMs() >= 0L) {
            put(json, "updatedAtMs", plane.updatedAtMs());
        }
        return json;
    }

    private static JSONObject spatialAnchorToJson(SpatialAnchor anchor) {
        if (anchor == null) return null;
        String id = sanitizeBoundedText(anchor.id());
        if (id == null || !isValidTrackingState(anchor.tracking())) {
            return null;
        }
        JSONObject pos = vec3ToJson(anchor.positionM());
        if (pos == null) return null;

        JSONObject json = new JSONObject();
        put(json, "id", id);
        String label = sanitizeBoundedText(anchor.label());
        if (label != null) {
            put(json, "label", label);
        }
        put(json, "positionM", pos);
        if (anchor.rotation() != null) {
            JSONObject rot = quatToJson(anchor.rotation());
            if (rot == null) return null;
            put(json, "rotation", rot);
        }
        put(json, "tracking", anchor.tracking());
        if (anchor.updatedAtMs() != null && anchor.updatedAtMs() >= 0L) {
            put(json, "updatedAtMs", anchor.updatedAtMs());
        }
        return json;
    }

    private static JSONObject depthSummaryToJson(DepthSummary depth) {
        if (depth == null) return null;
        if (depth.nearM() != null && !isValidDepthMeters(depth.nearM())) {
            return null;
        }
        if (depth.farM() != null && !isValidDepthMeters(depth.farM())) {
            return null;
        }
        if (depth.nearM() != null && depth.farM() != null && depth.nearM() > depth.farM()) {
            return null;
        }
        if (depth.confidence() != null
                && (!Double.isFinite(depth.confidence())
                    || depth.confidence() < 0.0
                    || depth.confidence() > 1.0)) {
            return null;
        }

        JSONObject json = new JSONObject();
        put(json, "available", depth.available());
        if (depth.nearM() != null) {
            put(json, "nearM", round4(depth.nearM()));
        }
        if (depth.farM() != null) {
            put(json, "farM", round4(depth.farM()));
        }
        if (depth.confidence() != null) {
            put(json, "confidence", round4(depth.confidence()));
        }
        return json;
    }

    private static boolean isValidDepthMeters(Double value) {
        return value != null && Double.isFinite(value) && value >= 0.0 && value <= MAX_DEPTH_M;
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

    private static double round4(double value) {
        double rounded = Math.round(value * 10_000.0) / 10_000.0;
        return rounded == 0.0 ? 0.0 : rounded;
    }

    private static double clamp(double value, double min, double max) {
        return Math.max(min, Math.min(max, value));
    }
}
