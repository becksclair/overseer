package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class LiveCameraOverlaySnapTest {
    @Test
    public void computesSafeCornerBoundsAndSnapsNearestCorner() {
        LiveCameraOverlaySnap.Bounds bounds = LiveCameraOverlaySnap.snapBounds(
            1080f, 2400f, 396f, 528f,
            0f, 96f, 0f, 64f,
            42f, 192f, 276f
        );

        assertEquals(42f, bounds.minX, 0.01f);
        assertEquals(1080f - 42f - 396f, bounds.maxX, 0.01f);
        assertEquals(96f + 192f, bounds.minY, 0.01f);
        assertEquals(2400f - 64f - 276f - 528f, bounds.maxY, 0.01f);

        assertEquals(
            LiveCameraOverlaySnap.Corner.TOP_LEFT,
            LiveCameraOverlaySnap.targetCorner(80f, 320f, 0f, 0f, bounds)
        );
        assertEquals(
            LiveCameraOverlaySnap.Corner.TOP_RIGHT,
            LiveCameraOverlaySnap.targetCorner(600f, 320f, 0f, 0f, bounds)
        );
        assertEquals(
            LiveCameraOverlaySnap.Corner.BOTTOM_LEFT,
            LiveCameraOverlaySnap.targetCorner(80f, 1400f, 0f, 0f, bounds)
        );
        assertEquals(
            LiveCameraOverlaySnap.Corner.BOTTOM_RIGHT,
            LiveCameraOverlaySnap.targetCorner(600f, 1400f, 0f, 0f, bounds)
        );
    }

    @Test
    public void velocityProjectionFlingsAcrossMidline() {
        LiveCameraOverlaySnap.Bounds bounds = LiveCameraOverlaySnap.snapBounds(
            1080f, 2400f, 396f, 528f,
            0f, 96f, 0f, 64f,
            42f, 192f, 276f
        );

        assertEquals(
            LiveCameraOverlaySnap.Corner.TOP_LEFT,
            LiveCameraOverlaySnap.targetCorner(380f, 320f, -2000f, 0f, bounds)
        );
        assertEquals(
            LiveCameraOverlaySnap.Corner.BOTTOM_RIGHT,
            LiveCameraOverlaySnap.targetCorner(600f, 820f, 0f, 2500f, bounds)
        );
    }

    @Test
    public void rubberBandingStaysInsideVisibleViewport() {
        LiveCameraOverlaySnap.Bounds bounds = LiveCameraOverlaySnap.snapBounds(
            1080f, 2400f, 396f, 528f,
            0f, 96f, 0f, 64f,
            42f, 192f, 276f
        );

        LiveCameraOverlaySnap.Point topLeftPull = LiveCameraOverlaySnap.clampedDragOrigin(
            -500f, -500f, 1080f, 2400f, 396f, 528f, bounds, 72f
        );
        assertTrue(topLeftPull.x >= 0f && topLeftPull.x < bounds.minX);
        assertTrue(topLeftPull.y >= 0f && topLeftPull.y < bounds.minY);

        LiveCameraOverlaySnap.Point bottomRightPull = LiveCameraOverlaySnap.clampedDragOrigin(
            3000f, 5000f, 1080f, 2400f, 396f, 528f, bounds, 72f
        );
        assertTrue(bottomRightPull.x <= 1080f - 396f && bottomRightPull.x > bounds.maxX);
        assertTrue(bottomRightPull.y <= 2400f - 528f && bottomRightPull.y > bounds.maxY);
    }
}
