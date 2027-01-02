package com.heliasar.overseer;

/**
 * How the phone stands, from gravity alone. A phone that is propped up on its side often keeps its
 * screen in portrait, so the display cannot say which way up a picture is.
 *
 * @param surfaceRotation the {@code Surface.ROTATION_*} value whose top edge is up
 * @param leanDegrees how far upright things lean clockwise in the picture
 * @param pitchDegrees how far the lens looks up, or down if negative
 */
record PhotoLevel(int surfaceRotation, double leanDegrees, double pitchDegrees) {
    /** A phone that lies flat has no side that is up. */
    private static final double FLAT = 0.35;
    /** Past the diagonal, so that a phone held near it does not flip back and forth. */
    private static final double TURN_DEGREES = 55;

    /** Above this, the phone was held askew on purpose, or it lies on something. */
    static final double MOST_LEAN = 15;

    /**
     * @param rotationMatrix9 as {@code SensorManager.getRotationMatrixFromVector} fills it
     * @param before what it was, or null
     */
    static PhotoLevel of(float[] rotationMatrix9, boolean front, PhotoLevel before) {
        // The third row is the sky, seen from the phone: x to its right, y to its top, z out of the screen.
        double x = rotationMatrix9[6], y = rotationMatrix9[7], z = rotationMatrix9[8];
        double looksUp = Math.toDegrees(Math.asin(Math.max(-1, Math.min(1, front ? z : -z))));
        int kept = before == null ? 0 : before.surfaceRotation;
        if (Math.hypot(x, y) < FLAT) return new PhotoLevel(kept, 0, looksUp);

        double turned = Math.toDegrees(Math.atan2(x, y));
        double off = within180(turned - 90 * kept);
        int rotation = before != null && Math.abs(off) <= TURN_DEGREES
            ? kept : Math.floorMod((int) Math.round(turned / 90), 4);
        double rest = within180(turned - 90 * rotation);
        // The front lens looks the other way, so left and right change places.
        return new PhotoLevel(rotation, front ? -rest : rest, looksUp);
    }

    private static double within180(double degrees) {
        double turned = degrees % 360;
        if (turned > 180) return turned - 360;
        return turned <= -180 ? turned + 360 : turned;
    }

    /** What to turn the picture by, clockwise, so that upright things stand upright. */
    double straighten() { return Math.abs(leanDegrees) > MOST_LEAN ? 0 : -leanDegrees; }
}
