package com.heliasar.overseer;

import static org.junit.Assert.*;

import com.heliasar.overseer.CameraFrameFilter.Kept;
import com.heliasar.overseer.CameraFrameFilter.LumaPlane;
import java.util.Arrays;
import org.junit.Test;

public class CameraFrameFilterTest {

    private static byte[] unsigned(int... values) {
        byte[] out = new byte[values.length];
        for (int i = 0; i < values.length; i++) out[i] = (byte) values[i];
        return out;
    }

    private static LumaPlane filled(int width, int height, int value) {
        byte[] data = new byte[width * height];
        Arrays.fill(data, (byte) value);
        return new LumaPlane(width, height, data);
    }

    private static LumaPlane plane(int width, int height, int... values) {
        return new LumaPlane(width, height, unsigned(values));
    }

    private static LumaPlane withBlock(LumaPlane base, int x0, int y0, int blockWidth, int blockHeight, int value) {
        byte[] data = base.data().clone();
        for (int y = y0; y < y0 + blockHeight; y++) {
            for (int x = x0; x < x0 + blockWidth; x++) data[y * base.width() + x] = (byte) value;
        }
        return new LumaPlane(base.width(), base.height(), data);
    }

    private static LumaPlane checkerBlock(LumaPlane base, int x0, int y0, int blockWidth, int blockHeight) {
        byte[] data = base.data().clone();
        for (int y = y0; y < y0 + blockHeight; y++) {
            for (int x = x0; x < x0 + blockWidth; x++) {
                data[y * base.width() + x] = (byte) (((x + y) % 2 == 0) ? 255 : 0);
            }
        }
        return new LumaPlane(base.width(), base.height(), data);
    }

    @Test
    public void downsampleAveragesBoxesWithRowStrideAndPixelStride() {
        byte[] yPlane = unsigned(
                10, 20, 30, 40, 99, 99,
                50, 60, 70, 80, 99, 99);
        LumaPlane out = CameraFrameFilter.downsampleLuma(yPlane, 4, 2, 6, 1, 2, 0);
        assertEquals(2, out.width());
        assertEquals(1, out.height());
        assertArrayEquals(unsigned(35, 55), out.data());

        byte[] interleaved = unsigned(
                5, 0, 25, 0, 45, 0, 0, 0,
                55, 0, 75, 0, 95, 0, 0, 0);
        LumaPlane strided = CameraFrameFilter.downsampleLuma(interleaved, 3, 2, 8, 2, 3, 0);
        assertEquals(3, strided.width());
        assertEquals(2, strided.height());
        assertArrayEquals(unsigned(5, 25, 45, 55, 75, 95), strided.data());
    }

    @Test
    public void downsampleRotatesClockwiseToUpright() {
        byte[] yPlane = unsigned(
                10, 20, 30, 40,
                50, 60, 70, 80);

        LumaPlane rotated90 = CameraFrameFilter.downsampleLuma(yPlane, 4, 2, 4, 1, 2, 90);
        assertEquals(2, rotated90.width());
        assertEquals(4, rotated90.height());
        assertArrayEquals(unsigned(50, 10, 60, 20, 70, 30, 80, 40), rotated90.data());

        LumaPlane rotated180 = CameraFrameFilter.downsampleLuma(yPlane, 4, 2, 4, 1, 2, 180);
        assertEquals(2, rotated180.width());
        assertEquals(1, rotated180.height());
        assertArrayEquals(unsigned(55, 35), rotated180.data());

        LumaPlane rotated270 = CameraFrameFilter.downsampleLuma(yPlane, 4, 2, 4, 1, 2, 270);
        assertEquals(2, rotated270.width());
        assertEquals(4, rotated270.height());
        assertArrayEquals(unsigned(40, 80, 30, 70, 20, 60, 10, 50), rotated270.data());
    }

    @Test
    public void downsamplePreservesAspectRatioForQuarterTurns() {
        byte[] yPlane = new byte[6 * 4];
        LumaPlane out = CameraFrameFilter.downsampleLuma(yPlane, 6, 4, 6, 1, 3, 90);
        assertEquals(3, out.width());
        assertEquals(5, out.height());
    }

    @Test
    public void downsampleRejectsInvalidArguments() {
        byte[] yPlane = new byte[16];
        assertThrows(IllegalArgumentException.class,
                () -> CameraFrameFilter.downsampleLuma(yPlane, 4, 4, 4, 1, 2, 45));
        assertThrows(IllegalArgumentException.class,
                () -> CameraFrameFilter.downsampleLuma(yPlane, 4, 4, 3, 1, 2, 0));
        assertThrows(IllegalArgumentException.class,
                () -> CameraFrameFilter.downsampleLuma(yPlane, 4, 4, 4, 0, 2, 0));
        assertThrows(IllegalArgumentException.class,
                () -> CameraFrameFilter.downsampleLuma(new byte[3], 4, 4, 4, 1, 2, 0));
        assertThrows(IllegalArgumentException.class,
                () -> CameraFrameFilter.downsampleLuma(yPlane, 4, 4, 4, 1, 0, 0));
    }

    @Test
    public void changeBetweenIsZeroForIdenticalAndExposureShiftedPlanes() {
        byte[] data = new byte[16 * 12];
        for (int i = 0; i < data.length; i++) data[i] = (byte) ((i * 7 + (i / 16) * 13) % 120 + 20);
        LumaPlane a = new LumaPlane(16, 12, data);
        assertEquals(0.0, CameraFrameFilter.changeBetween(a, a, 2), 1e-6);

        byte[] brighter = data.clone();
        for (int i = 0; i < brighter.length; i++) brighter[i] = (byte) ((brighter[i] & 0xFF) + 30);
        LumaPlane b = new LumaPlane(16, 12, brighter);
        assertEquals(0.0, CameraFrameFilter.changeBetween(a, b, 2), 1e-3);
    }

    @Test
    public void changeBetweenReturnsOneForDifferentDimensions() {
        LumaPlane a = filled(3, 3, 10);
        LumaPlane b = filled(4, 3, 10);
        assertEquals(1.0, CameraFrameFilter.changeBetween(a, b, 2), 0.0);
    }

    @Test
    public void changeBetweenDetectsSmallChangedObject() {
        LumaPlane base = filled(40, 30, 40);
        LumaPlane changed = withBlock(base, 15, 10, 5, 5, 255);
        double change = CameraFrameFilter.changeBetween(base, changed, 2);
        assertTrue("expected change above threshold, got " + change, change >= CameraFrameFilter.DEFAULT_CHANGE_THRESHOLD);
        assertTrue(change <= 1.0);
    }

    @Test
    public void changeBetweenAlignsSmallShifts() {
        byte[] data = new byte[20 * 20];
        for (int y = 0; y < 20; y++) {
            for (int x = 0; x < 20; x++) data[y * 20 + x] = (byte) ((x % 2 == 0) ? 30 : 220);
        }
        LumaPlane a = new LumaPlane(20, 20, data);
        byte[] shiftedData = new byte[data.length];
        for (int y = 0; y < 20; y++) {
            for (int x = 0; x < 20; x++) {
                shiftedData[y * 20 + x] = data[y * 20 + Math.min(19, x + 1)];
            }
        }
        LumaPlane b = new LumaPlane(20, 20, shiftedData);
        double unaligned = CameraFrameFilter.changeBetween(a, b, 0);
        double aligned = CameraFrameFilter.changeBetween(a, b, 2);
        assertTrue("unaligned " + unaligned + " should be large", unaligned > 0.1);
        assertTrue("aligned " + aligned + " should be much smaller than " + unaligned, aligned < unaligned / 4);
    }

    @Test
    public void changeBetweenRejectsNegativeShift() {
        LumaPlane a = filled(3, 3, 10);
        assertThrows(IllegalArgumentException.class, () -> CameraFrameFilter.changeBetween(a, a, -1));
    }

    @Test
    public void sharpnessIsZeroForFlatOrTinyPlanesAndPositiveForHighContrast() {
        assertEquals(0.0, CameraFrameFilter.sharpness(filled(10, 10, 123)), 0.0);
        assertEquals(0.0, CameraFrameFilter.sharpness(filled(2, 10, 123)), 0.0);
        assertEquals(0.0, CameraFrameFilter.sharpness(filled(10, 2, 123)), 0.0);

        LumaPlane checker = new LumaPlane(7, 7, checkerBlock(filled(7, 7, 100), 0, 0, 7, 7).data());
        assertTrue(CameraFrameFilter.sharpness(checker) > 100.0);

        LumaPlane faint = withBlock(filled(7, 7, 100), 2, 2, 3, 3, 110);
        assertTrue(CameraFrameFilter.sharpness(faint) > 0.0);
        assertTrue(CameraFrameFilter.sharpness(faint) < CameraFrameFilter.sharpness(checker));
    }

    @Test
    public void motionGateAcceptsMissingReadingsAndRejectsUnstableOrInvalidValues() {
        assertTrue(CameraFrameFilter.isMotionStable(null, 45.0));
        assertTrue(CameraFrameFilter.isMotionStable(0.0, 45.0));
        assertTrue(CameraFrameFilter.isMotionStable(45.0, 45.0));
        assertFalse(CameraFrameFilter.isMotionStable(45.1, 45.0));
        assertFalse(CameraFrameFilter.isMotionStable(-1.0, 45.0));
        assertFalse(CameraFrameFilter.isMotionStable(Double.NaN, 45.0));
        assertFalse(CameraFrameFilter.isMotionStable(Double.POSITIVE_INFINITY, 45.0));
        assertFalse(CameraFrameFilter.isMotionStable(Double.NEGATIVE_INFINITY, 45.0));
    }

    @Test
    public void filterKeepsFirstStableFrameImmediately() {
        CameraFrameFilter<String> filter = new CameraFrameFilter<>();
        LumaPlane luma = filled(12, 12, 80);
        Kept<String> kept = filter.offer("first", luma, 0, null);
        assertNotNull(kept);
        assertEquals("first", kept.payload());
        assertEquals(0, kept.atMs());
        assertEquals(1.0, kept.change(), 0.0);
        assertEquals(CameraFrameFilter.sharpness(luma), kept.sharpness(), 0.0);
        assertEquals(1, filter.keptCount());
        assertEquals(0, filter.blurDropCount());
    }

    @Test
    public void filterDropsBlurryFramesWithoutFeedingTheLumaWindow() {
        CameraFrameFilter<String> filter = new CameraFrameFilter<>();
        LumaPlane base = filled(12, 12, 40);
        LumaPlane veryDifferent = withBlock(base, 3, 3, 6, 6, 255);

        assertNull(filter.offer("blurred-before-start", veryDifferent, 0, 90.0));
        assertEquals(1, filter.blurDropCount());
        assertEquals(0, filter.keptCount());

        Kept<String> first = filter.offer("first", base, 10, 10.0);
        assertNotNull(first);
        assertEquals(1, filter.keptCount());

        assertNull(filter.offer("blurred-during-window", veryDifferent, 20, 46.0));
        assertEquals(2, filter.blurDropCount());
        assertNull(filter.offer("blurred-nan", veryDifferent, 25, Double.NaN));
        assertEquals(3, filter.blurDropCount());

        // Only an unchanged frame was fed into the window, so the window closes without a change.
        LumaPlane unchanged = filled(12, 12, 40);
        assertNull(filter.offer("same", unchanged, 110, 5.0));
        assertNull(filter.flush());
        assertEquals(1, filter.keptCount());
        assertEquals(3, filter.blurDropCount());
    }

    @Test
    public void filterPicksSharpestChangedCandidateInWindowAndFlushes() {
        CameraFrameFilter<String> filter =
                new CameraFrameFilter<>(100L, CameraFrameFilter.DEFAULT_CHANGE_THRESHOLD, 2, 45.0);
        LumaPlane base = filled(12, 12, 40);
        Kept<String> first = filter.offer("base", base, 0, null);
        assertNotNull(first);

        LumaPlane softChange = withBlock(base, 3, 3, 4, 4, 160);
        LumaPlane sharpChange = checkerBlock(base, 3, 3, 4, 4);
        assertTrue(CameraFrameFilter.changeBetween(softChange, base, 2) >= 0.04);
        assertTrue(CameraFrameFilter.changeBetween(sharpChange, base, 2) >= 0.04);
        assertTrue(CameraFrameFilter.sharpness(sharpChange) > CameraFrameFilter.sharpness(softChange));

        assertNull(filter.offer("soft", softChange, 10, 0.0));
        assertNull(filter.offer("sharp", sharpChange, 20, 0.0));
        assertEquals(1, filter.keptCount());

        Kept<String> closed = filter.offer("same-as-sharp", sharpChange, 110, 0.0);
        assertNotNull(closed);
        assertEquals("sharp", closed.payload());
        assertEquals(20, closed.atMs());
        assertEquals(CameraFrameFilter.changeBetween(sharpChange, base, 2), closed.change(), 1e-9);
        assertEquals(CameraFrameFilter.sharpness(sharpChange), closed.sharpness(), 0.0);
        assertEquals(2, filter.keptCount());

        // The window reopened with an unchanged frame, so flushing emits nothing.
        assertNull(filter.flush());
        assertEquals(2, filter.keptCount());
    }

    @Test
    public void filterRejectsCandidatesBelowThresholdAndEmitsFlushedChange() {
        CameraFrameFilter<String> filter = new CameraFrameFilter<>();
        LumaPlane base = filled(12, 12, 40);
        assertNotNull(filter.offer("base", base, 0, null));

        assertNull(filter.offer("unchanged", filled(12, 12, 40), 10, null));
        assertNull(filter.flush());
        assertEquals(1, filter.keptCount());

        LumaPlane changed = withBlock(base, 3, 3, 4, 4, 220);
        assertNull(filter.offer("changed", changed, 50, null));
        Kept<String> flushed = filter.flush();
        assertNotNull(flushed);
        assertEquals("changed", flushed.payload());
        assertEquals(50, flushed.atMs());
        assertTrue(flushed.change() >= CameraFrameFilter.DEFAULT_CHANGE_THRESHOLD);
        assertEquals(2, filter.keptCount());
    }

    @Test
    public void filterRejectsBackwardsTimeAndResetClearsState() {
        CameraFrameFilter<String> filter = new CameraFrameFilter<>();
        LumaPlane base = filled(12, 12, 40);
        assertNotNull(filter.offer("base", base, 10, null));
        assertThrows(IllegalArgumentException.class, () -> filter.offer("earlier", base, 9, null));

        filter.offer("blurred", base, 20, 90.0);
        filter.offer("changed", withBlock(base, 3, 3, 4, 4, 220), 30, null);
        assertEquals(1, filter.blurDropCount());

        filter.reset();
        assertEquals(0, filter.blurDropCount());
        assertEquals(0, filter.keptCount());
        assertNull(filter.flush());

        Kept<String> fresh = filter.offer("fresh", base, 5, null);
        assertNotNull(fresh);
        assertEquals("fresh", fresh.payload());
        assertEquals(1.0, fresh.change(), 0.0);
        assertEquals(1, filter.keptCount());
    }
}
