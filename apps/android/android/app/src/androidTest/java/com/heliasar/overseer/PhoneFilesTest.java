package com.heliasar.overseer;

import static org.junit.Assert.*;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.provider.MediaStore;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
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
