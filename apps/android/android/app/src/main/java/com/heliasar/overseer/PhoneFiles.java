package com.heliasar.overseer;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.net.Uri;
import android.os.Environment;
import android.provider.MediaStore;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;

/** Writes files into the shared storage of the phone. An app needs no permission for files of its own. */
final class PhoneFiles {
    enum Place { GALLERY, CAMERA, DOWNLOADS }

    private static final String ALBUM = "Overseer";
    private static final DateTimeFormatter NOW = DateTimeFormatter.ofPattern("yyyy-MM-dd HH.mm.ss.SSS");

    private PhoneFiles() {}

    /** Pictures and videos go to the gallery, everything else to Downloads. */
    static Uri save(Context context, String filename, String mime, InputStream bytes) throws IOException {
        return save(context, filename, mime, bytes, usual(mime));
    }

    static Place usual(String mime) { return isPicture(mime) || isVideo(mime) ? Place.GALLERY : Place.DOWNLOADS; }

    /** Where a file of this type goes. Null if the gallery does not take it. */
    static String folder(String mime, Place place) {
        if (place == Place.DOWNLOADS) return Environment.DIRECTORY_DOWNLOADS;
        // Where the phone keeps its own photos, which is also what most backups copy.
        if (place == Place.CAMERA) return isPicture(mime) || isVideo(mime) ? Environment.DIRECTORY_DCIM + "/Camera" : null;
        if (isPicture(mime)) return Environment.DIRECTORY_PICTURES + "/" + ALBUM;
        return isVideo(mime) ? Environment.DIRECTORY_MOVIES + "/" + ALBUM : null;
    }

    /**
     * Returns once the whole file is there. Until then no other app sees it, and a failure leaves nothing behind.
     * A name that is taken gets a number or the time, so a file that was saved before stays as it is. The caller closes `bytes`.
     */
    static Uri save(Context context, String filename, String mime, InputStream bytes, Place place) throws IOException {
        String folder = folder(mime, place);
        if (folder == null) throw new IOException("The gallery takes only pictures and videos");
        Uri collection = place == Place.DOWNLOADS ? MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
            : isPicture(mime) ? MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
            : MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);

        ContentValues entry = new ContentValues();
        // The media store adds the extension of the type when the name has none that fits.
        entry.put(MediaStore.MediaColumns.DISPLAY_NAME, filename);
        entry.put(MediaStore.MediaColumns.MIME_TYPE, mime);
        entry.put(MediaStore.MediaColumns.RELATIVE_PATH, folder);
        entry.put(MediaStore.MediaColumns.IS_PENDING, 1);

        ContentResolver files = context.getContentResolver();
        Uri file = null;
        boolean saved = false;
        try {
            file = files.insert(collection, entry);
            if (file == null) throw new IOException("The phone did not create the file");
            try (OutputStream output = files.openOutputStream(file, "w")) {
                if (output == null) throw new IOException("The phone did not open the file");
                bytes.transferTo(output);
            }
            ContentValues done = new ContentValues();
            if (place == Place.GALLERY && ("image/jpeg".equals(mime) || "image/heic".equals(mime))) {
                try (var descriptor = files.openFileDescriptor(file, "r")) {
                    if (descriptor != null) {
                        var exif = new android.media.ExifInterface(descriptor.getFileDescriptor());
                        long taken = exif.getDateTimeOriginal();
                        if (taken > 0) done.put(MediaStore.MediaColumns.DATE_TAKEN, taken);
                    }
                } catch (IOException | RuntimeException ignored) {
                    // A missing or unreadable tag must not discard the saved photo.
                }
            }
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            int kept;
            try {
                kept = files.update(file, done, null, null);
            } catch (IllegalStateException noNumberLeft) {
                // Android numbers only some 30 files of one name.
                done.put(MediaStore.MediaColumns.DISPLAY_NAME, LocalDateTime.now().format(NOW) + " " + filename);
                kept = files.update(file, done, null, null);
            }
            if (kept != 1) throw new IOException("The phone did not keep the file");
            saved = true;
            return file;
        } catch (RuntimeException refused) {
            throw new IOException("The phone refused the file", refused);
        } finally {
            if (!saved && file != null) {
                try {
                    files.delete(file, null, null);
                } catch (RuntimeException stillPending) {
                    // Android removes an unfinished file by itself after a few days.
                }
            }
        }
    }

    private static boolean isPicture(String mime) { return mime != null && mime.startsWith("image/"); }

    private static boolean isVideo(String mime) { return mime != null && mime.startsWith("video/"); }
}
