package com.heliasar.overseer;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import com.heliasar.overseer.OwnerFaceIdentityDetector.NormalizedBox;
import com.heliasar.overseer.OwnerTrackGate.Action;
import java.nio.ByteBuffer;
import java.util.List;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;
import org.junit.Test;

public final class OwnerTrackTest {
    private static final float[] IDENTITY = { 1, 0, 0, 0, 1, 0, 0, 0, 1 };
    private static final NormalizedBox BOX = new NormalizedBox(0.25, 0.25, 0.5, 0.75);
    private static final long EPOCH = 1_790_000_000_000L;

    private final OwnerTrackGate gate = new OwnerTrackGate();

    private void capture(long sequence, long generation, long elapsedMs) {
        gate.register(new OwnerTrackGate.Frame(
            sequence, generation, EPOCH + elapsedMs, elapsedMs, 640, 480, 0, IDENTITY
        ));
    }

    private OwnerTrackGate.Decision show(long sequence, long capturedMs, String track, long nowMs) {
        return gate.resolve(
            new OwnerTrackGate.Request(1, sequence, EPOCH + capturedMs, track, BOX), 1, nowMs
        );
    }

    private Action clear(long sequence, long nowMs) {
        return gate.resolve(new OwnerTrackGate.Request(1, sequence, EPOCH, null, null), 1, nowMs).action();
    }

    @Test public void showsOnlyFreshTracksForTheFrameTheyWereLocatedIn() {
        capture(1, 1, 1_000);
        capture(2, 1, 1_066);
        OwnerTrackGate.Decision shown = show(2, 1_066, "1", 1_100);
        assertEquals(Action.SHOW, shown.action());
        assertArrayEquals(new float[] { 160, 120, 320, 360 }, shown.sensorRect(), 0.01f);
        assertEquals(1_316, shown.expiresAtElapsedMs());

        assertEquals("older frame", Action.IGNORE, show(1, 1_000, "1", 1_110).action());
        assertEquals("older clear", Action.IGNORE, clear(1, 1_110));
        assertEquals("unknown frame", Action.IGNORE, show(3, 1_100, "1", 1_110).action());
        assertEquals("other capture time", Action.IGNORE, show(2, 1_067, "1", 1_110).action());
        assertEquals("last fresh moment", Action.SHOW, show(2, 1_066, "1", 1_315).action());
        assertEquals("expired", Action.IGNORE, show(2, 1_066, "1", 1_316).action());
    }

    @Test public void cameraSourceChangeInvalidatesEverythingInFlight() {
        capture(1, 1, 1_000);
        var stale = new OwnerTrackGate.Request(1, 1, EPOCH + 1_000, "1", BOX);
        assertEquals(Action.IGNORE, gate.resolve(stale, 2, 1_010).action());
        capture(2, 2, 1_020);
        var relabelled = new OwnerTrackGate.Request(2, 1, EPOCH + 1_000, "1", BOX);
        assertEquals(Action.IGNORE, gate.resolve(relabelled, 2, 1_030).action());
        var current = new OwnerTrackGate.Request(2, 2, EPOCH + 1_020, "2", BOX);
        assertEquals(Action.SHOW, gate.resolve(current, 2, 1_030).action());
    }

    @Test public void clearedTrackCannotReturnButTheSameFrameMayStartAnother() {
        capture(1, 1, 1_000);
        assertEquals(Action.SHOW, show(1, 1_000, "1", 1_010).action());
        assertEquals(Action.CLEAR, clear(1, 1_020));
        assertEquals(Action.IGNORE, show(1, 1_000, "1", 1_030).action());
        assertEquals(Action.SHOW, show(1, 1_000, "2", 1_040).action());

        capture(2, 1, 1_066);
        gate.clearThroughLatest();
        assertEquals("matched before a native loss", Action.IGNORE, show(2, 1_066, "3", 1_070).action());
        assertEquals("clears stay idempotent", Action.CLEAR, clear(2, 1_070));
        capture(3, 1, 1_132);
        assertEquals(Action.SHOW, show(3, 1_132, "3", 1_140).action());
    }

    @Test public void bridgePayloadsParseStrictly() throws Exception {
        JSONObject box = new JSONObject().put("xMin", 0.1).put("yMin", 0.2).put("xMax", 0.4).put("yMax", 0.7);
        JSONObject valid = new JSONObject().put("cameraId", "c").put("generation", 3).put("sequence", 9)
            .put("capturedAtMs", EPOCH).put("trackId", 7).put("box", box);
        OwnerTrackGate.Request request = OwnerTrackGate.parse(valid);
        assertEquals(new OwnerTrackGate.Request(3, 9, EPOCH, "7", new NormalizedBox(0.1, 0.2, 0.4, 0.7)), request);

        JSONObject clear = new JSONObject(valid.toString()).put("box", JSONObject.NULL);
        assertNull(OwnerTrackGate.parse(clear).box());
        clear.remove("box");
        assertNull(OwnerTrackGate.parse(clear).box());

        for (String key : List.of("generation", "sequence", "capturedAtMs", "trackId")) {
            for (Object bad : List.of(-1, 1.5, "", JSONObject.NULL, true)) {
                JSONObject broken = new JSONObject(valid.toString()).put(key, bad);
                assertNull(key + "=" + bad, OwnerTrackGate.parse(broken));
            }
        }
        for (JSONObject bad : List.of(
            new JSONObject(box.toString()).put("xMin", -0.1),
            new JSONObject(box.toString()).put("yMax", 1.1),
            new JSONObject(box.toString()).put("xMax", 0.1),
            new JSONObject().put("xMin", 0.1)
        )) {
            assertNull(OwnerTrackGate.parse(new JSONObject(valid.toString()).put("box", bad)));
        }
    }

    /**
     * Places one physical sensor rect in the analysis buffer, describes it as an upright box and
     * checks that the round trip returns it for every buffer rotation, crop and scale.
     */
    @Test public void uprightBoxesReturnToTheSameSensorRectAtEveryRotation() {
        // A 4000x3000 sensor feeding a 640x360 buffer: scaled by 0.16 with 375 rows cropped away.
        float[] sensorToBuffer = { 0.16f, 0, 0, 0, 0.16f, -60, 0, 0, 1 };
        float[] sensorRect = { 1000, 600, 1500, 1350 };
        double left = 160 / 640.0;
        double right = 240 / 640.0;
        double top = 36 / 360.0;
        double bottom = 156 / 360.0;
        NormalizedBox[] upright = {
            new NormalizedBox(left, top, right, bottom),
            new NormalizedBox(1 - bottom, left, 1 - top, right),
            new NormalizedBox(1 - right, 1 - bottom, 1 - left, 1 - top),
            new NormalizedBox(top, 1 - right, bottom, 1 - left),
        };
        for (int quarter = 0; quarter < 4; quarter++) {
            assertArrayEquals("rotation " + quarter * 90, sensorRect, OwnerTrackProjection.uprightToSensor(
                upright[quarter], 640, 360, quarter * 90, sensorToBuffer
            ), 0.5f);
        }
        assertNull(OwnerTrackProjection.uprightToSensor(BOX, 640, 360, 0, new float[9]));
        assertNull(OwnerTrackProjection.uprightToSensor(BOX, 640, 360, 0, null));
    }

    @Test public void sensorRectsFollowMirroringCropAndResizeInThePreview() {
        // Portrait card fed by a landscape sensor: rotate 90 degrees, fill the height, crop the sides.
        float[] sensorRect = { 1000, 600, 1500, 1350 };
        float scale = 528 / 4000f;
        float side = (3000 * scale - 396) / 2f;
        float[] rear = { 0, -scale, 3000 * scale - side, scale, 0, 0, 0, 0, 1 };
        float[] rearView = OwnerTrackProjection.mapRect(rear, sensorRect);
        assertArrayEquals(new float[] { 217.8f, 132, 316.8f, 198 }, rearView, 0.1f);

        float[] mirrored = { 0, scale, 396 - (3000 * scale - side), scale, 0, 0, 0, 0, 1 };
        float[] frontView = OwnerTrackProjection.mapRect(mirrored, sensorRect);
        assertArrayEquals(new float[] { 396 - 316.8f, 132, 396 - 217.8f, 198 }, frontView, 0.1f);

        float[] halfSize = rear.clone();
        for (int i = 0; i < 6; i++) halfSize[i] *= 0.5f;
        assertArrayEquals(
            new float[] { 108.9f, 66, 158.4f, 99 }, OwnerTrackProjection.mapRect(halfSize, sensorRect), 0.1f
        );
    }

    @Test public void reticleFollowsOneTrackSmoothlyAndNeverSlidesToAnother() {
        OwnerTrackMotion motion = new OwnerTrackMotion();
        assertNull(motion.step(0));
        motion.show("1", new float[] { 0, 0, 100, 100 }, 250, 0, true);
        assertEquals(0f, motion.step(0).acquisition(), 0f);
        assertEquals(1f, motion.step(OwnerTrackMotion.ACQUIRE_MS).acquisition(), 0f);
        assertTrue(motion.isSettled(OwnerTrackMotion.ACQUIRE_MS));

        motion.show("1", new float[] { 40, 0, 140, 100 }, 450, 200, true);
        assertEquals(0f, motion.step(200).rect()[0], 0f);
        float midway = motion.step(230).rect()[0];
        assertTrue(midway > 0f && midway < 40f);
        assertFalse(motion.isSettled(230));

        motion.show("2", new float[] { 300, 0, 400, 100 }, 480, 240, true);
        OwnerTrackMotion.Pose replaced = motion.step(240);
        assertEquals(300f, replaced.rect()[0], 0f);
        assertEquals(0f, replaced.acquisition(), 0f);
    }

    @Test public void reticleExpiresAndResumesInPlace() {
        OwnerTrackMotion motion = new OwnerTrackMotion();
        motion.show("1", new float[] { 0, 0, 100, 100 }, 250, 0, true);
        assertNotNull(motion.step(249));
        assertNull(motion.step(250));

        motion.show("1", new float[] { 80, 0, 180, 100 }, 550, 300, true);
        assertEquals(80f, motion.step(300).rect()[0], 0f);
        assertEquals(1f, motion.step(300).acquisition(), 0f);
        motion.clear(310);
        assertNull(motion.step(310));
        motion.show("1", new float[] { 0, 0, 100, 100 }, 1_200, 1_000, true);
        assertEquals(0f, motion.step(1_000).acquisition(), 0f);
    }

    @Test public void disabledAnimationsSnapStraightToEachPosition() {
        OwnerTrackMotion motion = new OwnerTrackMotion();
        motion.show("1", new float[] { 0, 0, 100, 100 }, 250, 0, false);
        assertEquals(1f, motion.step(0).acquisition(), 0f);
        motion.show("1", new float[] { 60, 0, 160, 100 }, 300, 50, false);
        assertEquals(60f, motion.step(50).rect()[0], 0f);
        assertTrue(motion.isSettled(50));
    }

    private static float[] square(float[] face, float shown) {
        float[] out = new float[3];
        OwnerReticle.square(face, 132, 176, shown, out);
        return out;
    }

    private static float[] label(float... square) {
        float[] out = new float[2];
        OwnerReticle.label(square, 132, 20, 146, OwnerReticle.NOWHERE, out);
        return out;
    }

    @Test public void reticleSquareStaysOnTheFaceAndKeepsItsSizeForSmallChanges() {
        assertArrayEquals(
            new float[] { 16.75f, 26.75f, 66.5f }, square(new float[] { 30, 35, 70, 85 }, 0), 0.01f
        );
        assertEquals(66.5f, square(new float[] { 30, 35, 70, 86 }, 66.5f)[2], 0f);
        assertEquals(79.8f, square(new float[] { 30, 35, 70, 95 }, 66.5f)[2], 0.01f);
        assertArrayEquals(
            "a face at the edge keeps its own square",
            new float[] { -36.6f, -26.6f, 53.2f }, square(new float[] { -30, -20, 10, 20 }, 0), 0.01f
        );
        assertEquals(132f, square(new float[] { 0, 0, 132, 176 }, 0)[2], 0f);
        assertArrayEquals(
            "a distant face", new float[] { 72, 33, 20 }, square(new float[] { 80, 40, 84, 46 }, 0), 0.01f
        );
    }

    @Test public void adminLabelSitsBesideTheSquareAndClearOfTheControls() {
        float width = OwnerReticle.LABEL_WIDTH * OwnerReticle.labelScale(50);
        float height = OwnerReticle.LABEL_HEIGHT * OwnerReticle.labelScale(50);
        assertEquals(8f, height, 0.01f);
        assertArrayEquals(new float[] { 73, 73.8f }, label(20, 60, 50), 0.01f);
        assertEquals(77f - width, label(80, 60, 50)[0], 0.01f);
        assertEquals(135.04f, label(16, 40, 90)[1], 0.01f);
        for (float x = 0; x <= 132; x += 11) {
            for (float y = 0; y <= 176; y += 11) {
                for (float side = 20; side <= 132; side += 14) {
                    float[] at = label(x - side / 2, y - side / 2, side);
                    float scale = OwnerReticle.labelScale(side);
                    assertTrue(at[0] >= 0 && at[0] + OwnerReticle.LABEL_WIDTH * scale <= 132.01f);
                    assertTrue(at[1] >= 20 && at[1] + OwnerReticle.LABEL_HEIGHT * scale <= 146.01f);
                }
            }
        }
    }

    @Test public void adminLabelDoesNotFlipBackAndForthAtTheLimit() {
        float limit = 132 - 40 - 3 - OwnerReticle.LABEL_WIDTH * OwnerReticle.labelScale(40);
        float[] out = new float[2];
        int right = OwnerReticle.RIGHT;
        int left = OwnerReticle.LEFT;
        assertEquals(right, OwnerReticle.label(new float[] { limit - 0.5f, 60, 40 }, 132, 20, 146, 0, out));
        assertEquals(left, OwnerReticle.label(new float[] { limit + 0.5f, 60, 40 }, 132, 20, 146, left, out));
        assertEquals(left, OwnerReticle.label(new float[] { limit - 0.5f, 60, 40 }, 132, 20, 146, left, out));
        assertEquals(right, OwnerReticle.label(new float[] { limit - 7, 60, 40 }, 132, 20, 146, left, out));
    }

    @Test public void hintEventsCarryCaptureIdentityAndOmitCropsForGeometry() throws Exception {
        var frame = new OwnerTrackGate.Frame(12, 4, EPOCH, 900, 640, 480, 90, IDENTITY);
        var located = new OwnerFaceIdentityDetector.IdentityHintResult(1, List.of(BOX), null, 340);
        JSONObject event = LiveCameraSession.identityHintEvent(located, "camera", frame);
        assertEquals(7, event.length());
        assertEquals("camera", event.getString("cameraId"));
        assertEquals(1, event.getInt("faceCount"));
        assertEquals(0.75, event.getJSONArray("boxes").getJSONObject(0).getDouble("yMax"), 0.0);
        assertEquals(12, event.getLong("sequence"));
        assertEquals(EPOCH, event.getLong("capturedAtMs"));
        assertEquals(4, event.getLong("generation"));
        assertEquals(340, event.getLong("atMs"));
    }

    @Test public void captureAgeUsesWhicheverClockTheSensorReports() {
        long hour = TimeUnit.HOURS.toNanos(1);
        long age = TimeUnit.MILLISECONDS.toNanos(42);
        assertEquals(42, LiveCameraSession.captureAgeMs(5 * hour - age, 5 * hour, 2 * hour));
        assertEquals(42, LiveCameraSession.captureAgeMs(2 * hour - age, 5 * hour, 2 * hour));
        assertEquals(1500, LiveCameraSession.captureAgeMs(5 * hour - 1_500_000_000L, 5 * hour, 2 * hour));
        assertEquals(1500, LiveCameraSession.captureAgeMs(2 * hour - 1_500_000_000L, 5 * hour, 2 * hour));
        assertTrue(LiveCameraSession.captureAgeMs(0, 5 * hour, 2 * hour) >= 250);
        assertTrue(LiveCameraSession.captureAgeMs(6 * hour, 5 * hour, 2 * hour) >= 250);
    }

    @Test public void reusedFrameBufferIsFullyOverwritten() {
        byte[] out = new byte[LiveCameraSession.nv21Size(4, 2)];
        java.util.Arrays.fill(out, (byte) 99);
        // Row stride 5 with padding, interleaved chroma with one missing trailing U sample.
        ByteBuffer y = ByteBuffer.wrap(new byte[] { 1, 2, 3, 4, 0, 5, 6, 7, 8 });
        ByteBuffer u = ByteBuffer.wrap(new byte[] { 20, 0 });
        ByteBuffer v = ByteBuffer.wrap(new byte[] { 30, 0, 31 });
        LiveCameraSession.copyYuv420ToNv21(4, 2, y, 5, 1, u, 4, 2, v, 4, 2, out);
        assertArrayEquals(new byte[] { 1, 2, 3, 4, 5, 6, 7, 8, 30, 20, 31, (byte) 128 }, out);
        assertEquals(0, y.position());

        LiveCameraSession.copyYuv420ToNv21(4, 2, y, 5, 1, null, 0, 1, null, 0, 1, out);
        assertNotEquals(30, out[8]);
        assertEquals((byte) 128, out[8]);
    }
}
