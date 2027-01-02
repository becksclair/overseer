package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import com.heliasar.overseer.OwnerFaceIdentityDetector.NormalizedBox;
import java.util.List;
import org.json.JSONObject;
import org.junit.Test;

public class PhotoFramingTest {
    private static NormalizedBox face(double x, double y, double size) {
        return new NormalizedBox(x - size / 2, y - size / 2, x + size / 2, y + size / 2);
    }

    private static PhotoFraming framing(NormalizedBox... faces) {
        return new PhotoFraming("rear", 1, true, List.of(faces), new PhotoLevel(0, 2, -4), 0.4, 0.8);
    }

    @Test public void twoFacesNearTheEdgesAreCutThere() {
        var left = face(0.05, 0.4, 0.14);
        var right = face(0.96, 0.4, 0.14);
        assertEquals(List.of("left"), PhotoFraming.cutOff(left));
        assertEquals(List.of("right"), PhotoFraming.cutOff(right));
        assertEquals(0, framing(left, right).whole().size());
        assertEquals(1, framing(left, face(0.6, 0.4, 0.14)).whole().size());
    }

    @Test public void aWholeFaceWithoutItsHairIsCutAtTheTop() {
        assertEquals(List.of("top"), PhotoFraming.cutOff(new NormalizedBox(0.4, 0.02, 0.6, 0.22)));
        assertEquals(List.of(), PhotoFraming.cutOff(new NormalizedBox(0.4, 0.06, 0.6, 0.26)));
    }

    @Test public void peopleInTheBackgroundDoNotPose() {
        var framing = framing(face(0.7, 0.4, 0.2), face(0.1, 0.3, 0.04), face(0.3, 0.4, 0.18));
        assertEquals(2, framing.faces().size());
        assertEquals(0.3, (framing.faces().get(0).xMin() + framing.faces().get(0).xMax()) / 2, 1e-9);
    }

    @Test public void saysWhatSomeoneNeedsToDirectThem() throws Exception {
        JSONObject state = framing(face(0.05, 0.4, 0.14), face(0.5, 0.35, 0.16)).json();
        assertEquals("rear", state.getString("camera"));
        assertEquals("portrait", state.getString("picture"));
        assertEquals(2, state.getInt("leanDegrees"));
        assertEquals(-4, state.getInt("lensPitchDegrees"));
        assertEquals(0.4, state.getDouble("faceLight"), 0);
        assertEquals(0.8, state.getDouble("backgroundLight"), 0);
        assertEquals("left", state.getJSONArray("faces").getJSONObject(0).getJSONArray("cutOff").getString(0));
        assertFalse(state.getJSONArray("faces").getJSONObject(1).has("cutOff"));
        assertEquals(0.16, state.getJSONArray("faces").getJSONObject(1).getDouble("faceHeight"), 0);
        assertFalse(new PhotoFraming("rear", 1, true, List.of(), null, null, 0.5).json().has("faceLight"));
    }

    @Test public void smallMovementsAreNoNews() {
        var before = framing(face(0.3, 0.4, 0.2), face(0.7, 0.4, 0.2));
        assertFalse(framing(face(0.32, 0.41, 0.21), face(0.69, 0.4, 0.2)).differs(before));
        assertTrue(framing(face(0.4, 0.4, 0.2), face(0.7, 0.4, 0.2)).differs(before));
        assertTrue(framing(face(0.3, 0.4, 0.26), face(0.7, 0.4, 0.2)).differs(before));
        assertTrue(framing(face(0.3, 0.4, 0.2)).differs(before));
        assertTrue(before.differs(null));
    }

    /** One bright quarter of the sensor ends up where the rotation puts it. */
    @Test public void measuresTheLightWhereTheFaceIsInEveryOrientation() {
        int width = 64, height = 48;
        byte[] luma = new byte[width * height];
        // The top left quarter, as the sensor delivers it.
        for (int y = 0; y < height / 2; y++) for (int x = 0; x < width / 2; x++) luma[y * width + x] = (byte) 255;
        var quarters = new double[][] {{0.25, 0.25}, {0.75, 0.25}, {0.75, 0.75}, {0.25, 0.75}};
        for (int turn = 0; turn < 4; turn++) {
            var lit = face(quarters[turn][0], quarters[turn][1], 0.4);
            Double[] light = PhotoFraming.light(luma, width, height, 90 * turn, List.of(lit));
            assertEquals(1, light[0], 0.01);
            assertTrue(light[1] < 0.3);
        }
        assertNull(PhotoFraming.light(luma, width, height, 0, List.of())[0]);
    }

    @Test public void aDistantFaceHasALightToo() {
        byte[] luma = new byte[64 * 48];
        java.util.Arrays.fill(luma, (byte) 51);
        assertEquals(0.2, PhotoFraming.light(luma, 64, 48, 0, List.of(face(0.5, 0.5, 0.005)))[0], 0.001);
    }
}
