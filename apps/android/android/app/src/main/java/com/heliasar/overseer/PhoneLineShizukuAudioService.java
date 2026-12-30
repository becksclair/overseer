package com.heliasar.overseer;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.ContextWrapper;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Binder;
import android.os.IBinder;
import android.os.ParcelFileDescriptor;
import android.os.Process;
import android.telecom.TelecomManager;
import android.telephony.PreciseCallState;
import android.telephony.TelephonyCallback;
import android.telephony.TelephonyManager;
import androidx.annotation.Keep;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Shizuku {@code UserService} running under {@code com.android.shell} ({@code uid 2000}) or
 * {@code uid 0} so unrooted devices can:
 * - bridge cellular {@code VOICE_DOWNLINK} RX and {@code incall_music_uplink} TX audio directly
 *   through kernel pipes to {@link PhoneLineNativeWebRtcSession} (with Bluetooth listen-in control),
 * - observe exact {@code PreciseCallState} transitions via {@code TelephonyCallback.PreciseCallStateListener}
 *   ({@code READ_PRECISE_PHONE_STATE}), and
 * - place / end outbound companion calls via {@code TelecomManager} without holding {@code ROLE_DIALER}, and
 * - let Telecom bind {@link PhoneLineCompanionInCallService} next to the phone app's own service.
 */
@Keep
public final class PhoneLineShizukuAudioService extends IPhoneLineNativeAudioService.Stub {
    private static final int UIDS_PER_USER = 100_000;
    private static final long APPOPS_TIMEOUT_MS = 5_000L;

    private final Context baseContext;
    private final PhoneLineNativeAudioEngine engine = new PhoneLineNativeAudioEngine();
    private final Object preciseLock = new Object();
    private final ExecutorService preciseExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "overseer-shizuku-precise-call");
        t.setDaemon(true);
        return t;
    });

    private TelephonyManager registeredTelephonyManager;
    private Object registeredPreciseCallback;
    private IPhoneLinePreciseCallCallback remotePreciseCallback;
    private IBinder.DeathRecipient preciseDeathRecipient;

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
            putError(out, err);
        }
        return out.toString();
    }

    @Override
    public String startDuplex(
        ParcelFileDescriptor rxWriteFd,
        ParcelFileDescriptor txReadFd,
        int sampleRate,
        boolean allowBluetoothListenIn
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
                engine.start(baseContext, rxOut, txIn, sampleRate, allowBluetoothListenIn);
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
            putError(out, err);
        }
        return out.toString();
    }

    @Override
    public void stopDuplex() {
        engine.stop();
    }

    @Override
    public void stopDuplexForTakeOver() {
        engine.stop(true, baseContext);
    }

    @Override
    public String registerPreciseCallCallback(IPhoneLinePreciseCallCallback callback) {
        JSONObject out = new JSONObject();
        try {
            if (callback == null) {
                out.put("ok", false);
                out.put("error", "PreciseCallState callback is required");
                return out.toString();
            }
            synchronized (preciseLock) {
                unregisterPreciseCallCallbackLocked();
                Context privCtx = PhoneLineNativeAudioEngine.resolveAudioContext(baseContext);
                TelephonyManager tm = telephonyManager(privCtx);
                if (tm == null) {
                    out.put("ok", false);
                    out.put("error", "TelephonyManager unavailable in privileged context");
                    return out.toString();
                }
                registerPreciseLocked(tm, callback);
            }
            out.put("ok", true);
        } catch (Throwable err) {
            putError(out, err);
        }
        return out.toString();
    }

    private void registerPreciseLocked(
        TelephonyManager tm,
        IPhoneLinePreciseCallCallback callback
    ) throws Exception {
        PreciseCallback cb = new PreciseCallback(callback);
        // TelephonyManager requires registration outside the incoming Binder identity.
        long identity = Binder.clearCallingIdentity();
        try {
            try {
                tm.registerTelephonyCallback(preciseExecutor, cb);
            } catch (NullPointerException failure) {
                if (!initializeMissingTelephonyManager()) throw failure;
                tm.registerTelephonyCallback(preciseExecutor, cb);
            }
        } finally {
            Binder.restoreCallingIdentity(identity);
        }
        IBinder.DeathRecipient deathRecipient = this::unregisterPreciseCallCallback;
        try {
            callback.asBinder().linkToDeath(deathRecipient, 0);
        } catch (Throwable err) {
            try {
                tm.unregisterTelephonyCallback(cb);
            } catch (Throwable ignored) {
                // Best-effort rollback of registered TelephonyCallback.
            }
            if (err instanceof Exception ex) throw ex;
            throw new IllegalStateException("Failed linking PreciseCallState death recipient", err);
        }
        registeredTelephonyManager = tm;
        registeredPreciseCallback = cb;
        remotePreciseCallback = callback;
        preciseDeathRecipient = deathRecipient;
    }

    private static TelephonyManager telephonyManager(Context context) throws ReflectiveOperationException {
        Context app = context.getApplicationContext();
        if (app != null && context.getOpPackageName().equals(app.getOpPackageName())) {
            return context.getSystemService(TelephonyManager.class);
        }
        // TelephonyManager retains the application context, which can be the system
        // process context instead of Shizuku's own shell package.
        Context scoped = new ContextWrapper(context) {
            @Override
            public Context getApplicationContext() {
                return this;
            }
        };
        return TelephonyManager.class.getConstructor(Context.class).newInstance(scoped);
    }

    // Shizuku starts a standalone process without ActivityThread's mainline module setup.
    private static synchronized boolean initializeMissingTelephonyManager() throws ReflectiveOperationException {
        Class<?> initializer = Class.forName("android.telephony.TelephonyFrameworkInitializer");
        var getter = initializer.getMethod("getTelephonyServiceManager");
        if (getter.invoke(null) != null) return false;
        Class<?> manager = getter.getReturnType();
        initializer.getMethod("setTelephonyServiceManager", manager)
            .invoke(null, manager.getConstructor().newInstance());
        return true;
    }

    @Override
    public void unregisterPreciseCallCallback() {
        synchronized (preciseLock) {
            unregisterPreciseCallCallbackLocked();
        }
    }

    private void unregisterPreciseCallCallbackLocked() {
        if (remotePreciseCallback != null && preciseDeathRecipient != null) {
            try {
                remotePreciseCallback.asBinder().unlinkToDeath(preciseDeathRecipient, 0);
            } catch (Throwable ignored) {
                // Already dead or unlinked.
            }
        }
        preciseDeathRecipient = null;
        remotePreciseCallback = null;
        if (registeredTelephonyManager != null
                && registeredPreciseCallback instanceof TelephonyCallback cb) {
            try {
                registeredTelephonyManager.unregisterTelephonyCallback(cb);
            } catch (Throwable ignored) {
                // Best-effort cleanup.
            }
        }
        registeredTelephonyManager = null;
        registeredPreciseCallback = null;
    }

    @Override
    @SuppressLint("MissingPermission")
    public String placeCallPrivileged(String e164PhoneNumber, String callToken) {
        JSONObject out = new JSONObject();
        try {
            String normalized = PhoneLineNumberNormalizer.normalizeDialableTarget(e164PhoneNumber);
            if (normalized == null) {
                out.put("ok", false);
                out.put("error", "Invalid outbound phone number: strict E.164 is required");
                return out.toString();
            }
            Context privCtx = PhoneLineNativeAudioEngine.resolveAudioContext(baseContext);
            TelecomManager telecom = (TelecomManager) privCtx.getSystemService(Context.TELECOM_SERVICE);
            if (telecom == null) {
                out.put("ok", false);
                out.put("error", "TelecomManager unavailable in privileged context");
                return out.toString();
            }
            Uri uri = Uri.fromParts("tel", normalized, null);
            telecom.placeCall(uri, PhoneLineCompanionCall.dialExtras(callToken));
            out.put("ok", true);
        } catch (Throwable err) {
            putError(out, err);
        }
        return out.toString();
    }

    @Override
    @SuppressLint("MissingPermission")
    @SuppressWarnings("deprecation")
    public String endCallPrivileged() {
        JSONObject out = new JSONObject();
        try {
            Context privCtx = PhoneLineNativeAudioEngine.resolveAudioContext(baseContext);
            TelecomManager telecom = (TelecomManager) privCtx.getSystemService(Context.TELECOM_SERVICE);
            if (telecom == null) {
                out.put("ok", false);
                out.put("error", "TelecomManager unavailable in privileged context");
                return out.toString();
            }
            boolean ended = telecom.endCall();
            out.put("ok", ended);
            if (!ended) {
                out.put("error", "No active or ringing cellular call to end");
            }
        } catch (Throwable err) {
            putError(out, err);
        }
        return out.toString();
    }

    /**
     * Allows the {@code MANAGE_ONGOING_CALLS} app-op for this app alone. Android keeps it through
     * restarts and updates.
     */
    @Override
    public String allowOngoingCallAccess() {
        JSONObject out = new JSONObject();
        java.lang.Process process = null;
        try {
            process = new ProcessBuilder(
                // Not the appops script: ending that would leave the cmd it started behind.
                "/system/bin/cmd", "appops", "set",
                "--user", String.valueOf(Binder.getCallingUid() / UIDS_PER_USER),
                BuildConfig.APPLICATION_ID, "MANAGE_ONGOING_CALLS", "allow"
            ).redirectErrorStream(true).start();
            process.getOutputStream().close();
            if (!process.waitFor(APPOPS_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                throw new IllegalStateException("appops did not finish");
            }
            boolean ok = process.exitValue() == 0;
            out.put("ok", ok);
            if (!ok) out.put("error", "appops exited with " + process.exitValue());
        } catch (Throwable err) {
            putError(out, err);
        } finally {
            if (process != null) process.destroy();
        }
        return out.toString();
    }

    private static final class PreciseCallback extends TelephonyCallback
            implements TelephonyCallback.PreciseCallStateListener {
        private final IPhoneLinePreciseCallCallback target;

        PreciseCallback(IPhoneLinePreciseCallCallback target) {
            this.target = target;
        }

        @Override
        public void onPreciseCallStateChanged(PreciseCallState callState) {
            if (callState == null) return;
            try {
                target.onPreciseCallStateChanged(
                    callState.getRingingCallState(),
                    callState.getForegroundCallState(),
                    callState.getBackgroundCallState()
                );
            } catch (Throwable ignored) {
                // Remote app died; linkToDeath cleans up the listener.
            }
        }
    }

    private static void putError(JSONObject out, Throwable err) {
        try {
            out.put("ok", false);
            out.put("error", err.getMessage() != null ? err.getMessage() : err.toString());
        } catch (JSONException ignored) {
            // Unreachable for simple string fields.
        }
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
    public void destroy() {
        unregisterPreciseCallCallback();
        engine.stop();
        preciseExecutor.shutdownNow();
        System.exit(0);
    }
}
