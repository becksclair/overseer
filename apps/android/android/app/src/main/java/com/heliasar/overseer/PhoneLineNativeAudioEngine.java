package com.heliasar.overseer;

import android.annotation.SuppressLint;
import android.content.AttributionSource;
import android.content.Context;
import android.content.ContextWrapper;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Process;
import android.util.Log;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Hardware-verified native cellular duplex audio engine shared by BOTH direct {@code priv-app}
 * in-process execution and Shizuku {@code UserService} ({@code uid 2000}) execution.
 *
 * Verified cross-OEM audio routing rules (MediaTek Android 16 + Qualcomm Samsung Android 17):
 * - TX primary ({@code usage_media_incall_music}): {@code AudioAttributes.USAGE_MEDIA} +
 *   {@code CONTENT_TYPE_MUSIC}, 48 kHz PCM16, {@code setPreferredDevice(TYPE_TELEPHONY sink)},
 *   matching {@code telephonyOut}'s stereo/mono channel support (L=R duplicate when stereo).
 * - TX fallback ({@code usage_call_assistant}): if primary throws OR {@code getRoutedDevice()}
 *   is not {@code TYPE_TELEPHONY}, falls back to {@code setSystemUsage(USAGE_CALL_ASSISTANT)} +
 *   {@code CONTENT_TYPE_SPEECH} + {@code setPreferredDevice(TYPE_TELEPHONY sink)}.
 * - RX: {@code AudioRecord} with {@code MediaRecorder.AudioSource.VOICE_DOWNLINK} (3), 48 kHz
 *   mono PCM16, {@code setPreferredDevice(TYPE_TELEPHONY source)} (digital-zero self-echo).
 * - Physical microphone is muted via {@code AudioManager.setMicrophoneMute(true)} during active
 *   duplex and ALWAYS restored to {@code prevMute} on stop/error/hangup.
 * - Strict zero-audio-retention: streams live PCM in memory pipes only; never writes audio to disk.
 */
final class PhoneLineNativeAudioEngine {
    private static final String TAG = "PhoneLineNativeAudio";

    static final int DEFAULT_SAMPLE_RATE = 48_000;
    static final int FRAME_MS = 10;
    static final int FRAME_SAMPLES_48K = 480;
    static final int FRAME_BYTES_48K_MONO = FRAME_SAMPLES_48K * 2;

    static final String TX_STRATEGY_MEDIA_INCALL_MUSIC = "usage_media_incall_music";
    static final String TX_STRATEGY_CALL_ASSISTANT = "usage_call_assistant";

    // Mirrors of Android AudioDeviceInfo / AudioFormat / Process constants for pure JVM unit tests.
    static final int AUDIO_DEVICE_TYPE_BUILTIN_EARPIECE = 1;
    static final int AUDIO_DEVICE_TYPE_BLUETOOTH_SCO = 7;
    static final int AUDIO_DEVICE_TYPE_TELEPHONY = 18;
    static final int AUDIO_DEVICE_TYPE_BLE_HEADSET = 26;
    static final int CHANNEL_OUT_MONO_MASK = 4;
    static final int CHANNEL_OUT_STEREO_MASK = 12;
    static final int UID_ROOT = 0;
    static final int UID_SHELL = 2000;

    record CommunicationDeviceCandidate(int id, int type, String productName) {}

    record BluetoothRoutingDecision(
        boolean shouldSwitch,
        int targetDeviceId,
        int targetDeviceType,
        String reason
    ) {
        static BluetoothRoutingDecision keep(String reason) {
            return new BluetoothRoutingDecision(false, -1, 0, reason);
        }

        static BluetoothRoutingDecision switchTo(int id, int type, String reason) {
            return new BluetoothRoutingDecision(true, id, type, reason);
        }
    }

    static boolean isBluetoothCommunicationDeviceType(int deviceType) {
        return deviceType == AUDIO_DEVICE_TYPE_BLUETOOTH_SCO
            || deviceType == AUDIO_DEVICE_TYPE_BLE_HEADSET;
    }

    /**
     * Pure-Java Bluetooth listen-in communication routing policy:
     * - {@code allowBluetoothListenIn == false} (default): explicitly routes communication audio
     *   to {@code TYPE_BUILTIN_EARPIECE} so Galaxy Buds / Wear OS watch are not hijacked.
     * - {@code allowBluetoothListenIn == true}: preserves an active Bluetooth route or selects a
     *   connected Bluetooth SCO / BLE headset so the owner can passively listen in.
     */
    static BluetoothRoutingDecision planCommunicationDeviceRoute(
        boolean allowBluetoothListenIn,
        CommunicationDeviceCandidate currentDevice,
        java.util.List<CommunicationDeviceCandidate> availableDevices
    ) {
        java.util.List<CommunicationDeviceCandidate> devices =
            availableDevices != null ? availableDevices : java.util.List.of();

        if (!allowBluetoothListenIn) {
            if (currentDevice != null
                    && currentDevice.type() == AUDIO_DEVICE_TYPE_BUILTIN_EARPIECE) {
                return BluetoothRoutingDecision.keep("already_earpiece");
            }
            for (CommunicationDeviceCandidate candidate : devices) {
                if (candidate != null && candidate.type() == AUDIO_DEVICE_TYPE_BUILTIN_EARPIECE) {
                    return BluetoothRoutingDecision.switchTo(
                        candidate.id(),
                        candidate.type(),
                        "block_bluetooth_route_to_earpiece"
                    );
                }
            }
            return BluetoothRoutingDecision.keep("earpiece_unavailable");
        }

        if (currentDevice != null && isBluetoothCommunicationDeviceType(currentDevice.type())) {
            return BluetoothRoutingDecision.keep("keep_bluetooth_route");
        }
        CommunicationDeviceCandidate bleHeadset = null;
        CommunicationDeviceCandidate scoHeadset = null;
        for (CommunicationDeviceCandidate candidate : devices) {
            if (candidate == null) continue;
            if (candidate.type() == AUDIO_DEVICE_TYPE_BLE_HEADSET && bleHeadset == null) {
                bleHeadset = candidate;
            } else if (candidate.type() == AUDIO_DEVICE_TYPE_BLUETOOTH_SCO && scoHeadset == null) {
                scoHeadset = candidate;
            }
        }
        CommunicationDeviceCandidate preferredBt = bleHeadset != null ? bleHeadset : scoHeadset;
        if (preferredBt != null) {
            return BluetoothRoutingDecision.switchTo(
                preferredBt.id(),
                preferredBt.type(),
                "select_bluetooth_listen_in"
            );
        }
        return BluetoothRoutingDecision.keep("no_bluetooth_device");
    }

    private static final double SOFT_LIMIT_KNEE = 0.85;
    private static final double INT16_SCALE = 32_768.0;
    private static final int USAGE_CALL_ASSISTANT_FALLBACK = 17;

    interface RxReader {
        int read(byte[] buffer, int offset, int length);
    }

    interface TxCandidate {
        int routedDeviceType();
        void release();
    }

    interface TxOpener<T extends TxCandidate> {
        T open(String strategy) throws Exception;
    }

    record TxSelection<T extends TxCandidate>(String strategy, T track) {}

    record StartResult(boolean ok, String txStrategy, int txChannels, String error) {
        static StartResult success(String txStrategy, int txChannels) {
            return new StartResult(true, txStrategy, txChannels, null);
        }

        static StartResult failure(String error) {
            return new StartResult(false, null, 0, error);
        }
    }

    private final Object lifecycleLock = new Object();
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean muteRestored = new AtomicBoolean(true);
    private final AtomicBoolean commRouteRestored = new AtomicBoolean(true);

    private AudioManager activeAudioManager;
    private boolean prevMicMute;
    private boolean commRouteModified;
    private AudioDeviceInfo prevCommDevice;
    private AudioTrack activeTxTrack;
    private AudioRecord activeRxRecord;
    private OutputStream activeRxOut;
    private InputStream activeTxIn;
    private Thread rxThread;
    private Thread txThread;
    private volatile String activeTxStrategy;

    String activeTxStrategy() {
        return activeTxStrategy;
    }

    boolean isRunning() {
        return running.get();
    }

    /**
     * Pure-Java TX channel selection matching {@code telephonyOut}'s supported masks/counts:
     * opens stereo (2 ch) whenever stereo is supported or mono is not advertised (e.g. Qualcomm
     * {@code incall_music_uplink}); otherwise opens mono (1 ch).
     */
    static int selectTxChannelCount(int[] supportedChannelMasks, int[] supportedChannelCounts) {
        boolean hasMono = false;
        boolean hasStereo = false;
        if (supportedChannelCounts != null) {
            for (int count : supportedChannelCounts) {
                if (count == 2) hasStereo = true;
                if (count == 1) hasMono = true;
            }
        }
        if (supportedChannelMasks != null) {
            for (int mask : supportedChannelMasks) {
                if (mask == CHANNEL_OUT_STEREO_MASK) hasStereo = true;
                if (mask == CHANNEL_OUT_MONO_MASK) hasMono = true;
            }
        }
        if (hasStereo) return 2;
        if (hasMono) return 1;
        // When a device reports empty arrays, prefer mono unless stereo was explicitly advertised.
        return 1;
    }

    /**
     * Duplicates mono PCM16 LE samples into interleaved stereo PCM16 LE (L = R).
     * Returns the number of stereo bytes written into {@code outStereo}.
     */
    static int upmixMonoToStereoPcm16(byte[] mono, int monoLength, byte[] outStereo) {
        if (mono == null || outStereo == null || monoLength < 2) return 0;
        int sampleCount = Math.min(monoLength / 2, outStereo.length / 4);
        for (int i = 0; i < sampleCount; i++) {
            byte lo = mono[i * 2];
            byte hi = mono[i * 2 + 1];
            int outOffset = i * 4;
            outStereo[outOffset] = lo;
            outStereo[outOffset + 1] = hi;
            outStereo[outOffset + 2] = lo;
            outStereo[outOffset + 3] = hi;
        }
        return sampleCount * 4;
    }

    /** Downmixes interleaved multi-channel PCM16 LE bytes to mono {@code short[]} samples. */
    static short[] downmixToMonoPcm16(byte[] interleaved, int length, int channelCount) {
        if (interleaved == null || length < 2) return new short[0];
        int channels = Math.max(1, channelCount);
        int frameBytes = channels * 2;
        int frameCount = length / frameBytes;
        short[] mono = new short[frameCount];
        for (int frame = 0; frame < frameCount; frame++) {
            int sum = 0;
            int base = frame * frameBytes;
            for (int ch = 0; ch < channels; ch++) {
                int lo = interleaved[base + ch * 2] & 0xFF;
                int hi = interleaved[base + ch * 2 + 1];
                short sample = (short) ((hi << 8) | lo);
                sum += sample;
            }
            int averaged = Math.round((float) sum / channels);
            mono[frame] = clampInt16(averaged);
        }
        return mono;
    }

    /** Linear-interpolation resampler for mono PCM16 frames (pass-through when rates match). */
    static short[] resampleMonoPcm16(short[] input, int inputLength, int inputRate, int outputRate) {
        if (input == null || inputLength <= 0 || inputRate <= 0 || outputRate <= 0) {
            return new short[0];
        }
        int len = Math.min(inputLength, input.length);
        if (inputRate == outputRate) {
            short[] copy = new short[len];
            System.arraycopy(input, 0, copy, 0, len);
            return copy;
        }
        int outLen = Math.max(1, (int) Math.round((double) len * outputRate / inputRate));
        short[] out = new short[outLen];
        double ratio = (double) inputRate / outputRate;
        for (int i = 0; i < outLen; i++) {
            double srcPos = i * ratio;
            int idx0 = (int) Math.floor(srcPos);
            int idx1 = Math.min(idx0 + 1, len - 1);
            if (idx0 >= len) {
                idx0 = len - 1;
                idx1 = len - 1;
            }
            double frac = srcPos - idx0;
            double interpolated = input[idx0] * (1.0 - frac) + input[idx1] * frac;
            out[i] = clampInt16((int) Math.round(interpolated));
        }
        return out;
    }

    /**
     * Applies dB output gain with a smooth {@code tanh} soft-limiter knee above 0.85 full-scale
     * matching {@code packages/phone-line-bridge/src/wrtc-peer.ts}.
     */
    static short[] applySoftLimitedOutputGain(short[] samples, int length, double gainDb) {
        if (samples == null || length <= 0) return new short[0];
        int len = Math.min(length, samples.length);
        if (!Double.isFinite(gainDb) || gainDb == 0.0) {
            short[] copy = new short[len];
            System.arraycopy(samples, 0, copy, 0, len);
            return copy;
        }
        double linear = Math.pow(10.0, gainDb / 20.0);
        if (!Double.isFinite(linear) || Math.abs(linear - 1.0) < 1e-9) {
            short[] copy = new short[len];
            System.arraycopy(samples, 0, copy, 0, len);
            return copy;
        }
        short[] out = new short[len];
        double headroom = 1.0 - SOFT_LIMIT_KNEE;
        for (int i = 0; i < len; i++) {
            double scaled = (samples[i] / INT16_SCALE) * linear;
            double abs = Math.abs(scaled);
            double limited;
            if (abs <= SOFT_LIMIT_KNEE) {
                limited = scaled;
            } else {
                double excess = (abs - SOFT_LIMIT_KNEE) / headroom;
                limited = Math.signum(scaled) * (SOFT_LIMIT_KNEE + headroom * Math.tanh(excess));
            }
            out[i] = clampInt16((int) Math.round(limited * INT16_SCALE));
        }
        return out;
    }

    static byte[] shortsToPcm16LeBytes(short[] samples, int length) {
        int len = samples == null ? 0 : Math.min(length, samples.length);
        byte[] bytes = new byte[len * 2];
        for (int i = 0; i < len; i++) {
            short s = samples[i];
            bytes[i * 2] = (byte) (s & 0xFF);
            bytes[i * 2 + 1] = (byte) ((s >> 8) & 0xFF);
        }
        return bytes;
    }

    static short clampInt16(int value) {
        if (value > 32_767) return 32_767;
        if (value < -32_768) return -32_768;
        return (short) value;
    }

    /**
     * Pure-Java TX strategy selector: tries {@code usage_media_incall_music} first and falls back
     * to {@code usage_call_assistant} whenever opening fails OR the routed device is not
     * {@code TYPE_TELEPHONY}.
     */
    static <T extends TxCandidate> TxSelection<T> openTxWithFallback(TxOpener<T> opener) throws Exception {
        T primary = null;
        Exception primaryError = null;
        try {
            primary = opener.open(TX_STRATEGY_MEDIA_INCALL_MUSIC);
            if (primary != null && primary.routedDeviceType() == AUDIO_DEVICE_TYPE_TELEPHONY) {
                return new TxSelection<>(TX_STRATEGY_MEDIA_INCALL_MUSIC, primary);
            }
            if (primary != null) {
                primary.release();
                primary = null;
            }
        } catch (Exception err) {
            primaryError = err;
            if (primary != null) {
                try {
                    primary.release();
                } catch (Throwable ignored) {
                    // Best-effort cleanup of failed primary track.
                }
                primary = null;
            }
        }

        try {
            T fallback = opener.open(TX_STRATEGY_CALL_ASSISTANT);
            if (fallback == null) {
                throw new IllegalStateException("Fallback USAGE_CALL_ASSISTANT returned null track");
            }
            int routedType = fallback.routedDeviceType();
            if (routedType != AUDIO_DEVICE_TYPE_TELEPHONY) {
                try {
                    fallback.release();
                } catch (Throwable ignored) {
                    // Best-effort cleanup of misrouted fallback track.
                }
                throw new IllegalStateException(
                    "Fallback USAGE_CALL_ASSISTANT did not route to TYPE_TELEPHONY (got " + routedType + ")"
                );
            }
            return new TxSelection<>(TX_STRATEGY_CALL_ASSISTANT, fallback);
        } catch (Exception fallbackError) {
            if (primaryError != null) {
                fallbackError.addSuppressed(primaryError);
            }
            throw fallbackError;
        }
    }

    /**
     * Maps privileged Shizuku UIDs to their Android attribution package name:
     * {@code uid 2000} (ADB shell) -> {@code "com.android.shell"},
     * {@code uid 0} (Root Shizuku) -> {@code "android"},
     * normal app UIDs ({@code priv-app}) -> {@code null} (use app's own {@link Context}).
     */
    static String attributionPackageForUid(int uid) {
        if (uid == UID_SHELL) return "com.android.shell";
        if (uid == UID_ROOT) return "android";
        return null;
    }

    /**
     * Creates an attribution-fixed {@link Context} for AudioFlinger when running under
     * {@code uid 2000} (Shizuku ADB shell) or {@code uid 0} (Shizuku Root); returns the supplied
     * app context directly when running under the app's own UID ({@code priv-app} mode).
     */
    static Context resolveAudioContext(Context baseContext) throws Exception {
        int uid = Process.myUid();
        String targetPackage = attributionPackageForUid(uid);
        if (targetPackage == null) {
            if (baseContext == null) {
                throw new IllegalStateException("Context is required for priv-app native audio");
            }
            return baseContext;
        }
        Context anchor = baseContext;
        if (anchor == null) {
            Class<?> atClass = Class.forName("android.app.ActivityThread");
            Object at = atClass.getMethod("currentActivityThread").invoke(null);
            if (at == null) {
                at = atClass.getMethod("systemMain").invoke(null);
            }
            anchor = (Context) atClass.getMethod("getSystemContext").invoke(at);
        }
        Context pkgCtx = anchor.createPackageContext(targetPackage, Context.CONTEXT_IGNORE_SECURITY);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            final AttributionSource attributed = new AttributionSource.Builder(uid)
                .setPackageName(targetPackage)
                .build();
            return new ContextWrapper(pkgCtx) {
                @Override
                public String getPackageName() {
                    return targetPackage;
                }

                @Override
                public String getOpPackageName() {
                    return targetPackage;
                }

                @Override
                public AttributionSource getAttributionSource() {
                    return attributed;
                }
            };
        }
        return new ContextWrapper(pkgCtx) {
            @Override
            public String getPackageName() {
                return targetPackage;
            }

            @Override
            public String getOpPackageName() {
                return targetPackage;
            }
        };
    }

    /** Starts cellular RX ({@code VOICE_DOWNLINK}) and TX ({@code incall_music_uplink} / fallback) duplex. */
    @SuppressLint("MissingPermission")
    StartResult start(Context baseContext, OutputStream rxOut, InputStream txIn, int sampleRate) {
        return start(baseContext, rxOut, txIn, sampleRate, false);
    }

    /**
     * Starts cellular RX/TX duplex and applies the {@code allowBluetoothListenIn} communication
     * audio routing policy (blocking Bluetooth hijack when {@code false}, preserving/selecting
     * Bluetooth passive listen-in when {@code true}), always restoring on stop or failure.
     */
    @SuppressLint("MissingPermission")
    StartResult start(
        Context baseContext,
        OutputStream rxOut,
        InputStream txIn,
        int sampleRate,
        boolean allowBluetoothListenIn
    ) {
        int rate = sampleRate > 0 ? sampleRate : DEFAULT_SAMPLE_RATE;
        synchronized (lifecycleLock) {
            if (running.get()) {
                stopLocked(false, null);
            }
            Context audioCtx;
            AudioManager am;
            try {
                audioCtx = resolveAudioContext(baseContext);
                am = (AudioManager) audioCtx.getSystemService(Context.AUDIO_SERVICE);
                if (am == null) {
                    closeQuietly(rxOut);
                    closeQuietly(txIn);
                    return StartResult.failure("AudioManager unavailable");
                }
            } catch (Exception err) {
                closeQuietly(rxOut);
                closeQuietly(txIn);
                return StartResult.failure("Failed to resolve audio context: " + err.getMessage());
            }

            AudioDeviceInfo telephonyOut = null;
            AudioDeviceInfo telephonyIn = null;
            for (AudioDeviceInfo device : am.getDevices(AudioManager.GET_DEVICES_ALL)) {
                if (device.getType() == AudioDeviceInfo.TYPE_TELEPHONY) {
                    if (device.isSink()) telephonyOut = device;
                    if (device.isSource()) telephonyIn = device;
                }
            }
            if (telephonyOut == null || telephonyIn == null) {
                closeQuietly(rxOut);
                closeQuietly(txIn);
                return StartResult.failure("TYPE_TELEPHONY audio devices not available on this device");
            }

            final AudioDeviceInfo resolvedOut = telephonyOut;
            final int txChannels = selectTxChannelCount(
                resolvedOut.getChannelMasks(),
                resolvedOut.getChannelCounts()
            );
            final int txChannelMask =
                txChannels == 2 ? AudioFormat.CHANNEL_OUT_STEREO : AudioFormat.CHANNEL_OUT_MONO;

            activeAudioManager = am;
            prevMicMute = am.isMicrophoneMute();
            muteRestored.set(false);
            commRouteModified = false;
            prevCommDevice = null;
            commRouteRestored.set(false);
            applyCommunicationDevicePolicy(am, allowBluetoothListenIn);
            try {
                am.setMicrophoneMute(true);
            } catch (RuntimeException err) {
                Log.w(TAG, "Unable to mute physical microphone: " + err.getMessage());
            }

            AudioTrack txTrack = null;
            AudioRecord rxRecord = null;
            String chosenStrategy;
            try {
                TxSelection<AndroidTxCandidate> selection = openTxWithFallback(strategy -> {
                    AudioTrack candidate = buildTxTrack(audioCtx, strategy, resolvedOut, rate, txChannelMask);
                    try {
                        candidate.play();
                        // Prime with 20ms of silence so AudioFlinger commits routing before reading getRoutedDevice().
                        byte[] silence = new byte[(rate / 50) * 2 * txChannels];
                        int written = candidate.write(silence, 0, silence.length);
                        if (written < 0) {
                            throw new IllegalStateException("AudioTrack priming write failed: " + written);
                        }
                        AudioDeviceInfo routed = awaitRoutedDevice(candidate, 60L);
                        int routedType = routed != null ? routed.getType() : AudioDeviceInfo.TYPE_UNKNOWN;
                        return new AndroidTxCandidate(candidate, routedType);
                    } catch (Throwable err) {
                        releaseTrackQuietly(candidate);
                        if (err instanceof Exception ex) throw ex;
                        throw err;
                    }
                });
                txTrack = selection.track().track;
                chosenStrategy = selection.strategy();

                rxRecord = buildRxRecord(audioCtx, telephonyIn, rate);
                rxRecord.startRecording();
            } catch (Throwable err) {
                if (txTrack != null) releaseTrackQuietly(txTrack);
                if (rxRecord != null) releaseRecordQuietly(rxRecord);
                restoreCommunicationDevice(false, null);
                restoreMicrophoneMute(false, null);
                closeQuietly(rxOut);
                closeQuietly(txIn);
                if (err instanceof Error error) {
                    throw error;
                }
                return StartResult.failure("Failed to start cellular duplex audio: " + err.getMessage());
            }

            activeTxTrack = txTrack;
            activeRxRecord = rxRecord;
            activeRxOut = rxOut;
            activeTxIn = txIn;
            activeTxStrategy = chosenStrategy;
            running.set(true);

            final AudioRecord finalRxRecord = rxRecord;
            final AudioTrack finalTxTrack = txTrack;
            final int frameBytesMono = (rate / 100) * 2; // 10ms mono PCM16

            rxThread = new Thread(
                () -> runRxLoop(finalRxRecord, rxOut, frameBytesMono),
                "overseer-native-cellular-rx"
            );
            rxThread.setDaemon(true);
            rxThread.start();

            txThread = new Thread(
                () -> runTxLoop(finalTxTrack, txIn, frameBytesMono, txChannels),
                "overseer-native-cellular-tx"
            );
            txThread.setDaemon(true);
            txThread.start();

            Log.i(TAG, "Started cellular duplex strategy=" + chosenStrategy + " ch=" + txChannels + " rate=" + rate);
            return StartResult.success(chosenStrategy, txChannels);
        }
    }

    void stop() {
        stop(false, null);
    }

    void stop(boolean forceUnmute) {
        stop(forceUnmute, null);
    }

    void stop(boolean forceUnmute, Context fallbackContext) {
        synchronized (lifecycleLock) {
            stopLocked(forceUnmute, fallbackContext);
        }
    }

    private void stopLocked(boolean forceUnmute, Context fallbackContext) {
        running.set(false);
        activeTxStrategy = null;

        AudioRecord rec = activeRxRecord;
        activeRxRecord = null;
        AudioTrack track = activeTxTrack;
        activeTxTrack = null;

        // 1. Stop native AudioRecord/AudioTrack first so blocking read()/write() calls unblock.
        if (rec != null) stopRecordQuietly(rec);
        if (track != null) stopTrackQuietly(track);

        // 2. Close pipes to unblock pending pipe I/O in rxThread/txThread.
        closeQuietly(activeRxOut);
        activeRxOut = null;
        closeQuietly(activeTxIn);
        activeTxIn = null;

        // 3. Join I/O threads BEFORE releasing native handles to prevent JNI use-after-free.
        Thread rx = rxThread;
        rxThread = null;
        Thread tx = txThread;
        txThread = null;
        if (rx != null) rx.interrupt();
        if (tx != null) tx.interrupt();
        joinQuietly(rx, 1_500L);
        joinQuietly(tx, 1_500L);

        // 4. Release native handles only after worker threads have exited.
        if (rec != null) releaseRecordOnlyQuietly(rec);
        if (track != null) releaseTrackOnlyQuietly(track);

        restoreCommunicationDevice(forceUnmute, fallbackContext);
        restoreMicrophoneMute(forceUnmute, fallbackContext);
    }

    private void triggerAsyncStop(String reason) {
        if (!running.get()) return;
        Thread stopper = new Thread(() -> {
            Log.i(TAG, "Auto-stopping cellular duplex engine (" + reason + ")");
            stop();
        }, "overseer-native-duplex-autostop");
        stopper.setDaemon(true);
        stopper.start();
    }

    /**
     * Pure-Java RX pump loop shared with JVM unit tests.
     * Exits immediately on negative {@code AudioRecord.read} errors (no CPU busy-spin on
     * {@code ERROR_DEAD_OBJECT}) and sleeps briefly when {@code read == 0}.
     */
    static int runRxPump(
        RxReader reader,
        OutputStream out,
        int chunkBytes,
        AtomicBoolean runningFlag,
        Runnable sleepOnZero
    ) throws IOException {
        byte[] buf = new byte[chunkBytes];
        int lastError = 0;
        while (runningFlag.get()) {
            int read = reader.read(buf, 0, buf.length);
            if (read < 0) {
                lastError = read;
                break;
            }
            if (read == 0) {
                if (!runningFlag.get()) break;
                if (sleepOnZero != null) sleepOnZero.run();
                continue;
            }
            out.write(buf, 0, read);
            out.flush();
        }
        return lastError;
    }

    private void applyCommunicationDevicePolicy(AudioManager am, boolean allowBluetoothListenIn) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || am == null) return;
        try {
            prevCommDevice = am.getCommunicationDevice();
            CommunicationDeviceCandidate current = prevCommDevice != null
                ? new CommunicationDeviceCandidate(
                    prevCommDevice.getId(),
                    prevCommDevice.getType(),
                    prevCommDevice.getProductName() != null
                        ? prevCommDevice.getProductName().toString()
                        : ""
                )
                : null;
            java.util.List<AudioDeviceInfo> available = am.getAvailableCommunicationDevices();
            java.util.List<CommunicationDeviceCandidate> candidates = new java.util.ArrayList<>();
            if (available != null) {
                for (AudioDeviceInfo dev : available) {
                    if (dev == null) continue;
                    candidates.add(new CommunicationDeviceCandidate(
                        dev.getId(),
                        dev.getType(),
                        dev.getProductName() != null ? dev.getProductName().toString() : ""
                    ));
                }
            }
            BluetoothRoutingDecision decision =
                planCommunicationDeviceRoute(allowBluetoothListenIn, current, candidates);
            if (!decision.shouldSwitch() || available == null) {
                Log.i(TAG, "Communication audio route kept: " + decision.reason());
                return;
            }
            for (AudioDeviceInfo dev : available) {
                if (dev != null && dev.getId() == decision.targetDeviceId()) {
                    boolean applied = am.setCommunicationDevice(dev);
                    commRouteModified = applied;
                    Log.i(
                        TAG,
                        "Communication audio route decision=" + decision.reason()
                            + " type=" + dev.getType()
                            + " applied=" + applied
                    );
                    return;
                }
            }
        } catch (Throwable err) {
            Log.w(TAG, "Unable to apply communication audio route policy: " + err.getMessage());
        }
    }

    private AudioManager resolveAudioManagerForRestore(Context fallbackContext) {
        AudioManager am = activeAudioManager;
        if (am != null) return am;
        try {
            Context audioCtx = resolveAudioContext(fallbackContext);
            return (AudioManager) audioCtx.getSystemService(Context.AUDIO_SERVICE);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private void restoreCommunicationDevice(boolean forceClear, Context fallbackContext) {
        if (!forceClear && !commRouteRestored.compareAndSet(false, true)) return;
        if (forceClear) {
            commRouteRestored.set(true);
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return;
        AudioManager am = forceClear ? resolveAudioManagerForRestore(fallbackContext) : activeAudioManager;
        boolean modified = commRouteModified;
        commRouteModified = false;
        prevCommDevice = null;
        if (am != null && (forceClear || modified)) {
            try {
                am.clearCommunicationDevice();
            } catch (RuntimeException err) {
                Log.w(TAG, "Unable to clear communication device override: " + err.getMessage());
            }
        }
    }

    private void restoreMicrophoneMute(boolean forceUnmute, Context fallbackContext) {
        if (!forceUnmute && !muteRestored.compareAndSet(false, true)) return;
        if (forceUnmute) {
            muteRestored.set(true);
        }
        AudioManager am = forceUnmute ? resolveAudioManagerForRestore(fallbackContext) : activeAudioManager;
        if (am != null) {
            try {
                am.setMicrophoneMute(forceUnmute ? false : prevMicMute);
            } catch (RuntimeException err) {
                Log.w(TAG, "Unable to restore physical microphone mute: " + err.getMessage());
            }
        }
    }

    /** Explicitly unmutes the physical mic and clears any communication device override on Take Over. */
    static void restoreForOwnerTakeOver(Context context) {
        if (context == null) return;
        try {
            AudioManager am = context.getSystemService(AudioManager.class);
            if (am != null) {
                try {
                    am.setMicrophoneMute(false);
                } catch (RuntimeException err) {
                    Log.w(TAG, "Unable to unmute mic on Take Over: " + err.getMessage());
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    try {
                        am.clearCommunicationDevice();
                    } catch (RuntimeException err) {
                        Log.w(TAG, "Unable to clear communication device on Take Over: " + err.getMessage());
                    }
                }
            }
        } catch (Throwable err) {
            Log.w(TAG, "Audio restore on Take Over failed: " + err.getMessage());
        }
    }

    private void runRxLoop(AudioRecord record, OutputStream out, int chunkBytes) {
        try {
            int errCode = runRxPump(
                (buf, off, len) -> record.read(buf, off, len),
                out,
                chunkBytes,
                running,
                () -> sleepQuietly(5L)
            );
            if (errCode < 0 && running.get()) {
                Log.w(TAG, "Cellular RX AudioRecord.read failed with error=" + errCode);
            }
        } catch (IOException ignored) {
            // Pipe closed cleanly on teardown or client died.
        } catch (Throwable err) {
            if (running.get()) {
                Log.w(TAG, "Cellular RX loop exited: " + err.getMessage());
            }
        } finally {
            closeQuietly(out);
            if (running.get()) {
                triggerAsyncStop("rx_loop_exited");
            }
        }
    }

    private void runTxLoop(AudioTrack track, InputStream in, int monoChunkBytes, int txChannels) {
        byte[] monoBuf = new byte[monoChunkBytes];
        byte[] stereoBuf = txChannels == 2 ? new byte[monoChunkBytes * 2] : null;
        try {
            while (running.get()) {
                int read = readExactOrEof(in, monoBuf, monoBuf.length);
                if (read <= 0) break;
                int aligned = read & ~1;
                if (aligned <= 0) continue;
                int written;
                if (txChannels == 2 && stereoBuf != null) {
                    int stereoBytes = upmixMonoToStereoPcm16(monoBuf, aligned, stereoBuf);
                    if (stereoBytes <= 0) continue;
                    written = track.write(stereoBuf, 0, stereoBytes, AudioTrack.WRITE_BLOCKING);
                } else {
                    written = track.write(monoBuf, 0, aligned, AudioTrack.WRITE_BLOCKING);
                }
                if (written < 0) {
                    if (running.get()) {
                        Log.w(TAG, "Cellular TX AudioTrack.write failed with error=" + written);
                    }
                    break;
                }
            }
        } catch (IOException ignored) {
            // Pipe closed cleanly on teardown or client died.
        } catch (Throwable err) {
            if (running.get()) {
                Log.w(TAG, "Cellular TX loop exited: " + err.getMessage());
            }
        } finally {
            closeQuietly(in);
            if (running.get()) {
                triggerAsyncStop("tx_loop_exited");
            }
        }
    }

    private static int readExactOrEof(InputStream in, byte[] buf, int target) throws IOException {
        int offset = 0;
        while (offset < target) {
            int n = in.read(buf, offset, target - offset);
            if (n < 0) return offset > 0 ? offset : -1;
            offset += n;
        }
        return offset;
    }

    private static AudioTrack buildTxTrack(
        Context ctx,
        String strategy,
        AudioDeviceInfo telephonyOut,
        int rate,
        int channelMask
    ) throws Exception {
        AudioAttributes.Builder ab = new AudioAttributes.Builder();
        if (TX_STRATEGY_MEDIA_INCALL_MUSIC.equals(strategy)) {
            ab.setUsage(AudioAttributes.USAGE_MEDIA);
            ab.setContentType(AudioAttributes.CONTENT_TYPE_MUSIC);
        } else {
            int usageCallAssistant = getStaticInt(
                AudioAttributes.class,
                "USAGE_CALL_ASSISTANT",
                USAGE_CALL_ASSISTANT_FALLBACK
            );
            Method setSystemUsage = AudioAttributes.Builder.class.getMethod("setSystemUsage", int.class);
            setSystemUsage.invoke(ab, usageCallAssistant);
            ab.setContentType(AudioAttributes.CONTENT_TYPE_SPEECH);
        }
        AudioAttributes attrs = ab.build();

        AudioFormat fmt = new AudioFormat.Builder()
            .setSampleRate(rate)
            .setChannelMask(channelMask)
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .build();

        int minBuf = AudioTrack.getMinBufferSize(rate, channelMask, AudioFormat.ENCODING_PCM_16BIT);
        int channels = channelMask == AudioFormat.CHANNEL_OUT_STEREO ? 2 : 1;
        AudioTrack.Builder tb = new AudioTrack.Builder()
            .setAudioAttributes(attrs)
            .setAudioFormat(fmt)
            .setBufferSizeInBytes(Math.max(minBuf * 2, (rate / 5) * channels))
            .setTransferMode(AudioTrack.MODE_STREAM);

        try {
            AudioTrack.Builder.class.getMethod("setContext", Context.class).invoke(tb, ctx);
        } catch (NoSuchMethodException ignored) {
            // Older API levels without AudioTrack.Builder#setContext.
        }

        AudioTrack track = tb.build();
        if (telephonyOut != null) {
            track.setPreferredDevice(telephonyOut);
        }
        return track;
    }

    @SuppressLint("MissingPermission")
    private static AudioRecord buildRxRecord(Context ctx, AudioDeviceInfo telephonyIn, int rate)
        throws Exception {
        AudioFormat fmt = new AudioFormat.Builder()
            .setSampleRate(rate)
            .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .build();
        int minBuf = AudioRecord.getMinBufferSize(
            rate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT
        );
        AudioRecord.Builder rb = new AudioRecord.Builder()
            .setAudioSource(MediaRecorder.AudioSource.VOICE_DOWNLINK)
            .setAudioFormat(fmt)
            .setBufferSizeInBytes(Math.max(minBuf * 4, rate / 2));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            rb.setContext(ctx);
        }
        AudioRecord record = rb.build();
        if (telephonyIn != null) {
            record.setPreferredDevice(telephonyIn);
        }
        return record;
    }

    private static AudioDeviceInfo awaitRoutedDevice(AudioTrack track, long maxWaitMs) {
        long deadline = System.currentTimeMillis() + maxWaitMs;
        AudioDeviceInfo routed = track.getRoutedDevice();
        while (routed == null && System.currentTimeMillis() < deadline) {
            try {
                Thread.sleep(15L);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
                break;
            }
            routed = track.getRoutedDevice();
        }
        return routed;
    }

    private static int getStaticInt(Class<?> cls, String name, int fallback) {
        try {
            Field f = cls.getDeclaredField(name);
            f.setAccessible(true);
            return f.getInt(null);
        } catch (Throwable ignored) {
            return fallback;
        }
    }

    private static void stopTrackQuietly(AudioTrack track) {
        try {
            track.pause();
        } catch (Throwable ignored) {
            // Ignore pause state races.
        }
        try {
            track.flush();
        } catch (Throwable ignored) {
            // Ignore flush state races.
        }
        try {
            track.stop();
        } catch (Throwable ignored) {
            // Ignore stop state races.
        }
    }

    private static void releaseTrackOnlyQuietly(AudioTrack track) {
        try {
            track.release();
        } catch (Throwable ignored) {
            // Ignore release errors.
        }
    }

    private static void releaseTrackQuietly(AudioTrack track) {
        stopTrackQuietly(track);
        releaseTrackOnlyQuietly(track);
    }

    private static void stopRecordQuietly(AudioRecord record) {
        try {
            record.stop();
        } catch (Throwable ignored) {
            // Ignore stop state races.
        }
    }

    private static void releaseRecordOnlyQuietly(AudioRecord record) {
        try {
            record.release();
        } catch (Throwable ignored) {
            // Ignore release errors.
        }
    }

    private static void releaseRecordQuietly(AudioRecord record) {
        stopRecordQuietly(record);
        releaseRecordOnlyQuietly(record);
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

    private static void joinQuietly(Thread thread, long timeoutMs) {
        if (thread == null || thread == Thread.currentThread()) return;
        try {
            thread.join(timeoutMs);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
    }

    private static final class AndroidTxCandidate implements TxCandidate {
        final AudioTrack track;
        final int routedType;

        AndroidTxCandidate(AudioTrack track, int routedType) {
            this.track = track;
            this.routedType = routedType;
        }

        @Override
        public int routedDeviceType() {
            return routedType;
        }

        @Override
        public void release() {
            releaseTrackQuietly(track);
        }
    }
}
