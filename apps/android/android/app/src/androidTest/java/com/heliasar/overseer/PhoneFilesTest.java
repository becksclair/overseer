package com.heliasar.overseer;

import static org.junit.Assert.*;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.provider.MediaStore;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.getcapacitor.JSObject;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import okhttp3.MediaType;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.junit.After;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class PhoneFilesTest {
    private static final String[] COLUMNS = {
        MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.RELATIVE_PATH,
        MediaStore.MediaColumns.MIME_TYPE, MediaStore.MediaColumns.IS_PENDING,
    };
    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    private final String title = "overseer-test-" + System.nanoTime();
    private final List<Uri> saved = new ArrayList<>();

    @After public void removeSaved() {
        for (Uri file : saved) context.getContentResolver().delete(file, null, null);
    }

    private Uri save(String name, String mime, byte[] bytes, PhoneFiles.Place place) throws IOException {
        Uri file = PhoneFiles.save(context, name, mime, new ByteArrayInputStream(bytes), place);
        saved.add(file);
        return file;
    }

    @Test public void editedPictureAppearsWithTheOriginalDate() throws Exception {
        java.io.File copy = java.io.File.createTempFile("portrait", ".jpg", context.getCacheDir());
        try {
            try (var stream = new java.io.FileOutputStream(copy)) {
                android.graphics.Bitmap.createBitmap(32, 32, android.graphics.Bitmap.Config.ARGB_8888)
                    .compress(android.graphics.Bitmap.CompressFormat.JPEG, 95, stream);
            }
            var exif = new android.media.ExifInterface(copy);
            exif.setAttribute(android.media.ExifInterface.TAG_DATETIME_ORIGINAL, "2024:02:14 14:15:16");
            exif.setAttribute(android.media.ExifInterface.TAG_OFFSET_TIME_ORIGINAL, "+02:00");
            exif.saveAttributes();
            Uri saved = save(title + " (edited).jpg", "image/jpeg", java.nio.file.Files.readAllBytes(copy.toPath()), PhoneFiles.Place.GALLERY);
            try (var row = context.getContentResolver().query(saved, new String[]{ MediaStore.MediaColumns.DATE_TAKEN }, null, null, null)) {
                assertTrue(row.moveToFirst());
                assertEquals(java.time.Instant.parse("2024-02-14T12:15:16Z").toEpochMilli(), row.getLong(0));
            }
        } finally {
            copy.delete();
        }
    }

    private String[] row(Uri file) {
        try (var row = context.getContentResolver().query(file, COLUMNS, null, null)) {
            assertTrue(row.moveToFirst());
            return new String[] {row.getString(0), row.getString(1), row.getString(2), row.getString(3)};
        }
    }

    private byte[] read(Uri file) throws IOException {
        try (InputStream input = context.getContentResolver().openInputStream(file)) {
            return input.readAllBytes();
        }
    }

    @Test public void picturesAndVideosGoToTheGalleryAndTheRestToDownloads() throws Exception {
        byte[] bytes = {1, 2, 3};
        Uri picture = save(title, "image/png", bytes, PhoneFiles.Place.GALLERY);
        assertArrayEquals(new String[] {title + ".png", "Pictures/Overseer/", "image/png", "0"}, row(picture));
        assertArrayEquals(bytes, read(picture));
        assertEquals("Movies/Overseer/", row(save(title, "video/mp4", bytes, PhoneFiles.Place.GALLERY))[1]);
        assertEquals("Download/", row(save(title, "image/png", bytes, PhoneFiles.Place.DOWNLOADS))[1]);

        Uri document = PhoneFiles.save(context, title + ".pdf", "application/pdf", new ByteArrayInputStream(bytes));
        saved.add(document);
        assertArrayEquals(new String[] {title + ".pdf", "Download/", "application/pdf", "0"}, row(document));
        assertThrows(IOException.class, () -> save(title, "application/pdf", bytes, PhoneFiles.Place.GALLERY));
    }

    @Test public void aNameThatIsTakenNeverStopsOrOverwritesASave() throws Exception {
        for (int copy = 0; copy < 40; copy++)
            save(title, "image/png", new byte[] {(byte) copy}, PhoneFiles.Place.GALLERY);
        for (int copy = 0; copy < 40; copy++) assertArrayEquals(new byte[] {(byte) copy}, read(saved.get(copy)));
        assertEquals(40, saved.stream().map(file -> row(file)[0]).distinct().count());
    }

    @Test public void aPictureWithAnOddOrLongTitleIsSavedAsOftenAsAsked() throws Exception {
        String odd = ChatMediaPlugin.fileName(title + " A/B: \"dusk\"?\n", "image/png");
        assertEquals(title + " A_B_ _dusk___.png", odd);
        assertEquals(odd, row(save(odd, "image/png", new byte[] {1}, PhoneFiles.Place.GALLERY))[0]);

        // Enough copies that Android runs out of numbers and the name also gets the time.
        for (String letter : new String[] {"a", "é", "🌅"}) {
            String name = ChatMediaPlugin.fileName(title + letter.repeat(300), "image/png");
            for (int copy = 0; copy < 40; copy++) {
                Uri file = save(name, "image/png", new byte[] {(byte) copy}, PhoneFiles.Place.GALLERY);
                assertArrayEquals(new byte[] {(byte) copy}, read(file));
                assertTrue(row(file)[0].endsWith(".png"));
            }
        }
    }

    @Test public void aNameKeepsAnExtensionThatTheTypeDoesNotContradict() {
        assertEquals("Plan.pdf", ChatMediaPlugin.fileName("Plan.pdf", "application/pdf"));
        assertEquals("backup.xyz", ChatMediaPlugin.fileName("backup.xyz", "application/octet-stream"));
        assertEquals("Kept. " + "a".repeat(215) + ".png",
            ChatMediaPlugin.fileName("Kept. " + "a".repeat(300), "image/png"));
    }

    @Test public void aFileThatBreaksOffLeavesNothing() {
        InputStream broken = new InputStream() {
            private boolean started;

            @Override public int read() { throw new AssertionError("Reads in blocks"); }

            @Override public int read(byte[] block, int offset, int length) throws IOException {
                if (started) throw new IOException("Connection lost");
                started = true;
                return Math.min(100, length);
            }
        };
        assertThrows(IOException.class, () ->
            PhoneFiles.save(context, title, "image/png", broken, PhoneFiles.Place.GALLERY));
        var query = new android.os.Bundle();
        query.putString(android.content.ContentResolver.QUERY_ARG_SQL_SELECTION, "_display_name LIKE ?");
        query.putStringArray(android.content.ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, new String[] {"%" + title + "%"});
        query.putInt(MediaStore.QUERY_ARG_MATCH_PENDING, MediaStore.MATCH_INCLUDE);
        try (var rows = context.getContentResolver().query(
                MediaStore.Images.Media.EXTERNAL_CONTENT_URI, COLUMNS, query, null)) {
            assertEquals(0, rows.getCount());
        }
    }

    private static Response answer(int status, String type, String body) {
        return new Response.Builder()
            .request(new Request.Builder().url("https://pictures.invalid/portrait.jpg?size=2").build())
            .protocol(Protocol.HTTP_1_1).code(status).message("")
            .body(ResponseBody.create(body, type == null ? null : MediaType.get(type))).build();
    }

    @Test public void onlyAWholeFileIsUsed() throws Exception {
        ChatMediaPlugin.MediaUse use = (name, mime, bytes) ->
            new JSObject().put("mime", mime).put("body", new String(bytes.readAllBytes()));
        for (Response other : List.of(answer(206, "image/jpeg", "part"), answer(200, "image/jpeg", ""),
                answer(200, "text/html; charset=utf-8", "<p>Sign in"), answer(204, "image/jpeg", "")))
            assertThrows(IOException.class, () -> ChatMediaPlugin.whole(other, title, use));

        // A type that is unusual or missing is no reason to refuse a real file.
        assertEquals("image/x-odd", ChatMediaPlugin.whole(answer(200, "image/x-odd", "a"), title, use).getString("mime"));
        for (String type : new String[] {null, "application/octet-stream"}) {
            var used = ChatMediaPlugin.whole(answer(200, type, "whole"), title, use);
            assertEquals("image/jpeg", used.getString("mime"));
            assertEquals("whole", used.getString("body"));
        }
    }

    @Test public void theShareSheetGetsTheFileItself() throws Exception {
        byte[] bytes = {1, 2, 3};
        Intent send = ChatMediaPlugin.shareIntent(context, "A/B at dusk", "image/jpeg", new ByteArrayInputStream(bytes));
        Uri file = send.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class);
        assertEquals(Intent.ACTION_SEND, send.getAction());
        assertEquals("image/jpeg", send.getType());
        assertEquals("content", file.getScheme());
        assertEquals("A_B at dusk.jpg", file.getLastPathSegment());
        assertEquals(file, send.getClipData().getItemAt(0).getUri());
        assertTrue((send.getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0);
        assertArrayEquals(bytes, read(file));
        assertFalse(send.hasExtra(Intent.EXTRA_TEXT));
    }
}
