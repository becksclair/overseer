package com.heliasar.overseer;

import static org.junit.Assert.*;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.ExifInterface;
import android.util.Base64;
import androidx.test.platform.app.InstrumentationRegistry;
import com.getcapacitor.JSObject;
import java.io.File;
import java.io.FileOutputStream;
import java.io.RandomAccessFile;
import java.nio.file.Files;
import org.junit.Test;

public class ChatPhotoTest {
    private final File cache = InstrumentationRegistry.getInstrumentation().getTargetContext().getCacheDir();

    private JSObject prepare(byte[] data) throws Exception {
        ChatPhoto photo = new ChatPhoto();
        int half = data.length / 2;
        photo.append(cache, Base64.encodeToString(data, 0, half, Base64.NO_WRAP), true, false);
        return photo.append(cache, Base64.encodeToString(data, half, data.length - half, Base64.NO_WRAP), false, true);
    }

    private Bitmap decode(String encoded) {
        byte[] bytes = Base64.decode(encoded, Base64.NO_WRAP);
        assertTrue(bytes.length <= ChatPhoto.MAX_BYTES);
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
    }

    @Test public void smallHeicAndJpegOnlyNeedAThumbnail() throws Exception {
        try (var source = InstrumentationRegistry.getInstrumentation().getContext().getAssets().open("mountains.heic")) {
            JSObject heic = prepare(source.readAllBytes());
            assertFalse(heic.has("jpeg"));
            Bitmap thumb = decode(heic.getString("preview"));
            assertEquals(192, thumb.getWidth());
            assertEquals(144, thumb.getHeight());
            JSObject jpeg = prepare(Base64.decode(heic.getString("preview"), Base64.NO_WRAP));
            assertFalse(jpeg.has("jpeg"));
            assertEquals(192, decode(jpeg.getString("preview")).getWidth());
        }
    }

    @Test public void oversizedPortraitAndItsThumbnailAreUpright() throws Exception {
        File file = File.createTempFile("portrait", ".jpg", cache);
        try {
            try (var output = new FileOutputStream(file)) {
                Bitmap.createBitmap(4800, 1200, Bitmap.Config.ARGB_8888).compress(Bitmap.CompressFormat.JPEG, 95, output);
            }
            var exif = new ExifInterface(file.getPath());
            exif.setAttribute(ExifInterface.TAG_ORIENTATION, String.valueOf(ExifInterface.ORIENTATION_ROTATE_90));
            exif.saveAttributes();
            try (var padded = new RandomAccessFile(file, "rw")) {
                padded.setLength(ChatPhoto.MAX_BYTES + 1);
            }
            JSObject result = prepare(Files.readAllBytes(file.toPath()));
            assertEquals(4096, decode(result.getString("jpeg")).getHeight());
            assertEquals(192, decode(result.getString("preview")).getHeight());
        } finally {
            file.delete();
        }
    }
}
