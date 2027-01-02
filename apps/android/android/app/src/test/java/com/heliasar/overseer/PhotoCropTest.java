package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import com.heliasar.overseer.OwnerFaceIdentityDetector.NormalizedBox;
import java.util.ArrayList;
import java.util.List;
import java.util.Random;
import org.junit.Test;

public class PhotoCropTest {
    private static final int[][] SIZES = {{3000, 4000}, {4000, 3000}};

    /** No corner of the cut may lie outside the picture. */
    private static void assertInside(PhotoCrop crop, int width, int height) {
        double angle = Math.toRadians(-crop.degrees());
        for (int sideX = -1; sideX <= 1; sideX += 2) for (int sideY = -1; sideY <= 1; sideY += 2) {
            double dx = sideX * crop.width() / 2, dy = sideY * crop.height() / 2;
            double x = crop.centerX() + dx * Math.cos(angle) - dy * Math.sin(angle);
            double y = crop.centerY() + dx * Math.sin(angle) + dy * Math.cos(angle);
            assertTrue(x >= -0.01 && x <= width + 0.01 && y >= -0.01 && y <= height + 0.01);
        }
    }

    private static boolean shows(PhotoCrop crop, double x, double y) {
        double[] at = crop.turned(x, y);
        return Math.abs(at[0]) <= crop.width() / 2 + 1 && Math.abs(at[1]) <= crop.height() / 2 + 1;
    }

    private static boolean showsHead(PhotoCrop crop, NormalizedBox face, int width, int height) {
        NormalizedBox head = PhotoFraming.head(face);
        for (double x : new double[] {Math.max(0, head.xMin()), Math.min(1, head.xMax())})
            for (double y : new double[] {Math.max(0, head.yMin()), Math.min(1, head.yMax())})
                if (!shows(crop, x * width, y * height)) return false;
        return true;
    }

    @Test public void aStraightPictureStaysWhole() {
        for (int[] size : SIZES) {
            PhotoCrop crop = PhotoCrop.fit(size[0], size[1], null, 0, List.of());
            assertTrue(crop.isWhole(size[0], size[1]));
        }
    }

    @Test public void straighteningLeavesNoEmptyCornerAndKeepsTheShape() {
        for (int[] size : SIZES) for (double degrees : new double[] {-15, -4, 2, 9}) {
            PhotoCrop crop = PhotoCrop.fit(size[0], size[1], null, degrees, List.of());
            assertEquals(degrees, crop.degrees(), 0);
            assertInside(crop, size[0], size[1]);
            assertEquals((double) size[0] / size[1], crop.width() / crop.height(), 0.001);
            assertFalse(crop.isWhole(size[0], size[1]));
        }
        assertTrue(PhotoCrop.fit(3000, 4000, null, 2, List.of()).width() > 2800);
    }

    @Test public void noCutShowsAnEmptyCorner() {
        var random = new Random(1307);
        for (int i = 0; i < 20_000; i++) {
            int[] size = SIZES[i % 2];
            double left = random.nextDouble() * 0.9, top = random.nextDouble() * 0.9;
            var wanted = new NormalizedBox(left, top, left + 0.05 + random.nextDouble() * (0.95 - left),
                top + 0.05 + random.nextDouble() * (0.95 - top));
            var faces = new ArrayList<NormalizedBox>();
            for (int face = random.nextInt(4); face > 0; face--) {
                double x = random.nextDouble() * 0.9, y = random.nextDouble() * 0.9, high = 0.02 + random.nextDouble() * 0.4;
                faces.add(new NormalizedBox(x, y, x + high * 0.8, y + high));
            }
            assertInside(PhotoCrop.fit(size[0], size[1], i % 3 == 0 ? null : wanted,
                random.nextDouble() * 90 - 45, faces), size[0], size[1]);
        }
    }

    @Test public void theCutIsWhatWasAskedFor() {
        PhotoCrop crop = PhotoCrop.fit(4000, 3000, new NormalizedBox(0.1, 0.2, 0.6, 0.9), 0, List.of());
        assertEquals(1400, crop.centerX(), 0.01);
        assertEquals(1650, crop.centerY(), 0.01);
        assertEquals(2000, crop.width(), 0.01);
        assertEquals(2100, crop.height(), 0.01);
    }

    @Test public void growsAroundAHeadThatItWouldCut() {
        var face = new NormalizedBox(0.25, 0.3, 0.45, 0.5);
        for (int[] size : SIZES) for (double degrees : new double[] {0, -6, 6}) {
            PhotoCrop crop = PhotoCrop.fit(size[0], size[1], new NormalizedBox(0.3, 0.35, 0.8, 0.8), degrees, List.of(face));
            assertEquals(degrees, crop.degrees(), 0);
            assertInside(crop, size[0], size[1]);
            assertTrue(showsHead(crop, face, size[0], size[1]));
        }
    }

    @Test public void leavesOutAFaceOutsideTheCut() {
        PhotoCrop crop = PhotoCrop.fit(4000, 3000, new NormalizedBox(0.3, 0, 1, 1), 0,
            List.of(new NormalizedBox(0.05, 0.4, 0.2, 0.6)));
        assertEquals(2800, crop.width(), 0.01);
    }

    @Test public void twoFacesNearTheEdgesAreWorthMoreThanALevelPicture() {
        var left = new NormalizedBox(0.03, 0.05, 0.15, 0.17);
        var right = new NormalizedBox(0.85, 0.75, 0.97, 0.87);
        for (int[] size : SIZES) for (double degrees : new double[] {-10, 10}) {
            PhotoCrop crop = PhotoCrop.fit(size[0], size[1], null, degrees, List.of(left, right));
            assertTrue(Math.abs(crop.degrees()) < 10);
            assertInside(crop, size[0], size[1]);
            assertTrue(showsHead(crop, left, size[0], size[1]));
            assertTrue(showsHead(crop, right, size[0], size[1]));
        }
    }

    @Test public void turnsTheWayThePictureIsTurned() {
        // Clockwise by 90 degrees, what was above the middle comes to lie on its right.
        double[] at = new PhotoCrop(100, 100, 10, 10, 90).turned(100, 90);
        assertEquals(10, at[0], 1e-9);
        assertEquals(0, at[1], 1e-9);
    }
}
