package com.heliasar.overseer;

import android.content.Context;
import android.os.Handler;
import android.os.SystemClock;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import com.heliasar.overseer.media.OpenAiRtcPeer;
import java.util.HashSet;
import java.util.Set;
import livekit.org.webrtc.DataChannel;
import livekit.org.webrtc.MediaSource;
import livekit.org.webrtc.PeerConnection;
import livekit.org.webrtc.RtpTransceiver;
import livekit.org.webrtc.audio.JavaAudioDeviceModule;
import org.json.JSONException;
import org.json.JSONObject;

/** Handset bridge for the native media connection and its diagnostic callbacks. */
final class OpenAiMediaPeer extends OpenAiRtcPeer {
    final String id;
    String callId;
    private final NativeOpenAiMediaPlugin plugin;
    private final OpenAiMediaStats metrics;
    private final long startedAt;
    private final Set<PluginCall> pendingStats = new HashSet<>();
    private boolean sessionStarted;
    private boolean answerApplied;
    boolean prewarmed;
    boolean inputEnabled = true;
    boolean outputEnabled = true;
    boolean videoAllowed;
    private long lastVideoFramesSent = -1L;
    private long lastVideoStatsAtMs = -1L;
    private PluginCall pendingOffer;
    private PluginCall pendingAnswer;

    OpenAiMediaPeer(String id, String callId, NativeOpenAiMediaPlugin plugin, Handler main,
                    boolean negotiated, long startedAt) {
        this(id, callId, plugin, main, negotiated, startedAt, false);
    }

    OpenAiMediaPeer(String id, String callId, NativeOpenAiMediaPlugin plugin, Handler main,
                    boolean negotiated, long startedAt, boolean prewarmed) {
        super(main, negotiated);
        this.id = id;
        this.callId = callId;
        this.plugin = plugin;
        this.startedAt = startedAt;
        this.prewarmed = prewarmed;
        metrics = new OpenAiMediaStats(startedAt);
        metrics.mark("sdkReady");
    }

    void offer(Context context, PluginCall call, boolean sendOnly) {
        pendingOffer = call;
        boolean startMuted = prewarmed || call.getBoolean("startMuted", false);
        inputEnabled = startMuted ? false : call.getBoolean("inputEnabled", true);
        outputEnabled = startMuted ? false : call.getBoolean("outputEnabled", true);
        boolean enableVideo = call.getBoolean("videoEnabled", false);
        videoAllowed = enableVideo;
        Double outputGain = call.getDouble("outputGain");
        if (outputGain != null) setOutputGain(outputGain);
        JavaAudioDeviceModule.Builder audio = JavaAudioDeviceModule.builder(context)
            .setAudioBufferCallback(metrics::measureInput);
        if (BuildConfig.DEBUG && call.getBoolean("measurePlayback", false))
            audio.setPlaybackSamplesReadyCallback(metrics::measurePlayout);
        boolean focus = !prewarmed && callId != null && !CallAudioPlugin.isInterrupted(callId);
        open(audio.createAudioDeviceModule(), sendOnly, focus && inputEnabled, focus && outputEnabled,
            enableVideo, prewarmed, sdp -> {
                metrics.local = new OpenAiMediaStats.Description(sdp);
                pendingOffer.resolve(new JSObject().put("sdp", sdp));
                pendingOffer = null;
            });
    }

    void answer(PluginCall call) {
        String sdp = call.getString("sdp");
        if (sdp == null || sdp.isEmpty() || pendingOffer != null || pendingAnswer != null || metrics.remote != null) {
            call.reject("Invalid native OpenAI answer");
            return;
        }
        pendingAnswer = call;
        acceptAnswer(sdp, remote -> {
            metrics.remote = new OpenAiMediaStats.Description(remote);
            answerApplied = true;
            if (prewarmed) {
                setAudio(false, false);
            } else {
                applyAudio();
                applyVideo(NativeOpenAiMediaPlugin.isCameraAttached());
            }
            pendingAnswer.resolve();
            pendingAnswer = null;
        });
    }

    void activatePrewarmed(String activeCallId, boolean enableInput, boolean enableOutput) {
        callId = activeCallId;
        prewarmed = false;
        inputEnabled = enableInput;
        outputEnabled = enableOutput;
        boolean focus = callId != null && !CallAudioPlugin.isInterrupted(callId);
        ensureAudioTrackAttached(focus && inputEnabled, focus && outputEnabled);
        applyVideo(NativeOpenAiMediaPlugin.isCameraAttached());
    }

    void applyAudio() {
        if (prewarmed) {
            setAudio(false, false);
            return;
        }
        boolean focus = callId != null && !CallAudioPlugin.isInterrupted(callId);
        ensureAudioTrackAttached(focus && inputEnabled, focus && outputEnabled);
    }

    void applyVideo(boolean cameraAttached) {
        if (!hasVideoTransceiver()) return;
        setVideoSending(!prewarmed && answerApplied && videoAllowed && cameraAttached);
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
    @Override protected void onError(String reason) { plugin.end(id, reason); }
    @Override protected void onChannel(String state) {
        plugin.emit("state", new JSObject().put("id", id).put("state", state));
    }
    @Override protected void onConnection(PeerConnection.PeerConnectionState state, long atMs) {
        plugin.emit("connection", new JSObject().put("id", id)
            .put("state", OpenAiMediaStats.name(state)).put("elapsedMs", atMs - startedAt));
    }
    @Override protected void onText(String message) {
        if (!sessionStarted) {
            try {
                sessionStarted = "session.started".equals(new JSONObject(message).optString("type"));
                if (sessionStarted) metrics.mark("sessionStarted");
            } catch (JSONException ignored) {}
        }
        plugin.emit("event", new JSObject().put("id", id).put("message", message));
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
