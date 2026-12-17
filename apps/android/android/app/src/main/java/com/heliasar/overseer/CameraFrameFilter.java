package com.heliasar.overseer;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

/**
 * Pure-Java frame filtering for the on-device camera vision pipeline: luma downsampling from
 * raw YUV_420_888 planes, change detection, sharpness and an IMU motion-blur gate.
 *
 * <p>Mirrors {@code packages/camera-vision/src/change-filter.ts} so the phone and desktop
 * pipelines agree on which frames are worth keeping.
 */
public final class CameraFrameFilter<T> {
    public static final double DEFAULT_CHANGE_THRESHOLD = 0.04;
    public static final long DEFAULT_WINDOW_MS = 250L;
    public static final int DEFAULT_MAX_SHIFT = 2;
    public static final double DEFAULT_MAX_ANGULAR_VEL_DEG_PER_SEC = 45.0;

    private static final int BLOCK_SIZE = 10;

    /** Unsigned 0..255 luma values stored in {@code byte[]}, row by row, length == width * height. */
    public record LumaPlane(int width, int height, byte[] data) {
        public LumaPlane {
            if (width <= 0 || height <= 0) {
                throw new IllegalArgumentException("Luma plane must have positive width and height");
            }
            if (data == null || data.length != width * height) {
                throw new IllegalArgumentException(
                        "Luma plane data length "
                                + (data == null ? 0 : data.length)
                                + " does not match "
                                + width
                                + "x"
                                + height
                                + " ("
                                + (width * height)
                                + ")");
            }
        }
    }

    /** A frame selected for downstream vision. */
    public record Kept<T>(T payload, LumaPlane luma, long atMs, double change, double sharpness) {}

    private final long windowMs;
    private final double threshold;
    private final int maxShift;
    private final double maxAngularVelDegPerSec;

    private Kept<T> lastKept;
    private Long windowStartMs;
    private final List<Kept<T>> pending = new ArrayList<>();
    private Long lastOfferedAtMs;
    private long blurDropCount;
    private long keptCount;

    public CameraFrameFilter() {
        this(
                DEFAULT_WINDOW_MS,
                DEFAULT_CHANGE_THRESHOLD,
                DEFAULT_MAX_SHIFT,
                DEFAULT_MAX_ANGULAR_VEL_DEG_PER_SEC);
    }

    public CameraFrameFilter(
            long windowMs,
            double threshold,
            int maxShift,
            double maxAngularVelDegPerSec) {
        if (windowMs <= 0) throw new IllegalArgumentException("windowMs must be positive");
        if (maxShift < 0) throw new IllegalArgumentException("maxShift must be non-negative");
        this.windowMs = windowMs;
        this.threshold = threshold;
        this.maxShift = maxShift;
        this.maxAngularVelDegPerSec = maxAngularVelDegPerSec;
    }

    /**
     * Downsamples a raw YUV_420_888 Y plane directly to {@code targetWidth}, preserving aspect
     * ratio after rotating the upright image by {@code rotationDegrees} (0, 90, 180 or 270).
     */
    public static LumaPlane downsampleLuma(
            byte[] yPlane,
            int srcWidth,
            int srcHeight,
            int rowStride,
            int pixelStride,
            int targetWidth,
            int rotationDegrees) {
        if (yPlane == null) throw new IllegalArgumentException("yPlane must not be null");
        if (srcWidth <= 0 || srcHeight <= 0) {
            throw new IllegalArgumentException("Source dimensions must be positive");
        }
        if (targetWidth <= 0) throw new IllegalArgumentException("targetWidth must be positive");
        if (pixelStride < 1) throw new IllegalArgumentException("pixelStride must be >= 1");
        if (rowStride < (long) srcWidth * pixelStride) {
            throw new IllegalArgumentException(
                    "rowStride " + rowStride + " is smaller than srcWidth * pixelStride");
        }
        if (rotationDegrees != 0
                && rotationDegrees != 90
                && rotationDegrees != 180
                && rotationDegrees != 270) {
            throw new IllegalArgumentException(
                    "rotationDegrees must be 0, 90, 180 or 270, got " + rotationDegrees);
        }
        long minimumLength =
                (long) (srcHeight - 1) * rowStride + (long) (srcWidth - 1) * pixelStride + 1;
        if (yPlane.length < minimumLength) {
            throw new IllegalArgumentException(
                    "yPlane length " + yPlane.length + " is smaller than required " + minimumLength);
        }

        boolean quarterTurn = rotationDegrees == 90 || rotationDegrees == 270;
        int uprightWidth = quarterTurn ? srcHeight : srcWidth;
        int uprightHeight = quarterTurn ? srcWidth : srcHeight;
        int targetHeight =
                Math.max(
                        1,
                        (int)
                                Math.round(
                                        (double) targetWidth * uprightHeight / uprightWidth));

        byte[] out = new byte[targetWidth * targetHeight];
        for (int ty = 0; ty < targetHeight; ty++) {
            int uy0 = (int) ((long) ty * uprightHeight / targetHeight);
            int uy1 = (int) ((long) (ty + 1) * uprightHeight / targetHeight);
            if (uy1 <= uy0) uy1 = Math.min(uprightHeight, uy0 + 1);
            for (int tx = 0; tx < targetWidth; tx++) {
                int ux0 = (int) ((long) tx * uprightWidth / targetWidth);
                int ux1 = (int) ((long) (tx + 1) * uprightWidth / targetWidth);
                if (ux1 <= ux0) ux1 = Math.min(uprightWidth, ux0 + 1);

                long sum = 0;
                int count = 0;
                for (int uy = uy0; uy < uy1; uy++) {
                    for (int ux = ux0; ux < ux1; ux++) {
                        int sx;
                        int sy;
                        switch (rotationDegrees) {
                            case 0 -> {
                                sx = ux;
                                sy = uy;
                            }
                            case 90 -> {
                                sx = uy;
                                sy = srcHeight - 1 - ux;
                            }
                            case 180 -> {
                                sx = srcWidth - 1 - ux;
                                sy = srcHeight - 1 - uy;
                            }
                            default -> {
                                sx = srcWidth - 1 - uy;
                                sy = ux;
                            }
                        }
                        sum += yPlane[sy * rowStride + sx * pixelStride] & 0xFF;
                        count++;
                    }
                }
                int value = (int) Math.round((double) sum / count);
                out[ty * targetWidth + tx] = (byte) Math.max(0, Math.min(255, value));
            }
        }
        return new LumaPlane(targetWidth, targetHeight, out);
    }

    private static void assertLuma(LumaPlane luma, String label) {
        if (luma == null) throw new IllegalArgumentException(label + " must not be null");
        // LumaPlane's canonical constructor already enforces positive dimensions and data length.
    }

    private static float[] boxBlur(LumaPlane luma) {
        int width = luma.width();
        int height = luma.height();
        byte[] data = luma.data();
        float[] horizontal = new float[width * height];

        for (int y = 0; y < height; y++) {
            int row = y * width;
            for (int x = 0; x < width; x++) {
                int left = data[row + (x > 0 ? x - 1 : 0)] & 0xFF;
                int middle = data[row + x] & 0xFF;
                int right = data[row + (x + 1 < width ? x + 1 : width - 1)] & 0xFF;
                horizontal[row + x] = (left + middle + right) / 3.0f;
            }
        }

        float[] blurred = new float[width * height];
        for (int y = 0; y < height; y++) {
            int above = (y > 0 ? y - 1 : 0) * width;
            int row = y * width;
            int below = (y + 1 < height ? y + 1 : height - 1) * width;
            for (int x = 0; x < width; x++) {
                blurred[row + x] =
                        (horizontal[above + x] + horizontal[row + x] + horizontal[below + x])
                                / 3.0f;
            }
        }
        return blurred;
    }

    private static float[] center(float[] plane) {
        double total = 0;
        for (float value : plane) total += value;
        double mean = total / plane.length;
        for (int i = 0; i < plane.length; i++) plane[i] = (float) (plane[i] - mean);
        return plane;
    }

    private static List<int[]> shiftsByDistance(int maxShift) {
        List<int[]> shifts = new ArrayList<>();
        for (int dy = -maxShift; dy <= maxShift; dy++) {
            for (int dx = -maxShift; dx <= maxShift; dx++) {
                shifts.add(new int[] {dx, dy});
            }
        }
        shifts.sort(
                Comparator.comparingInt((int[] s) -> s[0] * s[0] + s[1] * s[1]));
        return shifts;
    }

    /**
     * Mean absolute difference after 3x3 blur, brightness removal and global shift alignment.
     * The score is the worst 10-pixel block, so a small changed object still registers strongly.
     */
    public static double changeBetween(LumaPlane a, LumaPlane b, int maxShift) {
        assertLuma(a, "first luma plane");
        assertLuma(b, "second luma plane");
        if (a.width() != b.width() || a.height() != b.height()) return 1.0;
        if (maxShift < 0) {
            throw new IllegalArgumentException(
                    "maxShift must be a non-negative integer, got " + maxShift);
        }

        int width = a.width();
        int height = a.height();
        float[] centeredA = center(boxBlur(a));
        float[] centeredB = center(boxBlur(b));

        int bestDx = 0;
        int bestDy = 0;
        double bestMean = Double.POSITIVE_INFINITY;
        for (int[] shift : shiftsByDistance(maxShift)) {
            int dx = shift[0];
            int dy = shift[1];
            int x0 = Math.max(0, -dx);
            int x1 = Math.min(width, width - dx);
            int y0 = Math.max(0, -dy);
            int y1 = Math.min(height, height - dy);
            if (x0 >= x1 || y0 >= y1) continue;

            double sum = 0;
            for (int y = y0; y < y1; y++) {
                int rowA = y * width;
                int rowB = (y + dy) * width + dx;
                for (int x = x0; x < x1; x++) {
                    sum += Math.abs(centeredA[rowA + x] - centeredB[rowB + x]);
                }
            }
            double mean = sum / ((x1 - x0) * (y1 - y0));
            if (mean < bestMean) {
                bestMean = mean;
                bestDx = dx;
                bestDy = dy;
            }
        }

        int dx = bestDx;
        int dy = bestDy;
        int x0 = Math.max(0, -dx);
        int x1 = Math.min(width, width - dx);
        int y0 = Math.max(0, -dy);
        int y1 = Math.min(height, height - dy);
        int blocksX = (width + BLOCK_SIZE - 1) / BLOCK_SIZE;
        int blocksY = (height + BLOCK_SIZE - 1) / BLOCK_SIZE;
        double[] sums = new double[blocksX * blocksY];
        int[] counts = new int[blocksX * blocksY];

        for (int y = y0; y < y1; y++) {
            int rowA = y * width;
            int rowB = (y + dy) * width + dx;
            int blockRow = (y / BLOCK_SIZE) * blocksX;
            for (int x = x0; x < x1; x++) {
                int block = blockRow + x / BLOCK_SIZE;
                sums[block] += Math.abs(centeredA[rowA + x] - centeredB[rowB + x]);
                counts[block]++;
            }
        }

        double score = 0;
        for (int i = 0; i < sums.length; i++) {
            if (counts[i] == 0) continue;
            double blockScore = sums[i] / counts[i] / 255.0;
            if (blockScore > score) score = blockScore;
        }
        return Math.min(1.0, score);
    }

    /** Variance of the 4-neighbour Laplacian over the interior pixels. */
    public static double sharpness(LumaPlane luma) {
        assertLuma(luma, "luma plane");
        int width = luma.width();
        int height = luma.height();
        byte[] data = luma.data();
        if (width < 3 || height < 3) return 0.0;

        double sum = 0;
        double sumSquares = 0;
        long count = 0;
        for (int y = 1; y < height - 1; y++) {
            int row = y * width;
            for (int x = 1; x < width - 1; x++) {
                int i = row + x;
                int laplacian =
                        (data[i - width] & 0xFF)
                                + (data[i + width] & 0xFF)
                                + (data[i - 1] & 0xFF)
                                + (data[i + 1] & 0xFF)
                                - 4 * (data[i] & 0xFF);
                sum += laplacian;
                sumSquares += (double) laplacian * laplacian;
                count++;
            }
        }
        double mean = sum / count;
        return Math.max(0.0, sumSquares / count - mean * mean);
    }

    /** Returns true when no IMU reading is available or the angular velocity is small enough. */
    public static boolean isMotionStable(Double angularVelDegPerSec, double maxAngularVelDegPerSec) {
        if (angularVelDegPerSec == null) return true;
        double velocity = angularVelDegPerSec;
        if (Double.isNaN(velocity) || Double.isInfinite(velocity) || velocity < 0) return false;
        return velocity <= maxAngularVelDegPerSec;
    }

    private Kept<T> closeWindow() {
        List<Kept<T>> candidates = new ArrayList<>(pending);
        pending.clear();
        if (candidates.isEmpty()) return null;

        Kept<T> best = null;
        for (Kept<T> entry : candidates) {
            if (entry.change() < threshold) continue;
            if (best == null || entry.sharpness() > best.sharpness()) best = entry;
        }
        if (best != null) {
            lastKept = best;
            keptCount++;
            return best;
        }
        return null;
    }

    public synchronized Kept<T> offer(
            T payload, LumaPlane luma, long atMs, Double angularVelDegPerSec) {
        assertLuma(luma, "candidate luma plane");
        if (!isMotionStable(angularVelDegPerSec, maxAngularVelDegPerSec)) {
            blurDropCount++;
            return null;
        }
        if (lastOfferedAtMs != null && atMs < lastOfferedAtMs) {
            throw new IllegalArgumentException(
                    "Candidate went backwards in time: " + atMs + " ms after " + lastOfferedAtMs + " ms");
        }
        lastOfferedAtMs = atMs;

        if (lastKept == null) {
            Kept<T> first = new Kept<>(payload, luma, atMs, 1.0, sharpness(luma));
            lastKept = first;
            keptCount++;
            return first;
        }

        Kept<T> closed = null;
        if (windowStartMs != null && atMs >= windowStartMs + windowMs) {
            closed = closeWindow();
            windowStartMs = atMs;
        }
        if (windowStartMs == null) windowStartMs = atMs;

        pending.add(
                new Kept<>(
                        payload,
                        luma,
                        atMs,
                        changeBetween(luma, lastKept.luma(), maxShift),
                        sharpness(luma)));
        return closed;
    }

    public synchronized Kept<T> flush() {
        Kept<T> result = closeWindow();
        windowStartMs = null;
        return result;
    }

    public synchronized long blurDropCount() {
        return blurDropCount;
    }

    public synchronized long keptCount() {
        return keptCount;
    }

    public synchronized void reset() {
        lastKept = null;
        windowStartMs = null;
        pending.clear();
        lastOfferedAtMs = null;
        blurDropCount = 0;
        keptCount = 0;
    }
}
