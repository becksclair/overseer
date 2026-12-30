package com.heliasar.overseer;

import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import okhttp3.HttpUrl;
import okhttp3.Request;
import okhttp3.Response;
import org.json.JSONException;
import org.json.JSONObject;

/** The feed digest identifies immutable bytes, even across a process restart. */
record ReleaseApk(long version, String name, HttpUrl url, String digest) {
    private static final String INSTALLER_PIN = "installer.pin";
    private static final Pattern RANGE = Pattern.compile("bytes (\\d+)-(\\d+)/(\\d+)");

    enum Action { WAIT, PERMISSION, SYSTEM_INSTALLER, SESSION }

    static Action action(boolean foreground, boolean busy, boolean permitted, String manufacturer) {
        if (!foreground || busy) return Action.WAIT;
        if (!permitted) return Action.PERMISSION;
        return "Xiaomi".equalsIgnoreCase(manufacturer) ? Action.SYSTEM_INSTALLER : Action.SESSION;
    }

    interface Progress {
        void report(long bytes, long total) throws IOException;
    }

    interface Verifier {
        void verify(File apk, long version, String name) throws Exception;
    }

    static ReleaseApk parse(HttpUrl root, String json) throws JSONException, IOException {
        JSONObject metadata = new JSONObject(json);
        HttpUrl url = HttpUrl.get(metadata.getString("url"));
        if (!root.scheme().equals(url.scheme()) || !root.host().equals(url.host())
            || root.port() != url.port() || !url.encodedPath().startsWith(root.encodedPath()))
            throw new IOException("Unexpected APK origin or path");
        String digest = metadata.getString("sha256").toLowerCase(Locale.ROOT);
        if (!digest.matches("[0-9a-f]{64}")) throw new IOException("Invalid APK digest");
        return new ReleaseApk(metadata.getLong("versionCode"), metadata.getString("versionName"), url, digest);
    }

    File file(File directory) {
        return new File(directory, digest + ".apk");
    }

    static synchronized ReleaseApk ready(File directory, HttpUrl root, long installed) throws Exception {
        File marker = new File(directory, "ready.json");
        if (!marker.exists()) return null;
        ReleaseApk release;
        try {
            release = parse(root, new String(Files.readAllBytes(marker.toPath()), StandardCharsets.UTF_8));
        } catch (JSONException | IOException | IllegalArgumentException invalid) {
            // Recover from a broken marker or an origin change. The feed can identify and recheck the APK.
            Files.deleteIfExists(marker.toPath());
            return null;
        }
        if (release.version > installed && release.file(directory).isFile()) return release;
        Files.deleteIfExists(marker.toPath());
        Files.deleteIfExists(release.file(directory).toPath());
        if (release.version <= installed) installerClosed(directory);
        return null;
    }

    // A FileProvider grant outlives the tap. Pin the original path until the installer returns.
    static synchronized File forInstaller(File directory, HttpUrl root, long installed) throws Exception {
        ReleaseApk current = ready(directory, root, installed);
        if (current == null) throw new IOException("No verified update available");
        File apk = current.file(directory);
        Files.write(new File(directory, INSTALLER_PIN).toPath(), apk.getName().getBytes(StandardCharsets.UTF_8));
        return apk;
    }

    static synchronized void installerClosed(File directory) {
        new File(directory, INSTALLER_PIN).delete();
    }

    static final class DigestMismatch extends IOException {
        DigestMismatch() { super("Incorrect APK digest"); }
    }

    /** Publish the marker last. A failed transfer must leave the previous verified release usable. */
    void publish(File directory, Verifier verifier) throws Exception {
        File apk = file(directory);
        try (InputStream input = new FileInputStream(apk)) {
            MessageDigest hash = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[64 * 1024];
            int count;
            while ((count = input.read(buffer)) != -1) hash.update(buffer, 0, count);
            if (!digest.equals(HexFormat.of().formatHex(hash.digest()))) {
                Files.delete(apk.toPath());
                throw new DigestMismatch();
            }
        }
        verifier.verify(apk, version, name);
        File marker = new File(directory, "ready.tmp");
        String json = new JSONObject().put("versionCode", version).put("versionName", name)
            .put("url", url.toString()).put("sha256", digest).toString();
        try (FileOutputStream output = new FileOutputStream(marker)) {
            output.write(json.getBytes(StandardCharsets.UTF_8));
            output.getFD().sync();
        }
        synchronized (ReleaseApk.class) {
            Files.move(marker.toPath(), new File(directory, "ready.json").toPath(),
                StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        }
    }

    static synchronized void clean(File directory, ReleaseApk ready, ReleaseApk downloading) throws IOException {
        File[] files = directory.listFiles();
        if (files == null) return;
        File pin = new File(directory, INSTALLER_PIN);
        String pinned = pin.isFile() ? new String(Files.readAllBytes(pin.toPath()), StandardCharsets.UTF_8) : null;
        for (File file : files) {
            if (file.getName().equals(pinned)) continue;
            if (ready != null && ready.file(directory).equals(file)) continue;
            if (downloading != null && downloading.file(directory).equals(file)) continue;
            if (file.getName().endsWith(".apk")) Files.deleteIfExists(file.toPath());
        }
    }

    Request request(long offset) {
        Request.Builder request = new Request.Builder().url(url).header("Accept-Encoding", "identity");
        if (offset > 0) request.header("Range", "bytes=" + offset + "-");
        return request.build();
    }

    void append(File apk, Response response, Progress progress) throws IOException {
        long offset = apk.length();
        long total = response.body().contentLength();
        // Death after the final write can leave a complete file without its marker.
        // Let the digest settle whether an exhausted range is complete or corrupt.
        if (response.code() == 416 && offset > 0) return;
        if (response.code() == 200 && offset > 0 && total >= 0 && offset >= total) return;
        if (response.code() == 206) {
            Matcher range = RANGE.matcher(response.header("Content-Range", ""));
            if (!range.matches() || Long.parseLong(range.group(1)) != offset)
                throw new IOException("Unexpected APK range");
            long end = Long.parseLong(range.group(2));
            if (end < offset || (total >= 0 && total != end - offset + 1))
                throw new IOException("Unexpected APK range length");
            total = Long.parseLong(range.group(3));
            if (end >= total) throw new IOException("Unexpected APK size");
        } else if (response.code() != 200) {
            throw new IOException("Release server returned " + response.code());
        }

        progress.report(offset, total);
        try (InputStream input = response.body().byteStream();
             OutputStream output = new FileOutputStream(apk, true)) {
            // A server can ignore Range. Keep the durable prefix even if this response also breaks.
            if (response.code() == 200 && offset > 0) input.skipNBytes(offset);
            byte[] buffer = new byte[64 * 1024];
            int count;
            while ((count = input.read(buffer)) != -1) {
                output.write(buffer, 0, count);
                offset += count;
                progress.report(offset, total);
            }
        }
        if (total >= 0 && offset != total) throw new EOFException("Incomplete APK");
    }
}
