package com.heliasar.overseer;

import com.getcapacitor.JSObject;
import java.nio.ByteBuffer;
import java.util.function.Consumer;
import java.util.function.Supplier;
import livekit.org.webrtc.ExternalAudioProcessingFactory;

/** Read-only tap after WebRTC processing, including whichever echo canceller the call uses. */
final class OwnerSpeechCapture implements ExternalAudioProcessingFactory.AudioProcessing {
    private final Consumer<Runnable> post;
    private final Supplier<String> cancellation;
    private final Consumer<OwnerSpeech> send;
    private volatile OwnerSpeechDetector detector;
    private volatile CallAudioDevices devices;
    private volatile long captureNs;
    private volatile boolean failed;
    private boolean unavailable;
    private boolean muted;
    private String lastKnownRoute = "unknown";
    private String checkedRoute;
    private String echoCancellation = "unknown";
    private int channels;

    OwnerSpeechCapture(Consumer<Runnable> post, Supplier<String> cancellation, Consumer<OwnerSpeech> send) {
        this.post = post;
        this.cancellation = cancellation;
        this.send = send;
    }

    void unavailable() { unavailable = true; }

    // Main looper. A queued event from before a mute must not reopen speech after the mute.
    void enabled(boolean enabled, CallAudioDevices devices) {
        if (failed) return;
        this.devices = devices;
        if (enabled && !unavailable) {
            muted = false;
            if (detector == null) {
                checkedRoute = null;
                detector = new OwnerSpeechDetector();
            }
        } else if (!muted) {
            muted = true;
            detector = null;
            stopped();
        }
    }

    private String route() {
        CallAudioDevices outputs = devices;
        return outputs == null ? "unknown" : outputs.speechRoute();
    }

    private void stopped() {
        long now = System.currentTimeMillis();
        // Focus loss clears the communication device before it stops our capture.
        String current = route();
        deliver(new OwnerSpeech("stopped", now, now, "unknown".equals(current) ? lastKnownRoute : current));
    }

    // Main looper. Query the native processor on the first frame after enable or a route change.
    void deliver(OwnerSpeech event) {
        try {
            if (!"unknown".equals(event.route())) lastKnownRoute = event.route();
            if (!"stopped".equals(event.phase()) && !event.route().equals(checkedRoute)) {
                echoCancellation = cancellation.get();
                checkedRoute = event.route();
            }
            send.accept(new OwnerSpeech(event.phase(), event.atMs(), event.detectedAtMs(), event.route(),
                echoCancellation));
        } catch (RuntimeException | LinkageError ignored) {
            // Diagnostics must not interrupt a call during socket or peer teardown.
        }
    }

    void timestamp(long audioRecordNs) { captureNs = audioRecordNs; }
    @Override public void initialize(int rate, int channels) { this.channels = channels; }
    @Override public void reset(int rate) {}

    @Override public void process(int bands, int frames, ByteBuffer buffer) {
        OwnerSpeechDetector active = detector;
        if (active == null) return;
        try {
            if (channels != 1 || frames <= 0 || buffer.limit() != frames * Float.BYTES)
                throw new IllegalArgumentException("Expected one processed mono frame");
            long now = System.nanoTime();
            long sound = captureNs;
            if (sound <= 0 || sound > now) sound = now;
            OwnerSpeech edge = active.capture(buffer, now / 1_000_000, route());
            if (edge == null || detector != active) return;
            // AudioRecord uses TIMEBASE_MONOTONIC. Only cross into Unix time on a report.
            long decided = System.currentTimeMillis();
            long at = decided - (now - sound) / 1_000_000 - (edge.detectedAtMs() - edge.atMs());
            var event = new OwnerSpeech(edge.phase(), at, decided, edge.route());
            post.accept(() -> { if (detector == active) deliver(event); });
        } catch (RuntimeException | LinkageError failure) {
            failed = true;
            detector = null;
            try { post.accept(this::stopped); } catch (RuntimeException | LinkageError ignored) {}
        }
    }

    static JSObject frame(String sessionId, int epoch, OwnerSpeech event) {
        JSObject frame = new JSObject().put("type", "client.owner-speech")
            .put("sessionId", sessionId).put("connectionEpoch", epoch)
            .put("phase", event.phase()).put("atMs", event.atMs()).put("detectedAtMs", event.detectedAtMs());
        if (event.route() != null) frame.put("route", event.route());
        if (event.echoCancellation() != null) frame.put("echoCancellation", event.echoCancellation());
        return frame;
    }
}
