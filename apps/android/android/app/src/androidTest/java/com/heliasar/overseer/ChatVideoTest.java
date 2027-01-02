package com.heliasar.overseer;

import static org.junit.Assert.*;

import androidx.core.content.FileProvider;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.util.ArrayList;
import okio.Okio;
import org.junit.Test;

public class ChatVideoTest {
    @Test public void aDroppedUploadReopensTheOriginalAndReportsProgress() throws Exception {
        var context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        File movie = File.createTempFile("clip", ".mp4", context.getCacheDir());
        long size = 320L * 1024 * 1024;
        try {
            try (var file = new RandomAccessFile(movie, "rw")) {
                file.writeBytes("0000ftypisom");
                file.setLength(size);
                file.seek(size - 1);
                file.write(42);
            }
            var uri = FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", movie);
            var positions = new ArrayList<Long>();
            var body = PhoneMedia.content(context, uri, (sent, total) -> {
                assertEquals(size, total.longValue());
                positions.add(sent);
            });
            assertEquals(size, body.contentLength());
            var dropped = Okio.buffer(Okio.sink(new OutputStream() {
                @Override public void write(int value) throws IOException { throw new IOException("dropped"); }
                @Override public void write(byte[] block, int offset, int count) throws IOException {
                    if (!positions.isEmpty()) throw new IOException("dropped");
                }
            }));
            assertThrows(IOException.class, () -> body.writeTo(dropped));
            assertFalse(positions.isEmpty());
            positions.clear();
            class Received extends OutputStream {
                long bytes;
                byte last;
                @Override public void write(int value) { fail(); }
                @Override public void write(byte[] block, int offset, int count) {
                    if (bytes == 0) assertEquals("0000ftypisom", new String(block, offset, 12));
                    bytes += count;
                    last = block[offset + count - 1];
                }
            }
            var received = new Received();
            try (var sink = Okio.buffer(Okio.sink(received))) {
                body.writeTo(sink);
            }
            assertEquals(size, received.bytes);
            assertEquals(42, received.last);
            assertTrue(positions.size() > 2);
            assertEquals(size, positions.get(positions.size() - 1).longValue());
        } finally {
            movie.delete();
        }
    }
}
