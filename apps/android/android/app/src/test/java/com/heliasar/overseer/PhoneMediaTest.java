package com.heliasar.overseer;

import static org.junit.Assert.*;

import android.provider.MediaStore.Files.FileColumns;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;
import org.junit.Test;

public class PhoneMediaTest {
    private static boolean isOfType(String type, int media, String mime, String path) {
        return PhoneMedia.isOfType(type, media, mime, path);
    }

    @Test public void theOwnersSwitchComesBeforeWhatAndroidAllows() {
        assertEquals("off", PhoneMedia.photos(false, true, true, true, true));
        assertEquals("notAllowed", PhoneMedia.photos(true, false, false, false, false));
        assertEquals("on", PhoneMedia.photos(true, false, true, true, true));
        assertEquals("all files access includes photos", "on", PhoneMedia.photos(true, true, false, false, false));
        assertEquals("only those that were picked", "selected", PhoneMedia.photos(true, false, false, false, true));
        assertEquals("videos are missing", "selected", PhoneMedia.photos(true, false, true, false, false));
    }

    @Test public void eachSwitchOpensOnlyItsOwnFiles() {
        String visual = "media_type IN (1,3)";
        assertEquals("1=1", PhoneMedia.scope(true, true));
        assertEquals(visual, PhoneMedia.scope(true, false));
        assertEquals("(NOT " + visual + " OR relative_path LIKE 'Download/%')", PhoneMedia.scope(false, true));
        assertEquals("0=1", PhoneMedia.scope(false, false));
    }

    @Test public void aScreenshotIsFoundWhereverTheMakerPutsThem() {
        int image = FileColumns.MEDIA_TYPE_IMAGE;
        for (String folder : new String[] {"DCIM/Screenshots/", "Pictures/Screenshots/", "Pictures/screenshots/"})
            assertTrue(folder, isOfType("screenshot", image, "image/png", folder));
        assertFalse(isOfType("screenshot", image, "image/jpeg", "DCIM/Camera/"));
        assertFalse(isOfType("screenshot", FileColumns.MEDIA_TYPE_VIDEO, "video/mp4", "DCIM/Screenshots/"));
    }

    @Test public void everythingThatIsNoPictureVideoOrSoundIsOther() {
        assertTrue(isOfType("other", FileColumns.MEDIA_TYPE_DOCUMENT, "application/pdf", "Download/"));
        assertTrue(isOfType("other", FileColumns.MEDIA_TYPE_NONE, "application/zip", "Download/"));
        assertFalse(isOfType("other", FileColumns.MEDIA_TYPE_IMAGE, "image/png", "Download/"));
        assertFalse(isOfType("other", FileColumns.MEDIA_TYPE_NONE, "audio/ogg", "Recordings/"));
        assertTrue(isOfType("audio", FileColumns.MEDIA_TYPE_NONE, "audio/ogg", "Recordings/"));
        assertTrue(isOfType("", FileColumns.MEDIA_TYPE_NONE, "application/zip", ""));
    }

    @Test public void wordsMatchWithoutAccentsInAnyOrder() {
        String[] words = {"billete", "cadiz"};
        assertTrue(PhoneMedia.hasWords(words, "Cádiz - BILLETE de tren.pdf"));
        assertFalse(PhoneMedia.hasWords(words, "Billete Sevilla.pdf"));
        assertTrue(PhoneMedia.hasWords(new String[0], "anything"));
    }

    @Test public void cachesOfOtherAppsAreLeftOut() {
        assertTrue(PhoneMedia.isHidden("DCIM/.thumbnails/1.jpg"));
        assertTrue(PhoneMedia.isHidden(".trash/a.pdf"));
        assertTrue(PhoneMedia.isHidden("Download/.part"));
        assertFalse(PhoneMedia.isHidden("Download/ticket v1.2.pdf"));
    }

    @Test public void theContentOfAFileIsToldAsTheComputerDoes() throws Exception {
        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            PhoneMedia.sha256(new ByteArrayInputStream("abc".getBytes(StandardCharsets.UTF_8))));
    }

    @Test public void thePlaceOfAVideoIsRead() {
        assertArrayEquals(new float[] {40.4168f, -3.7038f}, PhoneMedia.videoPlace("+40.4168-003.7038/"), 0.0001f);
        assertArrayEquals(new float[] {-33.9f, 18.4f}, PhoneMedia.videoPlace("-33.9+018.4+012.000/"), 0.0001f);
        assertNull(PhoneMedia.videoPlace(null));
        assertNull(PhoneMedia.videoPlace("unknown"));
    }

    @Test public void theNextPageGoesOnWhereTheLastOneEnded() {
        var newest = new PhoneMedia.Found(30, 1);
        var second = new PhoneMedia.Found(20, 9);
        var sameTime = new PhoneMedia.Found(20, 4);
        var oldest = new PhoneMedia.Found(10, 7);
        List<PhoneMedia.Found> all = List.of(newest, second, sameTime, oldest);
        assertEquals(all, all.stream().sorted(PhoneMedia.Found.ORDER).toList());
        assertEquals(List.of(sameTime, oldest), PhoneMedia.after(all, second));
        // It was deleted since.
        assertEquals(List.of(oldest), PhoneMedia.after(all, new PhoneMedia.Found(20, 2)));
        assertEquals(List.of(), PhoneMedia.after(all, oldest));
    }

    @Test public void anArchiveIsNoText() {
        assertTrue(PhoneMedia.isText("Hola, Inés".getBytes(StandardCharsets.UTF_8)));
        assertTrue(PhoneMedia.isText(new byte[] {(byte) 0xff, (byte) 0xfe, 'a', 0}));
        assertFalse(PhoneMedia.isText(new byte[] {'P', 'K', 3, 4, 0, 0}));
    }

    @Test
    public void aTimeThatNoCalendarHasIsUnknown() {
        long photo = 1_770_000_000_000L;
        assertEquals((Long) photo, PhoneMedia.taken(photo));
        assertEquals("a scan from before 1970", (Long) (-photo / 10), PhoneMedia.taken(-photo / 10));
        for (long none : new long[] {0, Long.MIN_VALUE, Long.MAX_VALUE, photo * 1_000}) assertNull(PhoneMedia.taken(none));
        assertEquals((Long) photo, PhoneMedia.added(photo / 1_000));
        assertEquals("written in milliseconds", (Long) photo, PhoneMedia.added(photo));
        for (long none : new long[] {0, -5, Long.MIN_VALUE, Long.MAX_VALUE}) assertNull(PhoneMedia.added(none));

        assertEquals(photo, PhoneMedia.at(false, photo, 5));
        assertEquals("added stands in", 5_000, PhoneMedia.at(false, Long.MAX_VALUE, 5));
        assertEquals(5_000, PhoneMedia.at(true, photo, 5));
        assertEquals("last", 0, PhoneMedia.at(true, photo, -5));
    }

    @Test
    public void onlyAsManyBytesAsWereSentAreTheFile() throws IOException {
        byte[] sent = {1, 2, 3};
        assertArrayEquals(sent, new PhoneMedia.Exactly(new ByteArrayInputStream(sent), 3).readAllBytes());
        for (int other : new int[] {0, 2, 4}) {
            var bytes = new PhoneMedia.Exactly(new ByteArrayInputStream(sent), other);
            assertThrows(IOException.class, () -> bytes.transferTo(OutputStream.nullOutputStream()));
        }
        var single = new PhoneMedia.Exactly(new ByteArrayInputStream(sent), 4);
        assertThrows(IOException.class, () -> { while (single.read() >= 0); });
    }

    /** phone-files.test.ts has the same one, because the computer makes them. */
    @Test
    public void aReferenceTellsWhichFileItStandsFor() {
        String name = "Entrada “A” \"B\" \\ ñ.pdf";
        assertEquals("JDMiQOA_9PNz", PhoneMedia.fingerprint(name, 1200, "2026-12-31T13:08:14Z"));
        assertEquals("L_D78QHDMe-O", PhoneMedia.fingerprint(name, 1200, null));
    }
}
