package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import com.heliasar.overseer.OwnerFaceIdentityDetector.NormalizedBox;
import java.util.List;
import org.junit.Test;

public class PhotoScoreTest {
    private static final NormalizedBox LEFT = new NormalizedBox(0.2, 0.3, 0.4, 0.5);
    private static final NormalizedBox RIGHT = new NormalizedBox(0.6, 0.3, 0.8, 0.5);

    private static PhotoScore.Face face(NormalizedBox box, Double eyes, Double smile, double sharp) {
        return new PhotoScore.Face(box, eyes, smile, sharp);
    }

    private static int best(List<List<PhotoScore.Face>> shots) {
        return PhotoScore.best(shots, shots.stream().map(shot -> 1.0).toList());
    }

    @Test public void oneBlinkCountsMoreThanTheSmilesOfEveryone() {
        assertEquals(1, best(List.of(
            List.of(face(LEFT, 0.98, 0.99, 50), face(RIGHT, 0.05, 0.99, 50)),
            List.of(face(LEFT, 0.95, 0.6, 50), face(RIGHT, 0.95, 0.6, 50)))));
    }

    @Test public void smilesDecideBetweenOpenEyes() {
        assertEquals(1, best(List.of(
            List.of(face(LEFT, 0.95, 0.1, 50), face(RIGHT, 0.95, 0.2, 50)),
            List.of(face(LEFT, 0.95, 0.9, 50), face(RIGHT, 0.95, 0.8, 50)))));
    }

    @Test public void aBlurredFaceLoses() {
        assertEquals(0, best(List.of(
            List.of(face(LEFT, 0.95, 0.8, 50), face(RIGHT, 0.95, 0.8, 48)),
            List.of(face(LEFT, 0.95, 0.9, 50), face(RIGHT, 0.95, 0.9, 5)))));
    }

    @Test public void someoneMissingOrCutOffLoses() {
        var cut = new NormalizedBox(-0.02, 0.3, 0.18, 0.5);
        var both = List.of(face(LEFT, 0.7, 0.4, 50), face(RIGHT, 0.7, 0.4, 50));
        assertEquals(1, best(List.of(List.of(face(LEFT, 0.99, 0.99, 50)), both)));
        assertEquals(1, best(List.of(List.of(face(cut, 0.8, 0.6, 50), face(RIGHT, 0.8, 0.6, 50)), both)));
    }

    @Test public void unknownEyesAreNeitherOpenNorClosed() {
        assertEquals(2, best(List.of(List.of(face(LEFT, 0.1, 0.5, 50)), List.of(face(LEFT, null, 0.5, 50)),
            List.of(face(LEFT, 0.9, 0.5, 50)))));
    }

    @Test public void withoutFacesTheSharpestPictureWins() {
        assertEquals(1, PhotoScore.best(List.of(List.of(), List.of(), List.of()), List.of(3.0, 9.0, 4.0)));
    }

    @Test public void blurLowersTheSharpness() {
        int size = 40;
        int[] stripes = new int[size * size], soft = new int[size * size];
        for (int i = 0; i < stripes.length; i++) {
            stripes[i] = i % size / 4 % 2 * 255;
            soft[i] = (int) (127 + 127 * Math.sin(i % size * Math.PI / 4));
        }
        assertTrue(PhotoScore.sharpness(stripes, size, size) > 3 * PhotoScore.sharpness(soft, size, size));
        assertEquals(0, PhotoScore.sharpness(new int[size * size], size, size), 0);
    }
}
