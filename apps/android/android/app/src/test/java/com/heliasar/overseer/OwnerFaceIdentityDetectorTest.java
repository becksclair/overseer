package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public final class OwnerFaceIdentityDetectorTest {

    private static byte[] makeSolidNv21(int width, int height, int yVal, int uVal, int vVal) {
        int ySize = width * height;
        byte[] nv21 = new byte[ySize + ySize / 2];
        Arrays.fill(nv21, 0, ySize, (byte) yVal);
        for (int i = ySize; i < nv21.length; i += 2) {
            nv21[i] = (byte) vVal;
            nv21[i + 1] = (byte) uVal;
        }
        return nv21;
    }

    private static byte[] makeTwoRegionNv21(
        int width,
        int height,
        int leftY,
        int rightY
    ) {
        int ySize = width * height;
        byte[] nv21 = new byte[ySize + ySize / 2];
        for (int row = 0; row < height; row++) {
            for (int col = 0; col < width; col++) {
                nv21[row * width + col] = (byte) (col < width / 2 ? leftY : rightY);
            }
        }
        // Neutral chroma (U=128, V=128) -> R = G = B = Y.
        Arrays.fill(nv21, ySize, nv21.length, (byte) 128);
        return nv21;
    }

    @Test
    public void zeroAndOneFaceStayCompletelyIdle() {
        byte[] nv21 = makeSolidNv21(160, 120, 180, 128, 128);
        assertNull(
            OwnerFaceIdentityDetector.evaluateAndAlignNv21(
                Collections.emptyList(), nv21, 160, 120, 0, 100L
            )
        );

        OwnerFaceIdentityDetector.DetectedFaceInput oneFace =
            new OwnerFaceIdentityDetector.DetectedFaceInput(
                20, 20, 80, 90, null, null, null, null, null
            );
        assertNull(
            OwnerFaceIdentityDetector.evaluateAndAlignNv21(
                List.of(oneFace), nv21, 160, 120, 0, 200L
            )
        );

        // One valid face + one degenerate/off-screen face still stays idle (< 2 valid faces).
        OwnerFaceIdentityDetector.DetectedFaceInput offScreen =
            new OwnerFaceIdentityDetector.DetectedFaceInput(
                -50, 10, -10, 60, null, null, null, null, null
            );
        OwnerFaceIdentityDetector.DetectedFaceInput zeroArea =
            new OwnerFaceIdentityDetector.DetectedFaceInput(
                40, 40, 40, 80, null, null, null, null, null
            );
        assertNull(
            OwnerFaceIdentityDetector.evaluateAndAlignNv21(
                List.of(oneFace, offScreen, zeroArea), nv21, 160, 120, 0, 250L
            )
        );
    }

    @Test
    public void similarityTransformAlignsSourceKeypointsToArcFaceTemplate() {
        double scale = 2.0;
        double angle = Math.PI / 10.0;
        double cos = Math.cos(angle);
        double sin = Math.sin(angle);
        double tx = 120.0;
        double ty = 60.0;

        OwnerFaceIdentityDetector.Point2[] source =
            new OwnerFaceIdentityDetector.Point2[OwnerFaceIdentityDetector.ARCFACE_112_TEMPLATE.length];
        for (int i = 0; i < source.length; i++) {
            OwnerFaceIdentityDetector.Point2 t = OwnerFaceIdentityDetector.ARCFACE_112_TEMPLATE[i];
            source[i] = new OwnerFaceIdentityDetector.Point2(
                (t.x() * cos - t.y() * sin) * scale + tx,
                (t.x() * sin + t.y() * cos) * scale + ty
            );
        }

        OwnerFaceIdentityDetector.Affine2D affine =
            OwnerFaceIdentityDetector.computeSimilarityTransform112(source);
        OwnerFaceIdentityDetector.Affine2D inverse =
            OwnerFaceIdentityDetector.invertAffine(affine);

        for (int i = 0; i < source.length; i++) {
            OwnerFaceIdentityDetector.Point2 mapped =
                OwnerFaceIdentityDetector.applyAffine(affine, source[i].x(), source[i].y());
            OwnerFaceIdentityDetector.Point2 expected =
                OwnerFaceIdentityDetector.ARCFACE_112_TEMPLATE[i];
            assertEquals(expected.x(), mapped.x(), 1e-4);
            assertEquals(expected.y(), mapped.y(), 1e-4);

            OwnerFaceIdentityDetector.Point2 roundTrip =
                OwnerFaceIdentityDetector.applyAffine(inverse, mapped.x(), mapped.y());
            assertEquals(source[i].x(), roundTrip.x(), 1e-4);
            assertEquals(source[i].y(), roundTrip.y(), 1e-4);
        }
    }

    @Test
    public void twoFacesEmitCanonicalBoxesSortedLargestFirstAndValid112RgbCrops() throws Exception {
        int width = 320;
        int height = 240;
        // Left half bright gray (Y=200), right half dark gray (Y=40), neutral UV -> R=G=B=Y.
        byte[] nv21 = makeTwoRegionNv21(width, height, 200, 40);

        // Smaller face on the left (area = 48*60 = 2880 px^2), larger face on the right (area = 96*120 = 11520 px^2).
        OwnerFaceIdentityDetector.DetectedFaceInput smallLeft =
            new OwnerFaceIdentityDetector.DetectedFaceInput(
                32, 60, 80, 120,
                new OwnerFaceIdentityDetector.Point2(46, 82), // subject right eye (viewer left)
                new OwnerFaceIdentityDetector.Point2(66, 82), // subject left eye (viewer right)
                new OwnerFaceIdentityDetector.Point2(56, 94), // nose
                new OwnerFaceIdentityDetector.Point2(48, 106), // mouth right (viewer left)
                new OwnerFaceIdentityDetector.Point2(64, 106) // mouth left (viewer right)
            );
        OwnerFaceIdentityDetector.DetectedFaceInput largeRight =
            new OwnerFaceIdentityDetector.DetectedFaceInput(
                192, 48, 288, 168,
                // Deliberately test fallback when some landmarks are missing/occluded.
                new OwnerFaceIdentityDetector.Point2(222, 92),
                new OwnerFaceIdentityDetector.Point2(258, 92),
                null,
                null,
                null
            );

        OwnerFaceIdentityDetector.IdentityHintResult result =
            OwnerFaceIdentityDetector.evaluateAndAlignNv21(
                List.of(smallLeft, largeRight),
                nv21,
                width,
                height,
                0,
                1_500L
            );

        assertNotNull(result);
        assertEquals(2, result.faceCount());
        assertEquals(1_500L, result.atMs());
        assertEquals(2, result.boxes().size());
        assertEquals(2, result.cropsRgb112().size());

        // Largest face (right) sorted first, smaller face (left) second.
        OwnerFaceIdentityDetector.NormalizedBox firstBox = result.boxes().get(0);
        OwnerFaceIdentityDetector.NormalizedBox secondBox = result.boxes().get(1);
        assertEquals(192.0 / 320.0, firstBox.xMin(), 1e-4);
        assertEquals(48.0 / 240.0, firstBox.yMin(), 1e-4);
        assertEquals(288.0 / 320.0, firstBox.xMax(), 1e-4);
        assertEquals(168.0 / 240.0, firstBox.yMax(), 1e-4);
        assertEquals(32.0 / 320.0, secondBox.xMin(), 1e-4);
        assertEquals(80.0 / 320.0, secondBox.xMax(), 1e-4);

        // Verify JSON wire format uses canonical { xMin, yMin, xMax, yMax } and includes cropsRgb112.
        JSONObject json = result.toJsonObject("cam-android-1");
        assertEquals("cam-android-1", json.getString("cameraId"));
        assertEquals(2, json.getInt("faceCount"));
        assertEquals(1_500L, json.getLong("atMs"));
        JSONArray boxesJson = json.getJSONArray("boxes");
        JSONObject box0Json = boxesJson.getJSONObject(0);
        assertTrue(box0Json.has("xMin"));
        assertTrue(box0Json.has("yMin"));
        assertTrue(box0Json.has("xMax"));
        assertTrue(box0Json.has("yMax"));
        assertFalse(box0Json.has("width"));
        assertFalse(box0Json.has("height"));

        // Decode base64 crops with JDK Base64 to verify RFC 4648 parity and 112x112x3 RGB pixel content.
        byte[] rightCrop = Base64.getDecoder().decode(result.cropsRgb112().get(0));
        byte[] leftCrop = Base64.getDecoder().decode(result.cropsRgb112().get(1));
        assertEquals(OwnerFaceIdentityDetector.FACE_CROP_RGB_BYTES, rightCrop.length);
        assertEquals(OwnerFaceIdentityDetector.FACE_CROP_RGB_BYTES, leftCrop.length);

        // Sample center pixel (56, 56): right face sits in Y=40 region, left face sits in Y=200 region.
        int centerOffset = (56 * 112 + 56) * 3;
        assertEquals(40, rightCrop[centerOffset] & 0xFF);
        assertEquals(40, rightCrop[centerOffset + 1] & 0xFF);
        assertEquals(40, rightCrop[centerOffset + 2] & 0xFF);

        assertEquals(200, leftCrop[centerOffset] & 0xFF);
        assertEquals(200, leftCrop[centerOffset + 1] & 0xFF);
        assertEquals(200, leftCrop[centerOffset + 2] & 0xFF);
    }

    @Test
    public void rotated90DegreeNv21MapsUprightBoxesAndCropsCorrectly() {
        // Raw sensor 240x320 rotated 90 deg CW -> upright 320x240.
        // In 90 deg CW: raw (rx, ry) -> upright (ux = rawH - 1 - ry, uy = rx).
        // So upright left half (ux < 160) comes from ry >= 160!
        int rawW = 240;
        int rawH = 320;
        int ySize = rawW * rawH;
        byte[] nv21 = new byte[ySize + ySize / 2];
        for (int ry = 0; ry < rawH; ry++) {
            for (int rx = 0; rx < rawW; rx++) {
                nv21[ry * rawW + rx] = (byte) (ry >= rawH / 2 ? 210 : 50);
            }
        }
        Arrays.fill(nv21, ySize, nv21.length, (byte) 128);

        OwnerFaceIdentityDetector.DetectedFaceInput faceLeft =
            new OwnerFaceIdentityDetector.DetectedFaceInput(
                20, 40, 120, 180, null, null, null, null, null
            );
        OwnerFaceIdentityDetector.DetectedFaceInput faceRight =
            new OwnerFaceIdentityDetector.DetectedFaceInput(
                200, 40, 290, 170, null, null, null, null, null
            );

        OwnerFaceIdentityDetector.IdentityHintResult result =
            OwnerFaceIdentityDetector.evaluateAndAlignNv21(
                List.of(faceLeft, faceRight), nv21, rawW, rawH, 90, 500L
            );
        assertNotNull(result);
        assertEquals(2, result.faceCount());

        // Left face is larger (100x140 vs 90x130) -> index 0, sits in upright ux < 160 -> Y=210.
        byte[] crop0 = Base64.getDecoder().decode(result.cropsRgb112().get(0));
        byte[] crop1 = Base64.getDecoder().decode(result.cropsRgb112().get(1));
        int centerOffset = (56 * 112 + 56) * 3;
        assertEquals(210, crop0[centerOffset] & 0xFF);
        assertEquals(50, crop1[centerOffset] & 0xFF);
    }

    @Test
    public void resolveFiveKeypointsCorrectsSwappedEyeAndMouthOrientation() {
        // Deliberately pass swapped eyes and swapped mouth corners; cross-product check restores viewer-left first.
        OwnerFaceIdentityDetector.DetectedFaceInput swapped =
            new OwnerFaceIdentityDetector.DetectedFaceInput(
                100, 100, 200, 220,
                new OwnerFaceIdentityDetector.Point2(170, 145), // wrong: larger x
                new OwnerFaceIdentityDetector.Point2(130, 145), // wrong: smaller x
                new OwnerFaceIdentityDetector.Point2(150, 168),
                new OwnerFaceIdentityDetector.Point2(166, 192), // wrong: larger x
                new OwnerFaceIdentityDetector.Point2(134, 192)  // wrong: smaller x
            );
        OwnerFaceIdentityDetector.Point2[] kp = OwnerFaceIdentityDetector.resolveFiveKeypoints(swapped);
        assertEquals(130.0, kp[0].x(), 1e-6);
        assertEquals(170.0, kp[1].x(), 1e-6);
        assertEquals(150.0, kp[2].x(), 1e-6);
        assertEquals(134.0, kp[3].x(), 1e-6);
        assertEquals(166.0, kp[4].x(), 1e-6);
    }

    @Test
    public void pureJavaBase64MatchesJdkBase64ForAllRemainders() {
        for (int len : new int[] { 0, 1, 2, 3, 4, 5, 37, 112 * 112 * 3 }) {
            byte[] data = new byte[len];
            for (int i = 0; i < len; i++) {
                data[i] = (byte) ((i * 31 + 7) & 0xFF);
            }
            String encoded = OwnerFaceIdentityDetector.encodeBase64(data);
            assertEquals(Base64.getEncoder().encodeToString(data), encoded);
        }
    }
}
