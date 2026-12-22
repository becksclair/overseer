package com.heliasar.overseer;

import com.heliasar.overseer.OwnerFaceIdentityDetector.NormalizedBox;

/**
 * Pure coordinate math between an upright normalized face box, the camera sensor and the preview.
 *
 * <p>Tracks are held in sensor coordinates because those do not move when the display rotates or
 * the preview is resized. CameraX's sensor-to-view matrix then supplies rotation, lens mirroring,
 * crop and scale. Matrices are row-major {@code float[9]} in {@code android.graphics.Matrix} order.
 */
final class OwnerTrackProjection {
    private OwnerTrackProjection() {}

    /** Maps an upright, top-left normalized box to a sensor rect, or null when it is not mappable. */
    static float[] uprightToSensor(
        NormalizedBox box,
        int bufferWidth,
        int bufferHeight,
        int rotationDegrees,
        float[] sensorToBuffer
    ) {
        float[] bufferToSensor = invertAffine(sensorToBuffer);
        if (box == null || bufferToSensor == null || bufferWidth <= 0 || bufferHeight <= 0) return null;
        return mapRect(bufferToSensor, uprightToBuffer(box, bufferWidth, bufferHeight, rotationDegrees));
    }

    /** Undoes the clockwise rotation that made the analysis buffer upright. */
    static float[] uprightToBuffer(NormalizedBox box, int width, int height, int rotationDegrees) {
        double left;
        double top;
        double right;
        double bottom;
        switch (OwnerFaceIdentityDetector.normalizeRotationDegrees(rotationDegrees)) {
            case 90 -> {
                left = box.yMin();
                right = box.yMax();
                top = 1.0 - box.xMax();
                bottom = 1.0 - box.xMin();
            }
            case 180 -> {
                left = 1.0 - box.xMax();
                right = 1.0 - box.xMin();
                top = 1.0 - box.yMax();
                bottom = 1.0 - box.yMin();
            }
            case 270 -> {
                left = 1.0 - box.yMax();
                right = 1.0 - box.yMin();
                top = box.xMin();
                bottom = box.xMax();
            }
            default -> {
                left = box.xMin();
                right = box.xMax();
                top = box.yMin();
                bottom = box.yMax();
            }
        }
        return new float[] {
            (float) (left * width), (float) (top * height),
            (float) (right * width), (float) (bottom * height),
        };
    }

    /** Bounding rect of the mapped corners, ordered left, top, right, bottom even when mirrored. */
    static float[] mapRect(float[] m, float[] rect) {
        float left = Float.POSITIVE_INFINITY;
        float top = Float.POSITIVE_INFINITY;
        float right = Float.NEGATIVE_INFINITY;
        float bottom = Float.NEGATIVE_INFINITY;
        for (int corner = 0; corner < 4; corner++) {
            float x = rect[(corner & 1) == 0 ? 0 : 2];
            float y = rect[(corner & 2) == 0 ? 1 : 3];
            float mappedX = m[0] * x + m[1] * y + m[2];
            float mappedY = m[3] * x + m[4] * y + m[5];
            left = Math.min(left, mappedX);
            top = Math.min(top, mappedY);
            right = Math.max(right, mappedX);
            bottom = Math.max(bottom, mappedY);
        }
        return new float[] { left, top, right, bottom };
    }

    private static float[] invertAffine(float[] m) {
        if (m == null || m.length != 9) return null;
        double det = (double) m[0] * m[4] - (double) m[1] * m[3];
        if (!Double.isFinite(det) || Math.abs(det) < 1e-12) return null;
        return new float[] {
            (float) (m[4] / det),
            (float) (-m[1] / det),
            (float) (((double) m[1] * m[5] - (double) m[4] * m[2]) / det),
            (float) (-m[3] / det),
            (float) (m[0] / det),
            (float) (((double) m[3] * m[2] - (double) m[0] * m[5]) / det),
            0f, 0f, 1f,
        };
    }
}
