package com.heliasar.overseer;

import android.content.Context;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.ParcelFileDescriptor;
import android.os.Process;
import androidx.annotation.Keep;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Shizuku {@code UserService} running under {@code com.android.shell} ({@code uid 2000}) so
 * unrooted devices can bridge cellular {@code VOICE_DOWNLINK} RX and {@code incall_music_uplink}
 * TX audio directly through kernel pipes to {@link PhoneLineNativeWebRtcSession}.
 */
@Keep
public final class PhoneLineShizukuAudioService extends IPhoneLineNativeAudioService.Stub {
    private final Context baseContext;
    private final PhoneLineNativeAudioEngine engine = new PhoneLineNativeAudioEngine();

    @Keep
    public PhoneLineShizukuAudioService() {
        this.baseContext = null;
    }

    @Keep
    public PhoneLineShizukuAudioService(Context context) {
        this.baseContext = context;
    }

    @Override
    public String probeCapabilities() {
        JSONObject out = new JSONObject();
        try {
            Context audioCtx = PhoneLineNativeAudioEngine.resolveAudioContext(baseContext);
            AudioManager am = (AudioManager) audioCtx.getSystemService(Context.AUDIO_SERVICE);
            boolean hasOut = false;
            boolean hasIn = false;
            int txChannels = 1;
            int mode = -1;
            if (am != null) {
                mode = am.getMode();
                for (AudioDeviceInfo device : am.getDevices(AudioManager.GET_DEVICES_ALL)) {
                    if (device.getType() == AudioDeviceInfo.TYPE_TELEPHONY) {
                        if (device.isSink()) {
                            hasOut = true;
                            txChannels = PhoneLineNativeAudioEngine.selectTxChannelCount(
                                device.getChannelMasks(),
                                device.getChannelCounts()
                            );
                        }
                        if (device.isSource()) {
                            hasIn = true;
                        }
                    }
                }
            }
            out.put("ok", true);
            out.put("uid", Process.myUid());
            out.put("hasTelephonyOut", hasOut);
            out.put("hasTelephonyIn", hasIn);
            out.put("txChannels", txChannels);
            out.put("audioMode", mode);
        } catch (Exception err) {
            try {
                out.put("ok", false);
                out.put("error", err.getMessage() != null ? err.getMessage() : err.toString());
            } catch (JSONException ignored) {
                // Unreachable for simple string fields.
            }
        }
        return out.toString();
    }

    @Override
    public String startDuplex(
        ParcelFileDescriptor rxWriteFd,
        ParcelFileDescriptor txReadFd,
        int sampleRate
    ) {
        JSONObject out = new JSONObject();
        ParcelFileDescriptor.AutoCloseOutputStream rxOut = null;
        ParcelFileDescriptor.AutoCloseInputStream txIn = null;
        boolean ownershipTransferred = false;
        try {
            if (rxWriteFd == null || txReadFd == null) {
                closeQuietly(rxWriteFd);
                closeQuietly(txReadFd);
                out.put("ok", false);
                out.put("error", "Missing RX or TX pipe file descriptor");
                return out.toString();
            }
            rxOut = new ParcelFileDescriptor.AutoCloseOutputStream(rxWriteFd);
            txIn = new ParcelFileDescriptor.AutoCloseInputStream(txReadFd);
            ownershipTransferred = true;
            PhoneLineNativeAudioEngine.StartResult result =
                engine.start(baseContext, rxOut, txIn, sampleRate);
            out.put("ok", result.ok());
            out.put("txStrategy", result.txStrategy() != null ? result.txStrategy() : JSONObject.NULL);
            out.put("txChannels", result.txChannels());
            if (result.error() != null) {
                out.put("error", result.error());
            }
        } catch (Exception err) {
            if (!ownershipTransferred) {
                if (rxOut != null) {
                    closeQuietly(rxOut);
                } else {
                    closeQuietly(rxWriteFd);
                }
                if (txIn != null) {
                    closeQuietly(txIn);
                } else {
                    closeQuietly(txReadFd);
                }
            }
            try {
                out.put("ok", false);
                out.put("error", err.getMessage() != null ? err.getMessage() : err.toString());
            } catch (JSONException ignored) {
                // Unreachable for simple string fields.
            }
        }
        return out.toString();
    }

    private static void closeQuietly(java.io.Closeable closeable) {
        if (closeable == null) return;
        try {
            closeable.close();
        } catch (Throwable ignored) {
            // Best-effort cleanup of leaked file descriptors.
        }
    }

    @Override
    public void stopDuplex() {
        engine.stop();
    }

    @Override
    public void destroy() {
        engine.stop();
        System.exit(0);
    }
}
