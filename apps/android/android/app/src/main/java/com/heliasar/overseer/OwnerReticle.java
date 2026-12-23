package com.heliasar.overseer;

import android.graphics.Path;

/**
 * The ADMIN reticle from Person of Interest, in density-independent pixels. The desktop and iPad
 * draw the same shape. See {@code apps/desktop/src/owner-overlay.ts} for the measured original.
 */
final class OwnerReticle {
    /** Smaller than this, the reticle has no room for its dashes and corners. */
    private static final float MIN_SIDE = 20f;
    /** "ADMIN" in strokes 4.6 wide, on a square of 500. */
    static final float LABEL_WIDTH = 102.5f;
    static final float LABEL_HEIGHT = 23f;
    private static final float LABEL_MIN_HEIGHT = 8f;
    /** Extra room a new spot needs, so a face at the limit cannot flip the label back and forth. */
    private static final float LABEL_SLACK = 6f;
    static final int NOWHERE = 0;
    static final int RIGHT = 1;
    static final int LEFT = 2;
    static final int BELOW = 3;
    static final int ABOVE = 4;
    static final int INSIDE = 5;
    private static final float[][] LABEL_STROKES = {
        { 2.3f, 23, 2.3f, 7.5f, 7.5f, 2.3f, 12, 2.3f, 17.4f, 7.5f, 17.4f, 23 },
        { 2.3f, 13.5f, 17.4f, 13.5f },
        { 26.2f, 2.3f, 35.6f, 2.3f, 41.4f, 8, 41.4f, 15, 35.6f, 20.7f, 26.2f, 20.7f, 26.2f, 0 },
        { 49.9f, 23, 49.9f, 0 },
        { 67.2f, 23, 67.2f, 0 },
        { 49.9f, 3, 58.5f, 11.2f, 67.2f, 3 },
        { 76.3f, 23, 76.3f, 0 },
        { 85.8f, 23, 85.8f, 0 },
        { 100.2f, 23, 100.2f, 0 },
        { 85.8f, 4, 100.2f, 15 },
    };

    private OwnerReticle() {}

    /**
     * Writes left, top and side of the square centered on a face. The view cuts off what is outside
     * it, because moving the square inside could put it on someone else. A small change in size
     * keeps the shown one, so the drawing is reused.
     */
    static void square(float[] face, float viewWidth, float viewHeight, float shown, float[] out) {
        float side = Math.max(MIN_SIDE, 1.33f * Math.max(face[2] - face[0], face[3] - face[1]));
        if (Math.abs(side - shown) < 0.04f * shown) side = shown;
        side = Math.min(side, Math.min(viewWidth, viewHeight));
        out[0] = (face[0] + face[2] - side) / 2f;
        out[1] = (face[1] + face[3] - side) / 2f;
        out[2] = side;
    }

    static float labelScale(float side) {
        return Math.max(side / 500f, LABEL_MIN_HEIGHT / LABEL_HEIGHT);
    }

    /**
     * Writes left and top of the label: beside the square like on screen, or wherever there is room.
     * Returns the spot it chose, to pass back as the shown one.
     */
    static int label(
        float[] square, float viewWidth, float safeTop, float safeBottom, int shown, float[] out
    ) {
        float left = square[0];
        float top = square[1];
        float side = square[2];
        float width = LABEL_WIDTH * labelScale(side);
        float height = LABEL_HEIGHT * labelScale(side);
        float gap = Math.max(3f, 0.056f * side);
        out[1] = clamp(top + 0.356f * side - height / 2f, safeTop, safeBottom - height);
        out[0] = left + side + gap;
        if (fits(RIGHT, shown, viewWidth - out[0] - width)) return RIGHT;
        out[0] = left - gap - width;
        if (fits(LEFT, shown, out[0])) return LEFT;
        out[0] = clamp(left + (side - width) / 2f, 0f, viewWidth - width);
        out[1] = top + side + gap;
        if (fits(BELOW, shown, Math.min(out[1] - safeTop, safeBottom - out[1] - height))) return BELOW;
        out[1] = top - gap - height;
        if (fits(ABOVE, shown, Math.min(out[1] - safeTop, safeBottom - out[1] - height))) return ABOVE;
        out[1] = clamp(top + 0.87f * side - height, safeTop, safeBottom - height);
        return INSIDE;
    }

    private static boolean fits(int spot, int shown, float room) {
        return room >= (shown == NOWHERE || shown == spot ? 0f : LABEL_SLACK);
    }

    static Path labelPath() {
        Path path = new Path();
        for (float[] stroke : LABEL_STROKES) {
            path.moveTo(stroke[0], stroke[1]);
            for (int i = 2; i < stroke.length; i += 2) path.lineTo(stroke[i], stroke[i + 1]);
        }
        return path;
    }

    /** Small squares get fewer dashes and lines of at least a pixel. */
    static void draw(Path path, float side) {
        path.rewind();
        float line = Math.max(1f, 0.0195f * side);
        float thick = Math.max(2f, 0.042f * side);
        float inset = (thick - line) / 2f;
        float across = Math.max(0.086f * side, 2.1f * thick);
        float down = across + 0.006f * side;
        float stub = down + 0.036f * side;
        float far = side - inset - line;
        float middle = (side - line) / 2f;
        float reach = 0.102f * side - inset;

        rect(path, middle, inset, line, reach);
        rect(path, middle, side - inset - reach, line, reach);
        rect(path, inset, middle, reach, line);
        rect(path, side - inset - reach, middle, reach, line);

        float dash = 1.307f;
        int count = side >= 45f ? 8 : side >= 33f ? 6 : 4;
        float gapAcross = (side - 2f * across) / (count * dash + count + 0.53f);
        for (int i = 0; i < count; i++) {
            float x = across + gapAcross * (0.765f + i * (dash + 1f));
            rect(path, x, inset, gapAcross * dash, line);
            rect(path, x, far, gapAcross * dash, line);
        }
        float gapDown = (side - 2f * stub) / ((count - 1) * dash + count);
        for (int i = 0; i < count - 1; i++) {
            float y = stub + gapDown * (1f + i * (dash + 1f));
            rect(path, inset, y, line, gapDown * dash);
            rect(path, far, y, line, gapDown * dash);
        }

        float radius = 0.9f * thick;
        for (int corner = 0; corner < 4; corner++) {
            float ox = (corner & 1) == 0 ? 0f : side;
            float oy = (corner & 2) == 0 ? 0f : side;
            float dx = ox == 0f ? 1f : -1f;
            float dy = oy == 0f ? 1f : -1f;
            path.moveTo(ox, oy + dy * radius);
            path.quadTo(ox, oy, ox + dx * radius, oy);
            path.lineTo(ox + dx * across, oy);
            path.lineTo(ox + dx * across, oy + dy * thick);
            path.lineTo(ox + dx * thick, oy + dy * thick);
            path.lineTo(ox + dx * thick, oy + dy * down);
            path.lineTo(ox + dx * (inset + line), oy + dy * down);
            path.lineTo(ox + dx * (inset + line), oy + dy * stub);
            path.lineTo(ox + dx * inset, oy + dy * stub);
            path.lineTo(ox + dx * inset, oy + dy * down);
            path.lineTo(ox, oy + dy * down);
            path.close();
        }
    }

    private static void rect(Path path, float x, float y, float width, float height) {
        path.addRect(x, y, x + width, y + height, Path.Direction.CW);
    }

    private static float clamp(float value, float low, float high) {
        return Math.max(low, Math.min(value, high));
    }
}
