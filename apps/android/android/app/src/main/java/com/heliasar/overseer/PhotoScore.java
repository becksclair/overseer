package com.heliasar.overseer;

import com.heliasar.overseer.OwnerFaceIdentityDetector.NormalizedBox;
import java.util.List;

/**
 * Compares the pictures of one burst by what the phone can measure. This only orders them: whether a smile
 * is a real one is for someone who looks at them.
 */
final class PhotoScore {
    /** Eyes and smile are the detector's probabilities, null where it cannot tell. */
    record Face(NormalizedBox box, Double eyesOpen, Double smile, double sharpness) {}

    private static final double EYES = 0.45, SMILE = 0.25, SHARP = 0.3, CUT = 0.3, MISSING = 1;
    private static final double UNKNOWN = 0.5;

    private PhotoScore() {}

    /** One blink spoils a group picture, so the worst eyes and the worst focus count. */
    private static double score(List<Face> faces, int most, double sharpest) {
        if (faces.isEmpty()) return most == 0 ? 0 : -1;
        double eyes = faces.stream().mapToDouble(face -> or(face.eyesOpen)).min().orElse(0);
        double smiles = faces.stream().mapToDouble(face -> or(face.smile)).average().orElse(0);
        double sharp = sharpest <= 0 ? 1 : faces.stream().mapToDouble(Face::sharpness).min().orElse(0) / sharpest;
        long cut = faces.stream().filter(face -> !PhotoFraming.cutOff(face.box).isEmpty()).count();
        return EYES * eyes + SMILE * smiles + SHARP * Math.min(1, sharp)
            - CUT * cut / faces.size() - MISSING * (most - faces.size()) / most;
    }

    private static double or(Double value) { return value == null ? UNKNOWN : value; }

    /** The index of the best one. Without any faces the sharpest picture wins. */
    static int best(List<List<Face>> shots, List<Double> sharpness) {
        int most = shots.stream().mapToInt(List::size).max().orElse(0);
        double sharpest = shots.stream().filter(faces -> !faces.isEmpty())
            .mapToDouble(faces -> faces.stream().mapToDouble(Face::sharpness).min().orElse(0)).max().orElse(0);
        int best = 0;
        for (int i = 1; i < shots.size(); i++) {
            double better = score(shots.get(i), most, sharpest) - score(shots.get(best), most, sharpest);
            if (better > 0 || better == 0 && sharpness.get(i) > sharpness.get(best)) best = i;
        }
        return best;
    }

    /** How much detail there is: the variance of the Laplacian of a grey picture. */
    static double sharpness(int[] grey, int width, int height) {
        double sum = 0, squares = 0;
        int count = 0;
        for (int y = 1; y < height - 1; y++) for (int x = 1; x < width - 1; x++) {
            int i = y * width + x;
            int edge = 4 * grey[i] - grey[i - 1] - grey[i + 1] - grey[i - width] - grey[i + width];
            sum += edge;
            squares += (double) edge * edge;
            count++;
        }
        return count == 0 ? 0 : squares / count - (sum / count) * (sum / count);
    }
}
