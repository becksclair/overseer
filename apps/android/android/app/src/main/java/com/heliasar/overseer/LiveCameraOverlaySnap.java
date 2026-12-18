package com.heliasar.overseer;

/**
 * Pure corner-snapping and boundary math for the draggable live camera preview card.
 */
final class LiveCameraOverlaySnap {
    static final float VELOCITY_PROJECTION_SECONDS = 0.14f;

    enum Corner {
        TOP_LEFT,
        TOP_RIGHT,
        BOTTOM_LEFT,
        BOTTOM_RIGHT
    }

    static final class Bounds {
        final float minX;
        final float minY;
        final float maxX;
        final float maxY;

        Bounds(float minX, float minY, float maxX, float maxY) {
            this.minX = minX;
            this.minY = minY;
            this.maxX = maxX;
            this.maxY = maxY;
        }
    }

    static final class Point {
        final float x;
        final float y;

        Point(float x, float y) {
            this.x = x;
            this.y = y;
        }
    }

    private LiveCameraOverlaySnap() {}

    static Bounds snapBounds(
        float hostWidth,
        float hostHeight,
        float cardWidth,
        float cardHeight,
        float insetLeft,
        float insetTop,
        float insetRight,
        float insetBottom,
        float horizontalMargin,
        float topMargin,
        float bottomMargin
    ) {
        float minX = insetLeft + horizontalMargin;
        float maxX = Math.max(minX, hostWidth - insetRight - horizontalMargin - cardWidth);
        float minY = insetTop + topMargin;
        float maxY = Math.max(minY, hostHeight - insetBottom - bottomMargin - cardHeight);
        return new Bounds(minX, minY, maxX, maxY);
    }

    static Point originFor(Corner corner, Bounds bounds) {
        switch (corner) {
            case TOP_LEFT:
                return new Point(bounds.minX, bounds.minY);
            case BOTTOM_LEFT:
                return new Point(bounds.minX, bounds.maxY);
            case BOTTOM_RIGHT:
                return new Point(bounds.maxX, bounds.maxY);
            case TOP_RIGHT:
            default:
                return new Point(bounds.maxX, bounds.minY);
        }
    }

    static float rubberBand(float value, float min, float max, float limit) {
        if (limit <= 0f) {
            return Math.max(min, Math.min(max, value));
        }
        if (value < min) {
            float delta = min - value;
            float dampened = (float) (limit * (1.0 - Math.exp(-delta / (limit * 2.5))));
            return min - dampened;
        }
        if (value > max) {
            float delta = value - max;
            float dampened = (float) (limit * (1.0 - Math.exp(-delta / (limit * 2.5))));
            return max + dampened;
        }
        return value;
    }

    static Point clampedDragOrigin(
        float proposedX,
        float proposedY,
        float hostWidth,
        float hostHeight,
        float cardWidth,
        float cardHeight,
        Bounds bounds,
        float rubberBandLimit
    ) {
        float x = rubberBand(proposedX, bounds.minX, bounds.maxX, rubberBandLimit);
        float y = rubberBand(proposedY, bounds.minY, bounds.maxY, rubberBandLimit);
        float hardMaxX = Math.max(0f, hostWidth - cardWidth);
        float hardMaxY = Math.max(0f, hostHeight - cardHeight);
        return new Point(
            Math.min(Math.max(0f, x), hardMaxX),
            Math.min(Math.max(0f, y), hardMaxY)
        );
    }

    static Corner targetCorner(
        float currentX,
        float currentY,
        float velocityX,
        float velocityY,
        Bounds bounds
    ) {
        float projectedX = currentX + velocityX * VELOCITY_PROJECTION_SECONDS;
        float projectedY = currentY + velocityY * VELOCITY_PROJECTION_SECONDS;
        Corner best = Corner.TOP_RIGHT;
        float bestDistSq = Float.MAX_VALUE;
        for (Corner corner : Corner.values()) {
            Point pt = originFor(corner, bounds);
            float dx = projectedX - pt.x;
            float dy = projectedY - pt.y;
            float distSq = dx * dx + dy * dy;
            if (distSq < bestDistSq) {
                bestDistSq = distSq;
                best = corner;
            }
        }
        return best;
    }
}
