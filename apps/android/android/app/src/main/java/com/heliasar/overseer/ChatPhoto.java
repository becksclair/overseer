package com.heliasar.overseer;

import android.graphics.Bitmap;
import android.graphics.ImageDecoder;
import android.util.Base64;
import android.util.Size;
import com.getcapacitor.JSObject;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;

final class ChatPhoto {
    static final int MAX_BYTES = 10 * 1024 * 1024;
    private File source;

    // The WebView owns the File. Keep only one slice of its encoded bytes on the bridge at a time.
    synchronized JSObject append(File cache, String base64, boolean first, boolean last) throws IOException {
        if (first) {
            clear();
            source = File.createTempFile("chat-photo", null, cache);
        }
        if (source == null) throw new IOException("Missing photo");
        try {
            try (var stream = new FileOutputStream(source, true)) {
                stream.write(Base64.decode(base64, Base64.NO_WRAP));
            }
            if (!last) return new JSObject();
            JSObject result = new JSObject();
            if (source.length() > MAX_BYTES) result.put("jpeg", encode(source, 4096, 92));
            result.put("preview", encode(source, 192, 84));
            return result;
        } catch (IOException | RuntimeException error) {
            clear();
            throw error;
        } finally {
            if (last) clear();
        }
    }

    private void clear() {
        if (source != null) source.delete();
        source = null;
    }

    private static String encode(File file, int longest, int quality) throws IOException {
        Bitmap bitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(file), (decoder, info, source) -> {
            decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
            Size size = info.getSize();
            double scale = (double) longest / Math.max(size.getWidth(), size.getHeight());
            if (scale < 1) decoder.setTargetSize(Math.max(1, (int) Math.round(size.getWidth() * scale)),
                Math.max(1, (int) Math.round(size.getHeight() * scale)));
        });
        try {
            var bytes = new ByteArrayOutputStream();
            do {
                bytes.reset();
                if (!bitmap.compress(Bitmap.CompressFormat.JPEG, quality, bytes))
                    throw new IOException("Could not encode photo");
                quality -= 8;
            } while (bytes.size() > MAX_BYTES && quality > 0);
            if (bytes.size() > MAX_BYTES) throw new IOException("Photo still too large");
            return Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP);
        } finally {
            bitmap.recycle();
        }
    }
}
