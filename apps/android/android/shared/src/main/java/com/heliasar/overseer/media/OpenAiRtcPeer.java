package com.heliasar.overseer.media;

import android.content.Context;
import android.os.Handler;
import android.os.SystemClock;
import android.util.Log;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;
import java.util.regex.Pattern;
import livekit.org.webrtc.AudioSource;
import livekit.org.webrtc.AudioTrack;
import livekit.org.webrtc.DataChannel;
import livekit.org.webrtc.DefaultVideoDecoderFactory;
import livekit.org.webrtc.DefaultVideoEncoderFactory;
import livekit.org.webrtc.EglBase;
import livekit.org.webrtc.ExternalAudioProcessingFactory;
import livekit.org.webrtc.IceCandidate;
import livekit.org.webrtc.MediaConstraints;
import livekit.org.webrtc.MediaStream;
import livekit.org.webrtc.MediaStreamTrack;
import livekit.org.webrtc.PeerConnection;
import livekit.org.webrtc.PeerConnectionFactory;
import livekit.org.webrtc.RTCStats;
import livekit.org.webrtc.RTCStatsReport;
import livekit.org.webrtc.RtpCapabilities;
import livekit.org.webrtc.RtpReceiver;
import livekit.org.webrtc.RtpSender;
import livekit.org.webrtc.RtpTransceiver;
import livekit.org.webrtc.SdpObserver;
import livekit.org.webrtc.SessionDescription;
import livekit.org.webrtc.VideoFrame;
import livekit.org.webrtc.VideoSource;
import livekit.org.webrtc.VideoTrack;
import livekit.org.webrtc.audio.AudioProcessingOptions;
import livekit.org.webrtc.audio.JavaAudioDeviceModule;

/** One native OpenAI media connection. Its owner drives it, and receives events, on the main looper. */
public abstract class OpenAiRtcPeer implements PeerConnection.Observer, DataChannel.Observer {
    public record VideoStats(
        long bytesSent,
        long framesEncoded,
        long framesSent,
        long packetsSent,
        Double fps,
        String codec
    ) {}

    private static final Pattern VIDEO_MIME_PATTERN = Pattern.compile(
        "^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,20}/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,40}$"
    );

    private static final String TRIALS =
        "WebRTC-ForceDtls13/Enabled/WebRTC-IceHandshakeDtls/Enabled/WebRTC-Sctp-Snap/Enabled/";
    private static boolean initialized;
    private final Handler main;
    private final Object videoLock = new Object();
    private JavaAudioDeviceModule devices;
    private EglBase eglBase;
    private PeerConnectionFactory factory;
    private ExternalAudioProcessingFactory processing;
    protected PeerConnection peer;
    protected AudioSource source;
    protected AudioTrack microphone;
    protected RtpTransceiver transceiver;
    protected VideoSource videoSource;
    protected VideoTrack videoTrack;
    protected RtpTransceiver videoTransceiver;
    private RtpSender videoSender;
    protected DataChannel channel;
    protected final boolean negotiated;
    private boolean videoEnabled;
    private volatile boolean videoSending;
    private boolean terminal;
    private volatile boolean closed;
    private volatile boolean receivedInput;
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

    // WebRTC 150 exposes one process-wide APM. Its destroy() clears an initialized callback
    // through a null pointer. Keep one factory for the process and unlink the peer after disposal.
    private static ExternalAudioProcessingFactory sharedProcessing;
    private static boolean processingAvailable = true;
    private static final ExternalAudioProcessingFactory.AudioProcessing IDLE =
        new ExternalAudioProcessingFactory.AudioProcessing() {
            @Override public void initialize(int rate, int channels) {}
            @Override public void reset(int rate) {}
            @Override public void process(int bands, int frames, ByteBuffer buffer) {}
        };

    protected final boolean observeCapture(ExternalAudioProcessingFactory.AudioProcessing observer) {
        synchronized (OpenAiRtcPeer.class) {
            if (!processingAvailable) return false;
            try {
                if (sharedProcessing == null) sharedProcessing = new ExternalAudioProcessingFactory();
                sharedProcessing.setCapturePostProcessing(observer);
                processing = sharedProcessing;
                processingAvailable = false;
                return true;
            } catch (RuntimeException | LinkageError unavailable) {
                return false;
            }
        }
    }

    /** Called from the input thread before passing a frame to the app. */
    protected final boolean acceptInputFrame() {
        if (!receivedInput) receivedInput = true;
        if (!closed) return true;
        // The silent input loop restarted by reset has no AudioRecord read to pace it.
        SystemClock.sleep(10);
        return false;
    }

    private enum Reset { UNUSED, CLEARED, STILL_ACTIVE, UNAVAILABLE }

    private boolean resetProcessing() {
        if (processing == null) return false;
        long started = SystemClock.elapsedRealtime();
        long applying = -1;
        Reset result = Reset.UNUSED;
        try {
            if (peer != null && microphone != null) {
                // A track change can restart the input loop. Stop recording and prevent the
                // loop from opening AudioRecord before applying any processing options.
                devices.setMicrophoneMute(true);
                peer.setAudioRecording(false);
                devices.setAudioRecordEnabled(false);

                // Without input frames or a remote answer there is no audio history to clear.
                if (receivedInput || peer.getRemoteDescription() != null) {
                    applying = SystemClock.elapsedRealtime();
                    result = clearFilters();
                }
            }
        } catch (RuntimeException | LinkageError unavailable) {
            result = Reset.UNAVAILABLE;
        }
        long finished = SystemClock.elapsedRealtime();
        Log.i("OverseerSpeech", "processingReset=" + result + " durationMs=" + (finished - started) +
            (applying < 0 ? "" : " applyMs=" + (finished - applying)));
        return result == Reset.UNUSED || result == Reset.CLEARED;
    }

    private Reset clearFilters() {
        // Only enabled senders apply stored options. Verify that WebRTC actually switched off
        // all software components before letting the next call reuse the processor.
        microphone.setAudioProcessingOptions(AudioProcessingOptions.raw());
        if (!microphone.enabled()) microphone.setEnabled(true);
        var state = factory.getAudioProcessingState();
        if (!state.hasAudioProcessingModule) return Reset.UNAVAILABLE;
        if (state.echoCancellation.isSoftwareActive || state.noiseSuppression.isSoftwareActive ||
            state.autoGainControl.isSoftwareActive || state.highPassFilter.isSoftwareActive)
            return Reset.STILL_ACTIVE;
        return Reset.CLEARED;
    }

    private void releaseProcessing(boolean reusable) {
        synchronized (OpenAiRtcPeer.class) {
            if (processing == null) return;
            processing.setCapturePostProcessing(IDLE);
            // A failed reset leaves subsequent calls on their usual per-call processor.
            processingAvailable = reusable;
            processing = null;
        }
    }

    protected final String echoCancellation() {
        if (factory == null || processing == null) return "unknown";
        try {
            return factory.getAudioProcessingState().echoCancellation.effective.name().toLowerCase(java.util.Locale.ROOT);
        } catch (RuntimeException | LinkageError unavailable) {
            return "unknown";
        }
    }

    /** Takes ownership of the supplied ADM, including on partial setup failure. Strictly audio-only. */
    protected final void open(JavaAudioDeviceModule audio, boolean sendOnly, boolean input, boolean output,
                              Consumer<String> offered) {
        open(audio, sendOnly, input, output, false, offered);
    }

    /**
     * Takes ownership of the supplied ADM, including on partial setup failure.
     *
     * <p>When {@code enableVideo} is {@code true}, configures hardware/default H.264 video
     * factories and pre-negotiates a {@code sendonly} video transceiver with no attached track so
     * zero video packets flow until {@link #setVideoSending(boolean)} attaches the camera track.
     */
    protected final void open(JavaAudioDeviceModule audio, boolean sendOnly, boolean input, boolean output,
                              boolean enableVideo, Consumer<String> offered) {
        devices = audio;
        pendingOffer = offered;
        videoEnabled = enableVideo;
        PeerConnectionFactory.Builder builder = PeerConnectionFactory.builder()
            .setFieldTrials(TRIALS)
            .setAudioDeviceModule(devices);
        if (processing != null) builder.setAudioProcessingFactory(processing);
        if (enableVideo) {
            eglBase = EglBase.create();
            builder
                .setVideoEncoderFactory(new DefaultVideoEncoderFactory(eglBase.getEglBaseContext(), true, true))
                .setVideoDecoderFactory(new DefaultVideoDecoderFactory(eglBase.getEglBaseContext()));
        }
        factory = builder.createPeerConnectionFactory();
        mark("factoryReady");
        PeerConnection.RTCConfiguration config = new PeerConnection.RTCConfiguration(Collections.emptyList());
        config.bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE;
        config.enableIceGatheringOnAnyAddressPorts = true;
        config.tcpCandidatePolicy = PeerConnection.TcpCandidatePolicy.DISABLED;
        config.enableSctpSnap = true;
        peer = factory.createPeerConnection(config, this);
        if (peer == null) throw new IllegalStateException("Peer creation failed");
        RtpTransceiver.RtpTransceiverInit audioInit = new RtpTransceiver.RtpTransceiverInit(sendOnly
            ? RtpTransceiver.RtpTransceiverDirection.SEND_ONLY : RtpTransceiver.RtpTransceiverDirection.SEND_RECV);
        source = factory.createAudioSource(new MediaConstraints());
        microphone = factory.createAudioTrack("microphone", source);
        setAudio(input, output);
        transceiver = peer.addTransceiver(microphone, audioInit);
        if (enableVideo) {
            videoSource = factory.createVideoSource(false);
            videoTrack = factory.createVideoTrack("camera", videoSource);
            videoTrack.setEnabled(false);
            videoTransceiver = peer.addTransceiver(
                MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO,
                new RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY));
            if (videoTransceiver != null) {
                videoSender = videoTransceiver.getSender();
                preferH264Codec(videoTransceiver);
            }
        }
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

    private void preferH264Codec(RtpTransceiver target) {
        if (factory == null || target == null) return;
        RtpCapabilities capabilities = factory.getRtpSenderCapabilities(MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO);
        if (capabilities == null || capabilities.codecs == null || capabilities.codecs.isEmpty()) return;
        List<RtpCapabilities.CodecCapability> ordered = orderH264First(capabilities.codecs);
        if (ordered != null) {
            target.setCodecPreferences(ordered);
        }
    }

    /** Reorders sender video codecs so H.264 comes first; returns null when no H.264 codec exists. */
    public static List<RtpCapabilities.CodecCapability> orderH264First(
            List<RtpCapabilities.CodecCapability> codecs) {
        if (codecs == null || codecs.isEmpty()) return null;
        List<RtpCapabilities.CodecCapability> h264 = new ArrayList<>();
        List<RtpCapabilities.CodecCapability> others = new ArrayList<>();
        for (RtpCapabilities.CodecCapability codec : codecs) {
            if (codec == null) continue;
            if ("H264".equalsIgnoreCase(codec.name) || "video/h264".equalsIgnoreCase(codec.mimeType)) {
                h264.add(codec);
            } else {
                others.add(codec);
            }
        }
        if (h264.isEmpty()) return null;
        List<RtpCapabilities.CodecCapability> ordered = new ArrayList<>(h264.size() + others.size());
        ordered.addAll(h264);
        ordered.addAll(others);
        return ordered;
    }

    public static String normalizeVideoCodec(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.length() < 3 || trimmed.length() > 64) return null;
        return VIDEO_MIME_PATTERN.matcher(trimmed).matches() ? trimmed : null;
    }

    public static String normalizeTransceiverDirection(RtpTransceiver.RtpTransceiverDirection direction) {
        if (direction == null) return null;
        return switch (direction) {
            case SEND_ONLY -> "sendonly";
            case SEND_RECV -> "sendrecv";
            case RECV_ONLY -> "recvonly";
            case INACTIVE -> "inactive";
            case STOPPED -> "stopped";
        };
    }

    public static Double computeVideoFps(
        Double reportedFps,
        long framesSent,
        long nowMs,
        long previousFramesSent,
        long previousAtMs
    ) {
        if (reportedFps != null && Double.isFinite(reportedFps) && reportedFps >= 0.0) {
            return Math.round(reportedFps * 10.0) / 10.0;
        }
        if (previousAtMs >= 0L && nowMs > previousAtMs && framesSent >= previousFramesSent) {
            double computed = ((double) (framesSent - previousFramesSent) * 1000.0) / (double) (nowMs - previousAtMs);
            if (Double.isFinite(computed) && computed >= 0.0) {
                return Math.round(computed * 10.0) / 10.0;
            }
        }
        return null;
    }

    public static VideoStats extractVideoStats(RTCStatsReport report) {
        long bytesSent = 0L;
        long framesEncoded = 0L;
        long framesSent = 0L;
        long packetsSent = 0L;
        double fpsSum = 0.0;
        boolean hasFps = false;
        String activeCodec = null;
        String fallbackCodec = null;
        if (report != null && report.getStatsMap() != null) {
            Map<String, RTCStats> statsMap = report.getStatsMap();
            for (RTCStats stat : statsMap.values()) {
                if (stat == null || !"outbound-rtp".equals(stat.getType())) continue;
                Map<String, Object> fields = stat.getMembers();
                if (fields == null) continue;
                if (!"video".equals(fields.get("kind")) && !"video".equals(fields.get("mediaType"))) {
                    continue;
                }
                long streamBytes = Math.max(0L, longMember(fields, "bytesSent"));
                long streamEncoded = Math.max(0L, longMember(fields, "framesEncoded"));
                long streamSent = Math.max(0L, longMember(fields, "framesSent"));
                long streamPackets = Math.max(0L, longMember(fields, "packetsSent"));
                bytesSent += streamBytes;
                framesEncoded += streamEncoded;
                framesSent += streamSent;
                packetsSent += streamPackets;
                Double streamFps = finiteNonNegativeDouble(fields, "framesPerSecond");
                if (streamFps != null) {
                    fpsSum += streamFps;
                    hasFps = true;
                }
                if (fields.get("codecId") instanceof String codecId) {
                    RTCStats codecStat = statsMap.get(codecId);
                    if (codecStat != null && codecStat.getMembers() != null
                            && codecStat.getMembers().get("mimeType") instanceof String mime) {
                        String normalized = normalizeVideoCodec(mime);
                        if (normalized != null) {
                            if (fallbackCodec == null) fallbackCodec = normalized;
                            if (activeCodec == null && (streamBytes > 0L || streamSent > 0L)) {
                                activeCodec = normalized;
                            }
                        }
                    }
                }
            }
        }
        Double fps = hasFps && Double.isFinite(fpsSum) && fpsSum >= 0.0
            ? Math.round(fpsSum * 10.0) / 10.0
            : null;
        return new VideoStats(
            bytesSent,
            framesEncoded,
            framesSent,
            packetsSent,
            fps,
            activeCodec != null ? activeCodec : fallbackCodec
        );
    }

    private static long longMember(Map<String, Object> fields, String key) {
        return fields.get(key) instanceof Number value ? value.longValue() : 0L;
    }

    private static Double finiteNonNegativeDouble(Map<String, Object> fields, String key) {
        if (!(fields.get(key) instanceof Number value)) return null;
        double d = value.doubleValue();
        return Double.isFinite(d) && d >= 0.0 ? d : null;
    }

    public final boolean hasVideoTransceiver() {
        return !closed && videoEnabled && videoTransceiver != null && videoSender != null
            && videoTrack != null && videoSource != null;
    }

    public final boolean isVideoSending() {
        return !closed && videoSending;
    }

    /** Returns true only when the negotiated video transceiver is active and able to send. */
    public static boolean isVideoDirectionAccepted(
            RtpTransceiver.RtpTransceiverDirection currentDirection, boolean stopped) {
        return !stopped
            && (currentDirection == RtpTransceiver.RtpTransceiverDirection.SEND_ONLY
                || currentDirection == RtpTransceiver.RtpTransceiverDirection.SEND_RECV);
    }

    /**
     * Attaches or detaches the local video track on the pre-negotiated {@code sendonly} sender
     * without SDP renegotiation. Must be called on the main looper.
     */
    public final boolean setVideoSending(boolean enabled) {
        if (closed || !videoEnabled || videoTransceiver == null || videoSender == null
                || videoTrack == null || videoSource == null) {
            return false;
        }
        if (enabled == videoSending) {
            return videoSending;
        }
        if (enabled) {
            if (!isVideoDirectionAccepted(videoTransceiver.getCurrentDirection(), videoTransceiver.isStopped())) {
                return false;
            }
            videoTrack.setEnabled(true);
            if (!videoSender.setTrack(videoTrack, false)) {
                videoTrack.setEnabled(false);
                return false;
            }
            synchronized (videoLock) {
                if (closed || videoSource == null) {
                    return false;
                }
                videoSource.getCapturerObserver().onCapturerStarted(true);
                videoSending = true;
            }
            return true;
        }
        synchronized (videoLock) {
            videoSending = false;
            if (!closed && videoSource != null) {
                videoSource.getCapturerObserver().onCapturerStopped();
            }
        }
        if (!closed) {
            videoSender.setTrack(null, false);
            videoTrack.setEnabled(false);
        }
        return false;
    }

    /**
     * Thread-safe frame push from a camera analysis thread into the WebRTC {@link VideoSource}.
     * Caller retains ownership of {@code frame} and must still call {@link VideoFrame#release()}.
     */
    public final boolean pushVideoFrame(VideoFrame frame) {
        if (frame == null) return false;
        synchronized (videoLock) {
            if (closed || !videoSending || videoSource == null) return false;
            videoSource.getCapturerObserver().onFrameCaptured(frame);
            return true;
        }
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
        if (closed || peer == null || devices == null) return;
        devices.setMicrophoneMute(!input);
        devices.setSpeakerMute(!output);
        if (microphone != null) microphone.setEnabled(input);
        peer.setAudioRecording(input && microphone != null);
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
        synchronized (videoLock) {
            closed = true;
            videoSending = false;
            if (videoSource != null) {
                try {
                    videoSource.getCapturerObserver().onCapturerStopped();
                } catch (RuntimeException ignored) {}
            }
        }
        main.removeCallbacks(offerTimeout);
        main.removeCallbacks(disconnectTimeout);
        pendingOffer = null;
        if (videoSender != null) {
            try {
                videoSender.setTrack(null, false);
            } catch (RuntimeException ignored) {}
            videoSender = null;
        }
        videoTransceiver = null;
        if (channel != null) {
            channel.unregisterObserver();
            channel.close();
            channel.dispose();
        }
        boolean reusable = resetProcessing();
        if (peer != null) peer.dispose(); // also disposes the transceivers
        if (microphone != null) microphone.dispose();
        if (source != null) source.dispose();
        if (videoTrack != null) {
            videoTrack.dispose();
            videoTrack = null;
        }
        if (videoSource != null) {
            videoSource.dispose();
            videoSource = null;
        }
        if (factory != null) factory.dispose();
        releaseProcessing(reusable);
        if (devices != null) devices.release();
        if (eglBase != null) {
            eglBase.release();
            eglBase = null;
        }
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
