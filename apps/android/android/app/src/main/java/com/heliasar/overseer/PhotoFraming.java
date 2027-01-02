package com.heliasar.overseer;

import com.heliasar.overseer.OwnerFaceIdentityDetector.NormalizedBox;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * What the phone measures in one live frame, as the picture will show it: x from its left, y from its
 * top, both from 0 to 1. A box may reach over the edge.
 *
 * @param level null without a motion sensor
 * @param faceLight mean brightness of the faces from 0 to 1, null without faces
 * @param restLight the same for everything else
 */
record PhotoFraming(String camera, double zoom, boolean portrait, List<NormalizedBox> faces, PhotoLevel level,
        Double faceLight, Double restLight) {
    /** The detector marks a face from brows to chin. The hair and ears around it belong to the head. */
    private static final double HAIR = 0.25, EARS = 0.1, CHIN = 0.08;
    /** People in the background are much smaller than those who pose. */
    private static final double POSING = 0.4;

    private static final double MOVED = 0.06, GREW = 1.15, LEANED = 1.5, LIT = 0.1;

    /** Those who pose, from left to right. */
    PhotoFraming {
        faces = posing(faces);
    }

    static List<NormalizedBox> posing(List<NormalizedBox> all) {
        double tallest = all.stream().mapToDouble(PhotoFraming::height).max().orElse(0);
        return all.stream().filter(face -> height(face) >= POSING * tallest)
            .sorted(Comparator.comparingDouble(PhotoFraming::x)).toList();
    }

    static double height(NormalizedBox face) { return face.yMax() - face.yMin(); }

    private static double x(NormalizedBox face) { return (face.xMin() + face.xMax()) / 2; }

    private static double y(NormalizedBox face) { return (face.yMin() + face.yMax()) / 2; }

    static NormalizedBox head(NormalizedBox face) {
        double width = face.xMax() - face.xMin();
        return new NormalizedBox(face.xMin() - EARS * width, face.yMin() - HAIR * height(face),
            face.xMax() + EARS * width, face.yMax() + CHIN * height(face));
    }

    /** The edges of the picture that cut this head. */
    static List<String> cutOff(NormalizedBox face) {
        NormalizedBox head = head(face);
        var edges = new ArrayList<String>();
        if (head.xMin() < 0) edges.add("left");
        if (head.xMax() > 1) edges.add("right");
        if (head.yMin() < 0) edges.add("top");
        if (head.yMax() > 1) edges.add("bottom");
        return edges;
    }

    /** Those whose whole head is in the picture. */
    List<NormalizedBox> whole() { return faces.stream().filter(face -> cutOff(face).isEmpty()).toList(); }

    /** More than someone does who tries to stand still. */
    static boolean moved(NormalizedBox now, NormalizedBox then) {
        double grew = height(now) / height(then);
        return grew > GREW || grew < 1 / GREW || Math.hypot(x(now) - x(then), y(now) - y(then)) > MOVED;
    }

    /** Whether someone who hears about it would have something new to say. */
    boolean differs(PhotoFraming other) {
        if (other == null || !camera.equals(other.camera) || portrait != other.portrait || zoom != other.zoom
                || faces.size() != other.faces.size() || (level == null) != (other.level == null)) return true;
        for (int i = 0; i < faces.size(); i++) {
            NormalizedBox now = faces.get(i), then = other.faces.get(i);
            if (!cutOff(now).equals(cutOff(then)) || moved(now, then)) return true;
        }
        return level != null && Math.abs(level.leanDegrees() - other.level.leanDegrees()) > LEANED
            || changed(faceLight, other.faceLight) || changed(restLight, other.restLight);
    }

    private static boolean changed(Double now, Double then) {
        return now == null || then == null ? now != then : Math.abs(now - then) > LIT;
    }

    JSONObject json() throws JSONException {
        var people = new JSONArray();
        for (NormalizedBox face : faces) {
            var person = new JSONObject().put("x", two(x(face))).put("y", two(y(face)))
                .put("faceHeight", two(height(face)));
            List<String> cut = cutOff(face);
            if (!cut.isEmpty()) person.put("cutOff", new JSONArray(cut));
            people.put(person);
        }
        var state = new JSONObject().put("camera", camera).put("zoom", two(zoom))
            .put("picture", portrait ? "portrait" : "landscape").put("faces", people);
        if (level != null) state.put("leanDegrees", Math.round(level.leanDegrees()))
            .put("lensPitchDegrees", Math.round(level.pitchDegrees()));
        // Putting null adds nothing.
        return state.put("faceLight", faceLight == null ? null : two(faceLight))
            .put("backgroundLight", restLight == null ? null : two(restLight));
    }

    static double two(double value) { return Math.round(value * 100) / 100.0; }

    /** The mean brightness of the faces and of the rest, from a frame as the sensor delivers it. */
    static Double[] light(byte[] luma, int width, int height, int rotationDegrees, List<NormalizedBox> faces) {
        final int across = 48;
        double onFaces = 0, elsewhere = 0;
        int faceCount = 0, restCount = 0;
        for (int row = 0; row < across; row++) for (int column = 0; column < across; column++) {
            double u = (column + 0.5) / across, v = (row + 0.5) / across;
            double value = at(luma, width, height, rotationDegrees, u, v);
            boolean isFace = faces.stream().anyMatch(face ->
                u >= face.xMin() && u <= face.xMax() && v >= face.yMin() && v <= face.yMax());
            if (isFace) {
                onFaces += value;
                faceCount++;
            } else {
                elsewhere += value;
                restCount++;
            }
        }
        // A distant face can fall between the samples.
        if (faceCount == 0) for (NormalizedBox face : faces) {
            onFaces += at(luma, width, height, rotationDegrees, inside(x(face)), inside(y(face)));
            faceCount++;
        }
        return new Double[] {faceCount == 0 ? null : onFaces / faceCount / 255,
            restCount == 0 ? null : elsewhere / restCount / 255};
    }

    private static double inside(double value) { return Math.max(0, Math.min(1, value)); }

    /** Where a place of the upright picture lies in a frame as the sensor delivers it. Both from 0 to 1. */
    static double[] onSensor(int rotationDegrees, double u, double v) {
        return switch (rotationDegrees) {
            case 90 -> new double[] {v, 1 - u};
            case 180 -> new double[] {1 - u, 1 - v};
            case 270 -> new double[] {1 - v, u};
            default -> new double[] {u, v};
        };
    }

    private static int at(byte[] luma, int width, int height, int rotationDegrees, double u, double v) {
        double[] at = onSensor(rotationDegrees, u, v);
        int column = Math.min(width - 1, (int) (at[0] * width)), row = Math.min(height - 1, (int) (at[1] * height));
        return luma[row * width + column] & 0xff;
    }
}
