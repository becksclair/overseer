package com.heliasar.overseer;

import android.content.Context;
import android.os.Handler;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import org.json.JSONException;
import org.json.JSONObject;
import livekit.org.webrtc.AudioSource;
import livekit.org.webrtc.AudioTrack;
import livekit.org.webrtc.DataChannel;
import livekit.org.webrtc.IceCandidate;
import livekit.org.webrtc.MediaConstraints;
import livekit.org.webrtc.MediaSource;
import livekit.org.webrtc.MediaStream;
import livekit.org.webrtc.PeerConnection;
import livekit.org.webrtc.PeerConnectionFactory;
import livekit.org.webrtc.RtpTransceiver;
import livekit.org.webrtc.SdpObserver;
import livekit.org.webrtc.SessionDescription;
import livekit.org.webrtc.audio.JavaAudioDeviceModule;

final class OpenAiMediaPeer implements PeerConnection.Observer, DataChannel.Observer {
    private static final String TRIALS =
        "WebRTC-ForceDtls13/Enabled/WebRTC-IceHandshakeDtls/Enabled/WebRTC-Sctp-Snap/Enabled/";

    final String id;
    final String callId;
    private final NativeOpenAiMediaPlugin plugin;
    private final Handler main;
    private final boolean negotiated;
    private final OpenAiMediaStats metrics;
    private final Set<PluginCall> pendingStats = new HashSet<>();
    private final Runnable offerTimeout;
    private final Runnable disconnectTimeout;
    private boolean terminal;
    private boolean closed;
    private boolean sessionStarted;
    boolean inputEnabled = true;
    boolean outputEnabled = true;
    private PluginCall pendingOffer;
    private PluginCall pendingAnswer;
    private JavaAudioDeviceModule devices;
    private PeerConnectionFactory factory;
    private PeerConnection peer;
    private AudioSource source;
    private AudioTrack microphone;
    private RtpTransceiver transceiver;
    private DataChannel channel;

    OpenAiMediaPeer(String id, String callId, NativeOpenAiMediaPlugin plugin, Handler main,
                    boolean negotiated, long startedAt) {
        this.id = id;
        this.callId = callId;
        this.plugin = plugin;
        this.main = main;
        this.negotiated = negotiated;
        metrics = new OpenAiMediaStats(startedAt);
        metrics.mark("sdkReady");
        offerTimeout = () -> plugin.end(id, "Timed out gathering native OpenAI media candidates");
        disconnectTimeout = () -> {
            if (!closed && peer.connectionState() == PeerConnection.PeerConnectionState.DISCONNECTED)
                emitTerminal("failed");
        };
    }

    void offer(Context context, PluginCall call, boolean sendOnly) {
        pendingOffer = call;
        inputEnabled = call.getBoolean("inputEnabled", true);
        JavaAudioDeviceModule.Builder audio = JavaAudioDeviceModule.builder(context)
            .setAudioBufferCallback(metrics::measureInput);
        if (BuildConfig.DEBUG && call.getBoolean("measurePlayback", false))
            audio.setPlaybackSamplesReadyCallback(metrics::measurePlayout);
        devices = audio.createAudioDeviceModule();
        factory = PeerConnectionFactory.builder().setFieldTrials(TRIALS)
            .setAudioDeviceModule(devices).createPeerConnectionFactory();
        metrics.mark("factoryReady");
        PeerConnection.RTCConfiguration config = new PeerConnection.RTCConfiguration(Collections.emptyList());
        config.bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE;
        config.enableIceGatheringOnAnyAddressPorts = true;
        config.tcpCandidatePolicy = PeerConnection.TcpCandidatePolicy.DISABLED;
        config.enableSctpSnap = true;
        peer = factory.createPeerConnection(config, this);
        if (peer == null) throw new IllegalStateException("Peer creation failed");
        source = factory.createAudioSource(new MediaConstraints());
        microphone = factory.createAudioTrack("microphone", source);
        applyAudio();
        transceiver = peer.addTransceiver(microphone, new RtpTransceiver.RtpTransceiverInit(sendOnly
            ? RtpTransceiver.RtpTransceiverDirection.SEND_ONLY : RtpTransceiver.RtpTransceiverDirection.SEND_RECV));
        DataChannel.Init init = new DataChannel.Init();
        if (negotiated) {
            init.negotiated = true;
            init.id = 4;
        }
        channel = peer.createDataChannel("oai-events", init);
        if (channel == null) throw new IllegalStateException("Data channel creation failed");
        channel.registerObserver(this);
        metrics.mark("peerReady");
        main.postDelayed(offerTimeout, 10000);
        // In stable signaling state libwebrtc creates and sets the local offer in this operation.
        peer.setLocalDescription(new DescriptionObserver(this::finishOffer, "Unable to create native OpenAI offer"));
    }

    private void finishOffer() {
        if (pendingOffer == null || peer.iceGatheringState() != PeerConnection.IceGatheringState.COMPLETE) return;
        SessionDescription local = peer.getLocalDescription();
        if (local == null) return;
        if (!local.description.contains("\na=candidate:")) {
            plugin.end(id, "Native OpenAI media found no network candidates");
            return;
        }
        main.removeCallbacks(offerTimeout);
        metrics.local = new OpenAiMediaStats.Description(local.description);
        metrics.mark("offerReady");
        pendingOffer.resolve(new JSObject().put("sdp", local.description));
        pendingOffer = null;
    }

    void answer(PluginCall call) {
        String sdp = call.getString("sdp");
        if (sdp == null || sdp.isEmpty() || pendingOffer != null || pendingAnswer != null || metrics.remote != null) {
            call.reject("Invalid native OpenAI answer");
            return;
        }
        pendingAnswer = call;
        metrics.mark("answerReceived");
        peer.setRemoteDescription(new DescriptionObserver(() -> {
            metrics.remote = new OpenAiMediaStats.Description(peer.getRemoteDescription().description);
            metrics.mark("answerApplied");
            pendingAnswer.resolve();
            pendingAnswer = null;
        }, "Unable to apply native OpenAI answer"), new SessionDescription(SessionDescription.Type.ANSWER, sdp));
    }

    private final class DescriptionObserver implements SdpObserver {
        private final Runnable success;
        private final String failure;

        DescriptionObserver(Runnable success, String failure) { this.success = success; this.failure = failure; }
        @Override public void onSetSuccess() { post(success); }
        @Override public void onSetFailure(String detail) { post(() -> plugin.end(id, failure)); }
        @Override public void onCreateSuccess(SessionDescription description) {}
        @Override public void onCreateFailure(String detail) { onSetFailure(detail); }
    }

    void applyAudio() {
        boolean focus = !CallAudioPlugin.isInterrupted(callId);
        devices.setMicrophoneMute(!(focus && inputEnabled));
        devices.setSpeakerMute(!(focus && outputEnabled));
        microphone.setEnabled(focus && inputEnabled);
        // Release the capture/playout devices during a focus interruption. Android can then grant
        // the other caller the microphone; regain reopens it even while the renderer is frozen.
        peer.setAudioRecording(focus && inputEnabled);
        peer.setAudioPlayout(focus && outputEnabled);
    }

    void send(PluginCall call) {
        String message = call.getString("message");
        // The renderer queues early sends until session.started. Enforce that boundary here as well.
        if (!sessionStarted || channel.state() != DataChannel.State.OPEN || message == null) {
            call.reject("OpenAI data channel is not ready");
            return;
        }
        if (channel.send(new DataChannel.Buffer(ByteBuffer.wrap(message.getBytes(StandardCharsets.UTF_8)), false)))
            call.resolve();
        else call.reject("OpenAI data channel send failed");
    }

    @Override public void onStateChange() {
        DataChannel.State state = channel.state();
        if (state == DataChannel.State.OPEN) {
            metrics.mark("channelOpen");
            post(() -> emitState("open"));
        } else if (state == DataChannel.State.CLOSED) post(() -> emitTerminal("closed"));
    }

    @Override public void onMessage(DataChannel.Buffer buffer) {
        if (buffer.binary) return;
        // libwebrtc owns the buffer only for the duration of this callback.
        String message = StandardCharsets.UTF_8.decode(buffer.data).toString();
        post(() -> {
            if (!sessionStarted) {
                try {
                    sessionStarted = "session.started".equals(new JSONObject(message).optString("type"));
                    if (sessionStarted) metrics.mark("sessionStarted");
                } catch (JSONException ignored) {}
            }
            plugin.emit("event", new JSObject().put("id", id).put("message", message));
        });
    }

    @Override public void onConnectionChange(PeerConnection.PeerConnectionState state) {
        long elapsed = metrics.elapsedMs();
        post(() -> {
            main.removeCallbacks(disconnectTimeout);
            plugin.emit("connection", new JSObject().put("id", id)
                .put("state", OpenAiMediaStats.name(state)).put("elapsedMs", elapsed));
            if (state == PeerConnection.PeerConnectionState.DISCONNECTED)
                main.postDelayed(disconnectTimeout, 12000);
            else if (state == PeerConnection.PeerConnectionState.FAILED) emitTerminal("failed");
        });
    }
    @Override public void onIceGatheringChange(PeerConnection.IceGatheringState state) {
        if (state == PeerConnection.IceGatheringState.COMPLETE) post(this::finishOffer);
    }

    private void emitState(String state) { plugin.emit("state", new JSObject().put("id", id).put("state", state)); }

    private void emitTerminal(String state) {
        if (terminal) return;
        terminal = true;
        emitState(state);
    }

    // Never dispose libwebrtc from its own callback thread, or act on a callback queued before close().
    private void post(Runnable callback) { main.post(() -> { if (!closed) callback.run(); }); }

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
            result.put("track", new JSObject().put("enabled", microphone.enabled())
                .put("muted", source.state() == MediaSource.State.MUTED)
                .put("readyState", OpenAiMediaStats.name(microphone.state())));
            RtpTransceiver.RtpTransceiverDirection direction = transceiver.getCurrentDirection();
            result.put("transceiver", new JSObject().put("direction", OpenAiMediaStats.name(transceiver.getDirection()))
                .put("currentDirection", direction == null ? JSONObject.NULL : OpenAiMediaStats.name(direction)));
            call.resolve(result);
        }));
    }

    void close(String reason) {
        closed = true;
        main.removeCallbacks(offerTimeout);
        main.removeCallbacks(disconnectTimeout);
        if (channel != null) {
            channel.unregisterObserver();
            channel.close();
            channel.dispose();
        }
        if (peer != null) peer.dispose(); // also disposes the transceiver
        if (microphone != null) microphone.dispose();
        if (source != null) source.dispose();
        if (factory != null) factory.dispose();
        if (devices != null) devices.release();
        if (pendingOffer != null) pendingOffer.reject(reason);
        if (pendingAnswer != null) pendingAnswer.reject(reason);
        for (PluginCall call : pendingStats) call.reject(reason);
        pendingStats.clear();
    }

    @Override public void onBufferedAmountChange(long amount) {}
    @Override public void onSignalingChange(PeerConnection.SignalingState state) {}
    @Override public void onIceConnectionChange(PeerConnection.IceConnectionState state) {}
    @Override public void onIceConnectionReceivingChange(boolean receiving) {}
    @Override public void onIceCandidate(IceCandidate candidate) { metrics.mark("firstCandidate"); }
    @Override public void onIceCandidatesRemoved(IceCandidate[] candidates) {}
    @Override public void onAddStream(MediaStream stream) {}
    @Override public void onRemoveStream(MediaStream stream) {}
    @Override public void onDataChannel(DataChannel incoming) {}
    @Override public void onRenegotiationNeeded() {}
}
