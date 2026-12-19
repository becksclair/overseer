package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class CameraPoseMathTest {
    private static final double EPS = 1e-4;

    /** Builds a row-major rotation matrix from device axes expressed in ENU each as [E, N, U]. */
    private static float[] matrix(double[] xDev, double[] yDev, double[] zDev) {
        return new float[] {
            (float) xDev[0], (float) yDev[0], (float) zDev[0],
            (float) xDev[1], (float) yDev[1], (float) zDev[1],
            (float) xDev[2], (float) yDev[2], (float) zDev[2],
        };
    }

    private static double[] unit(double e, double n, double u) {
        double norm = Math.sqrt(e * e + n * n + u * u);
        return new double[] {e / norm, n / norm, u / norm};
    }

    private static double[] cross(double[] a, double[] b) {
        return new double[] {
            a[1] * b[2] - a[2] * b[1],
            a[2] * b[0] - a[0] * b[2],
            a[0] * b[1] - a[1] * b[0],
        };
    }

    /** Right-handed device frame with +Y_dev up and +Z_dev along the given ENU direction. */
    private static float[] uprightWithZ(double[] zDev) {
        double[] yDev = {0.0, 0.0, 1.0};
        double[] xDev = cross(yDev, zDev);
        return matrix(xDev, yDev, zDev);
    }

    private static double deg(double value) {
        return Math.toDegrees(value);
    }

    @Test
    public void portraitRearCameraFacingNorth() {
        float[] r = matrix(new double[] {1, 0, 0}, new double[] {0, 0, 1}, new double[] {0, -1, 0});
        CameraPoseMath.Orientation o = CameraPoseMath.fromRotationMatrix(r, 0, "environment");
        assertEquals(0.0, o.headingDeg(), EPS);
        assertEquals(0.0, o.pitchDeg(), EPS);
        assertEquals(0.0, o.rollDeg(), EPS);
    }

    @Test
    public void portraitFrontCameraFacesOppositeDirection() {
        float[] r = matrix(new double[] {1, 0, 0}, new double[] {0, 0, 1}, new double[] {0, -1, 0});
        CameraPoseMath.Orientation o = CameraPoseMath.fromRotationMatrix(r, 0, "user");
        assertEquals(180.0, o.headingDeg(), EPS);
        assertEquals(0.0, o.pitchDeg(), EPS);
        assertEquals(0.0, o.rollDeg(), EPS);
    }

    @Test
    public void rearCameraFacingEastHasHeading90() {
        // Rear optical axis -Z_dev = East => Z_dev = West.
        float[] r = uprightWithZ(new double[] {-1, 0, 0});
        CameraPoseMath.Orientation o = CameraPoseMath.fromRotationMatrix(r, 0, "environment");
        assertEquals(90.0, o.headingDeg(), EPS);
        assertEquals(0.0, o.pitchDeg(), EPS);
        assertEquals(0.0, o.rollDeg(), EPS);
    }

    @Test
    public void frontCameraOnDeskStandPitchedUp25HeadingSouth() {
        double lean = Math.toRadians(25.0);
        // Phone upright facing South (+Z_dev toward user).
        double[] xDev = {1, 0, 0};
        double[] yDev = {0, Math.sin(lean), Math.cos(lean)};
        double[] zDev = {0, -Math.cos(lean), Math.sin(lean)};
        float[] r = matrix(xDev, yDev, zDev);

        CameraPoseMath.Orientation front = CameraPoseMath.fromRotationMatrix(r, 0, "user");
        assertEquals(180.0, front.headingDeg(), EPS);
        assertEquals(25.0, front.pitchDeg(), EPS);
        assertEquals(0.0, front.rollDeg(), EPS);

        CameraPoseMath.Orientation rear = CameraPoseMath.fromRotationMatrix(r, 0, "environment");
        assertEquals(0.0, rear.headingDeg(), EPS);
        assertEquals(-25.0, rear.pitchDeg(), EPS);
        assertEquals(0.0, rear.rollDeg(), EPS);
    }

    @Test
    public void clockwiseTiltGivesOppositeRollSignsForRearAndUnmirroredFrontCamera() {
        double tilt = Math.toRadians(20.0);
        // Upright portrait facing South (rear faces North). Top of phone tilts toward +X_dev (East).
        double[] xDev = {Math.cos(tilt), 0, -Math.sin(tilt)};
        double[] yDev = {Math.sin(tilt), 0, Math.cos(tilt)};
        double[] zDev = {0, -1, 0};
        float[] r = matrix(xDev, yDev, zDev);

        CameraPoseMath.Orientation rear = CameraPoseMath.fromRotationMatrix(r, 0, "environment");
        assertEquals(20.0, rear.rollDeg(), EPS);

        // In MediaPipe's unmirrored front-camera frame (+X_cam = -r_scr), the same physical tilt
        // rotates the camera CCW (-20 deg) so camToWorld = Rx(pitch) * Rz(-roll) cancels it to 0.
        CameraPoseMath.Orientation front = CameraPoseMath.fromRotationMatrix(r, 0, "user");
        assertEquals(-20.0, front.rollDeg(), EPS);
    }

    @Test
    public void levelLandscapeRotations90And270ReportZeroRoll() {
        // ROTATION_90: phone rotated 90 deg CCW -> +X_dev points Up, +Y_dev points West, +Z_dev South.
        float[] rot90 = matrix(new double[] {0, 0, 1}, new double[] {-1, 0, 0}, new double[] {0, -1, 0});
        CameraPoseMath.Orientation rear90 = CameraPoseMath.fromRotationMatrix(rot90, 90, "environment");
        assertEquals(0.0, rear90.headingDeg(), EPS);
        assertEquals(0.0, rear90.pitchDeg(), EPS);
        assertEquals(0.0, rear90.rollDeg(), EPS);
        CameraPoseMath.Orientation front90 = CameraPoseMath.fromRotationMatrix(rot90, 90, "user");
        assertEquals(180.0, front90.headingDeg(), EPS);
        assertEquals(0.0, front90.pitchDeg(), EPS);
        assertEquals(0.0, front90.rollDeg(), EPS);

        // ROTATION_270: phone rotated 90 deg CW -> -X_dev points Up, +Y_dev points East, +Z_dev South.
        float[] rot270 = matrix(new double[] {0, 0, -1}, new double[] {1, 0, 0}, new double[] {0, -1, 0});
        CameraPoseMath.Orientation rear270 = CameraPoseMath.fromRotationMatrix(rot270, 270, "environment");
        assertEquals(0.0, rear270.headingDeg(), EPS);
        assertEquals(0.0, rear270.pitchDeg(), EPS);
        assertEquals(0.0, rear270.rollDeg(), EPS);
    }

    @Test
    public void displayRotationRotatesImageAxesRelativeToGravity() {
        float[] r = matrix(new double[] {1, 0, 0}, new double[] {0, 0, 1}, new double[] {0, -1, 0});
        int[] rotations = {0, 90, 180, 270};
        double[] expectedRolls = {0.0, 90.0, -180.0, -90.0};
        for (int i = 0; i < rotations.length; i++) {
            CameraPoseMath.Orientation rear =
                CameraPoseMath.fromRotationMatrix(r, rotations[i], "environment");
            assertEquals(0.0, rear.headingDeg(), EPS);
            assertEquals(0.0, rear.pitchDeg(), EPS);
            assertEquals(expectedRolls[i], rear.rollDeg(), EPS);
        }
    }

    @Test
    public void displayRotationNormalizesToQuadrants() {
        float[] r = matrix(new double[] {1, 0, 0}, new double[] {0, 0, 1}, new double[] {0, -1, 0});
        assertEquals(0.0, CameraPoseMath.fromRotationMatrix(r, 45, "environment").rollDeg(), EPS);
        assertEquals(0.0, CameraPoseMath.fromRotationMatrix(r, 100, "environment").rollDeg(), EPS);
        assertEquals(0.0, CameraPoseMath.fromRotationMatrix(r, -45, "environment").rollDeg(), EPS);
        // Multiples of 90 wrap into the nearest valid quadrant: -270 -> 90, 540 -> 180, 630 -> 270.
        assertEquals(90.0, CameraPoseMath.fromRotationMatrix(r, -270, "environment").rollDeg(), EPS);
        assertEquals(-180.0, CameraPoseMath.fromRotationMatrix(r, 540, "environment").rollDeg(), EPS);
        assertEquals(-90.0, CameraPoseMath.fromRotationMatrix(r, 630, "environment").rollDeg(), EPS);
    }

    @Test
    public void flatOnTableUsesHeadingFallbackAndZeroRoll() {
        // Screen up, top of phone pointing North: X_dev=East, Y_dev=North, Z_dev=Up.
        float[] r = matrix(new double[] {1, 0, 0}, new double[] {0, 1, 0}, new double[] {0, 0, 1});

        CameraPoseMath.Orientation front = CameraPoseMath.fromRotationMatrix(r, 0, "user");
        assertEquals(90.0, front.pitchDeg(), EPS);
        assertEquals(180.0, front.headingDeg(), EPS);
        assertEquals(0.0, front.rollDeg(), EPS);

        CameraPoseMath.Orientation rear = CameraPoseMath.fromRotationMatrix(r, 0, "environment");
        assertEquals(-90.0, rear.pitchDeg(), EPS);
        assertEquals(0.0, rear.headingDeg(), EPS);
        assertEquals(0.0, rear.rollDeg(), EPS);
    }

    @Test
    public void rejectsMissingOrInvalidRotationMatrix() {
        assertThrows(IllegalArgumentException.class,
            () -> CameraPoseMath.fromRotationMatrix(null, 0, "user"));
        assertThrows(IllegalArgumentException.class,
            () -> CameraPoseMath.fromRotationMatrix(new float[8], 0, "user"));
        float[] nonFinite = new float[9];
        nonFinite[0] = Float.NaN;
        assertThrows(IllegalArgumentException.class,
            () -> CameraPoseMath.fromRotationMatrix(nonFinite, 0, "user"));
    }

    @Test
    public void angularVelocityIsMagnitudeInDegreesPerSecond() {
        assertEquals(0.0, CameraPoseMath.angularVelocityDegPerSec(0, 0, 0), 0.0);
        assertEquals(90.0, CameraPoseMath.angularVelocityDegPerSec(0, 0, Math.toRadians(90.0)), EPS);
        assertEquals(deg(5.0), CameraPoseMath.angularVelocityDegPerSec(3.0, 4.0, 0.0), EPS);
        assertEquals(0.0, CameraPoseMath.angularVelocityDegPerSec(Double.NaN, 0, 0), 0.0);
        assertEquals(0.0, CameraPoseMath.angularVelocityDegPerSec(0, Double.POSITIVE_INFINITY, 0), 0.0);
    }

    @Test
    public void normalizeHeadingWrapsIntoHalfOpenRange() {
        assertEquals(0.0, CameraPoseMath.normalizeHeadingDeg(0.0), 0.0);
        assertEquals(0.0, CameraPoseMath.normalizeHeadingDeg(360.0), 0.0);
        assertEquals(0.0, CameraPoseMath.normalizeHeadingDeg(-360.0), 0.0);
        assertEquals(270.0, CameraPoseMath.normalizeHeadingDeg(-90.0), 0.0);
        assertEquals(10.0, CameraPoseMath.normalizeHeadingDeg(370.0), 0.0);
        assertEquals(350.0, CameraPoseMath.normalizeHeadingDeg(-10.0), 0.0);
        assertTrue(Double.isNaN(CameraPoseMath.normalizeHeadingDeg(Double.NaN)));
        assertTrue(Double.isNaN(CameraPoseMath.normalizeHeadingDeg(Double.POSITIVE_INFINITY)));
    }

    @Test
    public void serializesPoseJsonWithRoundingAndOmittedNulls() throws Exception {
        CameraPoseMath.LocationFix location = new CameraPoseMath.LocationFix(
            41.456789, -2.345678, 12.5, 650.0, 5.126, "gps", 1200L);
        CameraPoseMath.FramePoseSnapshot snapshot = new CameraPoseMath.FramePoseSnapshot(
            "user", 359.996, 12.345, -3.456, 45.678, location);

        JSONObject json = CameraPoseMath.toPoseJson(snapshot);
        assertEquals("user", json.getString("facing"));
        assertEquals(0.0, json.getDouble("headingDeg"), 0.0);
        assertEquals(12.35, json.getDouble("pitchDeg"), 0.0);
        assertEquals(-3.46, json.getDouble("rollDeg"), 0.0);
        assertEquals(45.68, json.getDouble("angularVelDegPerSec"), 0.0);

        JSONObject loc = json.getJSONObject("location");
        assertEquals(41.456789, loc.getDouble("latitude"), 1e-9);
        assertEquals(-2.345678, loc.getDouble("longitude"), 1e-9);
        assertEquals(12.5, loc.getDouble("accuracyM"), 0.0);
        assertEquals(650.0, loc.getDouble("altitudeM"), 0.0);
        assertEquals(5.13, loc.getDouble("headingAccuracyDeg"), 0.0);
        assertEquals("gps", loc.getString("source"));
        assertEquals(1200L, loc.getLong("ageMs"));

        // All-optional fields null/omitted.
        CameraPoseMath.FramePoseSnapshot sparse = new CameraPoseMath.FramePoseSnapshot(
            null, null, Double.NaN, 0.0, Double.POSITIVE_INFINITY,
            new CameraPoseMath.LocationFix(10.0, 20.0, null, null, null, "vps", null));
        JSONObject sparseJson = CameraPoseMath.toPoseJson(sparse);
        assertFalse(sparseJson.has("facing"));
        assertFalse(sparseJson.has("headingDeg"));
        assertFalse(sparseJson.has("pitchDeg"));
        assertEquals(0.0, sparseJson.getDouble("rollDeg"), 0.0);
        assertFalse(sparseJson.has("angularVelDegPerSec"));
        JSONObject sparseLoc = sparseJson.getJSONObject("location");
        assertFalse(sparseLoc.has("accuracyM"));
        assertFalse(sparseLoc.has("altitudeM"));
        assertFalse(sparseLoc.has("headingAccuracyDeg"));
        assertFalse(sparseLoc.has("ageMs"));
        assertEquals("vps", sparseLoc.getString("source"));
    }

    @Test
    public void omitsInvalidFacingAndLocationSource() {
        CameraPoseMath.FramePoseSnapshot snapshot = new CameraPoseMath.FramePoseSnapshot(
            "front", null, null, null, null,
            new CameraPoseMath.LocationFix(10.0, 20.0, null, null, null, "unknown", null));
        JSONObject json = CameraPoseMath.toPoseJson(snapshot);
        assertFalse(json.has("facing"));
        assertFalse(json.has("location"));
        assertEquals(0, CameraPoseMath.toPoseJson(null).length());
    }

    @Test
    public void clampsAndDropsOutOfSchemaPoseAndLocationFields() throws Exception {
        CameraPoseMath.FramePoseSnapshot stale = new CameraPoseMath.FramePoseSnapshot(
            "environment", 10.0, 120.0, -250.0, 5_000.0,
            new CameraPoseMath.LocationFix(41.0, -2.0, 10.0, 100.0, 5.0, "gps", 86_400_001L));
        JSONObject staleJson = CameraPoseMath.toPoseJson(stale);
        assertEquals(90.0, staleJson.getDouble("pitchDeg"), 0.0);
        assertEquals(-180.0, staleJson.getDouble("rollDeg"), 0.0);
        assertEquals(3_600.0, staleJson.getDouble("angularVelDegPerSec"), 0.0);
        assertFalse(staleJson.has("location"));

        CameraPoseMath.FramePoseSnapshot badCoords = new CameraPoseMath.FramePoseSnapshot(
            "environment", null, null, null, null,
            new CameraPoseMath.LocationFix(95.0, 0.0, 5.0, 10.0, 5.0, "gps", 500L));
        assertFalse(CameraPoseMath.toPoseJson(badCoords).has("location"));

        CameraPoseMath.FramePoseSnapshot badOptionals = new CameraPoseMath.FramePoseSnapshot(
            "environment", null, null, null, null,
            new CameraPoseMath.LocationFix(41.0, -2.0, 200_000.0, -2_000.0, 200.0, "gps", 500L));
        JSONObject optLoc = CameraPoseMath.toPoseJson(badOptionals).getJSONObject("location");
        assertFalse(optLoc.has("accuracyM"));
        assertFalse(optLoc.has("altitudeM"));
        assertFalse(optLoc.has("headingAccuracyDeg"));
        assertEquals(500L, optLoc.getLong("ageMs"));
    }

    @Test
    public void poseTrackJsonLineMatchesExpectedShapeAndIsSingleLine() throws Exception {
        CameraPoseMath.FramePoseSnapshot snapshot = new CameraPoseMath.FramePoseSnapshot(
            "environment", 123.456, -5.678, 1.234, 2.5, null);
        String line = CameraPoseMath.toPoseTrackJsonLine(1500L, snapshot);
        assertFalse(line.contains("\n"));
        assertFalse(line.contains("\r"));

        JSONObject parsed = new JSONObject(line);
        assertEquals(1500L, parsed.getLong("atMs"));
        JSONObject pose = parsed.getJSONObject("pose");
        assertEquals("environment", pose.getString("facing"));
        assertEquals(123.46, pose.getDouble("headingDeg"), 0.0);
        assertEquals(-5.68, pose.getDouble("pitchDeg"), 0.0);
        assertEquals(1.23, pose.getDouble("rollDeg"), 0.0);
        assertEquals(2.5, pose.getDouble("angularVelDegPerSec"), 0.0);
        assertFalse(pose.has("location"));
        assertFalse(pose.has("world"));
        assertFalse(pose.has("planes"));
        assertFalse(pose.has("anchors"));
        assertFalse(pose.has("depth"));
    }

    @Test
    public void serializesOptionalArExtensionsMatchingFramePoseSchema() throws Exception {
        CameraPoseMath.WorldPose world = CameraPoseMath.WorldPose.fromArCorePose(
            new float[] {0.12346f, 1.4567f, -0.8912f},
            new float[] {0.0f, 0.0f, 0.0f, 2.0f},
            "normal",
            "arcore-geospatial"
        );
        CameraPoseMath.SpatialPlane table = new CameraPoseMath.SpatialPlane(
            "  plane-1\u202E\t\n ",
            "horizontal",
            new CameraPoseMath.Vec3(0.0, -0.75, -1.25),
            new CameraPoseMath.Quat(0.0, 0.0, 0.0, 1.0),
            new CameraPoseMath.HalfExtents2D(0.6, 0.4),
            "normal",
            42_100L
        );
        CameraPoseMath.SpatialPlane wall = new CameraPoseMath.SpatialPlane(
            "plane-2",
            "vertical",
            new CameraPoseMath.Vec3(1.5, 0.2, -2.0),
            null,
            "limited"
        );
        CameraPoseMath.SpatialAnchor mug = new CameraPoseMath.SpatialAnchor(
            "anchor-1",
            "coffee\u0007\nmug ",
            new CameraPoseMath.Vec3(0.25, -0.7, -1.1),
            new CameraPoseMath.Quat(0.0, 0.0, 0.0, 1.0),
            "normal",
            42_200L
        );
        CameraPoseMath.SpatialAnchor simple = new CameraPoseMath.SpatialAnchor(
            "anchor-2",
            null,
            new CameraPoseMath.Vec3(-0.5, 0.1, -2.0),
            "limited"
        );
        CameraPoseMath.DepthSummary depth = new CameraPoseMath.DepthSummary(
            true, 0.451, 4.2, 0.875
        );

        CameraPoseMath.FramePoseSnapshot snapshot = new CameraPoseMath.FramePoseSnapshot(
            "environment",
            90.0,
            -10.0,
            0.0,
            1.5,
            null,
            world,
            Arrays.asList(table, wall),
            Arrays.asList(mug, simple),
            depth
        );

        JSONObject json = CameraPoseMath.toPoseJson(snapshot);
        assertEquals("environment", json.getString("facing"));
        assertFalse(json.has("worldPose"));

        JSONObject wp = json.getJSONObject("world");
        assertEquals("world", wp.getString("frame"));
        assertEquals("arcore-geospatial", wp.getString("source"));
        assertEquals("normal", wp.getString("tracking"));
        assertEquals(0.1235, wp.getJSONObject("positionM").getDouble("x"), EPS);
        assertEquals(1.4567, wp.getJSONObject("positionM").getDouble("y"), EPS);
        assertEquals(-0.8912, wp.getJSONObject("positionM").getDouble("z"), EPS);
        assertEquals(0.0, wp.getJSONObject("rotation").getDouble("x"), EPS);
        assertEquals(1.0, wp.getJSONObject("rotation").getDouble("w"), EPS);

        JSONArray planes = json.getJSONArray("planes");
        assertEquals(2, planes.length());
        JSONObject p0 = planes.getJSONObject(0);
        assertEquals("plane-1", p0.getString("id"));
        assertEquals("horizontal", p0.getString("type"));
        assertEquals(-0.75, p0.getJSONObject("positionM").getDouble("y"), EPS);
        assertEquals(1.0, p0.getJSONObject("rotation").getDouble("w"), EPS);
        assertEquals(0.6, p0.getJSONObject("halfExtentsM").getDouble("x"), EPS);
        assertEquals(0.4, p0.getJSONObject("halfExtentsM").getDouble("z"), EPS);
        assertEquals("normal", p0.getString("tracking"));
        assertEquals(42_100L, p0.getLong("updatedAtMs"));
        JSONObject p1 = planes.getJSONObject(1);
        assertEquals("plane-2", p1.getString("id"));
        assertEquals("vertical", p1.getString("type"));
        assertEquals("limited", p1.getString("tracking"));
        assertFalse(p1.has("rotation"));
        assertFalse(p1.has("halfExtentsM"));

        JSONArray anchors = json.getJSONArray("anchors");
        assertEquals(2, anchors.length());
        JSONObject a0 = anchors.getJSONObject(0);
        assertEquals("anchor-1", a0.getString("id"));
        assertEquals("coffee mug", a0.getString("label"));
        assertEquals(0.25, a0.getJSONObject("positionM").getDouble("x"), EPS);
        assertEquals(1.0, a0.getJSONObject("rotation").getDouble("w"), EPS);
        assertEquals("normal", a0.getString("tracking"));
        assertEquals(42_200L, a0.getLong("updatedAtMs"));
        JSONObject a1 = anchors.getJSONObject(1);
        assertEquals("anchor-2", a1.getString("id"));
        assertEquals("limited", a1.getString("tracking"));
        assertFalse(a1.has("label"));
        assertFalse(a1.has("rotation"));

        JSONObject d = json.getJSONObject("depth");
        assertTrue(d.getBoolean("available"));
        assertEquals(0.451, d.getDouble("nearM"), EPS);
        assertEquals(4.2, d.getDouble("farM"), EPS);
        assertEquals(0.875, d.getDouble("confidence"), EPS);
    }

    @Test
    public void capsPlanesAndAnchorsAt32BoundsTextAndAllowsUnavailableDepth() throws Exception {
        java.util.List<CameraPoseMath.SpatialPlane> manyPlanes = new java.util.ArrayList<>();
        java.util.List<CameraPoseMath.SpatialAnchor> manyAnchors = new java.util.ArrayList<>();
        String longSuffix = "x".repeat(80);
        for (int i = 0; i < 40; i++) {
            manyPlanes.add(new CameraPoseMath.SpatialPlane(
                "plane-" + i + "-" + longSuffix,
                "other",
                new CameraPoseMath.Vec3(i, 0, 0),
                null,
                "normal"
            ));
            manyAnchors.add(new CameraPoseMath.SpatialAnchor(
                "anchor-" + i,
                "label-" + i + "-" + longSuffix,
                new CameraPoseMath.Vec3(0, i, 0),
                "normal"
            ));
        }

        CameraPoseMath.FramePoseSnapshot snapshot = new CameraPoseMath.FramePoseSnapshot(
            "environment", 0.0, 0.0, 0.0, 0.0, null, null,
            manyPlanes, manyAnchors, new CameraPoseMath.DepthSummary(false, null, null, null)
        );
        JSONObject json = CameraPoseMath.toPoseJson(snapshot);
        JSONArray planes = json.getJSONArray("planes");
        JSONArray anchors = json.getJSONArray("anchors");
        assertEquals(32, planes.length());
        assertEquals(64, planes.getJSONObject(0).getString("id").length());
        assertEquals(32, anchors.length());
        assertEquals(64, anchors.getJSONObject(0).getString("label").length());
        JSONObject depth = json.getJSONObject("depth");
        assertFalse(depth.getBoolean("available"));
        assertFalse(depth.has("nearM"));
        assertFalse(depth.has("farM"));
    }

    @Test
    public void omitsInvalidOrEmptyArFieldsWithoutBreakingBasePose() throws Exception {
        CameraPoseMath.WorldPose badPose = new CameraPoseMath.WorldPose(
            "world",
            new CameraPoseMath.Vec3(0.0, 0.0, 0.0),
            new CameraPoseMath.Quat(0.0, 0.0, 0.0, 0.0),
            "normal",
            "arcore-geospatial",
            null,
            null
        );
        List<CameraPoseMath.SpatialPlane> badPlanes = Arrays.asList(
            new CameraPoseMath.SpatialPlane("p1", "diagonal", new CameraPoseMath.Vec3(0, 0, 0), null, "normal"),
            new CameraPoseMath.SpatialPlane(
                "p2", "horizontal", new CameraPoseMath.Vec3(0, 0, 0),
                new CameraPoseMath.HalfExtents2D(-1, 1), "normal"),
            new CameraPoseMath.SpatialPlane(" ", "vertical", new CameraPoseMath.Vec3(0, 0, 0), null, "normal")
        );
        List<CameraPoseMath.SpatialAnchor> badAnchors = Arrays.asList(
            new CameraPoseMath.SpatialAnchor(" ", "blank", new CameraPoseMath.Vec3(0, 0, 0), "normal"),
            new CameraPoseMath.SpatialAnchor("a1", "nan", new CameraPoseMath.Vec3(Double.NaN, 0, 0), "normal"),
            new CameraPoseMath.SpatialAnchor("a2", "bad-track", new CameraPoseMath.Vec3(0, 0, 0), "unknown")
        );
        CameraPoseMath.DepthSummary badDepth = new CameraPoseMath.DepthSummary(
            true, 5.0, 1.0, 0.5
        );

        CameraPoseMath.FramePoseSnapshot snapshot = new CameraPoseMath.FramePoseSnapshot(
            "environment", 45.0, 0.0, 0.0, 0.0, null, badPose, badPlanes, badAnchors, badDepth
        );
        JSONObject json = CameraPoseMath.toPoseJson(snapshot);
        assertEquals(45.0, json.getDouble("headingDeg"), EPS);
        assertFalse(json.has("world"));
        assertFalse(json.has("planes"));
        assertFalse(json.has("anchors"));
        assertFalse(json.has("depth"));

        // Empty lists are omitted too.
        CameraPoseMath.FramePoseSnapshot emptyLists = new CameraPoseMath.FramePoseSnapshot(
            "user", null, null, null, null, null, null,
            Collections.emptyList(), Collections.emptyList(), null
        );
        JSONObject emptyJson = CameraPoseMath.toPoseJson(emptyLists);
        assertFalse(emptyJson.has("planes"));
        assertFalse(emptyJson.has("anchors"));

        assertThrows(IllegalArgumentException.class,
            () -> CameraPoseMath.WorldPose.fromArCorePose(new float[2], new float[4], "normal"));
        assertThrows(IllegalArgumentException.class,
            () -> CameraPoseMath.WorldPose.fromArCorePose(new float[3], new float[3], "normal"));
    }
}
