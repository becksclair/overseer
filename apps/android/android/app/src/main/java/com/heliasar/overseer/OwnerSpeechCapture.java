package com.heliasar.overseer;

import android.media.AudioFormat;
import com.getcapacitor.JSObject;
import java.util.function.Consumer;
import livekit.org.webrtc.audio.JavaAudioDeviceModule;

/** Uses the peer's existing capture and render callbacks. No second recorder or changes to WebRTC processing. */
final class OwnerSpeechCapture {
    private volatile OwnerSpeechDetector detector;

    void enabled(boolean enabled) {
        if (!enabled) detector = null;
        else if (detector == null) detector = new OwnerSpeechDetector();
    }

    void observe(JavaAudioDeviceModule.Builder audio, OpenAiMediaStats metrics, boolean measurePlayback,
                 Consumer<OwnerSpeech> report) {
        audio.setPlaybackSamplesReadyCallback(samples -> {
            if (measurePlayback) metrics.measurePlayout(samples);
            OwnerSpeechDetector active = detector;
            if (active != null && samples.getAudioFormat() == AudioFormat.ENCODING_PCM_16BIT &&
                    samples.getChannelCount() == 1)
                active.playout(samples.getData(), samples.getSampleRate(), System.currentTimeMillis());
        });
        audio.setAudioBufferCallback((buffer, format, channels, rate, bytes, timestamp) -> {
            if (metrics != null) metrics.measureInput(buffer, format, channels, rate, bytes, timestamp);
            OwnerSpeechDetector active = detector;
            if (active != null && format == AudioFormat.ENCODING_PCM_16BIT && channels == 1) {
                // AudioRecord uses TIMEBASE_MONOTONIC. Some devices don't supply a timestamp.
                long ageMs = timestamp > 0 ? Math.max(0, (System.nanoTime() - timestamp) / 1_000_000) : 0;
                OwnerSpeech event = active.capture(buffer, bytes, rate, System.currentTimeMillis() - ageMs);
                if (event != null && detector == active) report.accept(event);
            }
            return timestamp;
        });
    }

    static JSObject frame(String sessionId, int epoch, OwnerSpeech event) {
        return new JSObject().put("type", "client.owner-speech")
            .put("sessionId", sessionId).put("connectionEpoch", epoch)
            .put("phase", event.phase()).put("atMs", event.atMs()).put("detectedAtMs", event.detectedAtMs());
    }
}
