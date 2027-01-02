package com.heliasar.overseer;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorSpace;
import android.graphics.Gainmap;
import android.graphics.Paint;
import android.location.Location;
import android.media.ExifInterface;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.heliasar.overseer.OwnerFaceIdentityDetector.NormalizedBox;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.nio.file.Files;
import java.util.List;
import org.junit.Test;
import org.junit.runner.RunWith;

/** What the codecs and the EXIF writer of Android really leave of a picture. */
@RunWith(AndroidJUnit4.class)
public class PhotoStillsTest {
    private static final File FOLDER = InstrumentationRegistry.getInstrumentation().getTargetContext().getCacheDir();
    private static final long AT = 1_767_225_600_000L;

    private static final ColorSpace WIDE = ColorSpace.get(ColorSpace.Named.DISPLAY_P3);

    /** An upright picture of 1200 by 1600 with red at its top left, as a sensor that lies `turn` degrees wrote it. */
    private static File camera(int turn) throws Exception {
        boolean lies = turn % 180 != 0;
        Bitmap picture = Bitmap.createBitmap(lies ? 1600 : 1200, lies ? 1200 : 1600, Bitmap.Config.ARGB_8888,
            false, WIDE);
        Bitmap light = Bitmap.createBitmap(picture.getWidth() / 4, picture.getHeight() / 4, Bitmap.Config.ARGB_8888);
        paint(picture, turn, Color.RED, Color.BLUE);
        paint(light, turn, Color.WHITE, Color.BLACK);
        var gainmap = new Gainmap(light);
        gainmap.setRatioMax(4, 4, 4);
        gainmap.setDisplayRatioForFullHdr(4);
        picture.setGainmap(gainmap);
        var jpeg = new ByteArrayOutputStream();
        assertTrue(picture.compress(Bitmap.CompressFormat.JPEG, 95, jpeg));

        File file = File.createTempFile("camera", ".jpg", FOLDER);
        Files.write(file.toPath(), jpeg.toByteArray());
        var exif = new ExifInterface(file);
        exif.setAttribute(ExifInterface.TAG_ORIENTATION, "" + switch (turn) {
            case 90 -> ExifInterface.ORIENTATION_ROTATE_90;
            case 180 -> ExifInterface.ORIENTATION_ROTATE_180;
            case 270 -> ExifInterface.ORIENTATION_ROTATE_270;
            default -> ExifInterface.ORIENTATION_NORMAL;
        });
        exif.setAttribute(ExifInterface.TAG_MODEL, "Test camera");
        exif.saveAttributes();
        return file;
    }

    private static void paint(Bitmap target, int turn, int corner, int rest) {
        var canvas = new Canvas(target);
        canvas.drawColor(rest);
        canvas.translate(target.getWidth() / 2f, target.getHeight() / 2f);
        canvas.rotate(-turn);
        boolean lies = turn % 180 != 0;
        float width = lies ? target.getHeight() : target.getWidth(), height = lies ? target.getWidth() : target.getHeight();
        var paint = new Paint();
        paint.setColor(corner);
        canvas.drawRect(-width / 2, -height / 2, 0, 0, paint);
    }

    private static byte[] original(int turn) throws Exception {
        var place = new Location("test");
        place.setLatitude(39.47);
        place.setLongitude(-0.37);
        return PhotoStills.original(Files.readAllBytes(camera(turn).toPath()), AT, place);
    }

    private static void assertKept(File file) throws Exception {
        var exif = new ExifInterface(file);
        assertEquals("Test camera", exif.getAttribute(ExifInterface.TAG_MODEL));
        assertTrue(exif.getAttribute(ExifInterface.TAG_DATETIME_ORIGINAL).startsWith("2026:01:01")
            || exif.getAttribute(ExifInterface.TAG_DATETIME_ORIGINAL).startsWith("2025:12:31"));
        var place = new float[2];
        assertTrue(exif.getLatLong(place));
        assertArrayEquals(new float[] {39.47f, -0.37f}, place, 0.001f);
    }

    @Test public void anOriginalKeepsItsLightAndGetsTimeAndPlace() throws Exception {
        File file = File.createTempFile("original", ".jpg", FOLDER);
        Files.write(file.toPath(), original(90));
        assertKept(file);
        assertEquals(90, PhotoStills.turn(Files.readAllBytes(file.toPath())));
        assertTrue(BitmapFactory.decodeFile(file.getPath()).hasGainmap());
    }

    @Test public void aCutIsUprightHoweverThePhoneWasHeld() throws Exception {
        for (int turn : new int[] {0, 90, 180, 270}) {
            var half = new NormalizedBox(0, 0, 1, 0.5);
            var finished = PhotoStills.finish(original(turn), half, 0, List.of(), FOLDER);
            assertEquals(1200, finished.width());
            assertEquals(800, finished.height());
            assertKept(finished.file());
            assertEquals(0, PhotoStills.turn(Files.readAllBytes(finished.file().toPath())));

            Bitmap picture = BitmapFactory.decodeFile(finished.file().getPath());
            assertEquals(1200, picture.getWidth());
            assertEquals(WIDE, picture.getColorSpace());
            assertColor("left at " + turn, Color.RED, picture.getPixel(200, 400));
            assertColor("right at " + turn, Color.BLUE, picture.getPixel(1000, 400));
            assertTrue(picture.hasGainmap());
            Bitmap light = picture.getGainmap().getGainmapContents();
            assertEquals(1.5, (double) light.getWidth() / light.getHeight(), 0.02);
            int y = light.getHeight() / 2;
            assertTrue("light at " + turn, lightness(light.getPixel(light.getWidth() / 6, y))
                > lightness(light.getPixel(light.getWidth() * 5 / 6, y)) + 100);
        }
    }

    @Test public void straighteningLeavesNoEmptyCorner() throws Exception {
        for (int turn : new int[] {0, 90}) for (double degrees : new double[] {-6, -4, 1.3, 3.7, 20}) {
            var finished = PhotoStills.finish(original(turn), null, degrees, List.of(), FOLDER);
            assertEquals(degrees, finished.crop().degrees(), 0.001);
            Bitmap picture = BitmapFactory.decodeFile(finished.file().getPath());
            int right = picture.getWidth() - 1, bottom = picture.getHeight() - 1;
            for (int[] at : new int[][] {{0, 0}, {right, 0}, {0, bottom}, {right, bottom}}) {
                int light = lightness(picture.getPixel(at[0], at[1]));
                assertTrue(degrees + " degrees, corner " + at[0] + "," + at[1] + ": " + light, light > 60);
            }
        }
    }

    @Test public void aPictureThatNeedsNothingIsTheOriginal() throws Exception {
        byte[] jpeg = original(0);
        var finished = PhotoStills.finish(jpeg, null, 0, List.of(), FOLDER);
        assertArrayEquals(jpeg, Files.readAllBytes(finished.file().toPath()));
        assertFalse(finished.file().length() == 0);
    }

    private static int lightness(int color) { return Color.red(color) + Color.green(color) + Color.blue(color); }

    private static void assertColor(String where, int wanted, int got) {
        assertEquals(where, Color.red(wanted), Color.red(got), 40);
        assertEquals(where, Color.blue(wanted), Color.blue(got), 40);
    }
}
