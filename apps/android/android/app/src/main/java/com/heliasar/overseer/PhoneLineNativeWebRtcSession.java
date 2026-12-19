package com.heliasar.overseer;

import android.content.ComponentName;
import android.content.Context;
import android.content.ServiceConnection;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.util.Log;
import androidx.annotation.NonNull;
import com.heliasar.overseer.media.OpenAiRtcPeer;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import livekit.org.webrtc.AudioTrack;
import livekit.org.webrtc.AudioTrackSink;
import livekit.org.webrtc.MediaStream;
import livekit.org.webrtc.MediaStreamTrack;
import livekit.org.webrtc.PeerConnection;
import livekit.org.webrtc.RtpReceiver;
import livekit.org.webrtc.RtpTransceiver;
import livekit.org.webrtc.audio.JavaAudioDeviceModule;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONException;
import org.json.JSONObject;
import rikka.shizuku.Shizuku;

/**
 * End-to-end native on-device cellular duplex WebRTC session for an active cellular call.
 *
 * Bridges Android cellular audio ({@code VOICE_DOWNLINK} RX + {@code incall_music_uplink} /
 * {@code USAGE_CALL_ASSISTANT} TX via either direct {@code priv-app} or Shizuku {@code UserService})
 * directly into {@link OpenAiRtcPeer} without opening a physical WebRTC {@code AudioRecord}
 * ({@code setAudioRecordEnabled(false)}) and with the handset speaker muted
 * ({@code setSpeakerMute(true)}), using {@code AudioTrack.addSink} + soft-limited
 * {@code outputGainDb}.
 *
 * Enforces strict {@code sessionChannel: "phone_call"} and {@code recordCalls: false} on every
 * signaling request.
 */
final class PhoneLineNativeWebRtcSession {
    private static final String TAG = "PhoneLineNativeWebRtc";
    private static final int SAMPLE_RATE = PhoneLineNativeAudioEngine.DEFAULT_SAMPLE_RATE;
    private static final int OPENAI_DATA_CHANNEL_ID = 4;
    private static final int MAX_SIGNALLING_RESPONSE_BYTES = 256 * 1024;
    private static final int TX_QUEUE_CAPACITY = 24;
    private static final long CONTROL_ACK_TIMEOUT_MS = 10_000L;
    private static final long SHIZUKU_BIND_TIMEOUT_MS = 5_000L;

    interface Listener {
        void onDuplexActive(String callId, String mode, String txStrategy);
        void onSessionEnded(String callId, String reason);
    }

    private static final class Clients {
        static final OkHttpClient HTTP = new OkHttpClient.Builder()
            .retryOnConnectionFailure(false)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .build();
        static final OkHttpClient WS = new OkHttpClient.Builder()
            .retryOnConnectionFailure(false)
            .connectTimeout(10, TimeUnit.SECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            .build();
    }

    private final Context appContext;
    private final String callId;
    private final String mode;
    private final String callerNumber;
    private final String callDirection;
    private final Listener listener;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService workerExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "overseer-native-call-webrtc");
        t.setDaemon(true);
        return t;
    });
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private final AtomicBoolean endedNotified = new AtomicBoolean(false);
    private final ArrayBlockingQueue<byte[]> txQueue = new ArrayBlockingQueue<>(TX_QUEUE_CAPACITY);

    private volatile double outputGainDb = 0.0;
    private volatile String sessionId;
    private volatile int connectionEpoch = -1;
    private volatile boolean openAiCallCreated;

    private volatile WebSocket controlSocket;
    private volatile PhoneLineNativeAudioEngine localEngine;
    private volatile IPhoneLineNativeAudioService shizukuService;
    private volatile Shizuku.UserServiceArgs shizukuArgs;
    private volatile ServiceConnection shizukuConnection;

    private volatile InputStream rxInputStream;
    private volatile OutputStream txOutputStream;
    private volatile Thread txWriterThread;
    private volatile NativePhoneRtcPeer rtcPeer;

    PhoneLineNativeWebRtcSession(
        Context appContext,
        String callId,
        String mode,
        String callerNumber,
        String callDirection,
        Listener listener
    ) {
        this.appContext = appContext.getApplicationContext();
        this.callId = callId;
        this.mode = mode;
        this.callerNumber = callerNumber;
        this.callDirection =
            PhoneLineCallState.DIRECTION_OUTBOUND.equals(callDirection)
                ? PhoneLineCallState.DIRECTION_OUTBOUND
                : PhoneLineCallState.DIRECTION_INBOUND;
        this.listener = listener;
    }

    String callId() {
        return callId;
    }

    String mode() {
        return mode;
    }

    void start() {
        workerExecutor.execute(this::runStartSequence);
    }

    void stop(String reason) {
        if (!closed.compareAndSet(false, true)) return;
        String finalReason = (reason == null || reason.isBlank()) ? "stopped" : reason;

        // 1. Immediately unblock RX AudioBufferCallback and TX writer thread.
        closeQuietly(rxInputStream);
        rxInputStream = null;
        closeQuietly(txOutputStream);
        txOutputStream = null;
        txQueue.clear();
        Thread writer = txWriterThread;
        txWriterThread = null;
        if (writer != null) {
            writer.interrupt();
        }

        // 2. Stop cellular duplex engine (restores physical mic mute immediately).
        PhoneLineNativeAudioEngine engine = localEngine;
        localEngine = null;
        if (engine != null) {
            try {
                engine.stop();
            } catch (Throwable ignored) {
                // Best-effort cleanup.
            }
        }
        teardownShizukuService();

        // 3. Dispose WebRTC peer on main looper.
        NativePhoneRtcPeer peer = rtcPeer;
        rtcPeer = null;
        if (peer != null) {
            mainHandler.post(peer::closeCleanly);
        }

        // 4. Close control socket and send best-effort DELETE /v1/openai/calls.
        final String sid = sessionId;
        final int epoch = connectionEpoch;
        final boolean shouldDeleteCall = openAiCallCreated && sid != null && epoch > 0;
        openAiCallCreated = false;

        WebSocket ws = controlSocket;
        controlSocket = null;
        if (ws != null) {
            try {
                ws.close(1000, "call_ended");
            } catch (Throwable ignored) {
                // Ignore close errors.
            }
        }

        if (shouldDeleteCall) {
            Thread cleanup = new Thread(() -> deleteOpenAiCallQuietly(sid, epoch), "overseer-native-call-cleanup");
            cleanup.setDaemon(true);
            cleanup.start();
        }

        workerExecutor.shutdownNow();
        notifyEndedOnce(finalReason);
    }

    private void runStartSequence() {
        try {
            if (closed.get()) return;
            if (!SecureCredentialPlugin.hasStoredEnrollment(appContext)) {
                stop("enrollment_required");
                return;
            }
            SecureCredentialPlugin.DeviceConfig config = SecureCredentialPlugin.config(appContext);

            // 1. Start native cellular audio duplex first so we know TX strategy & hold pipes ready.
            String txStrategy = startDuplexPipes();
            if (closed.get() || txStrategy == null) {
                stop("duplex_start_failed");
                return;
            }

            // 2. Notify controller right away so Vocalis yields and Desktop shows native audio pill.
            if (listener != null && !closed.get()) {
                listener.onDuplexActive(callId, mode, txStrategy);
            }

            // 3. Allocate a phone_call session over /v1/control WS.
            SessionAck ack = openControlSession(config);
            if (closed.get() || ack == null) {
                stop("control_session_failed");
                return;
            }
            this.sessionId = ack.sessionId;
            this.connectionEpoch = ack.connectionEpoch;

            // 4. Start TX writer thread before WebRTC answer arrives.
            startTxWriterThread();

            // 5. Open OpenAiRtcPeer on main looper and exchange SDP via POST /v1/openai/calls.
            mainHandler.post(() -> startWebRtcPeer(config, ack.sessionId, ack.connectionEpoch));
        } catch (Throwable err) {
            Log.w(TAG, "Native phone-line session start failed: " + err.getMessage());
            stop("start_error: " + err.getMessage());
        }
    }

    private String startDuplexPipes() throws Exception {
        ParcelFileDescriptor[] rxPipe = ParcelFileDescriptor.createPipe();
        ParcelFileDescriptor[] txPipe = ParcelFileDescriptor.createPipe();
        ParcelFileDescriptor rxRead = rxPipe[0];
        ParcelFileDescriptor rxWrite = rxPipe[1];
        ParcelFileDescriptor txRead = txPipe[0];
        ParcelFileDescriptor txWrite = txPipe[1];

        try {
            this.rxInputStream = new ParcelFileDescriptor.AutoCloseInputStream(rxRead);
            this.txOutputStream = new ParcelFileDescriptor.AutoCloseOutputStream(txWrite);

            if (PhoneLineNativeAudioCapability.MODE_PRIV_APP.equals(mode)) {
                PhoneLineNativeAudioEngine engine = new PhoneLineNativeAudioEngine();
                this.localEngine = engine;
                PhoneLineNativeAudioEngine.StartResult result = engine.start(
                    appContext,
                    new ParcelFileDescriptor.AutoCloseOutputStream(rxWrite),
                    new ParcelFileDescriptor.AutoCloseInputStream(txRead),
                    SAMPLE_RATE
                );
                if (!result.ok()) {
                    throw new IllegalStateException(
                        result.error() != null ? result.error() : "priv_app duplex start failed"
                    );
                }
                return result.txStrategy();
            }

            if (PhoneLineNativeAudioCapability.MODE_SHIZUKU.equals(mode)) {
                IPhoneLineNativeAudioService service = bindShizukuService();
                String rawJson;
                try {
                    rawJson = service.startDuplex(rxWrite, txRead, SAMPLE_RATE);
                } finally {
                    // Binder duplicated the remote FDs; close our local copies of the remote ends.
                    closeQuietly(rxWrite);
                    closeQuietly(txRead);
                }
                JSONObject res = new JSONObject(rawJson);
                if (!res.optBoolean("ok", false)) {
                    throw new IllegalStateException(res.optString("error", "Shizuku duplex start failed"));
                }
                String strategy = res.optString("txStrategy", "");
                return strategy.isEmpty()
                    ? PhoneLineNativeAudioEngine.TX_STRATEGY_MEDIA_INCALL_MUSIC
                    : strategy;
            }

            closeQuietly(rxWrite);
            closeQuietly(txRead);
            throw new IllegalStateException("Unsupported native audio mode: " + mode);
        } catch (Exception err) {
            closeQuietly(rxWrite);
            closeQuietly(txRead);
            closeQuietly(rxInputStream);
            closeQuietly(txOutputStream);
            rxInputStream = null;
            txOutputStream = null;
            throw err;
        }
    }

    private IPhoneLineNativeAudioService bindShizukuService() throws Exception {
        if (!Shizuku.pingBinder()) {
            throw new IllegalStateException("Shizuku binder is not running");
        }
        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<IPhoneLineNativeAudioService> ref = new AtomicReference<>();

        Shizuku.UserServiceArgs args = new Shizuku.UserServiceArgs(
            new ComponentName(appContext, PhoneLineShizukuAudioService.class)
        )
            .daemon(false)
            .processNameSuffix("phone_line_audio")
            .debuggable(BuildConfig.DEBUG)
            .version(BuildConfig.VERSION_CODE);

        ServiceConnection connection = new ServiceConnection() {
            @Override
            public void onServiceConnected(ComponentName name, IBinder binder) {
                if (binder != null && binder.pingBinder()) {
                    ref.set(IPhoneLineNativeAudioService.Stub.asInterface(binder));
                }
                latch.countDown();
            }

            @Override
            public void onServiceDisconnected(ComponentName name) {
                shizukuService = null;
                if (!closed.get()) {
                    stop("shizuku_service_disconnected");
                }
            }
        };

        this.shizukuArgs = args;
        this.shizukuConnection = connection;
        Shizuku.bindUserService(args, connection);

        if (!latch.await(SHIZUKU_BIND_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
            throw new IllegalStateException("Timed out binding Shizuku native audio UserService");
        }
        IPhoneLineNativeAudioService bound = ref.get();
        if (bound == null) {
            throw new IllegalStateException("Shizuku native audio UserService binder unavailable");
        }
        this.shizukuService = bound;
        return bound;
    }

    private void teardownShizukuService() {
        IPhoneLineNativeAudioService service = shizukuService;
        shizukuService = null;
        if (service != null) {
            try {
                service.stopDuplex();
            } catch (Throwable ignored) {
                // Service may already be gone.
            }
        }
        Shizuku.UserServiceArgs args = shizukuArgs;
        ServiceConnection conn = shizukuConnection;
        shizukuArgs = null;
        shizukuConnection = null;
        if (args != null && conn != null) {
            try {
                Shizuku.unbindUserService(args, conn, true);
            } catch (Throwable ignored) {
                // Ignore unbind failures on teardown.
            }
        }
    }

    private record SessionAck(String sessionId, int connectionEpoch) {}

    private SessionAck openControlSession(SecureCredentialPlugin.DeviceConfig config) throws Exception {
        String allocatedSessionId = "phone-line-native-" + UUID.randomUUID();
        String httpUrl = SecureCredentialPlugin.endpointFor(config, "/v1/control");
        String wsUrl = httpUrl
            .replaceFirst("^https://", "wss://")
            .replaceFirst("^http://", "ws://");

        Request request = new Request.Builder()
            .url(wsUrl)
            .header("Authorization", "Bearer " + config.credential())
            .header("X-Client-Id", "android:" + config.deviceId())
            .header("X-Overseer-OpenAI-Dcid", Integer.toString(OPENAI_DATA_CHANNEL_ID))
            .build();

        CountDownLatch ackLatch = new CountDownLatch(1);
        AtomicReference<SessionAck> ackRef = new AtomicReference<>();
        AtomicReference<String> errorRef = new AtomicReference<>();

        WebSocket socket = Clients.WS.newWebSocket(request, new WebSocketListener() {
            @Override
            public void onOpen(@NonNull WebSocket ws, @NonNull Response response) {
                try {
                    JSONObject start = new JSONObject();
                    start.put("type", "start");
                    start.put("sessionId", allocatedSessionId);
                    start.put("provider", "openai");
                    start.put("owner", "android");
                    start.put("sessionChannel", "phone_call");
                    if (callerNumber != null && !callerNumber.isBlank()) {
                        start.put("callerNumber", callerNumber);
                    }
                    start.put("callDirection", callDirection);
                    ws.send(start.toString());
                } catch (JSONException err) {
                    errorRef.set("Failed building control start payload");
                    ackLatch.countDown();
                }
            }

            @Override
            public void onMessage(@NonNull WebSocket ws, @NonNull String text) {
                try {
                    JSONObject msg = new JSONObject(text);
                    String type = msg.optString("type", "");
                    if ("session".equals(type)
                            && allocatedSessionId.equals(msg.optString("sessionId", ""))) {
                        int epoch = msg.optInt("connectionEpoch", -1);
                        if (epoch > 0) {
                            ackRef.set(new SessionAck(allocatedSessionId, epoch));
                            ackLatch.countDown();
                        }
                    } else if ("error".equals(type)) {
                        JSONObject errObj = msg.optJSONObject("error");
                        String errMsg = errObj != null
                            ? errObj.optString("message", "Control rejected phone_call session")
                            : msg.optString("message", "Control rejected phone_call session");
                        errorRef.set(errMsg);
                        ackLatch.countDown();
                    } else if ("phone_call_ended".equals(type)) {
                        stop("daemon_phone_call_ended");
                    }
                } catch (JSONException ignored) {
                    // Ignore non-JSON frames.
                }
            }

            @Override
            public void onClosed(@NonNull WebSocket ws, int code, @NonNull String reason) {
                if (ackLatch.getCount() > 0) {
                    errorRef.set("Control WebSocket closed before session ack");
                    ackLatch.countDown();
                } else if (!closed.get()) {
                    stop("control_ws_closed");
                }
            }

            @Override
            public void onFailure(@NonNull WebSocket ws, @NonNull Throwable t, Response response) {
                if (ackLatch.getCount() > 0) {
                    errorRef.set("Control WebSocket failed: " + t.getMessage());
                    ackLatch.countDown();
                } else if (!closed.get()) {
                    stop("control_ws_failed");
                }
            }
        });
        this.controlSocket = socket;

        if (!ackLatch.await(CONTROL_ACK_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
            throw new IllegalStateException("Timed out waiting for control session ack");
        }
        if (errorRef.get() != null) {
            throw new IllegalStateException(errorRef.get());
        }
        return ackRef.get();
    }

    private void startTxWriterThread() {
        Thread writer = new Thread(() -> {
            try {
                while (!closed.get()) {
                    byte[] frame = txQueue.take();
                    OutputStream out = txOutputStream;
                    if (closed.get() || out == null) break;
                    out.write(frame);
                    out.flush();
                }
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            } catch (IOException ignored) {
                // Pipe closed on teardown.
            }
        }, "overseer-native-call-tx-writer");
        writer.setDaemon(true);
        txWriterThread = writer;
        writer.start();
    }

    private void startWebRtcPeer(
        SecureCredentialPlugin.DeviceConfig config,
        String sid,
        int epoch
    ) {
        if (closed.get()) return;
        try {
            OpenAiRtcPeer.initialize(appContext);
            JavaAudioDeviceModule adm = JavaAudioDeviceModule.builder(appContext)
                .setSampleRate(SAMPLE_RATE)
                .setInputSampleRate(SAMPLE_RATE)
                .setOutputSampleRate(SAMPLE_RATE)
                .setUseHardwareAcousticEchoCanceler(false)
                .setUseHardwareNoiseSuppressor(false)
                .setAudioBufferCallback(this::fillRxAudioBuffer)
                .createAudioDeviceModule();
            // Skip physical AudioRecord completely (zero conflict with cellular MODE_IN_CALL)
            // and mute physical handset speaker/earpiece (remote PCM is tapped via AudioTrackSink).
            adm.setAudioRecordEnabled(false);
            adm.setSpeakerMute(true);

            NativePhoneRtcPeer peer = new NativePhoneRtcPeer(mainHandler, adm);
            this.rtcPeer = peer;
            peer.startOffer(offerSdp -> workerExecutor.execute(() -> exchangeSdp(config, sid, epoch, offerSdp, peer)));
        } catch (Throwable err) {
            Log.w(TAG, "Failed creating native WebRTC peer: " + err.getMessage());
            stop("webrtc_init_failed");
        }
    }

    private void exchangeSdp(
        SecureCredentialPlugin.DeviceConfig config,
        String sid,
        int epoch,
        String offerSdp,
        NativePhoneRtcPeer peer
    ) {
        if (closed.get()) return;
        try {
            JSONObject body = new JSONObject();
            body.put("sessionId", sid);
            body.put("connectionEpoch", epoch);
            body.put("sdp", offerSdp);
            body.put("dcid", OPENAI_DATA_CHANNEL_ID);
            body.put("sessionChannel", "phone_call");
            if (callerNumber != null && !callerNumber.isBlank()) {
                body.put("callerNumber", callerNumber);
            }
            body.put("callDirection", callDirection);
            // Strict zero-audio retention invariant.
            body.put("recordCalls", false);

            JSONObject response = SecureCredentialPlugin.executeRequest(
                Clients.HTTP,
                config,
                "/v1/openai/calls",
                "POST",
                body,
                MAX_SIGNALLING_RESPONSE_BYTES
            );
            openAiCallCreated = true;

            String answerSdp = response.optString("answerSdp", "");
            if (answerSdp.isEmpty() || !answerSdp.startsWith("v=0")) {
                throw new IllegalStateException("Invalid answerSdp returned by /v1/openai/calls");
            }
            if (response.has("outputGainDb") && !response.isNull("outputGainDb")) {
                double gainDb = response.optDouble("outputGainDb", 0.0);
                if (Double.isFinite(gainDb)) {
                    outputGainDb = gainDb;
                }
            }
            if (!closed.get()) {
                mainHandler.post(() -> peer.applyRemoteAnswer(answerSdp));
            }
        } catch (Throwable err) {
            Log.w(TAG, "Native phone-line SDP exchange failed: " + err.getMessage());
            stop("sdp_exchange_failed");
        }
    }

    /**
     * Software capture callback invoked by {@link JavaAudioDeviceModule} when
     * {@code setAudioRecordEnabled(false)}. Blocks on the hardware-paced 48 kHz
     * {@code VOICE_DOWNLINK} pipe and exits immediately with silence on {@link #stop}.
     */
    private long fillRxAudioBuffer(
        ByteBuffer buffer,
        int audioFormat,
        int channelCount,
        int sampleRate,
        int bytesRead,
        long captureTimeNs
    ) {
        int capacity = buffer.capacity();
        if (closed.get()) {
            zeroBuffer(buffer, capacity);
            return captureTimeNs;
        }
        InputStream in = rxInputStream;
        if (in == null) {
            zeroBuffer(buffer, capacity);
            sleepQuietly(10L);
            return System.nanoTime();
        }

        byte[] chunk = new byte[capacity];
        int offset = 0;
        try {
            while (!closed.get() && offset < capacity) {
                int n = in.read(chunk, offset, capacity - offset);
                if (n < 0) {
                    break;
                }
                offset += n;
            }
        } catch (IOException ignored) {
            // Pipe closed cleanly on teardown.
        }
        if (offset < capacity) {
            for (int i = offset; i < capacity; i++) {
                chunk[i] = 0;
            }
        }
        buffer.clear();
        buffer.put(chunk, 0, capacity);
        if (offset == 0 && !closed.get()) {
            // Avoid busy-spinning if RX pipe hit EOF just before stop() set closed=true.
            sleepQuietly(10L);
        }
        return System.nanoTime();
    }

    /**
     * Remote OpenAI WebRTC audio sink: downmixes/resamples decoded PCM16 to 48 kHz mono,
     * applies soft-limited {@code outputGainDb}, and pushes onto the bounded TX pipe queue.
     */
    private final AudioTrackSink remoteAudioSink =
        (audioData, bitsPerSample, sampleRate, numberOfChannels, numberOfFrames, absoluteCaptureTimestampMs) -> {
            if (closed.get() || bitsPerSample != 16 || numberOfFrames <= 0 || numberOfChannels <= 0) {
                return;
            }
            int totalBytes = numberOfFrames * numberOfChannels * 2;
            ByteBuffer dup = audioData.duplicate();
            if (dup.remaining() < totalBytes) {
                totalBytes = Math.min(dup.remaining(), totalBytes) & ~1;
            }
            if (totalBytes <= 0) return;
            byte[] raw = new byte[totalBytes];
            dup.get(raw);

            short[] mono = PhoneLineNativeAudioEngine.downmixToMonoPcm16(raw, totalBytes, numberOfChannels);
            int effectiveRate = sampleRate > 0 ? sampleRate : SAMPLE_RATE;
            short[] at48k = PhoneLineNativeAudioEngine.resampleMonoPcm16(
                mono,
                mono.length,
                effectiveRate,
                SAMPLE_RATE
            );
            short[] gained = PhoneLineNativeAudioEngine.applySoftLimitedOutputGain(
                at48k,
                at48k.length,
                outputGainDb
            );
            byte[] pcm48kBytes = PhoneLineNativeAudioEngine.shortsToPcm16LeBytes(gained, gained.length);
            if (pcm48kBytes.length == 0) return;

            while (!txQueue.offer(pcm48kBytes)) {
                if (closed.get()) return;
                txQueue.poll();
            }
        };

    private void deleteOpenAiCallQuietly(String sid, int epoch) {
        try {
            SecureCredentialPlugin.DeviceConfig config = SecureCredentialPlugin.config(appContext);
            JSONObject body = new JSONObject();
            body.put("sessionId", sid);
            body.put("connectionEpoch", epoch);
            SecureCredentialPlugin.executeRequest(
                Clients.HTTP,
                config,
                "/v1/openai/calls",
                "DELETE",
                body,
                MAX_SIGNALLING_RESPONSE_BYTES
            );
        } catch (Throwable err) {
            Log.w(TAG, "Best-effort DELETE /v1/openai/calls failed: " + err.getMessage());
        }
    }

    private void notifyEndedOnce(String reason) {
        if (endedNotified.compareAndSet(false, true) && listener != null) {
            listener.onSessionEnded(callId, reason);
        }
    }

    private static void zeroBuffer(ByteBuffer buffer, int capacity) {
        buffer.clear();
        for (int i = 0; i < capacity; i++) {
            buffer.put((byte) 0);
        }
    }

    private static void sleepQuietly(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
    }

    private static void closeQuietly(java.io.Closeable closeable) {
        if (closeable == null) return;
        try {
            closeable.close();
        } catch (IOException ignored) {
            // Ignore close errors.
        }
    }

    private final class NativePhoneRtcPeer extends OpenAiRtcPeer {
        private final JavaAudioDeviceModule adm;
        private final Set<AudioTrack> attachedTracks = new HashSet<>();

        NativePhoneRtcPeer(Handler main, JavaAudioDeviceModule adm) {
            super(main, true);
            this.adm = adm;
        }

        void startOffer(java.util.function.Consumer<String> onOffer) {
            open(adm, false, true, true, onOffer);
            // Re-assert handset speaker mute after OpenAiRtcPeer.open() calls setAudio(true, true)
            // so physical speaker/earpiece stays silent while remote AudioTrackSink stays active.
            adm.setSpeakerMute(true);
        }

        void applyRemoteAnswer(String answerSdp) {
            acceptAnswer(answerSdp, remoteSdp -> {
                adm.setSpeakerMute(true);
                attachRemoteSinks();
            });
        }

        void closeCleanly() {
            for (AudioTrack track : attachedTracks) {
                try {
                    track.removeSink(remoteAudioSink);
                } catch (Throwable ignored) {
                    // Ignore sink removal failures on teardown.
                }
            }
            attachedTracks.clear();
            dispose();
        }

        private void attachRemoteSinks() {
            if (closed.get() || peer == null) return;
            for (RtpReceiver receiver : peer.getReceivers()) {
                MediaStreamTrack track = receiver.track();
                if (track instanceof AudioTrack audioTrack && attachedTracks.add(audioTrack)) {
                    audioTrack.addSink(remoteAudioSink);
                }
            }
        }

        @Override
        public void onAddStream(MediaStream stream) {
            super.onAddStream(stream);
            post(() -> {
                adm.setSpeakerMute(true);
                attachRemoteSinks();
            });
        }

        @Override
        public void onTrack(RtpTransceiver incoming) {
            super.onTrack(incoming);
            post(() -> {
                adm.setSpeakerMute(true);
                attachRemoteSinks();
            });
        }

        @Override
        protected void onError(String reason) {
            Log.w(TAG, "NativePhoneRtcPeer error: " + reason);
            stop("webrtc_error: " + reason);
        }

        @Override
        protected void onChannel(String state) {
            if ("closed".equals(state) || "failed".equals(state)) {
                stop("webrtc_channel_" + state);
            }
        }

        @Override
        protected void onConnection(PeerConnection.PeerConnectionState state, long atMs) {
            if (state == PeerConnection.PeerConnectionState.FAILED
                    || state == PeerConnection.PeerConnectionState.CLOSED) {
                stop("webrtc_connection_" + state.name());
            }
        }

        @Override
        protected void onText(String message) {
            // Realtime control events are handled server-side by overseerd's sideband connection.
        }
    }
}
