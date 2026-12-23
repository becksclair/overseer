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

    private static boolean hasYellow(Bitmap bitmap, int x, int y) {
        return hasColor(bitmap, x, y, OwnerTrackView.YELLOW);
    }

    /** Finds a pixel of a colour near a point, allowing for antialiasing of a fine line. */
    private static boolean hasColor(Bitmap bitmap, int x, int y, int wanted) {
        for (int dx = -3; dx <= 3; dx++) {
            for (int dy = -3; dy <= 3; dy++) {
                int px = x + dx;
                int py = y + dy;
                if (px < 0 || py < 0 || px >= bitmap.getWidth() || py >= bitmap.getHeight()) continue;
                int color = bitmap.getPixel(px, py);
                if (Color.alpha(color) > 200 && Math.abs(Color.red(color) - Color.red(wanted)) < 24
                        && Math.abs(Color.green(color) - Color.green(wanted)) < 24
                        && Math.abs(Color.blue(color) - Color.blue(wanted)) < 24) {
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

    /** The face is 200 px high, so its square is 266 px, from (47, 127) to (313, 393). */
    @Test public void drawsTheReticleAndLabelAroundTheProjectedFace() {
        onMain(() -> {
            showFor(5_000);
            SystemClock.sleep(OwnerTrackMotion.ACQUIRE_MS + 20);
            Bitmap frame = render();
            assertTrue("top left corner", hasYellow(frame, 47 + 14, 127 + 6));
            assertTrue("bottom right corner", hasYellow(frame, 313 - 14, 393 - 6));
            assertTrue("top tick", hasYellow(frame, 180, 127 + 16));
            assertTrue("left tick", hasYellow(frame, 47 + 16, 260));
            assertFalse("face stays unobstructed", hasYellow(frame, 180, 260));
            assertTrue("label", hasWhite(frame));
        });
    }

    @Test public void followsMirroringAndResizeWithoutANewTrack() {
        onMain(() -> {
            showFor(5_000);
            SystemClock.sleep(OwnerTrackMotion.ACQUIRE_MS + 20);
            transform.setScale(-1f, 1f, WIDTH / 2f, 0f);
            Bitmap mirrored = render();
            assertTrue(hasYellow(mirrored, WIDTH - 47 - 14, 127 + 6));
            assertFalse(hasYellow(mirrored, 47 + 14, 127 + 6));
            transform.setScale(0.5f, 0.5f);
            assertTrue(hasYellow(render(), 90 - 60, 130 - 63));
        });
    }

    private static boolean hasWhite(Bitmap bitmap) {
        for (int x = 0; x < bitmap.getWidth(); x += 4) {
            for (int y = 0; y < bitmap.getHeight(); y += 4) {
                if (hasColor(bitmap, x, y, 0xFFF4F4F4)) return true;
            }
        }
        return false;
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
}
