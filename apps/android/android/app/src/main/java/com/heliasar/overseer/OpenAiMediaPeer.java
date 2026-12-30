package com.heliasar.overseer;

import android.content.Context;
import android.os.Handler;
import android.os.SystemClock;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import com.heliasar.overseer.media.OpenAiRtcPeer;
import java.util.HashSet;
import java.util.Set;
import java.util.function.Consumer;
import livekit.org.webrtc.DataChannel;
import livekit.org.webrtc.MediaSource;
import livekit.org.webrtc.PeerConnection;
import livekit.org.webrtc.RtpTransceiver;
import livekit.org.webrtc.audio.JavaAudioDeviceModule;
import org.json.JSONException;
import org.json.JSONObject;

/** Handset bridge for the native media connection and its diagnostic callbacks. */
final class OpenAiMediaPeer extends OpenAiRtcPeer {
    /** Who runs the call. It can change while the media goes on. */
    interface Host {
        void emit(String event, JSObject data);
        void failed(OpenAiMediaPeer peer, String reason);
        boolean interrupted();
        CallAudioDevices audioDevices();
        void heard(OwnerSpeech event);
        default void recordingFailed() {}
    }

    final String id;
    final String callId;
    private Host host;
    private final OpenAiMediaStats metrics;
    private final OwnerSpeechCapture speech;
    private final long startedAt;
    private final Set<PluginCall> pendingStats = new HashSet<>();
    private boolean sessionStarted;
    private boolean answerApplied;
    boolean inputEnabled = true;
    boolean outputEnabled = true;
    boolean videoAllowed;
    private long lastVideoFramesSent = -1L;
    private long lastVideoStatsAtMs = -1L;
    private PluginCall pendingOffer;
    private PluginCall pendingAnswer;

    OpenAiMediaPeer(String id, String callId, Host host, Handler main,
                    boolean negotiated, long startedAt) {
        super(main, negotiated);
        this.id = id;
        this.callId = callId;
        this.host = host;
        this.startedAt = startedAt;
        speech = new OwnerSpeechCapture(this::post, this::echoCancellation,
            event -> this.host.heard(event));
        metrics = new OpenAiMediaStats(startedAt);
        metrics.mark("sdkReady");
    }

    /** Whoever runs the call from now on. The media does not notice. */
    void handTo(Host next) {
        for (PluginCall call : pendingStats) call.reject("OpenAI media has another owner");
        pendingStats.clear();
        host = next;
        applyAudio();
    }

    boolean sessionStarted() { return sessionStarted; }

    void offer(Context context, PluginCall call, boolean sendOnly) {
        pendingOffer = call;
        inputEnabled = call.getBoolean("inputEnabled", true);
        outputEnabled = call.getBoolean("outputEnabled", true);
        Double outputGain = call.getDouble("outputGain");
        if (outputGain != null) setOutputGain(outputGain);
        offer(context, sendOnly, call.getBoolean("videoEnabled", false),
            BuildConfig.DEBUG && call.getBoolean("measurePlayback", false), sdp -> {
                pendingOffer.resolve(new JSObject().put("sdp", sdp));
                pendingOffer = null;
            });
    }

    void offer(Context context, boolean sendOnly, boolean enableVideo, boolean measurePlayback, Consumer<String> offered) {
        videoAllowed = enableVideo;
        JavaAudioDeviceModule.Builder audio = JavaAudioDeviceModule.builder(context);
        audio.setAudioRecordErrorCallback(new JavaAudioDeviceModule.AudioRecordErrorCallback() {
            private void failed() { post(() -> host.recordingFailed()); }
            @Override public void onWebRtcAudioRecordInitError(String message) { failed(); }
            @Override public void onWebRtcAudioRecordStartError(
                JavaAudioDeviceModule.AudioRecordStartErrorCode code, String message) { failed(); }
            @Override public void onWebRtcAudioRecordError(String message) { failed(); }
        });
        audio.setAudioBufferCallback((buffer, format, channels, rate, bytes, timestamp) -> {
            if (!acceptInputFrame()) return timestamp;
            speech.timestamp(timestamp);
            return metrics.measureInput(buffer, format, channels, rate, bytes, timestamp);
        });
        if (measurePlayback) audio.setPlaybackSamplesReadyCallback(metrics::measurePlayout);
        if (!observeCapture(speech)) speech.unavailable();
        boolean focus = !host.interrupted();
        open(audio.createAudioDeviceModule(), sendOnly, focus && inputEnabled, focus && outputEnabled,
            enableVideo, sdp -> {
                metrics.local = new OpenAiMediaStats.Description(sdp);
                offered.accept(sdp);
            });
    }

    void answer(PluginCall call) {
        String sdp = call.getString("sdp");
        if (sdp == null || sdp.isEmpty() || pendingOffer != null || pendingAnswer != null || metrics.remote != null) {
            call.reject("Invalid native OpenAI answer");
            return;
        }
        pendingAnswer = call;
        answer(sdp, () -> {
            pendingAnswer.resolve();
            pendingAnswer = null;
        });
    }

    void answer(String sdp, Runnable applied) {
        acceptAnswer(sdp, remote -> {
            metrics.remote = new OpenAiMediaStats.Description(remote);
            answerApplied = true;
            applyAudio();
            applyVideo(NativeOpenAiMediaPlugin.isCameraAttached());
            applied.run();
        });
    }

    void applyAudio() {
        boolean focus = !host.interrupted();
        speech.enabled(answerApplied && focus && inputEnabled, host.audioDevices());
        setAudio(focus && inputEnabled, focus && outputEnabled);
    }

    void applyVideo(boolean cameraAttached) {
        if (!hasVideoTransceiver()) return;
        setVideoSending(answerApplied && videoAllowed && cameraAttached);
    }

    void send(PluginCall call) {
        String message = call.getString("message");
        if (!sessionStarted || channel.state() != DataChannel.State.OPEN || message == null) {
            call.reject("OpenAI data channel is not ready");
            return;
        }
        if (sendText(message)) call.resolve();
        else call.reject("OpenAI data channel send failed");
    }

    @Override protected void mark(String stage) { metrics.mark(stage); }
    @Override protected void onError(String reason) { host.failed(this, reason); }
    @Override protected void onChannel(String state) {
        host.emit("state", new JSObject().put("id", id).put("state", state));
    }
    @Override protected void onConnection(PeerConnection.PeerConnectionState state, long atMs) {
        host.emit("connection", new JSObject().put("id", id)
            .put("state", OpenAiMediaStats.name(state)).put("elapsedMs", atMs - startedAt));
    }
    @Override protected void onText(String message) {
        if (!sessionStarted) {
            try {
                sessionStarted = "session.started".equals(new JSONObject(message).optString("type"));
                if (sessionStarted) {
                    metrics.mark("sessionStarted");
                    VoiceCallService.connected(callId);
                }
            } catch (JSONException ignored) {}
        }
        host.emit("event", new JSObject().put("id", id).put("message", message));
    }

    void stats(PluginCall call) {
        pendingStats.add(call);
        peer.getStats(report -> post(() -> {
            pendingStats.remove(call);
            JSObject result = metrics.snapshot(report);
            int channelId = channel.id();
            result.put("connectionState", OpenAiMediaStats.name(peer.connectionState()));
            result.put("dataChannel", new JSObject().put("negotiated", negotiated)
                .put("id", channelId < 0 ? JSONObject.NULL : channelId)
                .put("readyState", OpenAiMediaStats.name(channel.state())));
            result.put("track", new JSObject()
                .put("enabled", microphone != null && microphone.enabled())
                .put("muted", source == null || source.state() == MediaSource.State.MUTED)
                .put("readyState", microphone == null ? "ended" : OpenAiMediaStats.name(microphone.state())));
            RtpTransceiver.RtpTransceiverDirection direction = transceiver != null ? transceiver.getCurrentDirection() : null;
            result.put("transceiver", new JSObject()
                .put("direction", transceiver == null ? JSONObject.NULL : OpenAiMediaStats.name(transceiver.getDirection()))
                .put("currentDirection", direction == null ? JSONObject.NULL : OpenAiMediaStats.name(direction)));
            if (!call.getBoolean("includeVideoStats", true)) {
                call.resolve(result);
                return;
            }
            long nowMs = SystemClock.elapsedRealtime();
            VideoStats videoStats = extractVideoStats(report);
            Double fps = computeVideoFps(
                videoStats.fps(),
                videoStats.framesSent(),
                nowMs,
                lastVideoFramesSent,
                lastVideoStatsAtMs
            );
            lastVideoFramesSent = videoStats.framesSent();
            lastVideoStatsAtMs = nowMs;
            String currentVideoDirection = videoTransceiver != null && !videoTransceiver.isStopped()
                ? normalizeTransceiverDirection(videoTransceiver.getCurrentDirection())
                : null;
            JSObject video = new JSObject()
                .put("enabled", hasVideoTransceiver())
                .put("sending", isVideoSending())
                .put("bytesSent", videoStats.bytesSent())
                .put("framesEncoded", videoStats.framesEncoded())
                .put("framesSent", videoStats.framesSent())
                .put("packetsSent", videoStats.packetsSent())
                .put("fps", fps == null ? JSONObject.NULL : fps)
                .put("codec", videoStats.codec() == null ? JSONObject.NULL : videoStats.codec())
                .put("currentDirection", currentVideoDirection == null ? JSONObject.NULL : currentVideoDirection);
            if (videoTransceiver != null) {
                String videoDir = normalizeTransceiverDirection(videoTransceiver.getDirection());
                video.put("direction", videoDir == null ? JSONObject.NULL : videoDir);
            }
            result.put("video", video);
            call.resolve(result);
        }));
    }

    void close(String reason) {
        dispose();
        if (pendingOffer != null) pendingOffer.reject(reason);
        if (pendingAnswer != null) pendingAnswer.reject(reason);
        for (PluginCall call : pendingStats) call.reject(reason);
        pendingStats.clear();
    }
}
