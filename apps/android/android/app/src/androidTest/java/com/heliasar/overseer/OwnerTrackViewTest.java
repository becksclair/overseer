package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Matrix;
import android.os.SystemClock;
import android.view.View;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * Renders the owner reticle over a synthetic preview transform. Opens no camera, activity or
 * network connection and uses no face imagery, so it is safe on any device or emulator.
 */
@RunWith(AndroidJUnit4.class)
public class OwnerTrackViewTest {
    private static final int WIDTH = 396;
    private static final int HEIGHT = 528;
    private static final float[] FACE = { 100, 160, 260, 360 };

    private final Matrix transform = new Matrix();
    private OwnerTrackView view;

    private Bitmap render() {
        Bitmap bitmap = Bitmap.createBitmap(WIDTH, HEIGHT, Bitmap.Config.ARGB_8888);
        view.measure(
            View.MeasureSpec.makeMeasureSpec(WIDTH, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(HEIGHT, View.MeasureSpec.EXACTLY)
        );
        view.layout(0, 0, WIDTH, HEIGHT);
        view.draw(new Canvas(bitmap));
        return bitmap;
    }

    private void showFor(long ttlMs) {
        view.show("1", FACE, SystemClock.elapsedRealtime() + ttlMs);
    }

    /** Finds a mostly amber pixel near a point, allowing for antialiasing of the fine line. */
    private static boolean hasAmber(Bitmap bitmap, int x, int y) {
        for (int dx = -3; dx <= 3; dx++) {
            for (int dy = -3; dy <= 3; dy++) {
                int px = x + dx;
                int py = y + dy;
                if (px < 0 || py < 0 || px >= bitmap.getWidth() || py >= bitmap.getHeight()) continue;
                int color = bitmap.getPixel(px, py);
                if (Color.alpha(color) > 120 && Color.red(color) > 220
                        && Math.abs(Color.green(color) - Color.green(OwnerTrackView.AMBER)) < 24) {
                    return true;
                }
            }
        }
        return false;
    }

    private static boolean isBlank(Bitmap bitmap) {
        return bitmap.sameAs(Bitmap.createBitmap(WIDTH, HEIGHT, Bitmap.Config.ARGB_8888));
    }

    private void onMain(Runnable body) {
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        instrumentation.runOnMainSync(() -> {
            view = new OwnerTrackView(instrumentation.getTargetContext(), () -> transform);
            body.run();
        });
    }

    @Test public void drawsRectangleAndCrosshairAtTheProjectedFace() {
        onMain(() -> {
            showFor(5_000);
            SystemClock.sleep(OwnerTrackMotion.ACQUIRE_MS + 20);
            Bitmap frame = render();
            assertEquals(0xFFFFBF47, OwnerTrackView.AMBER);
            assertTrue("left edge", hasAmber(frame, 100, 260));
            assertTrue("right edge", hasAmber(frame, 260, 260));
            assertTrue("bottom edge", hasAmber(frame, 180, 360));
            assertTrue("admin tab", hasAmber(frame, 104, 156));
            assertTrue("crosshair", hasAmber(frame, 180 - Math.round(3 * density()), 260));
            assertFalse("face stays unobstructed", hasAmber(frame, 130, 310));
        });
    }

    @Test public void followsMirroringAndResizeWithoutANewTrack() {
        onMain(() -> {
            showFor(5_000);
            SystemClock.sleep(OwnerTrackMotion.ACQUIRE_MS + 20);
            transform.setScale(-1f, 1f, WIDTH / 2f, 0f);
            Bitmap mirrored = render();
            assertTrue(hasAmber(mirrored, WIDTH - 100, 260));
            assertFalse(hasAmber(mirrored, 100, 260));
            transform.setScale(0.5f, 0.5f);
            assertTrue(hasAmber(render(), 50, 130));
        });
    }

    @Test public void drawsNothingOnceClearedExpiredOrWithoutAProjection() {
        onMain(() -> {
            showFor(5_000);
            SystemClock.sleep(OwnerTrackMotion.ACQUIRE_MS + 20);
            assertFalse(isBlank(render()));
            view.clear();
            assertTrue(isBlank(render()));

            showFor(40);
            SystemClock.sleep(60);
            assertTrue(isBlank(render()));
        });
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        instrumentation.runOnMainSync(() -> {
            view = new OwnerTrackView(instrumentation.getTargetContext(), () -> null);
            showFor(5_000);
            SystemClock.sleep(OwnerTrackMotion.ACQUIRE_MS + 20);
            assertTrue(isBlank(render()));
        });
    }

    @Test public void leavesTouchAndAccessibilityToTheCard() {
        onMain(() -> {
            assertFalse(view.isClickable());
            assertNull(view.getContentDescription());
            assertEquals(View.IMPORTANT_FOR_ACCESSIBILITY_NO, view.getImportantForAccessibility());
        });
    }

    private float density() {
        return view.getResources().getDisplayMetrics().density;
    }
}
