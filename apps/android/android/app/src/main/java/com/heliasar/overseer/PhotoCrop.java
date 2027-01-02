package com.heliasar.overseer;

import com.heliasar.overseer.OwnerFaceIdentityDetector.NormalizedBox;
import java.util.List;

/**
 * A straight cut out of an upright picture, in its pixels. The picture turns clockwise by `degrees` around
 * the middle of the cut, and then `width` by `height` around that middle remain.
 */
record PhotoCrop(double centerX, double centerY, double width, double height, double degrees) {
    /**
     * Fits what was asked for to what the picture has. Turning leaves empty corners, so the cut gets smaller
     * until none shows. It grows around a head that it would cut through. If both are impossible, it turns less.
     *
     * @param wanted the part of the picture to keep, from 0 to 1, or null for all of it
     * @param faces in the same measure. One whose middle is outside `wanted` was left out on purpose
     */
    static PhotoCrop fit(int width, int height, NormalizedBox wanted, double degrees, List<NormalizedBox> faces) {
        NormalizedBox part = wanted == null ? new NormalizedBox(0, 0, 1, 1) : wanted;
        List<NormalizedBox> heads = faces.stream().filter(face -> holds(part, face))
            .map(PhotoFraming::head).map(PhotoCrop::inside).toList();
        for (int quarters = 4; quarters > 0; quarters--) {
            PhotoCrop crop = of(width, height, part, degrees * quarters / 4, heads);
            if (crop.keeps(width, height, heads)) return crop;
        }
        return of(width, height, part, 0, heads);
    }

    private static boolean holds(NormalizedBox part, NormalizedBox face) {
        double x = (face.xMin() + face.xMax()) / 2, y = (face.yMin() + face.yMax()) / 2;
        return x >= part.xMin() && x <= part.xMax() && y >= part.yMin() && y <= part.yMax();
    }

    private static NormalizedBox inside(NormalizedBox box) {
        return new NormalizedBox(Math.max(0, box.xMin()), Math.max(0, box.yMin()),
            Math.min(1, box.xMax()), Math.min(1, box.yMax()));
    }

    private static PhotoCrop of(int width, int height, NormalizedBox part, double degrees, List<NormalizedBox> heads) {
        var asked = new PhotoCrop((part.xMin() + part.xMax()) / 2 * width, (part.yMin() + part.yMax()) / 2 * height,
            (part.xMax() - part.xMin()) * width, (part.yMax() - part.yMin()) * height, degrees);
        double left = -asked.width / 2, right = asked.width / 2, top = -asked.height / 2, bottom = asked.height / 2;
        for (NormalizedBox head : heads) for (double[] corner : corners(width, height, head)) {
            double[] at = asked.turned(corner[0], corner[1]);
            left = Math.min(left, at[0]);
            right = Math.max(right, at[0]);
            top = Math.min(top, at[1]);
            bottom = Math.max(bottom, at[1]);
        }
        double[] middle = asked.back((left + right) / 2, (top + bottom) / 2);
        double cos = Math.abs(Math.cos(Math.toRadians(degrees))), sin = Math.abs(Math.sin(Math.toRadians(degrees)));
        double w = right - left, h = bottom - top;
        double scale = Math.min(1, Math.min(width / (w * cos + h * sin), height / (w * sin + h * cos)));
        w *= scale;
        h *= scale;
        double reachX = (w * cos + h * sin) / 2, reachY = (w * sin + h * cos) / 2;
        return new PhotoCrop(Math.max(reachX, Math.min(width - reachX, middle[0])),
            Math.max(reachY, Math.min(height - reachY, middle[1])), w, h, degrees);
    }

    private static double[][] corners(int width, int height, NormalizedBox box) {
        double left = box.xMin() * width, right = box.xMax() * width;
        double top = box.yMin() * height, bottom = box.yMax() * height;
        return new double[][] {{left, top}, {right, top}, {left, bottom}, {right, bottom}};
    }

    /** From a place in the picture to one measured from the middle of the cut. */
    double[] turned(double x, double y) {
        double cos = Math.cos(Math.toRadians(degrees)), sin = Math.sin(Math.toRadians(degrees));
        double dx = x - centerX, dy = y - centerY;
        return new double[] {dx * cos - dy * sin, dx * sin + dy * cos};
    }

    private double[] back(double x, double y) {
        double cos = Math.cos(Math.toRadians(degrees)), sin = Math.sin(Math.toRadians(degrees));
        return new double[] {centerX + x * cos + y * sin, centerY - x * sin + y * cos};
    }

    private boolean keeps(int pictureWidth, int pictureHeight, List<NormalizedBox> heads) {
        // Less than a pixel is rounding.
        for (NormalizedBox head : heads) for (double[] corner : corners(pictureWidth, pictureHeight, head)) {
            double[] at = turned(corner[0], corner[1]);
            if (Math.abs(at[0]) > width / 2 + 1 || Math.abs(at[1]) > height / 2 + 1) return false;
        }
        return true;
    }

    /** Nothing would change, so the file can stay as the camera wrote it. */
    boolean isWhole(int pictureWidth, int pictureHeight) {
        return Math.abs(degrees) < 0.3 && width > pictureWidth - 2 && height > pictureHeight - 2;
    }
}
