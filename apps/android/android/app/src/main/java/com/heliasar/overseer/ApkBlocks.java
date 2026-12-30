package com.heliasar.overseer;

import java.io.EOFException;
import java.io.FileNotFoundException;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import okhttp3.Request;
import okhttp3.Response;
import org.json.JSONException;
import org.json.JSONObject;

/** Rebuild the official APK in order. Only ReleaseApk.publish can make it installable. */
final class ApkBlocks {
    private static final int MIN = 1 << 14;
    private static final int MAX = 1 << 21;
    private static final int MAX_INDEX = 1024 * 1024;
    private static final int[] GEAR = new int[256];

    // Same content-defined boundaries as scripts/apk-blocks.ts, including int overflow.
    static {
        int seed = 0x9e3779b9;
        for (int i = 0; i < GEAR.length; i++) {
            seed ^= seed << 13;
            seed ^= seed >>> 17;
            seed ^= seed << 5;
            GEAR[i] = seed;
        }
    }

    interface Fetch {
        Response get(Request request) throws IOException;
    }

    private record Block(int length, String hash) {}

    private static MessageDigest sha256() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException unavailable) {
            throw new AssertionError(unavailable);
        }
    }

    private static List<Block> index(ReleaseApk release, String digest, long size, Fetch fetch) throws IOException {
        var url = release.url();
        var request = new Request.Builder()
            .url(url.newBuilder().encodedPath(url.encodedPath() + ".blocks").build()).build();
        byte[] bytes;
        try (Response response = fetch.get(request)) {
            if (response.code() != 200) return List.of();
            bytes = response.peekBody(MAX_INDEX + 1).bytes();
        }
        if (bytes.length > MAX_INDEX || bytes.length % 36 != 0 ||
            !HexFormat.of().formatHex(sha256().digest(bytes)).equals(digest)) return List.of();
        var buffer = ByteBuffer.wrap(bytes);
        List<Block> blocks = new ArrayList<>();
        byte[] hash = new byte[32];
        long total = 0;
        while (buffer.hasRemaining()) {
            int length = buffer.getInt();
            buffer.get(hash);
            if (length <= 0 || length > MAX || (length < MIN && buffer.hasRemaining())) return List.of();
            blocks.add(new Block(length, HexFormat.of().formatHex(hash)));
            total += length;
        }
        return total == size ? blocks : List.of();
    }

    private static Map<Block, Long> scan(RandomAccessFile source, byte[] buffer,
                                         ReleaseApk.Progress progress, long offset, long total) throws IOException {
        Map<Block, Long> positions = new HashMap<>();
        MessageDigest sha = sha256();
        long from = 0;
        int length = 0;
        int hash = 0;
        int count;
        while (true) {
            try {
                count = source.read(buffer);
            } catch (IOException unavailable) {
                return Map.of();
            }
            if (count < 0) break;
            progress.report(offset, total);
            int start = 0;
            for (int i = 0; i < count; i++) {
                hash = (hash << 1) + GEAR[buffer[i] & 255];
                length++;
                if (length < MAX && (length < MIN || (hash >>> 17) != 0)) continue;
                sha.update(buffer, start, i + 1 - start);
                positions.put(new Block(length, HexFormat.of().formatHex(sha.digest())), from);
                start = i + 1;
                from += length;
                hash = length = 0;
            }
            sha.update(buffer, start, count - start);
        }
        if (length > 0) positions.put(new Block(length, HexFormat.of().formatHex(sha.digest())), from);
        return positions;
    }

    private interface Read {
        int read(byte[] buffer, int start, int count) throws IOException;
    }

    private static void copy(Read source, FileOutputStream output, byte[] buffer, long offset, long end,
                             long total, ReleaseApk.Progress progress) throws IOException {
        while (offset < end) {
            int count = source.read(buffer, 0, (int) Math.min(buffer.length, end - offset));
            if (count < 0) throw new EOFException("Incomplete APK range");
            output.write(buffer, 0, count);
            offset += count;
            progress.report(offset, total);
        }
    }

    static void update(ReleaseApk release, String feed, File installed, File directory, Fetch fetch,
                       ReleaseApk.Progress progress, Runnable verifying, ReleaseApk.Verifier verifier) throws Exception {
        File apk = release.file(directory);
        download(release, feed, installed, apk, fetch, progress);
        verifying.run();
        try {
            release.publish(directory, verifier);
        } catch (ReleaseApk.DigestMismatch invalid) {
            // publish removed the bad prefix. Bypass a potentially inconsistent block index.
            if (!new JSONObject(feed).has("blocksV1")) throw invalid;
            try (Response response = fetch.get(release.request(0))) {
                release.append(apk, response, progress);
            }
            verifying.run();
            release.publish(directory, verifier);
        }
    }

    static void download(ReleaseApk release, String feed, File installed, File apk,
                         Fetch fetch, ReleaseApk.Progress progress) throws IOException {
        if (append(release, feed, installed, apk, fetch, progress)) return;
        try (Response response = fetch.get(release.request(apk.length()))) {
            release.append(apk, response, progress);
        }
    }

    /** A missing index or unreadable base leaves the original resumable transfer in charge. */
    private static boolean append(ReleaseApk release, String feed, File installed, File apk,
                          Fetch fetch, ReleaseApk.Progress progress) throws IOException {
        long offset = apk.length();
        long total;
        List<Block> blocks;
        try {
            var metadata = new JSONObject(feed);
            total = metadata.optLong("size", 0);
            String digest = metadata.optString("blocksV1", "");
            if (total - offset < MIN || !digest.matches("[0-9a-f]{64}")) return false;
            blocks = index(release, digest, total, fetch);
        } catch (JSONException | IOException unavailable) {
            return false;
        }
        if (blocks.isEmpty()) return false;
        byte[] buffer = new byte[64 * 1024];
        try (RandomAccessFile base = new RandomAccessFile(installed, "r")) {
            Map<Block, Long> positions = scan(base, buffer, progress, offset, total);
            if (positions.isEmpty()) return false;
            long start = 0;
            try (var output = new FileOutputStream(apk, true)) {
                for (Block block : blocks) {
                    long end = start + block.length;
                    Long local = positions.get(block);
                    if (local != null && end > offset) {
                        if (offset < start) {
                            Request range = release.request(offset).newBuilder()
                                .header("Range", "bytes=" + offset + "-" + (start - 1)).build();
                            try (Response response = fetch.get(range)) {
                                // A server that ignores Range already sent the whole APK.
                                if (response.code() == 200) {
                                    release.append(apk, response, progress);
                                    return true;
                                }
                                String expected = "bytes " + offset + "-" + (start - 1) + "/" + total;
                                if (response.code() != 206 || !expected.equals(response.header("Content-Range"))
                                    || response.body().contentLength() != start - offset) return false;
                                copy(response.body().byteStream()::read, output, buffer, offset, start, total, progress);
                            }
                            offset = start;
                        }
                        try {
                            base.seek(local + offset - start);
                        } catch (IOException unavailable) {
                            return false;
                        }
                        copy(base::read, output, buffer, offset, end, total, progress);
                        offset = end;
                    }
                    start = end;
                }
            }
            // The caller downloads any remaining suffix with the normal open-ended request.
            return offset == total;
        } catch (FileNotFoundException unavailable) {
            return false;
        }
    }
}
