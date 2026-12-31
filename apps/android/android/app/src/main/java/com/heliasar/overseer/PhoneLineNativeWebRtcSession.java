package com.heliasar.overseer;

import android.content.ComponentName;
import android.content.Context;
import android.content.ServiceConnection;
import android.media.AudioManager;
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
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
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
 * Identifies the phone channel. The daemon applies the owner recording setting.
 */
final class PhoneLineNativeWebRtcSession {
    private static final String TAG = "PhoneLineNativeWebRtc";
    private static final int SAMPLE_RATE = PhoneLineNativeAudioEngine.DEFAULT_SAMPLE_RATE;
    private static final int OPENAI_DATA_CHANNEL_ID = 4;
    private static final int MAX_SIGNALLING_RESPONSE_BYTES = 256 * 1024;
    private static final int TX_QUEUE_CAPACITY = 24;
    // 40 ms @ 48 kHz mono PCM16 = 3840 bytes; drain any excess queued bytes on first RX callback.
    private static final int MAX_INITIAL_RX_BACKLOG_BYTES = (SAMPLE_RATE / 25) * 2;
    private static final long CONTROL_ACK_TIMEOUT_MS = 10_000L;
    private static final long SHIZUKU_BIND_TIMEOUT_MS = 5_000L;

    private static final ExecutorService TEARDOWN_EXECUTOR = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "overseer-native-call-teardown");
        t.setDaemon(true);
        return t;
    });

    interface Listener {
        void onDuplexActive(String callId, String mode, String txStrategy);
        void onSessionEnded(String callId, String reason);

        default void onDuplexFailure(
            String callId,
            String reason,
            PhoneLineReadinessGate.ActionableAlert alert,
            PhoneLineDuplexMonitor.LatencyMetricsSnapshot metrics
        ) {}

        default void onLatencyMetrics(PhoneLineDuplexMonitor.LatencyMetricsSnapshot metrics) {}
    }

    /**
     * Pure-Java strict ACTIVE media gate controlling local-only ringing/dialing prewarm vs
     * active cellular OpenAI call creation and audio transfer.
     *
     * HARD INVARIANTS:
     * 1. Local peer + SDP/ICE offer gathering may prewarm during {@code RINGING}/{@code DIALING},
     *    but {@code POST /v1/openai/calls} is NEVER submitted before {@link #onCellularActiveRequested(long)}.
     * 2. {@code txMuted == true} (capture -> model) and {@code rxMuted == true} (model -> telephony)
     *    remain locked shut during {@code IDLE}, {@code PREWARMING_SIGNALING},
     *    {@code PREWARMED_WAITING_ACTIVE}, and {@code ACTIVE_SIGNALING} until
     *    {@link #openMediaOnActive(long, long)} is invoked strictly on cellular {@code ACTIVE}.
     * 3. Aborting before {@code ACTIVE} guarantees {@code openAiCallSubmitted == false},
     *    {@code telephonyAudioOpened == false}, and zero frames forwarded in either direction.
     */
    static final class MediaGate {
        enum Phase {
            IDLE,
            PREWARMING_SIGNALING,
            PREWARMED_WAITING_ACTIVE,
            ACTIVE_SIGNALING,
            ACTIVE_MEDIA_OPEN,
            ABORTED,
            CLOSED,
        }

        private final Object gateLock = new Object();
        private Phase phase = Phase.IDLE;
        private boolean txMuted = true;
        private boolean rxMuted = true;
        private boolean mediaGateOpen = false;
        private boolean onHold = false;
        private int holdChanges = 0;
        private boolean openAiCallSubmitted = false;
        private boolean telephonyAudioOpened = false;
        private long prewarmStartedAtMs = -1L;
        private long prewarmReadyAtMs = -1L;
        private long activeAtMs = -1L;
        private long mediaGateOpenedAtMs = -1L;
        private long droppedPreActiveCaptureFrames = 0L;
        private long droppedPreActivePlaybackFrames = 0L;
        private long forwardedCaptureFrames = 0L;
        private long forwardedPlaybackFrames = 0L;
        private String abortReason;

        Phase phase() {
            synchronized (gateLock) {
                return phase;
            }
        }

        boolean isTxMuted() {
            synchronized (gateLock) {
                return txMuted;
            }
        }

        boolean isRxMuted() {
            synchronized (gateLock) {
                return rxMuted;
            }
        }

        boolean isMediaGateOpen() {
            synchronized (gateLock) {
                return mediaGateOpen && !onHold;
            }
        }

        boolean isOnHold() {
            synchronized (gateLock) {
                return onHold;
            }
        }

        /** Shut in both directions while the call is on hold. Returns whether that changes anything. */
        boolean setOnHold(boolean nextOnHold) {
            synchronized (gateLock) {
                if (onHold == nextOnHold) return false;
                onHold = nextOnHold;
                holdChanges++;
                return true;
            }
        }

        int holdChanges() {
            synchronized (gateLock) {
                return holdChanges;
            }
        }

        /** Whether the call has had the line all the time since {@link #holdChanges} was so many. */
        boolean hasHadLineSince(int earlierHoldChanges) {
            synchronized (gateLock) {
                return !onHold && holdChanges == earlierHoldChanges;
            }
        }

        boolean openAiCallSubmitted() {
            synchronized (gateLock) {
                return openAiCallSubmitted;
            }
        }

        boolean canSubmitOpenAiCall() {
            synchronized (gateLock) {
                return (phase == Phase.ACTIVE_SIGNALING || phase == Phase.ACTIVE_MEDIA_OPEN)
                    && !openAiCallSubmitted;
            }
        }

        boolean telephonyAudioOpened() {
            synchronized (gateLock) {
                return telephonyAudioOpened;
            }
        }

        long droppedPreActiveCaptureFrames() {
            synchronized (gateLock) {
                return droppedPreActiveCaptureFrames;
            }
        }

        long droppedPreActivePlaybackFrames() {
            synchronized (gateLock) {
                return droppedPreActivePlaybackFrames;
            }
        }

        long forwardedCaptureFrames() {
            synchronized (gateLock) {
                return forwardedCaptureFrames;
            }
        }

        long forwardedPlaybackFrames() {
            synchronized (gateLock) {
                return forwardedPlaybackFrames;
            }
        }

        String abortReason() {
            synchronized (gateLock) {
                return abortReason;
            }
        }

        Long ringToPrewarmReadyMs() {
            synchronized (gateLock) {
                if (prewarmStartedAtMs < 0L || prewarmReadyAtMs < prewarmStartedAtMs) return null;
                return prewarmReadyAtMs - prewarmStartedAtMs;
            }
        }

        Long activeToMediaGateOpenMs() {
            synchronized (gateLock) {
                if (activeAtMs < 0L || mediaGateOpenedAtMs < activeAtMs) return null;
                return mediaGateOpenedAtMs - activeAtMs;
            }
        }

        boolean beginPrewarm(long ringOrDialAtMs) {
            synchronized (gateLock) {
                if (phase != Phase.IDLE) return false;
                phase = Phase.PREWARMING_SIGNALING;
                txMuted = true;
                rxMuted = true;
                mediaGateOpen = false;
                prewarmStartedAtMs = ringOrDialAtMs;
                return true;
            }
        }

        boolean markSignalingReady(long readyAtMs) {
            synchronized (gateLock) {
                if (phase == Phase.ABORTED || phase == Phase.CLOSED) return false;
                if (prewarmReadyAtMs < 0L) {
                    prewarmReadyAtMs = readyAtMs;
                }
                if (phase == Phase.PREWARMING_SIGNALING) {
                    phase = Phase.PREWARMED_WAITING_ACTIVE;
                }
                return true;
            }
        }

        /** Transitions strictly on cellular ACTIVE so POST /v1/openai/calls is now permitted. */
        boolean onCellularActiveRequested(long cellularActiveAtMs) {
            synchronized (gateLock) {
                if (phase == Phase.ABORTED || phase == Phase.CLOSED) return false;
                if (activeAtMs < 0L) {
                    activeAtMs = cellularActiveAtMs;
                }
                if (phase != Phase.ACTIVE_MEDIA_OPEN) {
                    phase = Phase.ACTIVE_SIGNALING;
                }
                return true;
            }
        }

        boolean markOpenAiCallSubmitted() {
            synchronized (gateLock) {
                if (!canSubmitOpenAiCall()) return false;
                openAiCallSubmitted = true;
                return true;
            }
        }

        boolean openMediaOnActive(long cellularActiveAtMs, long openedAtMs) {
            synchronized (gateLock) {
                if (phase == Phase.ABORTED || phase == Phase.CLOSED) return false;
                if (activeAtMs < 0L) {
                    activeAtMs = cellularActiveAtMs;
                }
                if (mediaGateOpenedAtMs < 0L) {
                    mediaGateOpenedAtMs = Math.max(cellularActiveAtMs, openedAtMs);
                }
                phase = Phase.ACTIVE_MEDIA_OPEN;
                mediaGateOpen = true;
                txMuted = false;
                rxMuted = false;
                return true;
            }
        }

        boolean openMediaOnActive(long nowMs) {
            return openMediaOnActive(nowMs, nowMs);
        }

        boolean markTelephonyAudioOpened() {
            synchronized (gateLock) {
                if (!mediaGateOpen || phase != Phase.ACTIVE_MEDIA_OPEN) {
                    return false;
                }
                telephonyAudioOpened = true;
                return true;
            }
        }

        /** Gate for cellular capture frames going to the model (returns false until ACTIVE). */
        boolean allowCaptureToModel() {
            synchronized (gateLock) {
                if (onHold) return false;
                if (mediaGateOpen && !txMuted && phase == Phase.ACTIVE_MEDIA_OPEN) {
                    forwardedCaptureFrames++;
                    return true;
                }
                if (phase == Phase.PREWARMING_SIGNALING
                        || phase == Phase.PREWARMED_WAITING_ACTIVE
                        || phase == Phase.ACTIVE_SIGNALING) {
                    droppedPreActiveCaptureFrames++;
                }
                return false;
            }
        }

        /** Gate for model playback frames going to telephony audio (returns false until ACTIVE). */
        boolean allowPlaybackToTelephony() {
            synchronized (gateLock) {
                if (onHold) return false;
                if (mediaGateOpen && !rxMuted && phase == Phase.ACTIVE_MEDIA_OPEN) {
                    forwardedPlaybackFrames++;
                    return true;
                }
                if (phase == Phase.PREWARMING_SIGNALING
                        || phase == Phase.PREWARMED_WAITING_ACTIVE
                        || phase == Phase.ACTIVE_SIGNALING) {
                    droppedPreActivePlaybackFrames++;
                }
                return false;
            }
        }

        boolean abortBeforeActive(String reason) {
            synchronized (gateLock) {
                if (phase == Phase.ACTIVE_MEDIA_OPEN
                        || phase == Phase.ACTIVE_SIGNALING
                        || phase == Phase.CLOSED) {
                    return false;
                }
                phase = Phase.ABORTED;
                txMuted = true;
                rxMuted = true;
                mediaGateOpen = false;
                abortReason = (reason != null && !reason.isBlank()) ? reason : "aborted_before_active";
                return true;
            }
        }

        void close(String reason) {
            synchronized (gateLock) {
                if (phase == Phase.PREWARMING_SIGNALING || phase == Phase.PREWARMED_WAITING_ACTIVE) {
                    abortReason = (reason != null && !reason.isBlank()) ? reason : "closed_before_active";
                }
                phase = Phase.CLOSED;
                txMuted = true;
                rxMuted = true;
                mediaGateOpen = false;
            }
        }
    }

    /**
     * Thread-safe handoff coordinating local prewarmed SDP offer completion with cellular
     * {@code ACTIVE} activation under a single lock so {@link MediaGate#onCellularActiveRequested}
     * ALWAYS happens-before {@code mediaActivationRequested = true} and {@code markOpenAiCallSubmitted()}
     * can never observe a stale pre-active phase and silently strand the call.
     */
    static final class OfferActivationHandoff {
        private final Object lock;
        private final MediaGate mediaGate;
        private boolean localOfferReady;
        private boolean openAiSubmitStarted;
        private boolean mediaActivationRequested;
        private long activeRequestedAtMs = -1L;
        private String prewarmedOfferSdp;

        OfferActivationHandoff(Object lock, MediaGate mediaGate) {
            this.lock = lock;
            this.mediaGate = mediaGate;
        }

        boolean wasNeverActivated() {
            synchronized (lock) {
                return !mediaActivationRequested;
            }
        }

        long activeRequestedAtMs() {
            synchronized (lock) {
                return activeRequestedAtMs;
            }
        }

        boolean isMediaActivationRequested() {
            synchronized (lock) {
                return mediaActivationRequested;
            }
        }

        /** Records local SDP offer completion; returns {@code true} iff this caller should submit now. */
        boolean onLocalOfferReady(String offerSdp, long readyAtMs, AtomicBoolean closed) {
            mediaGate.markSignalingReady(readyAtMs);
            synchronized (lock) {
                if (closed.get()) return false;
                this.prewarmedOfferSdp = offerSdp;
                this.localOfferReady = true;
                if (this.mediaActivationRequested && !this.openAiSubmitStarted) {
                    this.openAiSubmitStarted = true;
                    return true;
                }
                return false;
            }
        }

        /**
         * Marks cellular ACTIVE strictly inside {@code lock} BEFORE publishing
         * {@code mediaActivationRequested = true}; returns the prewarmed SDP offer iff this
         * caller should submit {@code POST /v1/openai/calls} immediately.
         */
        String onCellularActive(long nowMs, AtomicBoolean closed) {
            synchronized (lock) {
                if (closed.get()) return null;
                mediaGate.onCellularActiveRequested(nowMs);
                if (!mediaActivationRequested) {
                    mediaActivationRequested = true;
                    activeRequestedAtMs = nowMs;
                }
                if (localOfferReady && !openAiSubmitStarted && prewarmedOfferSdp != null) {
                    openAiSubmitStarted = true;
                    return prewarmedOfferSdp;
                }
                return null;
            }
        }
    }

    /**
     * Builds the strict wire payload for {@code POST /v1/openai/calls} with hard-coded
     * {@code sessionChannel: "phone_call"}.
     */
    static JSONObject buildOpenAiCallCreatePayload(
        String sid,
        int epoch,
        String offerSdp,
        String callerNumber,
        String callDirection
    ) throws JSONException {
        JSONObject body = new JSONObject();
        body.put("sessionId", sid);
        body.put("connectionEpoch", epoch);
        body.put("sdp", offerSdp);
        body.put("dcid", OPENAI_DATA_CHANNEL_ID);
        body.put("sessionChannel", "phone_call");
        if (callerNumber != null && !callerNumber.isBlank()) {
            body.put("callerNumber", callerNumber);
        }
        body.put(
            "callDirection",
            PhoneLineCallState.DIRECTION_OUTBOUND.equals(callDirection)
                ? PhoneLineCallState.DIRECTION_OUTBOUND
                : PhoneLineCallState.DIRECTION_INBOUND
        );
        return body;
    }

    private static final class Clients {
        static final OkHttpClient HTTP = DaemonAddresses.client()
            .retryOnConnectionFailure(false)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .build();
        static final OkHttpClient WS = DaemonAddresses.client()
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
    private final boolean allowBluetoothListenIn;
    private final Listener listener;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService workerExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "overseer-native-call-webrtc");
        t.setDaemon(true);
        return t;
    });
    /**
     * Serializes in-band DTMF synthesis and atomically gates remote TTS enqueueing so ZERO TTS
     * frames can slip in after {@code queue.clear()} or evict a queued DTMF frame.
     */
    static final class TxFrameGate {
        private final Object dtmfLock = new Object();
        private final Object txQueueLock = new Object();
        private final ArrayBlockingQueue<byte[]> queue;
        private int activeDtmfCount = 0;

        TxFrameGate(int capacity) {
            this.queue = new ArrayBlockingQueue<>(capacity);
        }

        boolean isDtmfActive() {
            synchronized (txQueueLock) {
                return activeDtmfCount > 0;
            }
        }

        void offerTtsFrame(byte[] frame, AtomicBoolean closed) {
            if (frame == null || frame.length == 0 || closed.get()) return;
            synchronized (txQueueLock) {
                if (closed.get() || activeDtmfCount > 0) return;
                while (!queue.offer(frame)) {
                    if (closed.get() || activeDtmfCount > 0) return;
                    queue.poll();
                }
            }
        }

        boolean offerDtmfFrame(
            byte[] frame,
            long timeoutMs,
            AtomicBoolean closed,
            BooleanSupplier aborted
        ) throws InterruptedException {
            if (closed.get() || aborted.getAsBoolean()) return false;
            while (!queue.offer(frame, timeoutMs, TimeUnit.MILLISECONDS)) {
                if (closed.get() || aborted.getAsBoolean()) return false;
            }
            return true;
        }

        byte[] take() throws InterruptedException {
            return queue.take();
        }

        void clear() {
            synchronized (txQueueLock) {
                queue.clear();
            }
        }

        PhoneLineDtmfPlayer.Result runSerializedDtmf(
            java.util.function.Supplier<String> preflightError,
            java.util.function.Supplier<PhoneLineDtmfPlayer.Result> action
        ) {
            synchronized (dtmfLock) {
                String err = preflightError != null ? preflightError.get() : null;
                if (err != null) {
                    return PhoneLineDtmfPlayer.Result.failure("", err);
                }
                synchronized (txQueueLock) {
                    activeDtmfCount++;
                    // Drain any stale queued TTS frames atomically while remoteAudioSink is locked out.
                    queue.clear();
                }
                try {
                    return action.get();
                } finally {
                    synchronized (txQueueLock) {
                        activeDtmfCount--;
                    }
                }
            }
        }
    }

    private final Object stateLock = new Object();
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private final AtomicBoolean endedNotified = new AtomicBoolean(false);
    private final AtomicBoolean metricsNotified = new AtomicBoolean(false);
    private final AtomicBoolean drainedInitialRxBacklog = new AtomicBoolean(false);
    private final BorrowedMicrophone microphone = new BorrowedMicrophone();
    private final HoldNews holdNews = new HoldNews();
    private final CountDownLatch audioTeardownDone = new CountDownLatch(1);
    private final TxFrameGate txGate = new TxFrameGate(TX_QUEUE_CAPACITY);
    private final MediaGate mediaGate = new MediaGate();
    private final OfferActivationHandoff offerHandoff = new OfferActivationHandoff(stateLock, mediaGate);
    private final PhoneLineDuplexMonitor duplexMonitor;

    private volatile boolean duplexPipesStarted;

    private final String pairing;
    private volatile SecureCredentialPlugin.DeviceConfig prewarmedConfig;
    private volatile NativePhoneRtcPeer prewarmedPeer;

    private volatile double outputGainDb = 0.0;
    private volatile String sessionId;
    private volatile int connectionEpoch = -1;
    private volatile boolean ownerSpeech;
    private volatile boolean isHoldUnderstood;
    private volatile boolean openAiCallCreated;

    private volatile WebSocket controlSocket;
    private volatile int controlSequence;
    private volatile int controlReopens;
    private volatile PhoneLineNativeAudioEngine localEngine;
    private volatile IPhoneLineNativeAudioService shizukuService;
    private volatile Shizuku.UserServiceArgs shizukuArgs;
    private volatile ServiceConnection shizukuConnection;

    private volatile InputStream rxInputStream;
    private volatile OutputStream txOutputStream;
    private volatile boolean isInConference;
    /** {@link MediaGate#holdChanges} from before the pipes were opened. */
    private volatile int pipesHoldChanges;
    private volatile Thread txWriterThread;
    private volatile NativePhoneRtcPeer rtcPeer;
    /** Only the capture thread uses it. Null unless its log is on. */
    private PhoneLineHeardKeys heardKeys;

    PhoneLineNativeWebRtcSession(
        Context appContext,
        String callId,
        String mode,
        String callerNumber,
        String callDirection,
        Listener listener
    ) {
        this(
            appContext,
            callId,
            mode,
            callerNumber,
            callDirection,
            false,
            PhoneLineDuplexMonitor.Config.defaults(),
            listener
        );
    }

    PhoneLineNativeWebRtcSession(
        Context appContext,
        String callId,
        String mode,
        String callerNumber,
        String callDirection,
        boolean allowBluetoothListenIn,
        PhoneLineDuplexMonitor.Config monitoring,
        Listener listener
    ) {
        this.appContext = appContext.getApplicationContext();
        pairing = SecureCredentialPlugin.pairing(this.appContext);
        this.callId = callId;
        this.mode = mode;
        this.callerNumber = callerNumber;
        this.callDirection =
            PhoneLineCallState.DIRECTION_OUTBOUND.equals(callDirection)
                ? PhoneLineCallState.DIRECTION_OUTBOUND
                : PhoneLineCallState.DIRECTION_INBOUND;
        this.allowBluetoothListenIn = allowBluetoothListenIn;
        this.listener = listener;
        String resolvedDeviceId = "android-device";
        try {
            if (SecureCredentialPlugin.hasStoredEnrollment(this.appContext)) {
                resolvedDeviceId = SecureCredentialPlugin.config(this.appContext).deviceId();
            }
        } catch (Throwable ignored) {
            // Fall back to generic device ID when enrollment config cannot be read.
        }
        this.duplexMonitor = new PhoneLineDuplexMonitor(
            this.callId,
            resolvedDeviceId,
            monitoring,
            System::currentTimeMillis,
            (failedCallId, reason, alert, metrics) -> {
                // S10: Claim metrics emission once so stopInternal never emits duplicate latency metrics.
                metricsNotified.compareAndSet(false, true);
                if (this.listener != null) {
                    this.listener.onDuplexFailure(failedCallId, reason, alert, metrics);
                }
            }
        );
    }

    /**
     * Synthesizes ITU-T Q.23 dual-tone DTMF PCM16 frames directly into the native cellular TX
     * uplink stream while temporarily suppressing AI TTS frames so IVR receivers decode cleanly.
     */
    PhoneLineDtmfPlayer.Result sendInBandDtmf(
        String digits, int toneDurationMs, int pauseMs, BooleanSupplier cancelled
    ) {
        BooleanSupplier aborted = () -> cancelled.getAsBoolean() || txOutputStream == null;
        return txGate.runSerializedDtmf(
            () -> {
                if (cancelled.getAsBoolean()) return "Call or pairing ended";
                if (closed.get()) return "Native cellular duplex session is closed";
                if (txOutputStream == null) return "Native cellular TX uplink is not active yet";
                return null;
            },
            () -> {
                duplexMonitor.onAssistantPlaybackStopped(System.currentTimeMillis());
                final long startedNs = System.nanoTime();
                final long[] writtenBytes = { 0L };
                PhoneLineDtmfPlayer.Result result = PhoneLineInBandDtmfSynthesizer.streamSequence(
                    digits,
                    SAMPLE_RATE,
                    toneDurationMs,
                    pauseMs,
                    () -> closed.get() || aborted.getAsBoolean(),
                    frame -> {
                        if (!txGate.offerDtmfFrame(frame, 50L, closed, aborted)) {
                            return false;
                        }
                        writtenBytes[0] += frame.length;
                        TimeUnit.NANOSECONDS.sleep(PhoneLineInBandDtmfSynthesizer.waitNs(
                            writtenBytes[0], SAMPLE_RATE, System.nanoTime() - startedNs
                        ));
                        return !closed.get();
                    }
                );
                // Her speech goes on only once the player has caught up, or it would stay late for good.
                if (result.ok()) sleepQuietly(PhoneLineInBandDtmfSynthesizer.LEAD_SILENCE_MS);
                return result.via(PhoneLineDtmfPlayer.SENT_AS_AUDIO_TONE);
            }
        );
    }

    boolean canSendTones() {
        return !closed.get() && txOutputStream != null;
    }

    String callId() {
        return callId;
    }

    String mode() {
        return mode;
    }

    MediaGate mediaGate() {
        return mediaGate;
    }

    PhoneLineDuplexMonitor.LatencyMetricsSnapshot latencyMetricsSnapshot() {
        return duplexMonitor.snapshotMetrics();
    }

    /** True while this session has never had cellular ACTIVE activation requested or pipes started. */
    boolean wasNeverActivated() {
        return offerHandoff.wasNeverActivated() && !duplexPipesStarted;
    }

    boolean isPrewarmedOnly() {
        return wasNeverActivated() && !closed.get();
    }

    /**
     * Starts an immediately active native session (cellular call is already strictly {@code ACTIVE}).
     */
    void start() {
        long now = System.currentTimeMillis();
        offerHandoff.onCellularActive(now, closed);
        duplexMonitor.markCellularActive(now);
        if (closed.get() || workerExecutor.isShutdown()) return;
        try {
            workerExecutor.execute(this::runStartSequence);
        } catch (RejectedExecutionException ignored) {
            // Session was stopped concurrently before start executed.
        }
    }

    /**
     * Starts local-only signaling prewarm during cellular {@code RINGING} or armed {@code DIALING}.
     * Allocates control session, pre-binds Shizuku UserService (when in Shizuku mode), creates local
     * WebRTC peer, and gathers local SDP offer/ICE — WITHOUT calling {@code POST /v1/openai/calls}
     * and WITHOUT opening telephony audio pipes until {@link #activateMedia()} is called strictly on
     * cellular {@code ACTIVE}.
     */
    void startPrewarm() {
        long now = System.currentTimeMillis();
        mediaGate.beginPrewarm(now);
        duplexMonitor.markPrewarmStarted(now);
        if (closed.get() || workerExecutor.isShutdown()) return;
        try {
            workerExecutor.execute(this::runStartSequence);
        } catch (RejectedExecutionException ignored) {
            // Session was stopped concurrently before prewarm executed.
        }
    }

    /**
     * Promotes a locally prewarmed session strictly when cellular call state transitions to
     * {@code ACTIVE}: transitions {@link MediaGate} BEFORE publishing activation so concurrent
     * offer completion never observes a pre-active gate, then submits the already-gathered SDP
     * offer to {@code POST /v1/openai/calls}.
     */
    void activateMedia() {
        long now = System.currentTimeMillis();
        SecureCredentialPlugin.DeviceConfig cfg = null;
        String sid = null;
        int epoch = -1;
        String offerSdp = null;
        NativePhoneRtcPeer peer = null;
        synchronized (stateLock) {
            if (closed.get()) return;
            duplexMonitor.markCellularActive(now);
            offerSdp = offerHandoff.onCellularActive(now, closed);
            if (offerSdp != null && prewarmedPeer != null) {
                cfg = prewarmedConfig;
                sid = sessionId;
                epoch = connectionEpoch;
                peer = prewarmedPeer;
            }
        }
        if (offerSdp != null && peer != null && !workerExecutor.isShutdown()) {
            final SecureCredentialPlugin.DeviceConfig finalCfg = cfg;
            final String finalSid = sid;
            final int finalEpoch = epoch;
            final String finalOfferSdp = offerSdp;
            final NativePhoneRtcPeer finalPeer = peer;
            try {
                workerExecutor.execute(() ->
                    exchangeSdpAndStartDuplex(finalCfg, finalSid, finalEpoch, finalOfferSdp, finalPeer)
                );
            } catch (RejectedExecutionException ignored) {
                // Session stopped concurrently.
            }
        }
    }

    /**
     * Follows whether the call has the line. On hold, nothing that this phone hears reaches the
     * assistant and nothing of hers reaches the phone at once. Its microphone and audio route go back
     * to the owner a moment later, and are taken again when the call is back. Never blocks. Returns
     * whether that changes anything.
     */
    boolean setOnHold(boolean onHold) {
        if (closed.get() || !mediaGate.setOnHold(onHold)) return false;
        Log.i(TAG, "Call " + callId + (onHold ? " is on hold" : " is back from hold"));
        if (onHold) {
            duplexMonitor.pause();
            txGate.clear();
        }
        try {
            workerExecutor.execute(this::followHold);
        } catch (RejectedExecutionException ignored) {
            // Session was stopped concurrently.
        }
        return true;
    }

    /** Lets the assistant know how it stands now, if that is news to her. */
    void tellHold() {
        synchronized (holdNews) {
            WebSocket socket = controlSocket;
            boolean isListening = isHoldUnderstood && socket != null && duplexPipesStarted;
            boolean onHold = mediaGate.isOnHold();
            if (!holdNews.isNews(onHold, isListening)) return;
            try {
                socket.send(buildPhoneHold(sessionId, connectionEpoch, onHold).toString());
            } catch (JSONException err) {
                Log.w(TAG, "Failed building phone hold message: " + err.getMessage());
            }
        }
    }

    /** What the assistant was told of a hold. */
    static final class HoldNews {
        private boolean isHoldTold;

        /**
         * A hold is no news before she takes part in the call. It becomes news then if it goes on.
         * What this returns true for counts as told.
         */
        boolean isNews(boolean onHold, boolean isListening) {
            if (!isListening || onHold == isHoldTold) return false;
            isHoldTold = onHold;
            return true;
        }
    }

    /** Runs on the worker, behind whatever attaches the pipes. */
    private void followHold() {
        if (closed.get()) return;
        // Pipes that were open during a hold have the owner's call in them, also after its end.
        if (txOutputStream != null && !mediaGate.hasHadLineSince(pipesHoldChanges)) detachDuplexPipes();
        if (mediaGate.isOnHold()) return;
        if (txOutputStream != null || !duplexPipesStarted) {
            resumeMonitor();
            return;
        }
        try {
            String txStrategy = startDuplexPipes();
            if (closed.get()) return;
            if (txStrategy == null) throw new IllegalStateException("No audio service");
            if (isInConference) followConference();
            resumeMonitor();
            if (listener != null) listener.onDuplexActive(callId, mode, txStrategy);
        } catch (Throwable err) {
            Log.w(TAG, "Failed attaching native duplex pipes after a hold: " + err.getMessage());
            duplexMonitor.onNativeAudioAttachFailed(System.currentTimeMillis());
            stop("duplex_start_failed");
        }
    }

    /** Whoever merges the calls wants everybody to hear each other, so the owner is not muted then. */
    void setInConference(boolean nextInConference) {
        if (closed.get() || isInConference == nextInConference) return;
        isInConference = nextInConference;
        try {
            workerExecutor.execute(this::followConference);
        } catch (RejectedExecutionException ignored) {
            // Session was stopped concurrently.
        }
    }

    /** Opening the pipes mutes the owner, and so does the end of a conference. */
    private void followConference() {
        AudioManager audio = appContext.getSystemService(AudioManager.class);
        if (closed.get() || txOutputStream == null || audio == null) return;
        if (audio.isMicrophoneMute() == isInConference) audio.setMicrophoneMute(!isInConference);
        // The end of the session can have given the microphone back just before that.
        if (closed.get()) audio.setMicrophoneMute(false);
    }

    private void resumeMonitor() {
        duplexMonitor.resume(System.currentTimeMillis());
        // The next hold can have begun meanwhile.
        if (mediaGate.isOnHold()) duplexMonitor.pause();
    }

    /** Gives microphone and audio route back. The connection to the voice and the audio service stay. */
    private void detachDuplexPipes() {
        final InputStream rxIn;
        final OutputStream txOut;
        final PhoneLineNativeAudioEngine engine;
        final IPhoneLineNativeAudioService service;
        synchronized (stateLock) {
            rxIn = rxInputStream;
            rxInputStream = null;
            txOut = txOutputStream;
            txOutputStream = null;
            engine = localEngine;
            localEngine = null;
            service = shizukuService;
        }
        // The engine goes first. One that finds its pipes closed stops itself later, and that could
        // hit the next start.
        if (engine != null) engine.stop();
        teardownShizukuResources(service, null, null, false);
        closeQuietly(rxIn);
        closeQuietly(txOut);
    }

    /** Cleanly aborts a prewarmed session before cellular {@code ACTIVE} without opening media. */
    void abortPrewarm(String reason) {
        mediaGate.abortBeforeActive(reason);
        stop(reason);
    }

    /** Notifies the active duplex monitor immediately when the Shizuku binder dies mid-call. */
    void notifyShizukuBinderDead() {
        if (closed.get()) return;
        if (duplexPipesStarted && PhoneLineNativeAudioCapability.MODE_SHIZUKU.equals(mode)) {
            duplexMonitor.onShizukuBinderDied(System.currentTimeMillis());
        }
    }

    /**
     * Non-blocking session teardown safe to invoke on Android's {@code InCallService} main looper.
     * Closes local pipe FDs and WebSocket immediately, schedules WebRTC disposal on main looper,
     * and offloads all blocking native engine / Shizuku Binder / HTTP teardown to
     * {@link #TEARDOWN_EXECUTOR}.
     */
    void stop(String reason) {
        stopInternal(reason, false, 0L);
    }

    /**
     * Take-over session teardown: forces physical mic unmute and {@code clearCommunicationDevice()}
     * inside the owning audio process ({@code uid 2000}/{@code uid 0} Shizuku or {@code priv_app})
     * and synchronously awaits audio/Shizuku teardown completion (bounded by {@code awaitTimeoutMs}).
     */
    void stopForTakeOver(String reason, long awaitTimeoutMs) {
        stopInternal(reason, true, Math.max(0L, awaitTimeoutMs));
    }

    private void stopInternal(String reason, boolean forceUnmute, long awaitTimeoutMs) {
        if (closed.compareAndSet(false, true)) {
            String finalReason = (reason == null || reason.isBlank()) ? "stopped" : reason;
            mediaGate.close(finalReason);
            PhoneLineDuplexMonitor.LatencyMetricsSnapshot finalMetrics =
                duplexPipesStarted ? duplexMonitor.snapshotMetrics() : null;
            duplexMonitor.stop();

            final InputStream rxIn;
            final OutputStream txOut;
            final Thread writer;
            final PhoneLineNativeAudioEngine engine;
            final IPhoneLineNativeAudioService svc;
            final Shizuku.UserServiceArgs args;
            final ServiceConnection conn;
            final NativePhoneRtcPeer peer;
            final WebSocket ws;
            final String sid;
            final int epoch;
            final boolean shouldDeleteCall;

            synchronized (stateLock) {
                rxIn = this.rxInputStream;
                this.rxInputStream = null;
                txOut = this.txOutputStream;
                this.txOutputStream = null;
                writer = this.txWriterThread;
                this.txWriterThread = null;
                engine = this.localEngine;
                this.localEngine = null;
                svc = this.shizukuService;
                this.shizukuService = null;
                args = this.shizukuArgs;
                this.shizukuArgs = null;
                conn = this.shizukuConnection;
                this.shizukuConnection = null;
                peer = this.rtcPeer;
                this.rtcPeer = null;
                ws = this.controlSocket;
                this.controlSocket = null;
                sid = this.sessionId;
                epoch = this.connectionEpoch;
                shouldDeleteCall = this.openAiCallCreated && sid != null && epoch > 0;
                this.openAiCallCreated = false;
            }

            // 1. Immediately unblock RX AudioBufferCallback and TX writer thread without blocking caller.
            closeQuietly(rxIn);
            closeQuietly(txOut);
            txGate.clear();
            if (writer != null) {
                writer.interrupt();
            }
            if (ws != null) {
                closeWebSocketQuietly(ws);
            }

            // 2. Dispose WebRTC peer on main looper.
            if (peer != null) {
                mainHandler.post(peer::closeCleanly);
            }

            // 3. Offload all blocking teardown (engine thread joins, Binder IPC, HTTP DELETE) to background.
            if (engine != null || svc != null || (args != null && conn != null)
                    || microphone.isTaken() || shouldDeleteCall) {
                TEARDOWN_EXECUTOR.execute(() -> {
                    try {
                        if (engine != null) {
                            try {
                                engine.stop(forceUnmute, appContext);
                            } catch (Throwable ignored) {
                                // Best-effort cleanup.
                            }
                        }
                        teardownShizukuResources(svc, args, conn, forceUnmute);
                    } finally {
                        audioTeardownDone.countDown();
                    }
                    if (shouldDeleteCall) {
                        deleteOpenAiCallQuietly(sid, epoch);
                    }
                });
            } else {
                audioTeardownDone.countDown();
            }

            workerExecutor.shutdownNow();
            if (finalMetrics != null && metricsNotified.compareAndSet(false, true) && listener != null) {
                listener.onLatencyMetrics(finalMetrics);
            }
            notifyEndedOnce(finalReason);
        }

        if (awaitTimeoutMs > 0L) {
            try {
                audioTeardownDone.await(awaitTimeoutMs, TimeUnit.MILLISECONDS);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private void runStartSequence() {
        try {
            if (closed.get()) return;
            if (!SecureCredentialPlugin.hasStoredEnrollment(appContext)) {
                stop("enrollment_required");
                return;
            }
            SecureCredentialPlugin.DeviceConfig config = SecureCredentialPlugin.config(appContext, pairing);

            // 1. Open /v1/control WS and allocate the phone_call session BEFORE starting cellular
            //    VOICE_DOWNLINK pumping so pipes never accumulate ~680 ms of stale audio during
            //    WS/ICE/OpenAI signaling setup.
            SessionAck ack = openControlSession(config);
            if (closed.get() || ack == null) {
                stop("control_session_failed");
                return;
            }
            synchronized (stateLock) {
                if (closed.get()) return;
                this.sessionId = ack.sessionId;
                this.connectionEpoch = ack.connectionEpoch;
                this.ownerSpeech = ack.ownerSpeech;
                this.isHoldUnderstood = ack.phoneHold;
            }
            duplexMonitor.setSessionId(ack.sessionId);

            // 2. When using Shizuku, pre-bind the UserService during local prewarm (without
            //    starting telephony audio) so pickup skips Binder bind latency.
            if (PhoneLineNativeAudioCapability.MODE_SHIZUKU.equals(mode) && !closed.get()) {
                try {
                    bindShizukuService();
                } catch (Throwable bindErr) {
                    Log.w(TAG, "Shizuku pre-bind failed; will retry on ACTIVE: " + bindErr.getMessage());
                }
            }

            // 3. Create OpenAiRtcPeer on main looper and gather local SDP offer + ICE candidates.
            //    POST /v1/openai/calls is deferred strictly until cellular ACTIVE!
            mainHandler.post(() -> startWebRtcPeer(config, ack.sessionId, ack.connectionEpoch));
        } catch (Throwable err) {
            Log.w(TAG, "Native phone-line session start failed: " + err.getMessage());
            stop("start_error: " + err.getMessage());
        }
    }

    private record BoundShizuku(
        IPhoneLineNativeAudioService service,
        Shizuku.UserServiceArgs args,
        ServiceConnection connection
    ) {}

    private String startDuplexPipes() throws Exception {
        if (closed.get()) return null;
        int holdChanges = mediaGate.holdChanges();
        ParcelFileDescriptor[] rxPipe = ParcelFileDescriptor.createPipe();
        ParcelFileDescriptor[] txPipe = ParcelFileDescriptor.createPipe();
        ParcelFileDescriptor rxRead = rxPipe[0];
        ParcelFileDescriptor rxWrite = rxPipe[1];
        ParcelFileDescriptor txRead = txPipe[0];
        ParcelFileDescriptor txWrite = txPipe[1];

        InputStream rxIn = null;
        OutputStream txOut = null;
        try {
            rxIn = new ParcelFileDescriptor.AutoCloseInputStream(rxRead);
            txOut = new ParcelFileDescriptor.AutoCloseOutputStream(txWrite);

            if (PhoneLineNativeAudioCapability.MODE_PRIV_APP.equals(mode)) {
                PhoneLineNativeAudioEngine engine = new PhoneLineNativeAudioEngine();
                PhoneLineNativeAudioEngine.StartResult result = engine.start(
                    appContext,
                    new ParcelFileDescriptor.AutoCloseOutputStream(rxWrite),
                    new ParcelFileDescriptor.AutoCloseInputStream(txRead),
                    SAMPLE_RATE,
                    allowBluetoothListenIn
                );
                if (!result.ok()) {
                    throw new IllegalStateException(
                        result.error() != null ? result.error() : "priv_app duplex start failed"
                    );
                }
                boolean alreadyClosed;
                synchronized (stateLock) {
                    alreadyClosed = closed.get();
                    if (!alreadyClosed) {
                        this.localEngine = engine;
                        publishPipesLocked(rxIn, txOut, holdChanges);
                    }
                }
                if (alreadyClosed) {
                    try {
                        engine.stop();
                    } catch (Throwable ignored) {
                        // Best-effort cleanup after concurrent stop().
                    }
                    closeQuietly(rxIn);
                    closeQuietly(txOut);
                    return null;
                }
                return result.txStrategy();
            }

            if (PhoneLineNativeAudioCapability.MODE_SHIZUKU.equals(mode)) {
                BoundShizuku bound = getOrBindShizukuService();
                if (bound == null || closed.get()) {
                    closeQuietly(rxWrite);
                    closeQuietly(txRead);
                    closeQuietly(rxIn);
                    closeQuietly(txOut);
                    if (bound != null) {
                        teardownShizukuResources(bound.service(), bound.args(), bound.connection(), false);
                    }
                    return null;
                }
                String rawJson;
                microphone.take();
                try {
                    rawJson = bound.service().startDuplex(
                        rxWrite,
                        txRead,
                        SAMPLE_RATE,
                        allowBluetoothListenIn
                    );
                } catch (Exception err) {
                    // A stop that was faster than this start has given it back already.
                    microphone.take();
                    microphone.giveBack(false, this::unmuteOwner);
                    throw err;
                } finally {
                    // Binder duplicated the remote FDs; close our local copies of the remote ends.
                    closeQuietly(rxWrite);
                    closeQuietly(txRead);
                }
                JSONObject res = new JSONObject(rawJson);
                if (!res.optBoolean("ok", false)) {
                    throw new IllegalStateException(res.optString("error", "Shizuku duplex start failed"));
                }
                boolean alreadyClosed;
                synchronized (stateLock) {
                    alreadyClosed = closed.get();
                    if (!alreadyClosed) {
                        publishPipesLocked(rxIn, txOut, holdChanges);
                    }
                }
                if (alreadyClosed) {
                    // The stop may have been faster than this start.
                    microphone.take();
                    teardownShizukuResources(bound.service(), bound.args(), bound.connection(), false);
                    closeQuietly(rxIn);
                    closeQuietly(txOut);
                    return null;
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
            if (rxIn != null) closeQuietly(rxIn);
            else closeQuietly(rxRead);
            if (txOut != null) closeQuietly(txOut);
            else closeQuietly(txWrite);
            throw err;
        }
    }

    private void publishPipesLocked(InputStream rxIn, OutputStream txOut, int holdChanges) {
        rxInputStream = rxIn;
        txOutputStream = txOut;
        pipesHoldChanges = holdChanges;
        drainedInitialRxBacklog.set(false);
    }

    /**
     * The owner's microphone while the audio service has it muted. Android keeps it muted when that
     * service dies, and nobody would see why the owner is not heard on their next call.
     */
    static final class BorrowedMicrophone {
        private boolean isTaken;

        synchronized void take() {
            isTaken = true;
        }

        synchronized boolean isTaken() {
            return isTaken;
        }

        /** Unmutes from here unless the service has confirmed that it did. */
        synchronized void giveBack(boolean isConfirmed, Runnable unmute) {
            if (isTaken && !isConfirmed) unmute.run();
            isTaken = false;
        }
    }

    private void unmuteOwner() {
        Log.w(TAG, "The audio service has gone, so the app unmutes the microphone");
        PhoneLineNativeAudioEngine.restoreForOwnerTakeOver(appContext);
    }

    private BoundShizuku getOrBindShizukuService() throws Exception {
        synchronized (stateLock) {
            if (shizukuService != null
                    && shizukuService.asBinder().pingBinder()
                    && shizukuArgs != null
                    && shizukuConnection != null) {
                return new BoundShizuku(shizukuService, shizukuArgs, shizukuConnection);
            }
        }
        return bindShizukuService();
    }

    private BoundShizuku bindShizukuService() throws Exception {
        if (closed.get()) return null;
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
                IPhoneLineNativeAudioService svc =
                    (binder != null && binder.pingBinder())
                        ? IPhoneLineNativeAudioService.Stub.asInterface(binder)
                        : null;
                boolean alreadyClosed;
                synchronized (stateLock) {
                    alreadyClosed = closed.get();
                    if (!alreadyClosed && svc != null) {
                        shizukuService = svc;
                    }
                }
                if (alreadyClosed) {
                    if (svc != null) {
                        TEARDOWN_EXECUTOR.execute(() -> teardownShizukuResources(svc, args, this, false));
                    }
                } else if (svc != null) {
                    ref.set(svc);
                }
                latch.countDown();
            }

            @Override
            public void onServiceDisconnected(ComponentName name) {
                synchronized (stateLock) {
                    shizukuService = null;
                }
                if (!closed.get()) {
                    if (duplexPipesStarted) {
                        duplexMonitor.onShizukuBinderDied(System.currentTimeMillis());
                    }
                    stop("shizuku_service_disconnected");
                }
            }
        };

        synchronized (stateLock) {
            if (closed.get()) return null;
            this.shizukuArgs = args;
            this.shizukuConnection = connection;
        }
        Shizuku.bindUserService(args, connection);

        if (!latch.await(SHIZUKU_BIND_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
            throw new IllegalStateException("Timed out binding Shizuku native audio UserService");
        }
        if (closed.get()) return null;
        IPhoneLineNativeAudioService bound = ref.get();
        if (bound == null) {
            throw new IllegalStateException("Shizuku native audio UserService binder unavailable");
        }
        return new BoundShizuku(bound, args, connection);
    }

    private void teardownShizukuResources(
        IPhoneLineNativeAudioService service,
        Shizuku.UserServiceArgs args,
        ServiceConnection conn,
        boolean forceUnmute
    ) {
        boolean isStopped = false;
        if (service != null) {
            try {
                if (forceUnmute) {
                    service.stopDuplexForTakeOver();
                } else {
                    service.stopDuplex();
                }
                isStopped = true;
            } catch (Throwable ignored) {
                // Service may already be gone.
            }
        }
        microphone.giveBack(isStopped, this::unmuteOwner);
        if (args != null && conn != null) {
            try {
                Shizuku.unbindUserService(args, conn, true);
            } catch (Throwable ignored) {
                // Ignore unbind failures on teardown.
            }
        }
    }

    private record SessionAck(
        String sessionId, int connectionEpoch, boolean ownerSpeech, boolean phoneHold
    ) {}

    static JSONObject buildPhoneHold(String sid, int epoch, boolean onHold) throws JSONException {
        return new JSONObject()
            .put("type", "client.phone-hold")
            .put("sessionId", sid)
            .put("connectionEpoch", epoch)
            .put("onHold", onHold);
    }

    static JSONObject buildControlStart(String allocatedSessionId, String callId, String callerNumber, String callDirection)
            throws JSONException {
        JSONObject start = new JSONObject();
        start.put("type", "start");
        start.put("ownerSpeech", 1);
        start.put("phoneHold", 1);
        start.put("sessionId", allocatedSessionId);
        start.put("provider", "openai");
        start.put("owner", "android");
        start.put("sessionChannel", "phone_call");
        if (callerNumber != null && !callerNumber.isBlank()) {
            start.put("callerNumber", callerNumber);
        }
        start.put("callDirection", callDirection);
        start.put("nativePhoneCallId", callId);
        return start;
    }

    private static Request controlRequest(SecureCredentialPlugin.DeviceConfig config) {
        String httpUrl = SecureCredentialPlugin.endpointFor(config, "/v1/control");
        String wsUrl = httpUrl
            .replaceFirst("^https://", "wss://")
            .replaceFirst("^http://", "ws://");
        return new Request.Builder()
            .url(wsUrl)
            .header("Authorization", "Bearer " + config.credential())
            .header("X-Client-Id", "android:" + config.deviceId())
            .header("X-Overseer-OpenAI-Dcid", Integer.toString(OPENAI_DATA_CHANNEL_ID))
            .build();
    }

    static JSONObject buildControlResume(String sessionId, int afterSequence, String callDirection)
            throws JSONException {
        return new JSONObject().put("type", "resume").put("sessionId", sessionId)
            .put("provider", "openai").put("owner", "android").put("sessionChannel", "phone_call")
            .put("callDirection", callDirection).put("afterSequence", afterSequence)
            .put("ownerSpeech", 1).put("phoneHold", 1).put("callUnderway", 1);
    }

    /**
     * The voice does not run over this connection, so a call that has begun goes on while it is opened
     * again. A phone that changes networks loses it, and a proxy can close it at any time.
     */
    private void lostControl(WebSocket lost, String reason) {
        synchronized (stateLock) {
            if (closed.get() || controlSocket != lost) return;
            if (openAiCallCreated) {
                long delay = Math.min(10_000L, 250L << Math.min(controlReopens++, 6));
                mainHandler.postDelayed(() -> {
                    try {
                        workerExecutor.execute(() -> reopenControl(lost));
                    } catch (RejectedExecutionException ignored) {
                        // The call ended meanwhile.
                    }
                }, delay);
                return;
            }
        }
        stop(reason);
    }

    private void reopenControl(WebSocket lost) {
        try {
            Request request = controlRequest(SecureCredentialPlugin.config(appContext, pairing));
            synchronized (stateLock) {
                if (closed.get() || controlSocket != lost) return;
                controlSocket = Clients.WS.newWebSocket(request, new ResumedControl());
            }
        } catch (Exception unpaired) {
            stop("control_ws_closed");
        }
    }

    private final class ResumedControl extends WebSocketListener {
        @Override public void onOpen(@NonNull WebSocket ws, @NonNull Response response) {
            try {
                ws.send(buildControlResume(sessionId, controlSequence, callDirection).toString());
            } catch (JSONException impossible) {
                throw new IllegalStateException(impossible);
            }
        }

        @Override public void onMessage(@NonNull WebSocket ws, @NonNull String text) {
            try {
                JSONObject msg = new JSONObject(text);
                noteSequence(msg);
                switch (msg.optString("type")) {
                    case "session" -> {
                        if (!msg.optString("sessionId").equals(sessionId)) return;
                        connectionEpoch = msg.getInt("connectionEpoch");
                        controlReopens = 0;
                        tellHold();
                    }
                    case "error" -> {
                        JSONObject error = msg.optJSONObject("error");
                        // The daemon no longer has this call, unless it is only busy.
                        if (error != null && "unavailable".equals(error.optString("code"))) ws.cancel();
                        else stop("control_ws_closed");
                    }
                    case "phone_call_ended" -> stop("daemon_phone_call_ended");
                    default -> {}
                }
            } catch (JSONException ignored) {
                // Ignore non-JSON frames.
            }
        }

        @Override public void onClosing(@NonNull WebSocket ws, int code, @NonNull String reason) {
            ws.close(1000, null);
        }

        @Override public void onClosed(@NonNull WebSocket ws, int code, @NonNull String reason) {
            lostControl(ws, "control_ws_closed");
        }

        @Override public void onFailure(@NonNull WebSocket ws, @NonNull Throwable t, Response response) {
            if (response != null && (response.code() == 401 || response.code() == 403)) stop("control_ws_failed");
            else lostControl(ws, "control_ws_failed");
        }
    }

    private void noteSequence(JSONObject msg) {
        JSONObject event = "event".equals(msg.optString("type")) ? msg.optJSONObject("event") : null;
        if (event != null) controlSequence = Math.max(controlSequence, event.optInt("sequence"));
    }

    private SessionAck openControlSession(SecureCredentialPlugin.DeviceConfig config) throws Exception {
        if (closed.get()) return null;
        String allocatedSessionId = "phone-line-native-" + UUID.randomUUID();
        Request request = controlRequest(config);

        CountDownLatch ackLatch = new CountDownLatch(1);
        AtomicReference<SessionAck> ackRef = new AtomicReference<>();
        AtomicReference<String> errorRef = new AtomicReference<>();

        WebSocket socket = Clients.WS.newWebSocket(request, new WebSocketListener() {
            @Override
            public void onOpen(@NonNull WebSocket ws, @NonNull Response response) {
                if (closed.get()) {
                    closeWebSocketQuietly(ws);
                    ackLatch.countDown();
                    return;
                }
                try {
                    JSONObject start = buildControlStart(allocatedSessionId, callId, callerNumber, callDirection);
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
                    noteSequence(msg);
                    String type = msg.optString("type", "");
                    if ("session".equals(type)
                            && allocatedSessionId.equals(msg.optString("sessionId", ""))) {
                        int epoch = msg.optInt("connectionEpoch", -1);
                        if (epoch > 0) {
                            ackRef.set(new SessionAck(
                                allocatedSessionId,
                                epoch,
                                Integer.valueOf(1).equals(msg.opt("ownerSpeech")),
                                Integer.valueOf(1).equals(msg.opt("phoneHold"))
                            ));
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
            public void onClosing(@NonNull WebSocket ws, int code, @NonNull String reason) {
                ws.close(1000, null);
            }

            @Override
            public void onClosed(@NonNull WebSocket ws, int code, @NonNull String reason) {
                if (ackLatch.getCount() > 0) {
                    errorRef.set("Control WebSocket closed before session ack");
                    ackLatch.countDown();
                } else {
                    lostControl(ws, "control_ws_closed");
                }
            }

            @Override
            public void onFailure(@NonNull WebSocket ws, @NonNull Throwable t, Response response) {
                if (ackLatch.getCount() > 0) {
                    errorRef.set("Control WebSocket failed: " + t.getMessage());
                    ackLatch.countDown();
                } else {
                    lostControl(ws, "control_ws_failed");
                }
            }
        });

        boolean alreadyClosed;
        synchronized (stateLock) {
            alreadyClosed = closed.get();
            if (!alreadyClosed) {
                this.controlSocket = socket;
            }
        }
        if (alreadyClosed) {
            closeWebSocketQuietly(socket);
            return null;
        }

        if (!ackLatch.await(CONTROL_ACK_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
            throw new IllegalStateException("Timed out waiting for control session ack");
        }
        if (closed.get()) return null;
        if (errorRef.get() != null) {
            throw new IllegalStateException(errorRef.get());
        }
        return ackRef.get();
    }

    private void startTxWriterThread() {
        Thread writer = new Thread(() -> {
            try {
                while (!closed.get()) {
                    byte[] frame = txGate.take();
                    OutputStream out = txOutputStream;
                    // Without pipes the call is on hold, or only just back.
                    if (out == null || !mediaGate.isMediaGateOpen()) continue;
                    try {
                        out.write(frame);
                        out.flush();
                    } catch (IOException err) {
                        if (out == txOutputStream && !mediaGate.isOnHold()) throw err;
                        continue;
                    }
                    double rms = PhoneLineDuplexMonitor.computePcm16Rms(frame, 0, frame.length);
                    duplexMonitor.onTxFrameWritten(frame.length, rms, System.currentTimeMillis());
                }
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            } catch (IOException err) {
                if (!closed.get()) {
                    duplexMonitor.onAudioTrackError(-32, System.currentTimeMillis());
                }
            }
        }, "overseer-native-call-tx-writer");
        writer.setDaemon(true);
        synchronized (stateLock) {
            if (closed.get()) return;
            this.txWriterThread = writer;
        }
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
            boolean alreadyClosed;
            synchronized (stateLock) {
                alreadyClosed = closed.get();
                if (!alreadyClosed) {
                    this.rtcPeer = peer;
                }
            }
            if (alreadyClosed) {
                peer.closeCleanly();
                return;
            }
            peer.startOffer(offerSdp -> {
                if (closed.get() || workerExecutor.isShutdown()) return;
                long readyAtMs = System.currentTimeMillis();
                duplexMonitor.markPrewarmReady(readyAtMs);
                boolean submitNow;
                synchronized (stateLock) {
                    if (closed.get()) return;
                    this.prewarmedConfig = config;
                    this.prewarmedPeer = peer;
                    submitNow = offerHandoff.onLocalOfferReady(offerSdp, readyAtMs, closed);
                }
                if (!submitNow) {
                    // S1: Stay strictly prewarmed locally without calling POST /v1/openai/calls until ACTIVE!
                    return;
                }
                try {
                    workerExecutor.execute(() -> exchangeSdpAndStartDuplex(config, sid, epoch, offerSdp, peer));
                } catch (RejectedExecutionException ignored) {
                    // Session stopped concurrently before SDP exchange could be scheduled.
                }
            });
        } catch (Throwable err) {
            Log.w(TAG, "Failed creating native WebRTC peer: " + err.getMessage());
            stop("webrtc_init_failed");
        }
    }

    private void exchangeSdpAndStartDuplex(
        SecureCredentialPlugin.DeviceConfig config,
        String sid,
        int epoch,
        String offerSdp,
        NativePhoneRtcPeer peer
    ) {
        if (closed.get() || !offerHandoff.isMediaActivationRequested()) return;
        try {
            if (!mediaGate.markOpenAiCallSubmitted()) {
                return;
            }
            JSONObject body = buildOpenAiCallCreatePayload(
                sid,
                epoch,
                offerSdp,
                callerNumber,
                callDirection
            );

            JSONObject response = SecureCredentialPlugin.executeRequest(
                Clients.HTTP,
                config,
                "/v1/openai/calls",
                "POST",
                body,
                MAX_SIGNALLING_RESPONSE_BYTES
            );

            boolean alreadyClosed;
            synchronized (stateLock) {
                alreadyClosed = closed.get();
                if (!alreadyClosed) {
                    this.openAiCallCreated = true;
                }
            }
            if (alreadyClosed) {
                TEARDOWN_EXECUTOR.execute(() -> deleteOpenAiCallQuietly(sid, epoch));
                return;
            }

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

            attachDuplexPipesAndOpenGate(peer, answerSdp);
        } catch (Throwable err) {
            Log.w(TAG, "Native phone-line SDP/duplex setup failed: " + err.getMessage());
            stop("sdp_exchange_failed");
        }
    }

    private void attachDuplexPipesAndOpenGate(NativePhoneRtcPeer peer, String answerSdp) {
        synchronized (stateLock) {
            if (closed.get() || !offerHandoff.isMediaActivationRequested() || duplexPipesStarted) {
                return;
            }
            duplexPipesStarted = true;
        }
        try {
            // Start native cellular duplex pipes strictly on cellular ACTIVE so VOICE_DOWNLINK
            // audio flows fresh into WebRTC without stale ringing bytes.
            // A call that is on hold by now gets them when it is back.
            boolean isOnHold = mediaGate.isOnHold();
            String txStrategy = isOnHold ? null : startDuplexPipes();
            if (closed.get() || (txStrategy == null && !isOnHold)) {
                duplexMonitor.onNativeAudioAttachFailed(System.currentTimeMillis());
                stop("duplex_start_failed");
                return;
            }

            long openedAtMs = System.currentTimeMillis();
            long requestedAt = offerHandoff.activeRequestedAtMs();
            long activeAnchor = requestedAt > 0L ? requestedAt : openedAtMs;
            mediaGate.openMediaOnActive(activeAnchor, openedAtMs);
            mediaGate.markTelephonyAudioOpened();
            duplexMonitor.markMediaGateOpened(openedAtMs);
            duplexMonitor.startWatchdog(PhoneLineDuplexMonitor.DEFAULT_WATCHDOG_POLL_MS);

            startTxWriterThread();
            if (isInConference) followConference();
            // It can have begun while her session was being made, when there was nobody to tell.
            tellHold();
            if (listener != null && !closed.get()) {
                listener.onDuplexActive(callId, mode, txStrategy);
            }
            if (!closed.get()) {
                mainHandler.post(() -> {
                    if (!closed.get()) {
                        peer.applyRemoteAnswer(answerSdp);
                    }
                });
            }
        } catch (Throwable err) {
            Log.w(TAG, "Failed attaching native duplex pipes on ACTIVE: " + err.getMessage());
            duplexMonitor.onNativeAudioAttachFailed(System.currentTimeMillis());
            stop("duplex_start_failed");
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
        int holdChanges = mediaGate.holdChanges();
        if (closed.get() || !mediaGate.allowCaptureToModel()) {
            zeroBuffer(buffer, capacity);
            if (!closed.get()) {
                sleepQuietly(10L);
            }
            return captureTimeNs;
        }
        InputStream in;
        synchronized (stateLock) {
            in = pipesHoldChanges == holdChanges ? rxInputStream : null;
        }
        if (in == null) {
            zeroBuffer(buffer, capacity);
            sleepQuietly(10L);
            return System.nanoTime();
        }

        if (drainedInitialRxBacklog.compareAndSet(false, true)) {
            drainStalePipeBytes(in, MAX_INITIAL_RX_BACKLOG_BYTES);
            if (heardKeys == null && Log.isLoggable(PhoneLineHeardKeys.LOG_TAG, Log.DEBUG)) {
                Log.d(PhoneLineHeardKeys.LOG_TAG, "Listening for keys");
                heardKeys = new PhoneLineHeardKeys(
                    SAMPLE_RATE, key -> Log.d(PhoneLineHeardKeys.LOG_TAG, key.toString())
                );
            }
        }

        byte[] chunk = new byte[capacity];
        int offset = 0;
        try {
            while (!closed.get() && offset < capacity) {
                int n = in.read(chunk, offset, capacity - offset);
                if (n < 0) {
                    if (isStillRead(in)) {
                        duplexMonitor.onAudioRecordError(-32, System.currentTimeMillis());
                    }
                    break;
                }
                offset += n;
            }
        } catch (IOException ignored) {
            if (isStillRead(in)) {
                duplexMonitor.onAudioRecordError(-32, System.currentTimeMillis());
            }
        }
        if (!mediaGate.hasHadLineSince(holdChanges)) {
            // Another call came in front while this was read. It can be behind hers again by now.
            zeroBuffer(buffer, capacity);
            return System.nanoTime();
        }
        if (offset > 0) {
            if (heardKeys != null) heardKeys.accept(chunk, offset);
            double rms = PhoneLineDuplexMonitor.computePcm16Rms(chunk, 0, offset);
            OwnerSpeech event = duplexMonitor.onRxFrame(offset, rms, System.currentTimeMillis());
            if (ownerSpeech && event != null) mainHandler.post(() -> {
                WebSocket socket = controlSocket;
                if (!closed.get() && socket != null && mediaGate.allowCaptureToModel())
                    socket.send(OwnerSpeechCapture.frame(sessionId, connectionEpoch, event).toString());
            });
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

    /** The end of a pipe is an error only as long as nobody has put it away. */
    private boolean isStillRead(InputStream in) {
        return !closed.get() && in == rxInputStream && !mediaGate.isOnHold();
    }

    private void drainStalePipeBytes(InputStream in, int maxKeepBytes) {
        try {
            int available = in.available();
            int toDrain = (available - maxKeepBytes) & ~1;
            if (toDrain <= 0) return;
            byte[] discard = new byte[Math.min(toDrain, 4096)];
            int remaining = toDrain;
            while (remaining > 0 && !closed.get()) {
                int n = in.read(discard, 0, Math.min(remaining, discard.length));
                if (n <= 0) break;
                remaining -= n;
            }
        } catch (IOException ignored) {
            // Non-fatal: pipe may not report available bytes or may have closed.
        }
    }

    /**
     * Remote OpenAI WebRTC audio sink: downmixes/resamples decoded PCM16 to 48 kHz mono,
     * applies soft-limited {@code outputGainDb}, and pushes onto the bounded TX pipe queue.
     */
    private final AudioTrackSink remoteAudioSink = this::onRemoteAudioData;

    private void onRemoteAudioData(
        ByteBuffer audioData,
        int bitsPerSample,
        int sampleRate,
        int numberOfChannels,
        int numberOfFrames,
        long absoluteCaptureTimestampMs
    ) {
        if (closed.get()
                || !mediaGate.allowPlaybackToTelephony()
                || txGate.isDtmfActive()
                || bitsPerSample != 16
                || numberOfFrames <= 0
                || numberOfChannels <= 0) {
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

        duplexMonitor.onTxFrameQueued(System.currentTimeMillis());
        txGate.offerTtsFrame(pcm48kBytes, closed);
    }

    private void deleteOpenAiCallQuietly(String sid, int epoch) {
        try {
            SecureCredentialPlugin.DeviceConfig config = SecureCredentialPlugin.config(appContext, pairing);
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

    private static void closeWebSocketQuietly(WebSocket ws) {
        if (ws == null) return;
        try {
            ws.close(1000, "call_ended");
        } catch (Throwable ignored) {
            // Ignore close errors.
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
        // Retain strong references to remote AudioTrack wrappers by track ID until closeCleanly(),
        // and NEVER call peer.getReceivers() (which disposes prior wrappers and removes sinks in
        // libwebrtc 150.x).
        private final Map<String, AudioTrack> attachedTracksById = new HashMap<>();

        NativePhoneRtcPeer(Handler main, JavaAudioDeviceModule adm) {
            super(main, true);
            this.adm = adm;
        }

        @Override
        protected boolean useNativeRemoteTrackVolume() {
            // Output gain is applied with soft-limiting in Java inside remoteAudioSink while the
            // physical speaker stays muted; opting out avoids peer.getReceivers() sink disposal.
            return false;
        }

        void startOffer(java.util.function.Consumer<String> onOffer) {
            open(adm, false, true, true, onOffer);
            // Re-assert handset speaker mute after OpenAiRtcPeer.open() calls setAudio(true, true)
            // so physical speaker/earpiece stays silent while remote AudioTrackSink stays active.
            adm.setSpeakerMute(true);
        }

        void applyRemoteAnswer(String answerSdp) {
            if (closed.get() || peer == null) return;
            acceptAnswer(answerSdp, remoteSdp -> adm.setSpeakerMute(true));
        }

        void closeCleanly() {
            for (AudioTrack track : attachedTracksById.values()) {
                try {
                    track.removeSink(remoteAudioSink);
                } catch (Throwable ignored) {
                    // Ignore sink removal failures on teardown.
                }
            }
            attachedTracksById.clear();
            dispose();
        }

        private void attachAudioTrack(MediaStreamTrack track) {
            if (closed.get() || !(track instanceof AudioTrack audioTrack)) return;
            String id = audioTrack.id();
            String key = (id != null && !id.isEmpty())
                ? id
                : ("track-" + System.identityHashCode(audioTrack));
            if (attachedTracksById.containsKey(key)) return;
            attachedTracksById.put(key, audioTrack);
            audioTrack.addSink(remoteAudioSink);
        }

        @Override
        public void onAddStream(MediaStream stream) {
            super.onAddStream(stream);
            List<AudioTrack> tracks =
                (stream != null && stream.audioTracks != null)
                    ? new ArrayList<>(stream.audioTracks)
                    : List.of();
            post(() -> {
                adm.setSpeakerMute(true);
                for (AudioTrack track : tracks) {
                    attachAudioTrack(track);
                }
            });
        }

        @Override
        public void onTrack(RtpTransceiver incoming) {
            super.onTrack(incoming);
            if (incoming == null) return;
            RtpReceiver receiver = incoming.getReceiver();
            MediaStreamTrack track = receiver != null ? receiver.track() : null;
            post(() -> {
                adm.setSpeakerMute(true);
                attachAudioTrack(track);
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
            if (state == PeerConnection.PeerConnectionState.CONNECTED) {
                duplexMonitor.markMediaConnected(System.currentTimeMillis());
            }
            if (state == PeerConnection.PeerConnectionState.FAILED
                    || state == PeerConnection.PeerConnectionState.CLOSED) {
                stop("webrtc_connection_" + state.name());
            }
        }

        @Override
        protected void onText(String message) {
            // Detect assistant playback interruption events on the OpenAI data channel for accurate
            // barge-in latency metrics without retaining any audio or transcript content.
            if (message == null || message.isEmpty()) return;
            try {
                JSONObject event = new JSONObject(message);
                String type = event.optString("type", "");
                if ("input_audio_buffer.speech_started".equals(type)
                        || "response.cancelled".equals(type)
                        || "output_audio_buffer.stopped".equals(type)
                        || "output_audio_buffer.cleared".equals(type)) {
                    duplexMonitor.onAssistantPlaybackStopped(System.currentTimeMillis());
                }
            } catch (JSONException ignored) {
                // Ignore non-JSON control messages.
            }
        }
    }
}
