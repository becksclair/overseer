package com.heliasar.overseer;

import static org.junit.Assert.*;

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.InterruptedIOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.SocketException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.Random;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Response;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class ReleaseApkTest {
    @Rule public TemporaryFolder temp = new TemporaryFolder();
    private final OkHttpClient client = new OkHttpClient.Builder().followRedirects(false).build();
    private final byte[] bytes = new byte[256 * 1024];
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private ServerSocket server;
    private Future<?> serving;
    private HttpUrl root;
    private File directory;
    private ReleaseApk release;
    private volatile String range;
    private volatile boolean ignoreRange;
    private volatile boolean wrongRange;
    private volatile String exhaustedRange = "bytes */" + bytes.length;
    private volatile int limit = bytes.length;

    @Before public void start() throws Exception {
        new Random(1).nextBytes(bytes);
        directory = temp.newFolder();
        server = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"));
        serving = executor.submit(() -> {
            while (!server.isClosed()) {
                try (var socket = server.accept()) {
                    var input = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.US_ASCII));
                    String line;
                    range = null;
                    while ((line = input.readLine()) != null && !line.isEmpty()) {
                        if (line.startsWith("Range: ")) range = line.substring(7);
                    }
                    int start = range == null || ignoreRange ? 0 : Integer.parseInt(range.substring(6, range.length() - 1));
                    String status = "200 OK";
                    if (start >= bytes.length) status = "416 End"
                        + (exhaustedRange == null ? "" : "\r\nContent-Range: " + exhaustedRange);
                    else if (start > 0) status = "206 Partial Content\r\nContent-Range: bytes "
                        + (wrongRange ? 0 : start) + "-" + (bytes.length - 1) + "/" + bytes.length;
                    int length = Math.max(0, bytes.length - start);
                    var output = socket.getOutputStream();
                    output.write(("HTTP/1.1 " + status + "\r\nContent-Length: " + length
                        + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
                    if (length > 0) output.write(bytes, start, Math.min(limit, length));
                } catch (SocketException closed) {
                    // A client that rejects the range or times out can close before the final write.
                    if (server.isClosed()) break;
                }
            }
            return null;
        });
        root = HttpUrl.get("http://127.0.0.1:" + server.getLocalPort() + "/updates/");
        release = metadata(2);
    }

    @After public void stop() throws Exception {
        server.close();
        executor.shutdown();
        serving.get();
    }

    private ReleaseApk metadata(int version) throws Exception {
        String digest = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        return ReleaseApk.parse(root, new JSONObject().put("versionCode", version).put("versionName", "v" + version)
            .put("url", root.resolve("app.apk").toString()).put("sha256", digest).toString());
    }

    private void download(ReleaseApk next) throws Exception {
        File apk = next.file(directory);
        try (Response response = client.newCall(next.request(apk.length())).execute()) {
            next.append(apk, response, (saved, total) -> {
                assertEquals(bytes.length, total);
                assertEquals(saved, apk.length());
            });
        }
        next.publish(directory, (file, version, name) -> {
            assertArrayEquals(bytes, Files.readAllBytes(file.toPath()));
            assertEquals(next.version(), version);
            assertEquals(next.name(), name);
        });
    }

    private void cut() {
        limit = bytes.length / 2;
        assertThrows(IOException.class, () -> download(release));
        assertEquals(limit, release.file(directory).length());
        limit = bytes.length;
    }

    @Test public void resumesAfterCutWithNoInMemoryStateAndInstallsOffline() throws Exception {
        cut();
        assertNull(ReleaseApk.ready(directory, root, 1));
        download(metadata(2));
        assertEquals("bytes=131072-", range);
        assertEquals(release, ReleaseApk.ready(directory, root, 1));
        assertNull(ReleaseApk.ready(directory, root, 2));
        assertFalse(release.file(directory).exists());
    }

    @Test public void readStallKeepsWrittenBytes() throws Exception {
        File apk = release.file(directory);
        try (Response response = client.newCall(release.request(0)).execute()) {
            assertThrows(InterruptedIOException.class, () -> release.append(apk, response, (saved, total) -> {
                if (saved > 0) response.body().source().timeout().deadlineNanoTime(System.nanoTime() - 1);
            }));
        }
        long saved = apk.length();
        assertTrue(saved > 0 && saved < bytes.length);
        download(release);
        assertEquals("bytes=" + saved + "-", range);
    }

    @Test public void ignoresRepeatedPrefixEvenWhenFullResponseAlsoBreaks() throws Exception {
        cut();
        ignoreRange = true;
        limit = bytes.length / 4;
        assertThrows(IOException.class, () -> download(release));
        assertEquals(bytes.length / 2, release.file(directory).length());
        limit = bytes.length;
        download(release);
        assertEquals("bytes=131072-", range);
    }

    @Test public void rejectsMisalignedRangeWithoutAppending() throws Exception {
        cut();
        wrongRange = true;
        assertThrows(IOException.class, () -> download(release));
        assertEquals(bytes.length / 2, release.file(directory).length());
    }

    @Test public void deathAfterLastByteNeedsOnlyVerification() throws Exception {
        Files.write(release.file(directory).toPath(), bytes);
        assertNull(ReleaseApk.ready(directory, root, 1));
        download(release);
        assertEquals("bytes=" + bytes.length + "-", range);
        assertEquals(release, ReleaseApk.ready(directory, root, 1));
    }

    @Test public void exhaustedRangeWithoutUsableSizeStillChecksDigest() throws Exception {
        for (String header : new String[] { null, "bytes */*" }) {
            exhaustedRange = header;
            Files.write(release.file(directory).toPath(), bytes);
            download(release);
            assertEquals(release, ReleaseApk.ready(directory, root, 1));
            assertNull(ReleaseApk.ready(directory, root, 2));
            Files.write(release.file(directory).toPath(), new byte[bytes.length + 1]);
            assertThrows(IOException.class, () -> download(release));
            assertFalse(release.file(directory).exists());
        }
    }

    @Test public void brokenMarkerCannotBlockNewChecksOrLoseUnverifiedBytes() throws Exception {
        File marker = new File(directory, "ready.json");
        download(release);
        for (String bad : new String[] { "", "{", "{\"url\":\"not-a-url\"}",
                "{\"url\":\"https://example.invalid/app.apk\"}" }) {
            Files.write(marker.toPath(), bad.getBytes(StandardCharsets.UTF_8));
            assertNull(ReleaseApk.ready(directory, root, 1));
            assertFalse(marker.exists());
            download(release);
            assertEquals("bytes=" + bytes.length + "-", range);
            assertEquals(release, ReleaseApk.ready(directory, root, 1));
        }
    }

    @Test public void oversizedCorruptPrefixDoesNotLoopOnRangeErrors() throws Exception {
        Files.write(release.file(directory).toPath(), new byte[bytes.length + 1]);
        assertThrows(IOException.class, () -> download(release));
        assertFalse(release.file(directory).exists());
        download(release);
        assertNull(range);
    }

    @Test public void changedDigestStartsFreshAndRemovesObsoletePartial() throws Exception {
        cut();
        bytes[0]++;
        ReleaseApk next = metadata(3);
        ReleaseApk.clean(directory, null, next);
        assertFalse(release.file(directory).exists());
        download(next);
        assertNull(range);
    }

    @Test public void wrongDigestCannotReplaceVerifiedRelease() throws Exception {
        download(release);
        bytes[0]++;
        ReleaseApk next = metadata(3);
        bytes[1]++;
        assertThrows(IOException.class, () -> download(next));
        assertFalse(next.file(directory).exists());
        assertEquals(release, ReleaseApk.ready(directory, root, 1));
        bytes[1]--;
        download(next);
        assertNull(range);
        ReleaseApk.clean(directory, next, null);
        assertFalse(release.file(directory).exists());
        assertEquals(next, ReleaseApk.ready(directory, root, 1));
    }

    @Test public void cleanupDuringVerificationCannotDiscardTheNewMarker() throws Exception {
        download(release);
        bytes[0]++;
        ReleaseApk next = metadata(3);
        Files.write(next.file(directory).toPath(), bytes);
        next.publish(directory, (apk, version, name) -> {
            assertNull(ReleaseApk.ready(directory, root, release.version()));
            assertFalse(release.file(directory).exists());
        });
        ReleaseApk.clean(directory, next, null);
        assertEquals(next, ReleaseApk.ready(directory, root, release.version()));
    }

    @Test public void installerUsesLatestAtTapAndKeepsThatFileUntilClose() throws Exception {
        download(release);
        ReleaseApk prompted = ReleaseApk.ready(directory, root, 1);
        bytes[0]++;
        ReleaseApk atTap = metadata(3);
        download(atTap);
        ReleaseApk.clean(directory, atTap, null);
        assertFalse(prompted.file(directory).exists());

        File grant = ReleaseApk.forInstaller(directory, root, 1);
        assertEquals(atTap.file(directory), grant);
        byte[] selected = bytes.clone();
        bytes[1]++;
        ReleaseApk newer = metadata(4);
        download(newer);
        ReleaseApk.clean(directory, newer, null);
        assertArrayEquals(selected, Files.readAllBytes(grant.toPath()));

        ReleaseApk.installerClosed(directory);
        ReleaseApk.clean(directory, newer, null);
        assertFalse(grant.exists());
        assertEquals(newer, ReleaseApk.ready(directory, root, 1));
    }

    @Test public void installedVersionReleasesPinEvenIfInstallerResultWasLost() throws Exception {
        download(release);
        File grant = ReleaseApk.forInstaller(directory, root, 1);
        assertNull(ReleaseApk.ready(directory, root, release.version()));
        assertFalse(grant.exists());
        assertEquals(0, directory.list().length);
    }

    @Test public void packageRejectionDoesNotPublish() throws Exception {
        Files.write(release.file(directory).toPath(), bytes);
        assertThrows(IOException.class, () -> release.publish(directory, (apk, version, name) -> {
            throw new IOException("Incorrect APK signer");
        }));
        assertNull(ReleaseApk.ready(directory, root, 1));
    }

    @Test public void diskFullCannotPublishAnIncompleteFile() throws Exception {
        File full = new File("/dev/full");
        org.junit.Assume.assumeTrue(full.exists());
        File apk = release.file(directory);
        Files.createSymbolicLink(apk.toPath(), full.toPath());
        assertThrows(IOException.class, () -> download(release));
        assertNull(ReleaseApk.ready(directory, root, 1));
        Files.delete(apk.toPath());
        download(release);
        assertEquals(release, ReleaseApk.ready(directory, root, 1));
    }

    @Test public void storageFailureWritingMarkerKeepsCompleteApkForRetry() throws Exception {
        File blocked = new File(directory, "ready.tmp");
        Files.createDirectory(blocked.toPath());
        assertThrows(IOException.class, () -> download(release));
        assertNull(ReleaseApk.ready(directory, root, 1));
        Files.delete(blocked.toPath());
        download(release);
        assertEquals("bytes=" + bytes.length + "-", range);
    }

    @Test public void rejectsOtherOriginAndPaths() {
        for (String url : new String[] { root.resolve("/other.apk").toString(), "https://example.invalid/updates/app.apk" }) {
            assertThrows(IOException.class, () -> ReleaseApk.parse(root, new JSONObject().put("url", url).toString()));
        }
    }

    @Test public void backgroundAndBusyStatesDeferBothInstallersWithoutLosingTheApk() throws Exception {
        download(release);
        assertEquals(ReleaseApk.Action.WAIT, ReleaseApk.action(false, false, true, ""));
        assertEquals(ReleaseApk.Action.WAIT, ReleaseApk.action(true, true, true, "Xiaomi"));
        assertEquals(ReleaseApk.Action.WAIT, ReleaseApk.action(true, true, false, ""));
        assertEquals(ReleaseApk.Action.WAIT, ReleaseApk.action(true, true, true, ""));
        assertEquals(ReleaseApk.Action.PERMISSION, ReleaseApk.action(true, false, false, ""));
        assertEquals(ReleaseApk.Action.SYSTEM_INSTALLER, ReleaseApk.action(true, false, true, "Xiaomi"));
        assertEquals(release, ReleaseApk.ready(directory, root, 1));
        assertEquals(ReleaseApk.Action.SESSION, ReleaseApk.action(true, false, true, ""));
    }
}
