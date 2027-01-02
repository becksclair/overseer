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
    @Test public void resumeUsesTheServerOffsetEvenWhenTheLastReplyWasLost() throws Exception {
        File movie = File.createTempFile("clip", ".mp4",
            InstrumentationRegistry.getInstrumentation().getTargetContext().getCacheDir());
        long size = 320L * 1024 * 1024 + 1;
        try {
            try (var file = new RandomAccessFile(movie, "rw")) {
                file.writeBytes("0000ftypisom");
                file.setLength(size);
                file.seek(size - 1);
                file.write(42);
            }
            var phone = new SecureCredentialPlugin.DeviceConfig("https://fixture.invalid", "phone", "Test", "unused");
            var received = new java.util.concurrent.atomic.AtomicLong();
            var digest = java.security.MessageDigest.getInstance("SHA-256");
            var http = new okhttp3.OkHttpClient.Builder().addInterceptor(chain -> {
                var request = chain.request();
                if (request.method().equals("PUT")) {
                    assertEquals(received.get(), Long.parseLong(request.header("X-Upload-Offset")));
                    assertTrue(request.body().contentLength() < 100_000_000);
                    var sink = new okio.Buffer();
                    request.body().writeTo(sink);
                    long length = sink.size();
                    digest.update(sink.readByteArray());
                    if (received.addAndGet(length) == ChatUploadWorker.PART) throw new IOException("lost reply");
                }
                return new okhttp3.Response.Builder().request(request).protocol(okhttp3.Protocol.HTTP_1_1)
                    .code(200).message("OK").body(okhttp3.ResponseBody.create(
                        "{\"offset\":" + received.get() + "}", null)).build();
            }).build();
            try (var source = new java.io.FileInputStream(movie)) {
                assertThrows(IOException.class, () -> ChatUploadWorker.transfer(http, phone, "film", source,
                    size, () -> false, sent -> {}, call -> {}));
            }
            var positions = new ArrayList<Long>();
            try (var source = new java.io.FileInputStream(movie)) {
                String hash = ChatUploadWorker.transfer(http, phone, "film", source,
                    size, () -> false, positions::add, call -> {});
                assertEquals(java.util.HexFormat.of().formatHex(digest.digest()), hash);
            }
            assertEquals(ChatUploadWorker.PART, positions.get(0).longValue());
            assertEquals(size, received.get());
        } finally {
            movie.delete();
        }
    }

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
