package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import com.google.mlkit.vision.face.FaceDetector;
import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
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
    public void noValidFaceIsAnExplicitLossWhileFailedDetectionIsNot() throws Exception {
        byte[] nv21 = makeSolidNv21(160, 120, 180, 128, 128);
        assertNull(OwnerFaceIdentityDetector.evaluateAndAlignNv21(null, nv21, 160, 120, 0, 100L));
        JSONObject empty = OwnerFaceIdentityDetector.evaluateAndAlignNv21(
            Collections.emptyList(), nv21, 160, 120, 0, 100L
        ).toJsonObject("camera");
        assertEquals(0, empty.getInt("faceCount"));
        assertEquals(0, empty.getJSONArray("boxes").length());
        assertFalse(empty.has("cropsRgb112"));
        var offScreen = new OwnerFaceIdentityDetector.DetectedFaceInput(
            -50, 10, -10, 60, null, null, null, null, null
        );
        var zeroArea = new OwnerFaceIdentityDetector.DetectedFaceInput(
            40, 40, 40, 80, null, null, null, null, null
        );
        assertEquals(0, OwnerFaceIdentityDetector.evaluateAndAlignNv21(
            List.of(offScreen, zeroArea), nv21, 160, 120, 0, 250L
        ).faceCount());
    }

    @Test
    public void soloFaceEmitsUprightBoxAndAlignedRgbCropAfter270DegreeRotation() throws Exception {
        byte[] nv21 = makeTwoRegionNv21(320, 240, 150, 40);
        for (int i = 320 * 240; i < nv21.length; i += 2) nv21[i] = (byte) 168;
        var face = new OwnerFaceIdentityDetector.DetectedFaceInput(
            60, 180, 180, 300, null, null, null, null, null
        );
        var result = OwnerFaceIdentityDetector.evaluateAndAlignNv21(
            List.of(face), nv21, 320, 240, 270, 200L
        );
        assertNotNull(result);
        JSONObject event = result.toJsonObject("solo-camera");
        assertEquals("solo-camera", event.getString("cameraId"));
        assertEquals(1, event.getInt("faceCount"));
        assertEquals(200L, event.getLong("atMs"));
        assertEquals(1, event.getJSONArray("boxes").length());
        JSONObject box = event.getJSONArray("boxes").getJSONObject(0);
        assertEquals(0.25, box.getDouble("xMin"), 1e-4);
        assertEquals(0.5625, box.getDouble("yMin"), 1e-4);
        assertEquals(1, event.getJSONArray("cropsRgb112").length());
        byte[] crop = Base64.getDecoder().decode(event.getJSONArray("cropsRgb112").getString(0));
        assertEquals(112 * 112 * 3, crop.length);
        int center = (56 * 112 + 56) * 3;
        assertEquals(206, crop[center] & 0xFF);
        assertEquals(121, crop[center + 1] & 0xFF);
        assertEquals(150, crop[center + 2] & 0xFF);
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

    private static FaceDetector fakeFaceDetector(AtomicInteger closeCount) {
        return (FaceDetector) Proxy.newProxyInstance(
            FaceDetector.class.getClassLoader(),
            new Class<?>[] { FaceDetector.class },
            (proxy, method, args) -> {
                if ("close".equals(method.getName())) {
                    closeCount.incrementAndGet();
                    return null;
                }
                if ("toString".equals(method.getName())) {
                    return "FakeFaceDetector";
                }
                if ("hashCode".equals(method.getName())) {
                    return System.identityHashCode(proxy);
                }
                if ("equals".equals(method.getName())) {
                    return proxy == args[0];
                }
                return null;
            }
        );
    }

    @Test
    public void concurrentCloseDuringEnsureVerifierClosesCreatedClientWithoutLeak() throws Exception {
        CountDownLatch factoryEntered = new CountDownLatch(1);
        CountDownLatch releaseFactory = new CountDownLatch(1);
        AtomicInteger factoryCalls = new AtomicInteger(0);
        AtomicInteger closeCount = new AtomicInteger(0);

        OwnerFaceIdentityDetector detector = new OwnerFaceIdentityDetector(() -> {
            factoryCalls.incrementAndGet();
            factoryEntered.countDown();
            try {
                assertTrue(releaseFactory.await(5, TimeUnit.SECONDS));
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            return fakeFaceDetector(closeCount);
        }, () -> fakeFaceDetector(closeCount));

        ExecutorService pool = Executors.newFixedThreadPool(2);
        try {
            Future<FaceDetector> ensureFuture = pool.submit(detector::ensureVerifier);
            assertTrue(factoryEntered.await(5, TimeUnit.SECONDS));

            Future<?> closeFuture = pool.submit(detector::close);
            // Wait briefly so close() sets the closed flag and contends on detectorLock.
            Thread.sleep(40);
            releaseFactory.countDown();

            assertNull(ensureFuture.get(5, TimeUnit.SECONDS));
            closeFuture.get(5, TimeUnit.SECONDS);

            assertEquals(1, factoryCalls.get());
            assertEquals(1, closeCount.get());

            assertNull(detector.ensureVerifier());
            detector.close();
            assertEquals(1, factoryCalls.get());
            assertEquals(1, closeCount.get());
        } finally {
            pool.shutdownNow();
        }
    }

    @Test
    public void closingDetectorOnSingleThreadExecutorRunsStrictlyAfterInFlightTask() throws Exception {
        AtomicInteger closeCount = new AtomicInteger(0);
        AtomicInteger closedDuringWork = new AtomicInteger(0);
        OwnerFaceIdentityDetector detector = new OwnerFaceIdentityDetector(
            () -> fakeFaceDetector(closeCount), () -> fakeFaceDetector(closeCount)
        );
        assertNotNull(detector.ensureVerifier());
        assertNotNull(detector.ensureLocator());

        CountDownLatch workStarted = new CountDownLatch(1);
        CountDownLatch releaseWork = new CountDownLatch(1);
        ExecutorService faceExecutor = Executors.newSingleThreadExecutor();
        try {
            faceExecutor.execute(() -> {
                workStarted.countDown();
                try {
                    assertTrue(releaseWork.await(5, TimeUnit.SECONDS));
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
                closedDuringWork.set(closeCount.get());
            });
            assertTrue(workStarted.await(5, TimeUnit.SECONDS));

            // Mirror LiveCameraSession.stop(): enqueue close() BEFORE shutdown().
            faceExecutor.execute(detector::close);
            faceExecutor.shutdown();

            // Still 0 closes while the in-flight task is active.
            assertEquals(0, closeCount.get());
            releaseWork.countDown();

            assertTrue(faceExecutor.awaitTermination(5, TimeUnit.SECONDS));
            assertEquals(0, closedDuringWork.get());
            assertEquals(2, closeCount.get());
        } finally {
            faceExecutor.shutdownNow();
        }
    }

    @Test
    public void degeneratePerFaceLandmarksEmitEmptyPlaceholderWithoutDroppingOtherFaces() {
        int width = 320;
        int height = 240;
        byte[] nv21 = makeTwoRegionNv21(width, height, 200, 40);

        // Larger face on right has all 5 landmarks collapsed to a single point (degenerate affine).
        OwnerFaceIdentityDetector.Point2 collapsed = new OwnerFaceIdentityDetector.Point2(240, 100);
        OwnerFaceIdentityDetector.DetectedFaceInput degenerateLarge =
            new OwnerFaceIdentityDetector.DetectedFaceInput(
                192, 48, 288, 168,
                collapsed, collapsed, collapsed, collapsed, collapsed
            );
        OwnerFaceIdentityDetector.DetectedFaceInput validSmall =
            new OwnerFaceIdentityDetector.DetectedFaceInput(
                32, 60, 80, 120,
                new OwnerFaceIdentityDetector.Point2(46, 82),
                new OwnerFaceIdentityDetector.Point2(66, 82),
                new OwnerFaceIdentityDetector.Point2(56, 94),
                new OwnerFaceIdentityDetector.Point2(48, 106),
                new OwnerFaceIdentityDetector.Point2(64, 106)
            );

        OwnerFaceIdentityDetector.IdentityHintResult result =
            OwnerFaceIdentityDetector.evaluateAndAlignNv21(
                List.of(degenerateLarge, validSmall),
                nv21,
                width,
                height,
                0,
                900L
            );

        assertNotNull(result);
        assertEquals(2, result.faceCount());
        assertEquals(2, result.boxes().size());
        assertEquals(2, result.cropsRgb112().size());
        // Index 0 (largest, degenerate) gets empty placeholder; index 1 (valid) keeps its full crop.
        assertEquals("", result.cropsRgb112().get(0));
        byte[] validCrop = Base64.getDecoder().decode(result.cropsRgb112().get(1));
        assertEquals(OwnerFaceIdentityDetector.FACE_CROP_RGB_BYTES, validCrop.length);
        int centerOffset = (56 * 112 + 56) * 3;
        assertEquals(200, validCrop[centerOffset] & 0xFF);
    }

    @Test
    public void soloWireRequiresAnExplicitMatchWhileGroupsCanRemainUnknown() throws Exception {
        JSONObject hint = new JSONObject().put("faceCount", 1).put("atMs", 100)
            .put("cropsRgb112", new JSONArray().put("private"));
        assertNull(LiveCameraPlugin.sanitizeIdentityHintWirePayload(hint));
        for (Object invalid : List.of(JSONObject.NULL, -1, 1, 0.1, "0", false)) {
            assertNull(LiveCameraPlugin.sanitizeIdentityHintWirePayload(hint.put("ownerFaceIndex", invalid)));
        }
        JSONObject solo = LiveCameraPlugin.sanitizeIdentityHintWirePayload(hint.put("ownerFaceIndex", 0));
        assertEquals(1, solo.getInt("faceCount"));
        assertEquals(0, solo.getInt("ownerFaceIndex"));
        assertFalse(solo.has("cropsRgb112"));

        hint.remove("ownerFaceIndex");
        JSONObject group = LiveCameraPlugin.sanitizeIdentityHintWirePayload(hint.put("faceCount", 2));
        assertEquals(2, group.getInt("faceCount"));
        assertFalse(group.has("ownerFaceIndex"));
    }

    @Test
    public void liveCameraPluginWireSanitizerCapsFaceCountStripsPrivateKeysAndIsolatesBadOwnerBox() throws Exception {
        assertNull(LiveCameraPlugin.sanitizeIdentityHintWirePayload(
            new JSONObject().put("faceCount", 0).put("atMs", 100).put("ownerFaceIndex", 0)
        ));
        assertNull(LiveCameraPlugin.sanitizeIdentityHintWirePayload(
            new JSONObject().put("faceCount", 33).put("atMs", 100)
        ));
        assertNull(LiveCameraPlugin.sanitizeIdentityHintWirePayload(
            new JSONObject().put("faceCount", 2).put("atMs", -5)
        ));

        // Valid payload at max boundary (32): preserves coarse keys and strips cropsRgb112/boxes/extra.
        JSONObject valid = new JSONObject()
            .put("faceCount", 32)
            .put("atMs", 1234)
            .put("ownerFaceIndex", 31)
            .put("ownerBox", new JSONObject()
                .put("xMin", 0.1)
                .put("yMin", 0.2)
                .put("xMax", 0.4)
                .put("yMax", 0.7)
                .put("extraBoxField", "strip"))
            .put("cropsRgb112", new JSONArray().put("secret-base64"))
            .put("boxes", new JSONArray())
            .put("embedding", new JSONArray().put(0.5));
        JSONObject clean = LiveCameraPlugin.sanitizeIdentityHintWirePayload(valid);
        assertNotNull(clean);
        assertEquals(32, clean.getInt("faceCount"));
        assertEquals(1234L, clean.getLong("atMs"));
        assertEquals(31, clean.getInt("ownerFaceIndex"));
        assertTrue(clean.has("ownerBox"));
        assertFalse(clean.has("cropsRgb112"));
        assertFalse(clean.has("boxes"));
        assertFalse(clean.has("embedding"));
        assertFalse(clean.getJSONObject("ownerBox").has("extraBoxField"));

        // Malformed ownerBox (out-of-range, inverted, missing key) omits ONLY ownerBox, NOT the whole hint.
        JSONObject[] badBoxes = new JSONObject[] {
            new JSONObject().put("xMin", -0.1).put("yMin", 0.2).put("xMax", 0.5).put("yMax", 0.6),
            new JSONObject().put("xMin", 0.1).put("yMin", 0.2).put("xMax", 1.2).put("yMax", 0.6),
            new JSONObject().put("xMin", 0.6).put("yMin", 0.2).put("xMax", 0.3).put("yMax", 0.6),
            new JSONObject().put("xMin", 0.1).put("yMin", 0.2).put("xMax", 0.5),
        };
        for (JSONObject badBox : badBoxes) {
            JSONObject raw = new JSONObject()
                .put("faceCount", 3)
                .put("atMs", 500)
                .put("ownerFaceIndex", 1)
                .put("ownerBox", badBox);
            JSONObject sanitized = LiveCameraPlugin.sanitizeIdentityHintWirePayload(raw);
            assertNotNull(sanitized);
            assertEquals(3, sanitized.getInt("faceCount"));
            assertEquals(1, sanitized.getInt("ownerFaceIndex"));
            assertFalse(sanitized.has("ownerBox"));
        }
    }

    @Test
    public void crowdOverTheWireLimitReportsEveryFaceWithoutCrops() throws Exception {
        int width = 320;
        int height = 240;
        byte[] nv21 = new byte[width * height + (width * height) / 2];
        List<OwnerFaceIdentityDetector.DetectedFaceInput> crowded = new ArrayList<>();
        for (int i = 0; i < 40; i++) {
            double size = 12.0 + i * 2.0;
            crowded.add(new OwnerFaceIdentityDetector.DetectedFaceInput(
                10.0, 10.0, 10.0 + size, 10.0 + size,
                null, null, null, null, null
            ));
        }

        OwnerFaceIdentityDetector.IdentityHintResult result =
            OwnerFaceIdentityDetector.evaluateAndAlignNv21(crowded, nv21, width, height, 0, 900L);
        assertNotNull(result);
        assertEquals(40, result.faceCount());
        assertEquals(40, result.boxes().size());
        assertNull(result.cropsRgb112());
        assertNull(LiveCameraPlugin.sanitizeIdentityHintWirePayload(
            new JSONObject().put("faceCount", result.faceCount()).put("atMs", result.atMs())
        ));

        var atLimit = OwnerFaceIdentityDetector.evaluateAndAlignNv21(
            crowded.subList(0, OwnerFaceIdentityDetector.MAX_WIRE_FACE_COUNT), nv21, width, height, 0, 900L
        );
        assertEquals(OwnerFaceIdentityDetector.MAX_WIRE_FACE_COUNT, atLimit.cropsRgb112().size());
    }

    private static OwnerFaceIdentityDetector.DetectedFaceInput faceAt(double x) {
        return new OwnerFaceIdentityDetector.DetectedFaceInput(
            x, 60, x + 80, 160, null, null, null, null, null
        );
    }

    /** Serves scripted fast and accurate detections, and records which model ran. */
    private static final class ScriptedFinder implements OwnerFaceIdentityDetector.FaceFinder {
        List<OwnerFaceIdentityDetector.DetectedFaceInput> fast = List.of(faceAt(40));
        List<OwnerFaceIdentityDetector.DetectedFaceInput> accurate = List.of(faceAt(40));
        final List<Boolean> verified = new ArrayList<>();
        private final byte[] nv21 = makeSolidNv21(320, 240, 120, 128, 128);
        private final OwnerFaceCadence cadence = new OwnerFaceCadence();

        @Override public List<OwnerFaceIdentityDetector.DetectedFaceInput> find(boolean verify) {
            verified.add(verify);
            return verify ? accurate : fast;
        }

        OwnerFaceIdentityDetector.IdentityHintResult at(long atMs) {
            verified.clear();
            return OwnerFaceIdentityDetector.detect(this, nv21, 320, 240, 0, atMs, cadence);
        }
    }

    @Test
    public void geometryFramesStayCheapBetweenPeriodicVerifications() {
        ScriptedFinder finder = new ScriptedFinder();
        assertNotNull(finder.at(0L).cropsRgb112());
        assertEquals(List.of(true), finder.verified);

        for (long atMs = 66L; atMs < 500L; atMs += 66L) {
            finder.fast = List.of(faceAt(40 + atMs / 10.0));
            var located = finder.at(atMs);
            assertEquals(List.of(false), finder.verified);
            assertEquals(1, located.faceCount());
            assertNull(located.cropsRgb112());
        }

        assertNotNull(finder.at(500L).cropsRgb112());
        assertEquals(List.of(true), finder.verified);
    }

    @Test
    public void changedFacesAreVerifiedOnTheSameFrameWithBoundedCrops() {
        ScriptedFinder finder = new ScriptedFinder();
        finder.at(0L);

        finder.fast = List.of(faceAt(200));
        finder.accurate = List.of(faceAt(200));
        var swapped = finder.at(200L);
        assertEquals(List.of(false, true), finder.verified);
        assertNotNull(swapped.cropsRgb112());

        finder.fast = List.of();
        var kept = finder.at(266L);
        assertEquals(List.of(false, true), finder.verified);
        assertEquals(1, kept.faceCount());
        assertNull(kept.cropsRgb112());
        assertNotNull(finder.at(350L).cropsRgb112());
    }

    @Test
    public void lossIsConfirmedOnceThenStaysCheapAndFailureIsNeverReportedAsLoss() {
        ScriptedFinder finder = new ScriptedFinder();
        finder.at(0L);
        finder.fast = null;
        assertNull(finder.at(66L));

        finder.fast = List.of();
        finder.accurate = null;
        assertNull(finder.at(132L));
        finder.accurate = List.of();
        assertEquals(0, finder.at(198L).faceCount());
        assertEquals(List.of(false, true), finder.verified);
        assertEquals(0, finder.at(264L).faceCount());
        assertEquals(List.of(false), finder.verified);
    }

    @Test
    public void wireKindsSeparateMatchesFromLosses() throws Exception {
        JSONObject lost = LiveCameraPlugin.sanitizeIdentityHintWirePayload(
            new JSONObject().put("kind", "lost").put("faceCount", 0).put("atMs", 90)
                .put("cropsRgb112", new JSONArray().put("private")).put("boxes", new JSONArray())
        );
        assertEquals(3, lost.length());
        assertEquals("lost", lost.getString("kind"));
        assertEquals(0, lost.getInt("faceCount"));
        assertEquals(90, lost.getLong("atMs"));

        JSONObject box = new JSONObject().put("xMin", 0.1).put("yMin", 0.2).put("xMax", 0.4).put("yMax", 0.7);
        for (JSONObject invalid : List.of(
            new JSONObject().put("kind", "lost").put("faceCount", 1).put("atMs", 90),
            new JSONObject().put("kind", "lost").put("faceCount", 0),
            new JSONObject().put("kind", "lost").put("faceCount", 0).put("atMs", 90).put("ownerFaceIndex", 0),
            new JSONObject().put("kind", "lost").put("faceCount", 0).put("atMs", 90).put("ownerBox", box),
            new JSONObject().put("kind", "match").put("faceCount", 0).put("atMs", 90),
            new JSONObject().put("kind", "match").put("faceCount", 2).put("atMs", 90),
            new JSONObject().put("kind", "other").put("faceCount", 1).put("atMs", 90).put("ownerFaceIndex", 0),
            new JSONObject().put("kind", 1).put("faceCount", 1).put("atMs", 90).put("ownerFaceIndex", 0)
        )) {
            assertNull(invalid.toString(), LiveCameraPlugin.sanitizeIdentityHintWirePayload(invalid));
        }

        JSONObject match = LiveCameraPlugin.sanitizeIdentityHintWirePayload(
            new JSONObject().put("kind", "match").put("faceCount", 1).put("atMs", 90)
                .put("ownerFaceIndex", 0).put("ownerBox", box)
        );
        assertEquals("match", match.getString("kind"));
        assertEquals(0.4, match.getJSONObject("ownerBox").getDouble("xMax"), 0.0);
    }
}
