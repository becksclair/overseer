package com.heliasar.overseer;

import android.content.Context;
import java.io.BufferedOutputStream;
import java.io.BufferedWriter;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;

/**
 * Opt-in local dev trace recorder for offline Mac walk replay tuning.
 *
 * Off by default and started only when explicitly enabled in dev settings.
 * Writes synchronized `poses.jsonl` (matching `scripts/camera-eval/pose-track.ts`) alongside
 * `frames/<atMs>.jpg` and `meta.json` under the app-private external files directory so traces
 * can be pulled with `adb pull` into `~/.local/share/overseer-camera-eval/walks/<name>/` and
 * converted/replayed without ever touching git or cloud storage.
 */
final class CameraTraceRecorder {
    private final File traceDir;
    private final File framesDir;
    private final BufferedWriter poseWriter;
    private int frameCount;
    private boolean closed;

    private CameraTraceRecorder(File traceDir, File framesDir, BufferedWriter poseWriter) {
        this.traceDir = traceDir;
        this.framesDir = framesDir;
        this.poseWriter = poseWriter;
    }

    static CameraTraceRecorder create(Context context) throws IOException {
        File base = context.getExternalFilesDir("camera-eval/walks");
        if (base == null) base = new File(context.getFilesDir(), "camera-eval/walks");
        SimpleDateFormat fmt = new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        File dir = new File(base, "walk-" + fmt.format(new Date()));
        File frames = new File(dir, "frames");
        if (!frames.exists() && !frames.mkdirs()) {
            throw new IOException("Unable to create trace directory");
        }
        BufferedWriter writer = new BufferedWriter(
            new OutputStreamWriter(new FileOutputStream(new File(dir, "poses.jsonl")), StandardCharsets.UTF_8)
        );
        return new CameraTraceRecorder(dir, frames, writer);
    }

    synchronized void record(long atMs, byte[] jpeg, String poseTrackJsonLine) {
        if (closed) return;
        try {
            if (poseTrackJsonLine != null && !poseTrackJsonLine.isEmpty()) {
                poseWriter.write(poseTrackJsonLine);
                poseWriter.newLine();
                poseWriter.flush();
            }
            if (jpeg != null && jpeg.length > 0) {
                String name = String.format(Locale.US, "%06d-%08d.jpg", frameCount, Math.max(0L, atMs));
                try (BufferedOutputStream out = new BufferedOutputStream(new FileOutputStream(new File(framesDir, name)))) {
                    out.write(jpeg);
                }
                frameCount++;
            }
        } catch (IOException ignored) {
            // Dev trace I/O failures must never disrupt the live voice/camera session.
        }
    }

    synchronized String closeAndGetPath() {
        if (!closed) {
            closed = true;
            try {
                poseWriter.flush();
                poseWriter.close();
            } catch (IOException ignored) {}
            try (BufferedWriter meta = new BufferedWriter(
                new OutputStreamWriter(new FileOutputStream(new File(traceDir, "meta.json")), StandardCharsets.UTF_8)
            )) {
                meta.write("{\"frames\":" + frameCount + ",\"posesFile\":\"poses.jsonl\",\"framesDir\":\"frames\"}\n");
            } catch (IOException ignored) {}
        }
        return traceDir.getAbsolutePath();
    }
}
