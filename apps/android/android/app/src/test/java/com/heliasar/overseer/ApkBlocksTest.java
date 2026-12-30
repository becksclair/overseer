package com.heliasar.overseer;

import static org.junit.Assert.*;

import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.List;
import okhttp3.HttpUrl;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class ApkBlocksTest {
    @Rule public TemporaryFolder temp = new TemporaryFolder();
    private final byte[] bytes = new byte[512 * 1024];
    private final List<String> requests = new ArrayList<>();
    private byte[] blocks;
    private File installed, apk;
    private ReleaseApk release;
    private String feed;
    private boolean ignore, misalign;
    private long received;

    private static String hash(byte[] input) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(input));
    }

    @Before public void setup() throws Exception {
        // Same input and boundary digest as scripts/apk-blocks.test.ts.
        int state = 12345;
        for (int i = 0; i < bytes.length; i++) {
            state = state * 1664525 + 1013904223;
            bytes[i] = (byte) (state >>> 24);
        }
        var index = ByteBuffer.allocate(8 * 36);
        int start = 0;
        for (int length : new int[]{38844, 145013, 74613, 108550, 71939, 18706, 31238, 35385}) {
            index.putInt(length).put(MessageDigest.getInstance("SHA-256")
                .digest(Arrays.copyOfRange(bytes, start, start + length)));
            start += length;
        }
        blocks = index.array();
        assertEquals("475dad3aedc26a901629b92ad41e3fd285fe7d2342b5a521c67088a704a6c6d6", hash(blocks));
        installed = temp.newFile();
        byte[] base = bytes.clone();
        base[0]++;
        base[300000]++;
        Files.write(installed.toPath(), base);
        apk = temp.newFile();
        var root = HttpUrl.get("https://lab.invalid/updates/");
        feed = new JSONObject().put("versionCode", 2).put("versionName", "2")
            .put("url", root.resolve("v2.apk")).put("sha256", hash(bytes))
            .put("size", bytes.length).put("blocksV1", hash(blocks)).toString();
        release = ReleaseApk.parse(root, feed);
    }

    private Response get(Request request) {
        var response = new Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
            .code(200).message("OK");
        byte[] body;
        if (request.url().encodedPath().endsWith(".blocks")) {
            requests.add("index");
            body = blocks;
        } else {
            String range = request.header("Range");
            requests.add(range == null ? "full" : range);
            assertEquals("identity", request.header("Accept-Encoding"));
            if (range == null || ignore) body = bytes;
            else {
                String[] parts = range.substring(6).split("-");
                int start = Integer.parseInt(parts[0]);
                int end = parts.length == 1 ? bytes.length : Integer.parseInt(parts[1]) + 1;
                response.code(206).header("Content-Range", "bytes " +
                    (misalign && parts.length > 1 ? start + 1 : start) + "-" + (end - 1) + "/" + bytes.length);
                body = Arrays.copyOfRange(bytes, start, end);
            }
        }
        received += body.length;
        return response.body(ResponseBody.create(body, null)).build();
    }

    private void download() throws IOException {
        ApkBlocks.download(release, feed, installed, apk, this::get, (at, total) -> {});
        assertArrayEquals(bytes, Files.readAllBytes(apk.toPath()));
    }

    @Test public void fetchesOnlyMissingRunsAndKeepsTheInstalledFileIntact() throws Exception {
        byte[] before = Files.readAllBytes(installed.toPath());
        download();
        assertEquals(List.of("index", "bytes=0-38843", "bytes=258470-367019"), requests);
        assertEquals(38844 + 108550 + blocks.length, received);
        assertArrayEquals(before, Files.readAllBytes(installed.toPath()));
    }

    @Test public void resumesInsideLocalBytesAndInsideNetworkBytesAfterDeath() throws Exception {
        for (int stop : new int[]{60000, 300000}) {
            Files.write(apk.toPath(), new byte[0]);
            assertThrows(IOException.class, () -> ApkBlocks.download(release, feed, installed, apk,
                this::get, (at, total) -> { if (at >= stop) throw new IOException("stopped"); }));
            long saved = apk.length();
            assertTrue(saved >= stop && saved < bytes.length);
            requests.clear();
            download();
            assertEquals(List.of("index", "bytes=" + Math.max(saved, 258470) + "-367019"), requests);
        }
    }

    @Test public void ignoresDamagedIndexAndOldFeeds() throws Exception {
        blocks[5]++;
        download();
        assertEquals(List.of("index", "full"), requests);
        Files.write(apk.toPath(), new byte[0]);
        requests.clear();
        feed = "{}";
        download();
        assertEquals(List.of("full"), requests);
    }

    @Test public void usesAnIgnoredRangeResponseWithoutDownloadingTwice() throws Exception {
        ignore = true;
        download();
        assertEquals(List.of("index", "bytes=0-38843"), requests);
        assertEquals(bytes.length + blocks.length, received);
    }

    @Test public void aBadSavedPrefixGetsAFullDownloadBeforePackageVerification() throws Exception {
        File directory = temp.newFolder();
        File target = release.file(directory);
        Files.write(target.toPath(), new byte[40000]);
        List<Long> verified = new ArrayList<>();
        ApkBlocks.update(release, feed, installed, directory, this::get, (at, total) -> {}, () -> {},
            (file, version, name) -> {
                assertArrayEquals(bytes, Files.readAllBytes(file.toPath()));
                verified.add(version);
            });
        assertEquals(List.of("index", "bytes=258470-367019", "full"), requests);
        assertEquals(List.of(2L), verified);
    }

    @Test public void rejectionByPackageVerifierCannotPublishEvenAnExactReconstruction() throws Exception {
        File directory = temp.newFolder();
        assertThrows(SecurityException.class, () -> ApkBlocks.update(release, feed, installed, directory,
            this::get, (at, total) -> {}, () -> {}, (file, version, name) -> {
                throw new SecurityException("wrong signer");
            }));
        assertFalse(new File(directory, "ready.json").exists());
    }

    @Test public void misalignedRangesFallBackFromTheSavedPrefix() throws Exception {
        Files.write(apk.toPath(), Arrays.copyOf(bytes, 40000));
        misalign = true;
        download();
        assertEquals(List.of("index", "bytes=258470-367019", "bytes=258470-"), requests);
    }
}
