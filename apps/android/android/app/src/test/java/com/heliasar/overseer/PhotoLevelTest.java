package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class PhotoLevelTest {
    private static final double EPS = 0.01;

    /** The phone stands in front of the scene, is turned counterclockwise as its user sees it, and looks up by `pitch`. */
    private static double[][] axes(double turned, double pitch, boolean front) {
        double c = Math.cos(Math.toRadians(turned)), s = Math.sin(Math.toRadians(turned));
        // World: east, north, up. Whoever looks at the screen looks north.
        double[] x = {c, 0, s}, y = {-s, 0, c}, z = {0, -1, 0};
        // Looking up with the rear lens leans the screen forward, with the front lens back.
        double tip = Math.toRadians(front ? -pitch : pitch);
        return new double[][] {tipped(x, tip), tipped(y, tip), tipped(z, tip)};
    }

    private static double[] tipped(double[] v, double angle) {
        return new double[] {v[0], v[1] * Math.cos(angle) - v[2] * Math.sin(angle),
            v[1] * Math.sin(angle) + v[2] * Math.cos(angle)};
    }

    private static float[] matrix(double[][] axes) {
        float[] matrix = new float[9];
        for (int row = 0; row < 3; row++) for (int axis = 0; axis < 3; axis++)
            matrix[3 * row + axis] = (float) axes[axis][row];
        return matrix;
    }

    private static PhotoLevel level(double turned, double pitch, boolean front, PhotoLevel before) {
        return PhotoLevel.of(matrix(axes(turned, pitch, front)), front, before);
    }

    /** Looks at a flagpole through the lens and measures how far it leans clockwise in the upright picture. */
    private static double leaningPole(double turned, boolean front, int surfaceRotation) {
        double[][] axes = axes(turned, 0, front);
        // Along the phone's own sides. The front lens sees the screen's right on its left.
        double right = axes[0][2] * (front ? -1 : 1), up = axes[1][2];
        // Rotation 1 has the phone's right side on top, which the front lens sees on its left.
        for (int i = 0; i < surfaceRotation; i++) {
            double before = right;
            right = front ? up : -up;
            up = front ? -before : before;
        }
        return Math.toDegrees(Math.atan2(right, up));
    }

    @Test public void aStraightPhoneHasNoLeanWhicheverSideIsUp() {
        for (boolean front : new boolean[] {false, true}) for (int side = 0; side < 4; side++) {
            PhotoLevel level = level(90 * side, 0, front, null);
            assertEquals(side, level.surfaceRotation());
            assertEquals(0, level.leanDegrees(), EPS);
            assertEquals(0, level.pitchDegrees(), EPS);
        }
    }

    @Test public void theLeanIsWhatThePictureShowsForBothLensesAndEverySide() {
        for (boolean front : new boolean[] {false, true}) for (int side = 0; side < 4; side++)
            for (double tilt : new double[] {-12, -3, 4, 11}) {
                PhotoLevel level = level(90 * side + tilt, 0, front, null);
                assertEquals(side, level.surfaceRotation());
                assertEquals(leaningPole(90 * side + tilt, front, side), level.leanDegrees(), EPS);
                assertEquals(-level.leanDegrees(), level.straighten(), EPS);
            }
    }

    @Test public void theLensThatLooksUpHasAPositivePitch() {
        for (boolean front : new boolean[] {false, true}) {
            assertEquals(20, level(0, 20, front, null).pitchDegrees(), EPS);
            assertEquals(-20, level(90, -20, front, null).pitchDegrees(), EPS);
        }
    }

    @Test public void nearTheDiagonalItKeepsTheSideItHad() {
        PhotoLevel portrait = level(40, 0, false, null);
        assertEquals(0, portrait.surfaceRotation());
        assertEquals(0, level(50, 0, false, portrait).surfaceRotation());
        PhotoLevel landscape = level(60, 0, false, portrait);
        assertEquals(1, landscape.surfaceRotation());
        assertEquals(1, level(40, 0, false, landscape).surfaceRotation());
    }

    @Test public void aPhoneThatLiesFlatKeepsItsSideAndIsNotStraightened() {
        PhotoLevel landscape = level(90, 0, false, null);
        PhotoLevel flat = level(37, -88, false, landscape);
        assertEquals(1, flat.surfaceRotation());
        assertEquals(0, flat.straighten(), EPS);
    }

    @Test public void aPhoneHeldAskewOnPurposeStaysSo() {
        assertEquals(0, level(30, 0, false, null).straighten(), EPS);
    }
}
