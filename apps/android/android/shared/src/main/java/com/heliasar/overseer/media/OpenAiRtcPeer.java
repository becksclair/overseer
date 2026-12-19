package com.heliasar.overseer.media;

import android.content.Context;
import android.os.Handler;
import android.os.SystemClock;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.function.Consumer;
import livekit.org.webrtc.AudioSource;
import livekit.org.webrtc.AudioTrack;
import livekit.org.webrtc.DataChannel;
import livekit.org.webrtc.IceCandidate;
import livekit.org.webrtc.MediaConstraints;
import livekit.org.webrtc.MediaStream;
import livekit.org.webrtc.MediaStreamTrack;
import livekit.org.webrtc.PeerConnection;
import livekit.org.webrtc.PeerConnectionFactory;
import livekit.org.webrtc.RtpReceiver;
import livekit.org.webrtc.RtpTransceiver;
import livekit.org.webrtc.SdpObserver;
import livekit.org.webrtc.SessionDescription;
import livekit.org.webrtc.audio.JavaAudioDeviceModule;

/** One native OpenAI media connection. Its owner drives it, and receives events, on the main looper. */
public abstract class OpenAiRtcPeer implements PeerConnection.Observer, DataChannel.Observer {
    private static final String TRIALS =
        "WebRTC-ForceDtls13/Enabled/WebRTC-IceHandshakeDtls/Enabled/WebRTC-Sctp-Snap/Enabled/";
    private static boolean initialized;
    private final Handler main;
    private JavaAudioDeviceModule devices;
    private PeerConnectionFactory factory;
    protected PeerConnection peer;
    protected AudioSource source;
    protected AudioTrack microphone;
    protected RtpTransceiver transceiver;
    protected DataChannel channel;
    protected final boolean negotiated;
    private boolean terminal;
    private boolean closed;
    private double outputGain = 1.0;
    private Consumer<String> pendingOffer;

    protected OpenAiRtcPeer(Handler main, boolean negotiated) {
        this.main = main;
        this.negotiated = negotiated;
    }

    public static synchronized void initialize(Context context) {
        if (initialized) return;
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context)
            .createInitializationOptions());
        initialized = true;
    }

    /** Takes ownership of the supplied ADM, including on partial setup failure. */
    protected final void open(JavaAudioDeviceModule audio, boolean sendOnly, boolean input, boolean output,
                              Consumer<String> offered) {
        devices = audio;
        pendingOffer = offered;
        factory = PeerConnectionFactory.builder().setFieldTrials(TRIALS)
            .setAudioDeviceModule(devices).createPeerConnectionFactory();
        mark("factoryReady");
        PeerConnection.RTCConfiguration config = new PeerConnection.RTCConfiguration(Collections.emptyList());
        config.bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE;
        config.enableIceGatheringOnAnyAddressPorts = true;
        config.tcpCandidatePolicy = PeerConnection.TcpCandidatePolicy.DISABLED;
        config.enableSctpSnap = true;
        peer = factory.createPeerConnection(config, this);
        if (peer == null) throw new IllegalStateException("Peer creation failed");
        source = factory.createAudioSource(new MediaConstraints());
        microphone = factory.createAudioTrack("microphone", source);
        setAudio(input, output);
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
        mark("peerReady");
        main.postDelayed(offerTimeout, 10000);
        // libwebrtc creates and sets the offer in one operation while signaling is stable.
        peer.setLocalDescription(new DescriptionObserver(this::finishOffer, "Unable to create native OpenAI offer"));
    }

    public final void setOutputGain(double gain) {
        if (!Double.isFinite(gain)) return;
        outputGain = Math.max(0.25, Math.min(4.0, gain));
        applyRemoteOutputGain();
    }

    /**
     * Subclasses that tap decoded remote PCM via {@code AudioTrack.addSink} and apply gain in Java
     * must return {@code false} so {@link #applyRemoteOutputGain()} never calls
     * {@code peer.getReceivers()} (which disposes previously returned Java {@code AudioTrack}
     * wrappers and removes registered {@code AudioTrackSink}s in libwebrtc 150.x).
     */
    protected boolean useNativeRemoteTrackVolume() {
        return true;
    }

    private void applyRemoteOutputGain() {
        if (closed || peer == null || !useNativeRemoteTrackVolume()) return;
        for (RtpReceiver receiver : peer.getReceivers()) {
            MediaStreamTrack track = receiver.track();
            if (track instanceof AudioTrack) ((AudioTrack) track).setVolume(outputGain);
        }
    }

    public final void setAudio(boolean input, boolean output) {
        if (closed || microphone == null) return;
        devices.setMicrophoneMute(!input);
        devices.setSpeakerMute(!output);
        microphone.setEnabled(input);
        peer.setAudioRecording(input);
        peer.setAudioPlayout(output);
    }

    protected final boolean sendText(String message) {
        return channel.state() == DataChannel.State.OPEN &&
            channel.send(new DataChannel.Buffer(ByteBuffer.wrap(message.getBytes(StandardCharsets.UTF_8)), false));
    }

    private final Runnable offerTimeout = () -> onError("Timed out gathering native OpenAI media candidates");
    private final Runnable disconnectTimeout = () -> {
        if (!closed && peer.connectionState() == PeerConnection.PeerConnectionState.DISCONNECTED)
            emitTerminal("failed");
    };

    private void finishOffer() {
        if (pendingOffer == null || peer.iceGatheringState() != PeerConnection.IceGatheringState.COMPLETE) return;
        SessionDescription local = peer.getLocalDescription();
        if (local == null) return;
        if (!local.description.contains("\na=candidate:")) {
            onError("Native OpenAI media found no network candidates");
            return;
        }
        main.removeCallbacks(offerTimeout);
        mark("offerReady");
        Consumer<String> callback = pendingOffer;
        pendingOffer = null;
        callback.accept(local.description);
    }

    protected final void acceptAnswer(String sdp, Consumer<String> applied) {
        if (closed || peer == null) return;
        mark("answerReceived");
        peer.setRemoteDescription(new DescriptionObserver(() -> {
            if (closed || peer == null) return;
            mark("answerApplied");
            applyRemoteOutputGain();
            SessionDescription remote = peer.getRemoteDescription();
            applied.accept(remote != null ? remote.description : sdp);
        }, "Unable to apply native OpenAI answer"), new SessionDescription(SessionDescription.Type.ANSWER, sdp));
    }

    private final class DescriptionObserver implements SdpObserver {
        private final Runnable success;
        private final String failure;
        DescriptionObserver(Runnable success, String failure) { this.success = success; this.failure = failure; }
        @Override public void onSetSuccess() { post(success); }
        @Override public void onSetFailure(String detail) { post(() -> onError(failure)); }
        @Override public void onCreateSuccess(SessionDescription description) {}
        @Override public void onCreateFailure(String detail) { onSetFailure(detail); }
    }

    protected void mark(String stage) {}
    protected void onConnection(PeerConnection.PeerConnectionState state, long atMs) {}
    protected abstract void onError(String reason);
    protected abstract void onChannel(String state);
    protected abstract void onText(String message);

    @Override public final void onStateChange() {
        DataChannel.State state = channel.state();
        if (state == DataChannel.State.OPEN) {
            mark("channelOpen");
            post(() -> onChannel("open"));
        } else if (state == DataChannel.State.CLOSED) post(() -> emitTerminal("closed"));
    }

    @Override public final void onMessage(DataChannel.Buffer buffer) {
        if (buffer.binary) return;
        // libwebrtc owns the buffer for the duration of this callback.
        String message = StandardCharsets.UTF_8.decode(buffer.data).toString();
        post(() -> onText(message));
    }

    @Override public final void onConnectionChange(PeerConnection.PeerConnectionState state) {
        long timestamp = SystemClock.elapsedRealtime();
        post(() -> {
            main.removeCallbacks(disconnectTimeout);
            onConnection(state, timestamp);
            if (state == PeerConnection.PeerConnectionState.DISCONNECTED)
                main.postDelayed(disconnectTimeout, 12000);
            else if (state == PeerConnection.PeerConnectionState.FAILED) emitTerminal("failed");
        });
    }

    private void emitTerminal(String state) {
        if (terminal) return;
        terminal = true;
        onChannel(state);
    }

    // Never dispose libwebrtc from its own callback thread, or act on a callback queued before close.
    protected final void post(Runnable callback) { main.post(() -> { if (!closed) callback.run(); }); }

    public final void dispose() {
        if (closed) return;
        closed = true;
        main.removeCallbacks(offerTimeout);
        main.removeCallbacks(disconnectTimeout);
        pendingOffer = null;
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
    }

    @Override public final void onIceGatheringChange(PeerConnection.IceGatheringState state) {
        if (state == PeerConnection.IceGatheringState.COMPLETE) post(this::finishOffer);
    }
    @Override public void onBufferedAmountChange(long amount) {}
    @Override public void onSignalingChange(PeerConnection.SignalingState state) {}
    @Override public void onIceConnectionChange(PeerConnection.IceConnectionState state) {}
    @Override public void onIceConnectionReceivingChange(boolean receiving) {}
    @Override public void onIceCandidate(IceCandidate candidate) { mark("firstCandidate"); }
    @Override public void onIceCandidatesRemoved(IceCandidate[] candidates) {}
    @Override public void onAddStream(MediaStream stream) {
        if (stream != null && stream.audioTracks != null) {
            post(this::applyRemoteOutputGain);
        }
    }
    @Override public void onTrack(RtpTransceiver incoming) {
        if (incoming != null) post(this::applyRemoteOutputGain);
    }
    @Override public void onRemoveStream(MediaStream stream) {}
    @Override public void onDataChannel(DataChannel incoming) {}
    @Override public void onRenegotiationNeeded() {}
}
