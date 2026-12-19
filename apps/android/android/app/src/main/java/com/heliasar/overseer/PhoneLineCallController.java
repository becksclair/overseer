package com.heliasar.overseer;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.role.RoleManager;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.telecom.PhoneAccountHandle;
import android.telecom.TelecomManager;
import android.telephony.TelephonyCallback;
import android.telephony.TelephonyManager;
import android.util.Log;
import androidx.annotation.RequiresApi;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import org.json.JSONObject;
import rikka.shizuku.Shizuku;

/**
 * Process-wide native coordinator for Redmi cellular call control.
 *
 * Operates completely independently of Capacitor WebView and network liveness so that
 * {@link PhoneLineInCallService}, {@link PhoneLineInCallActivity}, and
 * {@link PhoneLineDaemonTransport} never strand a live call.
 */
final class PhoneLineCallController {
    private static final String TAG = "PhoneLineCallController";
    private static final String PREFS_NAME = "overseer-phone-line-control";
    private static final String PREF_AUTO_ANSWER_DESIRED = "auto_answer_desired";
    private static final String PREF_ANSWER_RING_DELAY = "answer_ring_delay";
    private static final String PREF_AUDIO_BACKEND = "audio_backend";
    private static final String PREF_ALLOW_BLUETOOTH_LISTEN_IN = "allow_bluetooth_listen_in";
    private static final String PREF_COMPANION_MODE_ENABLED = "companion_mode_enabled";
    private static final String PREF_DEVICE_ROLE = "device_role";
    private static final int SHIZUKU_PERMISSION_REQUEST_CODE = 4817;
    private static final long COMPANION_SHIZUKU_BIND_TIMEOUT_MS = 5_000L;
    private static final long FCM_WAKE_LOCK_TIMEOUT_MS = 20_000L;
    private static final long TAKE_OVER_TEARDOWN_TIMEOUT_MS = 2_000L;
    private static final String PERMISSION_READ_PRECISE_PHONE_STATE =
        "android.permission.READ_PRECISE_PHONE_STATE";

    static final String DEVICE_ROLE_FULL_LINE = "full_line";
    static final String DEVICE_ROLE_OUTBOUND_COMPANION = "outbound_companion";
    static final String DEVICE_ROLE_DISABLED = "disabled";

    record CompanionStatus(
        boolean companionModeEnabled,
        String deviceRole,
        boolean allowBluetoothListenIn,
        boolean activeCompanionCall,
        String activeCompanionCallId
    ) {}

    interface StateListener {
        void onStateUpdated(
            PhoneLineCallState.Snapshot callState,
            PhoneLineAutoAnswerScheduler.Snapshot autoAnswer,
            boolean muted,
            List<PhoneLineAudioRouteSelector.EndpointInfo> endpoints,
            PhoneLineAudioRouteSelector.EndpointInfo activeEndpoint
        );
    }

    record CommandOutcome(boolean ok, String callId, String error) {
        static CommandOutcome success(String callId) {
            return new CommandOutcome(true, callId, null);
        }

        static CommandOutcome failure(String error) {
            return new CommandOutcome(false, null, error);
        }
    }

    record DialerRoleStatus(
        boolean available,
        boolean held,
        boolean inCallServiceBound,
        String defaultDialerPackage
    ) {}

    /**
     * Pure-Java decision plan for native cellular audio lifecycle transitions on primary-call
     * updates (including multi-call / call-waiting swaps and failure hot-loop prevention).
     */
    record NativeCallAction(
        boolean stopExisting,
        String stopReason,
        boolean startNative,
        boolean autoRouteUsb,
        boolean forceUsbFallback,
        boolean clearFailedCallId
    ) {}

    static NativeCallAction planPrimaryCallTransition(
        String previousState,
        String previousCallId,
        String nextState,
        String nextCallId,
        String activeNativeCallId,
        String failedNativeCallId,
        String manuallyRoutedCallId
    ) {
        if (PhoneLineCallState.STATE_ACTIVE.equals(nextState)) {
            boolean clearFailed = failedNativeCallId != null
                && !Objects.equals(failedNativeCallId, nextCallId);
            boolean stopExisting = activeNativeCallId != null
                && !Objects.equals(activeNativeCallId, nextCallId);
            String effectiveActive = stopExisting ? null : activeNativeCallId;
            String effectiveFailed = clearFailed ? null : failedNativeCallId;
            boolean alreadyFailed = nextCallId != null
                && Objects.equals(effectiveFailed, nextCallId);
            boolean startNative = nextCallId != null
                && effectiveActive == null
                && !alreadyFailed;
            boolean enteredActiveOrSwapped =
                !PhoneLineCallState.STATE_ACTIVE.equals(previousState)
                    || !Objects.equals(previousCallId, nextCallId);
            boolean allowUsb = nextCallId != null
                && !Objects.equals(nextCallId, manuallyRoutedCallId)
                && enteredActiveOrSwapped;
            return new NativeCallAction(
                stopExisting,
                stopExisting ? "replaced_by_new_call" : null,
                startNative,
                allowUsb,
                alreadyFailed,
                clearFailed
            );
        }
        boolean stopExisting = activeNativeCallId != null;
        boolean clearFailed = PhoneLineCallState.STATE_ENDED.equals(nextState)
            || PhoneLineCallState.STATE_IDLE.equals(nextState);
        return new NativeCallAction(
            stopExisting,
            stopExisting ? ("cellular_" + nextState) : null,
            false,
            false,
            false,
            clearFailed
        );
    }

    static boolean shouldRetryUsbFallbackOnNativeFailure(
        String failedCallId,
        String latestState,
        String latestCallId,
        String audioBackendPreference,
        String manuallyRoutedCallId
    ) {
        return PhoneLineCallState.STATE_ACTIVE.equals(latestState)
            && failedCallId != null
            && Objects.equals(failedCallId, latestCallId)
            && PhoneLineNativeAudioCapability.BACKEND_AUTO.equals(
                PhoneLineNativeAudioCapability.normalizeBackend(audioBackendPreference)
            )
            && !Objects.equals(failedCallId, manuallyRoutedCallId);
    }

    /**
     * Tracks a single queued or running DTMF task so overlapping DTMF requests on the same call
     * are ALL cancelled cleanly on hangup/disconnect and every cancelled task delivers exactly
     * one failure ack.
     */
    static final class CancellableDtmfTask {
        private final Consumer<PhoneLineDtmfPlayer.Result> callback;
        private final AtomicBoolean delivered = new AtomicBoolean(false);
        private final AtomicBoolean cancelled = new AtomicBoolean(false);
        private volatile Future<?> future;

        CancellableDtmfTask(Consumer<PhoneLineDtmfPlayer.Result> callback) {
            this.callback = callback;
        }

        void attachFuture(Future<?> future) {
            this.future = future;
            if (cancelled.get() && future != null) {
                future.cancel(true);
            }
        }

        boolean isCancelled() {
            return cancelled.get();
        }

        void cancel(String reason) {
            cancelled.set(true);
            Future<?> current = future;
            if (current != null) {
                current.cancel(true);
            }
            deliverOnce(PhoneLineDtmfPlayer.Result.failure("", reason));
        }

        void deliverOnce(PhoneLineDtmfPlayer.Result result) {
            if (delivered.compareAndSet(false, true) && callback != null) {
                callback.accept(result);
            }
        }
    }

    private static volatile PhoneLineCallController instance;

    static PhoneLineCallController getInstance(Context context) {
        PhoneLineCallController current = instance;
        if (current != null) return current;
        synchronized (PhoneLineCallController.class) {
            if (instance == null) {
                instance = new PhoneLineCallController(context.getApplicationContext());
            }
            return instance;
        }
    }

    private final Context appContext;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService controlExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "overseer-phone-line-cmd");
        t.setDaemon(true);
        return t;
    });
    // Dedicated audio-route executor so API 34 CallEndpoint waits (up to 3 s) never block end_call.
    private final ExecutorService audioRouteExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "overseer-phone-line-route");
        t.setDaemon(true);
        return t;
    });
    // Dedicated DTMF executor so urgent end_call/answer/route commands never block behind DTMF sleeps.
    private final ExecutorService dtmfExecutor = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "overseer-phone-line-dtmf");
        t.setDaemon(true);
        return t;
    });
    private final ConcurrentHashMap<String, Set<CancellableDtmfTask>> activeDtmfTasks =
        new ConcurrentHashMap<>();
    private final AtomicInteger fallbackCallSeq = new AtomicInteger(0);
    private final AtomicInteger companionCallSeq = new AtomicInteger(0);
    private final CopyOnWriteArrayList<StateListener> listeners = new CopyOnWriteArrayList<>();

    private final PhoneLineCallState.Tracker stateTracker =
        new PhoneLineCallState.Tracker(System.currentTimeMillis());
    private final PhoneLineCompanionGuard companionGuard = new PhoneLineCompanionGuard();
    private final PhoneLineAutoAnswerScheduler.SystemTimerScheduler timerScheduler =
        new PhoneLineAutoAnswerScheduler.SystemTimerScheduler();
    private final PhoneLineAutoAnswerScheduler autoAnswerScheduler;
    private final PhoneLineDaemonTransport daemonTransport;

    private volatile PhoneLineInCallService boundService;
    private volatile boolean muted;
    private volatile List<PhoneLineAudioRouteSelector.EndpointInfo> availableEndpoints = List.of();
    private volatile PhoneLineAudioRouteSelector.EndpointInfo activeEndpoint;
    private volatile String manuallyRoutedCallId;
    private volatile String takenOverFullLineCallId;

    private final Object nativeAudioLock = new Object();
    private volatile String audioBackendPreference = PhoneLineNativeAudioCapability.BACKEND_AUTO;
    private volatile boolean allowBluetoothListenIn = false;
    private volatile boolean companionModeEnabled = false;
    private volatile String remoteDeviceRole = DEVICE_ROLE_DISABLED;
    private volatile PhoneLineNativeWebRtcSession activeNativeSession;
    private volatile String activeNativeCallId;
    private volatile String failedNativeCallId;
    private volatile String activeNativeTxStrategy;
    private volatile boolean activeNativeDuplex;

    private final Object companionObserverLock = new Object();
    private IPhoneLineNativeAudioService companionShizukuService;
    private Shizuku.UserServiceArgs companionShizukuArgs;
    private ServiceConnection companionShizukuConnection;
    private boolean shizukuPreciseCallbackRegistered;
    private Object privAppPreciseCallback;
    private final Object wakeLockSync = new Object();
    private PowerManager.WakeLock companionWakeLock;
    private final IPhoneLinePreciseCallCallback.Stub preciseCallbackStub =
        new IPhoneLinePreciseCallCallback.Stub() {
            @Override
            public void onPreciseCallStateChanged(
                int ringingState,
                int foregroundState,
                int backgroundState
            ) {
                controlExecutor.execute(() ->
                    onCompanionPreciseCallStateChanged(ringingState, foregroundState, backgroundState)
                );
            }
        };

    private final Shizuku.OnBinderReceivedListener shizukuBinderReceivedListener = () -> {
        Log.i(TAG, "Shizuku binder received; refreshing native audio status");
        if (isOutboundCompanionActive()) {
            controlExecutor.execute(this::ensureCompanionPreciseCallObserver);
        }
        refreshAudioAndRoleMetadata();
        notifyListeners(true);
    };

    private final Shizuku.OnBinderDeadListener shizukuBinderDeadListener = () -> {
        Log.i(TAG, "Shizuku binder dead; refreshing native audio status");
        synchronized (companionObserverLock) {
            companionShizukuService = null;
            shizukuPreciseCallbackRegistered = false;
        }
        refreshAudioAndRoleMetadata();
        notifyListeners(true);
    };

    private Object telephonyCallback;
    private AudioDeviceCallback audioDeviceCallback;

    private PhoneLineCallController(Context appContext) {
        this.appContext = appContext;
        this.autoAnswerScheduler = new PhoneLineAutoAnswerScheduler(
            timerScheduler,
            this::triggerAutoAnswer,
            (snap, eventType, callId, detail) -> {
                Log.i(TAG, "Auto-answer event=" + eventType + " callId=" + callId + " detail=" + detail);
                notifyListeners(false);
            }
        );
        this.daemonTransport = new PhoneLineDaemonTransport(appContext, this);

        syncAutoAnswerFromPreferences();
        syncAudioBackendFromPreferences();
        syncCompanionPreferences();
        refreshAudioAndRoleMetadata();
        registerAudioDeviceWatcher();
        registerShizukuBinderListeners();
        if (isDialerRoleHeld(appContext)) {
            ensureTelephonyFallbackRegistered();
        }
        if (isPhoneLineTransportEligible()) {
            daemonTransport.start();
            if (isOutboundCompanionActive()) {
                controlExecutor.execute(this::ensureCompanionPreciseCallObserver);
            }
        }
    }

    private void registerShizukuBinderListeners() {
        try {
            Shizuku.addBinderReceivedListener(shizukuBinderReceivedListener);
            Shizuku.addBinderDeadListener(shizukuBinderDeadListener);
        } catch (Throwable err) {
            Log.w(TAG, "Unable to register Shizuku binder listeners: " + err.getMessage());
        }
    }

    PhoneLineDaemonTransport daemonTransport() {
        return daemonTransport;
    }

    void executeControlAsync(Runnable task) {
        controlExecutor.execute(task);
    }

    void executeAudioRouteAsync(Runnable task) {
        audioRouteExecutor.execute(task);
    }

    void executeDtmfAsync(
        String callId,
        String digits,
        int pauseMs,
        Consumer<PhoneLineDtmfPlayer.Result> callback
    ) {
        String key = (callId != null && !callId.isBlank())
            ? callId
            : (stateTracker.snapshot().callId() != null ? stateTracker.snapshot().callId() : "_primary");
        CancellableDtmfTask task = new CancellableDtmfTask(callback);
        Set<CancellableDtmfTask> bucket = activeDtmfTasks.computeIfAbsent(key, k -> ConcurrentHashMap.newKeySet());
        bucket.add(task);

        Future<?> future = dtmfExecutor.submit(() -> {
            try {
                if (task.isCancelled()) {
                    task.deliverOnce(PhoneLineDtmfPlayer.Result.failure("", "Cancelled because cellular call ended"));
                    return;
                }
                PhoneLineDtmfPlayer.Result result = sendDtmf(callId, digits, pauseMs);
                task.deliverOnce(result);
            } finally {
                bucket.remove(task);
                if (bucket.isEmpty()) {
                    activeDtmfTasks.remove(key, bucket);
                }
            }
        });
        task.attachFuture(future);
    }

    private void cancelActiveDtmf(String callId) {
        String reason = "Cancelled because cellular call ended";
        if (callId == null || callId.isBlank()) {
            for (String key : new ArrayList<>(activeDtmfTasks.keySet())) {
                Set<CancellableDtmfTask> removed = activeDtmfTasks.remove(key);
                if (removed != null) {
                    for (CancellableDtmfTask task : removed) {
                        task.cancel(reason);
                    }
                }
            }
            return;
        }
        for (String targetKey : List.of(callId, "_primary")) {
            Set<CancellableDtmfTask> removed = activeDtmfTasks.remove(targetKey);
            if (removed != null) {
                for (CancellableDtmfTask task : removed) {
                    task.cancel(reason);
                }
            }
        }
    }

    void addListener(StateListener listener) {
        if (listener == null) return;
        listeners.addIfAbsent(listener);
        listener.onStateUpdated(
            stateTracker.snapshot(),
            autoAnswerScheduler.snapshot(),
            muted,
            availableEndpoints,
            activeEndpoint
        );
    }

    void removeListener(StateListener listener) {
        if (listener != null) listeners.remove(listener);
    }

    PhoneLineCallState.Snapshot currentCallState() {
        refreshAudioAndRoleMetadata();
        return stateTracker.snapshot();
    }

    PhoneLineAutoAnswerScheduler.Snapshot autoAnswerSnapshot() {
        return autoAnswerScheduler.snapshot();
    }

    boolean isMuted() {
        return muted;
    }

    List<PhoneLineAudioRouteSelector.EndpointInfo> availableEndpoints() {
        return availableEndpoints;
    }

    PhoneLineAudioRouteSelector.EndpointInfo activeEndpoint() {
        return activeEndpoint;
    }

    boolean isInCallServiceBound() {
        return boundService != null;
    }

    /**
     * Persists desired auto-answer settings and applies them immediately when {@code ROLE_DIALER}
     * is held. When {@code ROLE_DIALER} is not yet held, the ring delay / desired preference is
     * stored safely while the runtime scheduler stays disarmed until {@code ROLE_DIALER} is granted.
     */
    PhoneLineAutoAnswerScheduler.Snapshot configureAutoAnswer(boolean desiredEnabled, int answerRingDelay) {
        int clamped = PhoneLineAutoAnswerScheduler.clampRingDelay(answerRingDelay);
        boolean effectiveDesired = desiredEnabled && clamped > 0;
        appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putBoolean(PREF_AUTO_ANSWER_DESIRED, effectiveDesired)
            .putInt(PREF_ANSWER_RING_DELAY, clamped)
            .apply();
        boolean runtimeEnabled = effectiveDesired && isDialerRoleHeld(appContext);
        return autoAnswerScheduler.configure(runtimeEnabled, clamped);
    }

    /** Re-evaluates runtime auto-answer and daemon transport after ROLE_DIALER grant/revocation. */
    void onDialerRoleStateChanged() {
        boolean roleHeld = isDialerRoleHeld(appContext);
        syncAutoAnswerFromPreferences();
        if (roleHeld) {
            ensureTelephonyFallbackRegistered();
            daemonTransport.start();
        } else {
            autoAnswerScheduler.cancelForCall(null, "dialer_role_revoked");
            if (!isOutboundCompanionActive()) {
                stopNativeAudioSession("dialer_role_revoked");
                PhoneLineCompanionService.stop(appContext);
                releaseWakeLock();
                daemonTransport.stop();
            }
        }
        refreshAudioAndRoleMetadata();
        notifyListeners(true);
    }

    boolean isOutboundCompanionActive() {
        return !isDialerRoleHeld(appContext) && companionModeEnabled;
    }

    boolean isPhoneLineTransportEligible() {
        return isDialerRoleHeld(appContext) || isOutboundCompanionActive();
    }

    boolean isAllowBluetoothListenIn() {
        return allowBluetoothListenIn;
    }

    CompanionStatus getCompanionStatus() {
        String effectiveRole = isDialerRoleHeld(appContext)
            ? DEVICE_ROLE_FULL_LINE
            : (isOutboundCompanionActive() ? DEVICE_ROLE_OUTBOUND_COMPANION : DEVICE_ROLE_DISABLED);
        return new CompanionStatus(
            companionModeEnabled,
            effectiveRole,
            allowBluetoothListenIn,
            companionGuard.hasOverseerOwnedCall(),
            companionGuard.activeCallId()
        );
    }

    CompanionStatus configureCompanionMode(boolean enabled) {
        companionModeEnabled = enabled;
        SharedPreferences.Editor editor = appContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putBoolean(PREF_COMPANION_MODE_ENABLED, enabled);
        if (!enabled) {
            remoteDeviceRole = DEVICE_ROLE_DISABLED;
            editor.putString(PREF_DEVICE_ROLE, DEVICE_ROLE_DISABLED);
        }
        editor.apply();
        if (isPhoneLineTransportEligible()) {
            daemonTransport.start();
            if (isOutboundCompanionActive()) {
                controlExecutor.execute(this::ensureCompanionPreciseCallObserver);
            }
        } else if (!isDialerRoleHeld(appContext)) {
            stopNativeAudioSession("companion_mode_disabled");
            companionGuard.disarmIfCallMatches(null);
            PhoneLineCompanionService.stop(appContext);
            releaseWakeLock();
            teardownCompanionPreciseCallObserver();
            daemonTransport.stop();
        }
        refreshAudioAndRoleMetadata();
        notifyListeners(true);
        return getCompanionStatus();
    }

    boolean configureAllowBluetoothListenIn(boolean allow) {
        allowBluetoothListenIn = allow;
        appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putBoolean(PREF_ALLOW_BLUETOOTH_LISTEN_IN, allow)
            .apply();
        notifyListeners(false);
        return allowBluetoothListenIn;
    }

    static String normalizeDeviceRole(String raw) {
        if (raw == null || raw.isBlank()) return DEVICE_ROLE_DISABLED;
        String lower = raw.trim().toLowerCase(Locale.ROOT);
        if (DEVICE_ROLE_FULL_LINE.equals(lower)) return DEVICE_ROLE_FULL_LINE;
        if (DEVICE_ROLE_OUTBOUND_COMPANION.equals(lower)) return DEVICE_ROLE_OUTBOUND_COMPANION;
        return DEVICE_ROLE_DISABLED;
    }

    void applyRemoteDeviceRole(String rawRole) {
        String normalized = normalizeDeviceRole(rawRole);
        remoteDeviceRole = normalized;
        boolean nextCompanion = DEVICE_ROLE_OUTBOUND_COMPANION.equals(normalized);
        companionModeEnabled = nextCompanion;
        appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(PREF_DEVICE_ROLE, normalized)
            .putBoolean(PREF_COMPANION_MODE_ENABLED, nextCompanion)
            .apply();
        if (isPhoneLineTransportEligible()) {
            daemonTransport.start();
            if (isOutboundCompanionActive()) {
                controlExecutor.execute(this::ensureCompanionPreciseCallObserver);
            }
        } else if (!isDialerRoleHeld(appContext)) {
            stopNativeAudioSession("device_role_disabled");
            companionGuard.disarmIfCallMatches(null);
            PhoneLineCompanionService.stop(appContext);
            releaseWakeLock();
            teardownCompanionPreciseCallObserver();
            daemonTransport.stop();
        }
        refreshAudioAndRoleMetadata();
        notifyListeners(false);
    }

    /**
     * Invoked by {@link HandoffMessagingService} on a strict zero-PII {@code phoneLineWake} FCM
     * push to wake a Doze-sleeping phone and immediately reconnect the SSE command stream.
     */
    void onFcmWakeReceived() {
        if (!SecureCredentialPlugin.hasStoredEnrollment(appContext)) return;
        if (!isPhoneLineTransportEligible()) {
            Log.i(TAG, "Ignoring FCM phoneLineWake on unassigned device");
            return;
        }
        acquireWakeLockBounded(FCM_WAKE_LOCK_TIMEOUT_MS);
        Log.i(TAG, "FCM phoneLineWake received; nudging daemon transport immediately");
        daemonTransport.nudgeForWake();
    }

    private void acquireWakeLockBounded(long timeoutMs) {
        if (timeoutMs <= 0L) return;
        try {
            PowerManager pm = appContext.getSystemService(PowerManager.class);
            if (pm == null) return;
            synchronized (wakeLockSync) {
                if (companionWakeLock == null) {
                    companionWakeLock = pm.newWakeLock(
                        PowerManager.PARTIAL_WAKE_LOCK,
                        "Overseer:PhoneLineCompanionWake"
                    );
                    companionWakeLock.setReferenceCounted(false);
                }
                companionWakeLock.acquire(timeoutMs);
            }
        } catch (RuntimeException err) {
            Log.w(TAG, "Unable to acquire bounded phone-line wake lock: " + err.getMessage());
        }
    }

    private void releaseWakeLock() {
        synchronized (wakeLockSync) {
            if (companionWakeLock != null) {
                try {
                    if (companionWakeLock.isHeld()) {
                        companionWakeLock.release();
                    }
                } catch (RuntimeException ignored) {
                    // Already released or timed out.
                }
            }
        }
    }

    PhoneLineNativeAudioCapability.Status configureAudioBackend(String rawBackend) {
        String normalized = PhoneLineNativeAudioCapability.normalizeBackend(rawBackend);
        boolean changed = !normalized.equals(audioBackendPreference);
        audioBackendPreference = normalized;
        appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(PREF_AUDIO_BACKEND, normalized)
            .apply();
        if (changed) {
            synchronized (nativeAudioLock) {
                failedNativeCallId = null;
            }
        }
        if (PhoneLineNativeAudioCapability.BACKEND_VOCALIS.equals(normalized)) {
            stopNativeAudioSession("backend_switched_to_vocalis");
        }
        refreshAudioAndRoleMetadata();
        notifyListeners(true);
        return getNativeAudioStatus();
    }

    PhoneLineNativeAudioCapability.Status getNativeAudioStatus() {
        return PhoneLineNativeAudioCapability.detect(
            appContext,
            audioBackendPreference,
            activeNativeDuplex,
            activeNativeTxStrategy
        );
    }

    void requestShizukuPermission(Consumer<PhoneLineNativeAudioCapability.Status> callback) {
        final Shizuku.OnRequestPermissionResultListener[] listenerRef =
            new Shizuku.OnRequestPermissionResultListener[1];
        boolean listenerAdded = false;
        try {
            if (!Shizuku.pingBinder()) {
                refreshAudioAndRoleMetadata();
                callback.accept(getNativeAudioStatus());
                return;
            }
            if (Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED) {
                refreshAudioAndRoleMetadata();
                notifyListeners(true);
                callback.accept(getNativeAudioStatus());
                return;
            }
            listenerRef[0] = (requestCode, grantResult) -> {
                if (requestCode != SHIZUKU_PERMISSION_REQUEST_CODE) return;
                try {
                    Shizuku.removeRequestPermissionResultListener(listenerRef[0]);
                } catch (Throwable ignored) {
                    // Listener already removed.
                }
                refreshAudioAndRoleMetadata();
                notifyListeners(true);
                callback.accept(getNativeAudioStatus());
            };
            Shizuku.addRequestPermissionResultListener(listenerRef[0]);
            listenerAdded = true;
            Shizuku.requestPermission(SHIZUKU_PERMISSION_REQUEST_CODE);
        } catch (Throwable err) {
            if (listenerAdded && listenerRef[0] != null) {
                try {
                    Shizuku.removeRequestPermissionResultListener(listenerRef[0]);
                } catch (Throwable ignored) {
                    // Listener already removed.
                }
            }
            Log.w(TAG, "Shizuku permission request failed: " + err.getMessage());
            refreshAudioAndRoleMetadata();
            callback.accept(getNativeAudioStatus());
        }
    }

    private void syncAudioBackendFromPreferences() {
        SharedPreferences prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        audioBackendPreference = PhoneLineNativeAudioCapability.normalizeBackend(
            prefs.getString(PREF_AUDIO_BACKEND, PhoneLineNativeAudioCapability.BACKEND_AUTO)
        );
    }

    private void syncCompanionPreferences() {
        SharedPreferences prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        allowBluetoothListenIn = prefs.getBoolean(PREF_ALLOW_BLUETOOTH_LISTEN_IN, false);
        companionModeEnabled = prefs.getBoolean(PREF_COMPANION_MODE_ENABLED, false);
        remoteDeviceRole = normalizeDeviceRole(prefs.getString(PREF_DEVICE_ROLE, DEVICE_ROLE_DISABLED));
    }

    private boolean maybeStartNativeAudioForActiveCall(PhoneLineCallState.Snapshot snap) {
        return maybeStartNativeAudioForActiveCall(snap, false);
    }

    private boolean maybeStartNativeAudioForActiveCall(
        PhoneLineCallState.Snapshot snap,
        boolean companionOutboundArmedActive
    ) {
        if (snap == null || snap.callId() == null) return false;
        boolean roleHeld = isDialerRoleHeld(appContext);
        PhoneLineNativeAudioCapability.Status capability = PhoneLineNativeAudioCapability.detect(
            appContext,
            audioBackendPreference,
            false,
            null
        );
        if (!PhoneLineNativeAudioCapability.shouldActivateNative(
                audioBackendPreference,
                capability,
                roleHeld,
                companionOutboundArmedActive,
                snap.state()
            )) {
            return false;
        }
        if (!SecureCredentialPlugin.hasStoredEnrollment(appContext)) {
            return false;
        }
        PhoneLineNativeWebRtcSession replaced = null;
        PhoneLineNativeWebRtcSession created;
        synchronized (nativeAudioLock) {
            if (activeNativeSession != null && Objects.equals(activeNativeCallId, snap.callId())) {
                return true;
            }
            replaced = detachNativeAudioSessionLocked();
            final PhoneLineNativeWebRtcSession[] holder = new PhoneLineNativeWebRtcSession[1];
            created = new PhoneLineNativeWebRtcSession(
                appContext,
                snap.callId(),
                capability.mode(),
                snap.callerNumber(),
                snap.direction(),
                allowBluetoothListenIn,
                new PhoneLineNativeWebRtcSession.Listener() {
                    @Override
                    public void onDuplexActive(String activeCallId, String mode, String txStrategy) {
                        synchronized (nativeAudioLock) {
                            if (activeNativeSession != holder[0]
                                    || !Objects.equals(activeNativeCallId, activeCallId)) {
                                return;
                            }
                            activeNativeDuplex = true;
                            activeNativeTxStrategy = txStrategy;
                        }
                        refreshAudioAndRoleMetadata();
                        notifyListeners(true);
                    }

                    @Override
                    public void onSessionEnded(String endedCallId, String reason) {
                        boolean failedUnexpectedly = false;
                        synchronized (nativeAudioLock) {
                            if (activeNativeSession == holder[0]) {
                                activeNativeSession = null;
                                activeNativeCallId = null;
                                activeNativeDuplex = false;
                                activeNativeTxStrategy = null;
                                if (!"daemon_phone_call_ended".equals(reason)
                                        && !"owner_take_over".equals(reason)) {
                                    failedNativeCallId = endedCallId;
                                    failedUnexpectedly = true;
                                }
                            }
                        }
                        refreshAudioAndRoleMetadata();
                        notifyListeners(true);
                        if (failedUnexpectedly && roleHeld) {
                            PhoneLineCallState.Snapshot latest = stateTracker.snapshot();
                            if (shouldRetryUsbFallbackOnNativeFailure(
                                    endedCallId,
                                    latest.state(),
                                    latest.callId(),
                                    audioBackendPreference,
                                    manuallyRoutedCallId
                                )) {
                                maybeAutoRouteUsbHeadsetAsync(true);
                            }
                        }
                    }
                }
            );
            holder[0] = created;
            activeNativeSession = created;
            activeNativeCallId = snap.callId();
            activeNativeDuplex = true;
            activeNativeTxStrategy = null;
        }
        if (replaced != null) {
            replaced.stop("replaced_by_new_call");
        }
        created.start();
        refreshAudioAndRoleMetadata();
        return true;
    }

    private void stopNativeAudioSession(String reason) {
        PhoneLineNativeWebRtcSession stopped;
        boolean changed;
        synchronized (nativeAudioLock) {
            changed = activeNativeDuplex || activeNativeSession != null || activeNativeCallId != null;
            stopped = detachNativeAudioSessionLocked();
        }
        if (stopped != null) {
            stopped.stop(reason);
        }
        if (changed) {
            refreshAudioAndRoleMetadata();
        }
    }

    private void stopNativeAudioSessionForTakeOver(String reason, long awaitTimeoutMs) {
        PhoneLineNativeWebRtcSession stopped;
        boolean changed;
        synchronized (nativeAudioLock) {
            changed = activeNativeDuplex || activeNativeSession != null || activeNativeCallId != null;
            stopped = detachNativeAudioSessionLocked();
        }
        if (stopped != null) {
            stopped.stopForTakeOver(reason, awaitTimeoutMs);
        }
        if (changed) {
            refreshAudioAndRoleMetadata();
        }
    }

    private PhoneLineNativeWebRtcSession detachNativeAudioSessionLocked() {
        PhoneLineNativeWebRtcSession current = activeNativeSession;
        activeNativeSession = null;
        activeNativeCallId = null;
        activeNativeDuplex = false;
        activeNativeTxStrategy = null;
        return current;
    }

    private void syncAutoAnswerFromPreferences() {
        SharedPreferences prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        int savedRings = prefs.getInt(
            PREF_ANSWER_RING_DELAY,
            PhoneLineAutoAnswerScheduler.DEFAULT_ANSWER_RING_DELAY
        );
        boolean desired = prefs.getBoolean(PREF_AUTO_ANSWER_DESIRED, savedRings > 0);
        boolean runtimeEnabled = desired && savedRings > 0 && isDialerRoleHeld(appContext);
        autoAnswerScheduler.configure(runtimeEnabled, savedRings);
    }

    void cancelAutoAnswer(String callId, String reason) {
        autoAnswerScheduler.cancelForCall(callId, reason);
    }

    void attachInCallService(PhoneLineInCallService service) {
        this.boundService = service;
        syncAutoAnswerFromPreferences();
        refreshAudioAndRoleMetadata();
        if (isDialerRoleHeld(appContext)) {
            daemonTransport.start();
        }
        notifyListeners(true);
    }

    void detachInCallService(PhoneLineInCallService service) {
        if (this.boundService == service) {
            this.boundService = null;
            stopNativeAudioSession("incall_service_unbound");
            cancelActiveDtmf(null);
            autoAnswerScheduler.cancelForCall(null, "incall_service_unbound");
            if (!isDialerRoleHeld(appContext)) {
                autoAnswerScheduler.configure(false, autoAnswerScheduler.snapshot().answerRingDelay());
                daemonTransport.stop();
            }
            this.availableEndpoints = List.of();
            this.activeEndpoint = null;
            this.muted = false;
            this.manuallyRoutedCallId = null;
            stateTracker.clearToIdle(System.currentTimeMillis());
            refreshAudioAndRoleMetadata();
            notifyListeners(true);
        }
    }

    /** Forwards per-call state transitions directly to the auto-answer scheduler (multi-call safe). */
    void onPerCallStateChanged(String callId, int telecomState, long monotonicEnteredAtMs) {
        String mapped = PhoneLineCallState.mapInCallState(telecomState);
        autoAnswerScheduler.onCallStateChanged(callId, mapped, monotonicEnteredAtMs);
    }

    PhoneLineCallState.Snapshot onPrimaryCallUpdated(
        String callId,
        int telecomState,
        String direction,
        String rawHandle,
        String callerDisplayName,
        long connectTimeMillis,
        String disconnectCauseLabel,
        PhoneAccountHandle accountHandle
    ) {
        PhoneLineCallState.Snapshot previous = stateTracker.snapshot();
        String defaultCountryIso = resolveDefaultCountryIso(appContext, accountHandle);
        PhoneLineCallState.Snapshot snap = stateTracker.updateFromInCall(
            callId,
            telecomState,
            direction,
            rawHandle,
            callerDisplayName,
            connectTimeMillis,
            disconnectCauseLabel,
            System.currentTimeMillis(),
            defaultCountryIso
        );
        refreshAudioAndRoleMetadata();

        NativeCallAction action;
        PhoneLineNativeWebRtcSession toStop = null;
        boolean nativeActiveForCall;
        synchronized (nativeAudioLock) {
            action = planPrimaryCallTransition(
                previous.state(),
                previous.callId(),
                snap.state(),
                snap.callId(),
                activeNativeCallId,
                failedNativeCallId,
                manuallyRoutedCallId
            );
            if (action.clearFailedCallId()) {
                failedNativeCallId = null;
            }
            if (action.stopExisting()) {
                toStop = detachNativeAudioSessionLocked();
            }
            nativeActiveForCall = activeNativeSession != null
                && Objects.equals(activeNativeCallId, snap.callId());
        }
        if (toStop != null) {
            toStop.stop(action.stopReason());
            refreshAudioAndRoleMetadata();
        }
        if (action.startNative() && !Objects.equals(snap.callId(), takenOverFullLineCallId)) {
            nativeActiveForCall = maybeStartNativeAudioForActiveCall(snap, false);
        }
        if (!nativeActiveForCall && action.autoRouteUsb()) {
            maybeAutoRouteUsbHeadsetAsync(action.forceUsbFallback());
        }
        notifyListeners(true);
        return snap;
    }

    /**
     * Resolves the SIM/network ISO-3166-1 alpha-2 country code for domestic carrier caller IDs
     * delivered without an international prefix. Deliberately avoids {@link java.util.Locale}
     * fallback so a phone UI language (e.g. {@code en_US}) never overrides the active SIM country.
     */
    @SuppressLint("MissingPermission")
    static String resolveDefaultCountryIso(Context context, PhoneAccountHandle accountHandle) {
        if (context == null) return null;
        TelephonyManager telephony = context.getSystemService(TelephonyManager.class);
        if (telephony == null) return null;

        if (accountHandle != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                TelephonyManager scoped = telephony.createForPhoneAccountHandle(accountHandle);
                if (scoped != null) {
                    String scopedIso = PhoneLineNumberNormalizer.normalizeCountryIso(
                        scoped.getNetworkCountryIso()
                    );
                    if (scopedIso != null) return scopedIso;
                    scopedIso = PhoneLineNumberNormalizer.normalizeCountryIso(scoped.getSimCountryIso());
                    if (scopedIso != null) return scopedIso;
                }
            } catch (RuntimeException ignored) {
                // Fall back to default TelephonyManager network/SIM country lookup below.
            }
        }

        try {
            String networkIso = PhoneLineNumberNormalizer.normalizeCountryIso(
                telephony.getNetworkCountryIso()
            );
            if (networkIso != null) return networkIso;
        } catch (RuntimeException ignored) {
            // Continue to SIM / slot fallback.
        }

        try {
            String simIso = PhoneLineNumberNormalizer.normalizeCountryIso(telephony.getSimCountryIso());
            if (simIso != null) return simIso;
        } catch (RuntimeException ignored) {
            // Continue to multi-SIM slot fallback.
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                int slots = telephony.getActiveModemCount();
                for (int slot = 0; slot < slots; slot++) {
                    String slotIso = PhoneLineNumberNormalizer.normalizeCountryIso(
                        telephony.getNetworkCountryIso(slot)
                    );
                    if (slotIso != null) return slotIso;
                }
            } catch (RuntimeException ignored) {
                // Fail closed: return null when telephony cannot provide a country ISO.
            }
        }
        return null;
    }

    void onInCallRemoved(String callId, boolean hasRemainingCalls) {
        PhoneLineNativeWebRtcSession toStop = null;
        synchronized (nativeAudioLock) {
            if (!hasRemainingCalls
                    || (activeNativeSession != null
                        && callId != null
                        && Objects.equals(callId, activeNativeCallId))) {
                toStop = detachNativeAudioSessionLocked();
            }
            if (!hasRemainingCalls || (callId != null && Objects.equals(callId, failedNativeCallId))) {
                failedNativeCallId = null;
            }
        }
        if (toStop != null) {
            toStop.stop("call_removed");
        }
        cancelActiveDtmf(callId);
        autoAnswerScheduler.onCallRemoved(callId);
        if (callId != null && callId.equals(manuallyRoutedCallId)) {
            manuallyRoutedCallId = null;
        }
        if (callId != null && callId.equals(takenOverFullLineCallId)) {
            takenOverFullLineCallId = null;
        }
        if (!hasRemainingCalls) {
            takenOverFullLineCallId = null;
            stateTracker.clearToIdle(System.currentTimeMillis());
        }
        refreshAudioAndRoleMetadata();
        notifyListeners(true);
    }

    void onActiveAudioEndpointChanged(PhoneLineAudioRouteSelector.EndpointInfo endpoint) {
        this.activeEndpoint = endpoint;
        // CRITICAL GATE: Audio route changes update metadata ONLY, never cellular call state.
        if (refreshAudioAndRoleMetadata()) {
            notifyListeners(true);
        }
    }

    void onAvailableAudioEndpointsChanged(List<PhoneLineAudioRouteSelector.EndpointInfo> endpoints) {
        this.availableEndpoints = endpoints == null
            ? List.of()
            : Collections.unmodifiableList(new ArrayList<>(endpoints));
        // CRITICAL GATE: USB plug/unplug updates usbHeadsetConnected ONLY, never cellular call state.
        if (refreshAudioAndRoleMetadata()) {
            notifyListeners(true);
        }
    }

    void onMuteStateChanged(boolean nextMuted) {
        if (this.muted == nextMuted) return;
        this.muted = nextMuted;
        notifyListeners(false);
    }

    /** Refreshes fallback TelephonyCallback registration when ROLE_DIALER & READ_PHONE_STATE are held. */
    void ensureTelephonyFallbackRegistered() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return;
        if (!isDialerRoleHeld(appContext)) return;
        if (appContext.checkSelfPermission(Manifest.permission.READ_PHONE_STATE)
                != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        synchronized (this) {
            if (telephonyCallback != null) return;
            TelephonyManager telephony = appContext.getSystemService(TelephonyManager.class);
            if (telephony == null) return;
            registerTelephonyCallbackApi31(telephony);
        }
    }

    @RequiresApi(api = Build.VERSION_CODES.S)
    private void registerTelephonyCallbackApi31(TelephonyManager telephony) {
        TelephonyCallback cb = new CallStateFallbackCallback();
        try {
            telephony.registerTelephonyCallback(controlExecutor, cb);
            telephonyCallback = cb;
        } catch (RuntimeException error) {
            Log.w(TAG, "Unable to register TelephonyCallback fallback: " + error.getMessage());
        }
    }

    @RequiresApi(api = Build.VERSION_CODES.S)
    private final class CallStateFallbackCallback extends TelephonyCallback
            implements TelephonyCallback.CallStateListener {
        @Override
        public void onCallStateChanged(int state) {
            // InCallService is authoritative whenever ROLE_DIALER is bound; ignore on non-dialer phones.
            if (boundService != null || !isDialerRoleHeld(appContext)) return;
            long now = System.currentTimeMillis();
            PhoneLineCallState.Snapshot current = stateTracker.snapshot();
            boolean needsFreshId = current.callId() == null
                || PhoneLineCallState.STATE_IDLE.equals(current.state())
                || PhoneLineCallState.STATE_ENDED.equals(current.state());
            String callId = needsFreshId
                ? "telephony-" + fallbackCallSeq.incrementAndGet()
                : current.callId();
            PhoneLineCallState.Snapshot updated = stateTracker.updateFromTelephonyFallback(
                state,
                callId,
                null,
                now
            );
            refreshAudioAndRoleMetadata();
            if (PhoneLineCallState.STATE_ENDED.equals(updated.state()) && updated.callId() != null) {
                autoAnswerScheduler.onCallRemoved(updated.callId());
            }
            notifyListeners(true);
            if (PhoneLineCallState.STATE_ENDED.equals(updated.state())) {
                String endedId = updated.callId();
                mainHandler.postDelayed(() -> {
                    PhoneLineCallState.Snapshot latest = stateTracker.snapshot();
                    if (boundService == null
                            && endedId != null
                            && endedId.equals(latest.callId())
                            && PhoneLineCallState.STATE_ENDED.equals(latest.state())) {
                        stateTracker.clearToIdle(System.currentTimeMillis());
                        notifyListeners(true);
                    }
                }, 400L);
            }
        }
    }

    private void registerAudioDeviceWatcher() {
        AudioManager audioManager = appContext.getSystemService(AudioManager.class);
        if (audioManager == null) return;
        audioDeviceCallback = new AudioDeviceCallback() {
            @Override
            public void onAudioDevicesAdded(AudioDeviceInfo[] addedDevices) {
                if (refreshAudioAndRoleMetadata()) {
                    notifyListeners(true);
                }
            }

            @Override
            public void onAudioDevicesRemoved(AudioDeviceInfo[] removedDevices) {
                if (refreshAudioAndRoleMetadata()) {
                    notifyListeners(true);
                }
            }
        };
        try {
            audioManager.registerAudioDeviceCallback(audioDeviceCallback, mainHandler);
        } catch (RuntimeException error) {
            Log.w(TAG, "Unable to register AudioDeviceCallback: " + error.getMessage());
        }
    }

    private boolean isAudioManagerUsbHeadsetPresent() {
        AudioManager audioManager = appContext.getSystemService(AudioManager.class);
        if (audioManager == null) return false;
        AudioDeviceInfo[] devices = audioManager.getDevices(AudioManager.GET_DEVICES_ALL);

        // Track USB_DEVICE entries by product name because Android exposes sink & source separately.
        java.util.Set<String> usbSinks = new java.util.HashSet<>();
        java.util.Set<String> usbSources = new java.util.HashSet<>();
        for (AudioDeviceInfo device : devices) {
            int type = device.getType();
            CharSequence product = device.getProductName();
            String name = product != null ? product.toString() : "";
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && type == AudioDeviceInfo.TYPE_USB_HEADSET) {
                return true;
            }
            if (type == AudioDeviceInfo.TYPE_USB_DEVICE) {
                if (device.isSink()) usbSinks.add(name);
                if (device.isSource()) usbSources.add(name);
            }
        }
        for (String name : usbSinks) {
            if (usbSources.contains(name)
                    && PhoneLineAudioRouteSelector.isUsbAudioHeadsetDevice(
                        PhoneLineAudioRouteSelector.AUDIO_DEVICE_TYPE_USB_DEVICE,
                        name,
                        true,
                        true
                    )) {
                return true;
            }
        }
        return false;
    }

    private boolean refreshAudioAndRoleMetadata() {
        String route = PhoneLineAudioRouteSelector.canonicalRouteName(activeEndpoint);
        boolean usbConnected = PhoneLineAudioRouteSelector.isUsbHeadsetConnected(
            availableEndpoints,
            isAudioManagerUsbHeadsetPresent()
        );
        boolean hasRole = isDialerRoleHeld(appContext);
        long now = System.currentTimeMillis();
        boolean routeChanged = stateTracker.updateAudioAndRoleMetadata(
            route,
            usbConnected,
            hasRole,
            now
        );
        PhoneLineNativeAudioCapability.Status nativeStatus = getNativeAudioStatus();
        boolean nativeChanged = stateTracker.updateNativeAudioMetadata(nativeStatus, now);
        return routeChanged || nativeChanged;
    }

    private boolean triggerAutoAnswer(String callId) {
        // Strict gate: never auto-answer unless ROLE_DIALER is held and InCallService is bound.
        if (!isDialerRoleHeld(appContext) || boundService == null) {
            return false;
        }
        CommandOutcome outcome = answerCall(callId, false);
        return outcome.ok();
    }

    private void maybeAutoRouteUsbHeadsetAsync(boolean forceFallback) {
        PhoneLineInCallService service = boundService;
        if (service == null) return;
        if (PhoneLineNativeAudioCapability.BACKEND_NATIVE.equals(audioBackendPreference)) {
            return;
        }
        if (!forceFallback
                && PhoneLineNativeAudioCapability.shouldSkipUsbAutoRoute(
                    audioBackendPreference,
                    getNativeAudioStatus()
                )) {
            return;
        }
        if (!PhoneLineAudioRouteSelector.isUsbHeadsetConnected(
                availableEndpoints,
                isAudioManagerUsbHeadsetPresent())) {
            return;
        }
        // Run on dedicated audioRouteExecutor so it never blocks remote endCall/answer on controlExecutor.
        audioRouteExecutor.execute(() -> {
            PhoneLineInCallService current = boundService;
            if (current != null) {
                current.requestAudioRoute(PhoneLineAudioRouteSelector.ROUTE_USB_HEADSET);
            }
        });
    }

    CommandOutcome answerCall(String callId, boolean manual) {
        if (!manual && !isDialerRoleHeld(appContext)) {
            return CommandOutcome.failure("ROLE_DIALER is required for remote call answer");
        }
        autoAnswerScheduler.cancelForCall(callId, manual ? "manual_answer" : "remote_answer");
        PhoneLineInCallService service = boundService;
        if (service != null) {
            return service.answerCall(callId);
        }
        return answerViaTelecomFallback();
    }

    @SuppressLint("MissingPermission")
    @SuppressWarnings("deprecation")
    private CommandOutcome answerViaTelecomFallback() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return CommandOutcome.failure("ROLE_DIALER is required to answer calls on this Android version");
        }
        if (appContext.checkSelfPermission(Manifest.permission.ANSWER_PHONE_CALLS)
                != PackageManager.PERMISSION_GRANTED) {
            return CommandOutcome.failure("ANSWER_PHONE_CALLS permission is required to answer without ROLE_DIALER");
        }
        TelecomManager telecom = appContext.getSystemService(TelecomManager.class);
        if (telecom == null) {
            return CommandOutcome.failure("TelecomManager unavailable");
        }
        try {
            telecom.acceptRingingCall();
            return CommandOutcome.success(stateTracker.snapshot().callId());
        } catch (RuntimeException error) {
            return CommandOutcome.failure("TelecomManager.acceptRingingCall failed: " + error.getMessage());
        }
    }

    CommandOutcome endCall(String callId, String reason, boolean manual) {
        boolean roleHeld = isDialerRoleHeld(appContext);
        boolean companionActive = isOutboundCompanionActive();
        if (!manual && !roleHeld && !companionActive) {
            return CommandOutcome.failure("ROLE_DIALER or outbound companion mode is required for remote call hangup");
        }
        if (!manual && !roleHeld && !companionGuard.hasOverseerOwnedCall()) {
            return CommandOutcome.failure("No Overseer-initiated outbound companion call to end");
        }
        autoAnswerScheduler.cancelForCall(callId, manual ? "manual_hangup" : "remote_hangup");
        PhoneLineInCallService service = boundService;
        if (service != null) {
            cancelActiveDtmf(callId);
            return service.endCall(callId);
        }
        String ownedCallId = companionGuard.activeCallId();
        if (!manual && !roleHeld && callId != null && !callId.isBlank()
                && ownedCallId != null && !callId.equals(ownedCallId)) {
            return CommandOutcome.failure("Requested callId does not match the active Overseer companion call");
        }

        // Execute Telecom / Shizuku hangup FIRST while keeping companion guard armed if hangup fails.
        CommandOutcome hangupOutcome = endViaTelecomFallback();
        if (!hangupOutcome.ok()) {
            hangupOutcome = endCallViaShizuku();
        }
        if (!hangupOutcome.ok()) {
            return hangupOutcome;
        }

        // Only after hangup succeeds: tear down native audio, disarm guard, and transition to ENDED.
        String endedCallId =
            (callId != null && !callId.isBlank())
                ? callId
                : (ownedCallId != null ? ownedCallId : stateTracker.snapshot().callId());
        String endedNumber = companionGuard.activePhoneNumber() != null
            ? companionGuard.activePhoneNumber()
            : stateTracker.snapshot().callerNumber();
        cancelActiveDtmf(endedCallId);
        stopNativeAudioSession(manual ? "manual_hangup" : "remote_hangup");
        PhoneLineCompanionService.stop(appContext);
        releaseWakeLock();
        companionGuard.disarmIfCallMatches(endedCallId);
        long now = System.currentTimeMillis();
        if (endedCallId != null) {
            stateTracker.updateFromCompanionOutbound(
                endedCallId,
                PhoneLineCallState.STATE_ENDED,
                endedNumber,
                now
            );
            refreshAudioAndRoleMetadata();
            notifyListeners(true);
            final String scheduledEndedCallId = endedCallId;
            mainHandler.postDelayed(() -> {
                PhoneLineCallState.Snapshot latest = stateTracker.snapshot();
                if (boundService == null
                        && scheduledEndedCallId.equals(latest.callId())
                        && PhoneLineCallState.STATE_ENDED.equals(latest.state())) {
                    stateTracker.clearToIdle(System.currentTimeMillis());
                    refreshAudioAndRoleMetadata();
                    notifyListeners(true);
                }
            }, 350L);
        } else {
            stateTracker.clearToIdle(now);
            refreshAudioAndRoleMetadata();
            notifyListeners(true);
        }
        return CommandOutcome.success(endedCallId);
    }

    @SuppressLint("MissingPermission")
    @SuppressWarnings("deprecation")
    private CommandOutcome endViaTelecomFallback() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
            return CommandOutcome.failure("ROLE_DIALER is required to end calls on this Android version");
        }
        if (appContext.checkSelfPermission(Manifest.permission.ANSWER_PHONE_CALLS)
                != PackageManager.PERMISSION_GRANTED) {
            return CommandOutcome.failure("ANSWER_PHONE_CALLS permission is required to end calls without ROLE_DIALER");
        }
        TelecomManager telecom = appContext.getSystemService(TelecomManager.class);
        if (telecom == null) {
            return CommandOutcome.failure("TelecomManager unavailable");
        }
        try {
            boolean ended = telecom.endCall();
            if (!ended) {
                return CommandOutcome.failure("No active or ringing cellular call to end");
            }
            return CommandOutcome.success(stateTracker.snapshot().callId());
        } catch (RuntimeException error) {
            return CommandOutcome.failure("TelecomManager.endCall failed: " + error.getMessage());
        }
    }

    /**
     * Immediately drops Marta (stops WebRTC + native audio engine), unmutes the physical mic,
     * restores communication audio routing, clears Overseer call ownership so Marta will not
     * re-attach, and keeps the live cellular call open so the owner can speak directly.
     */
    CommandOutcome takeOverCall(String callId, String reason) {
        PhoneLineCallState.Snapshot current = stateTracker.snapshot();
        String targetCallId = (callId != null && !callId.isBlank()) ? callId : current.callId();
        boolean hadActiveNative;
        synchronized (nativeAudioLock) {
            hadActiveNative = activeNativeSession != null || activeNativeDuplex;
        }
        PhoneLineCompanionGuard.TakeOverOutcome companionOutcome = companionGuard.markTakenOver();
        if (!hadActiveNative
                && !companionOutcome.hadOwnedCall()
                && !PhoneLineCallState.STATE_ACTIVE.equals(current.state())
                && !PhoneLineCallState.STATE_DIALING.equals(current.state())) {
            return CommandOutcome.failure("No active Overseer phone call to take over");
        }

        if (boundService != null && targetCallId != null) {
            takenOverFullLineCallId = targetCallId;
        }
        cancelActiveDtmf(targetCallId);
        autoAnswerScheduler.cancelForCall(targetCallId, "owner_take_over");
        // Stop duplex with forceUnmute=true inside the owning audio process and wait (bounded 2s)
        // BEFORE local AudioManager restore so Shizuku/priv-app clears its route client & mic mute first.
        stopNativeAudioSessionForTakeOver("owner_take_over", TAKE_OVER_TEARDOWN_TIMEOUT_MS);
        PhoneLineNativeAudioEngine.restoreForOwnerTakeOver(appContext);
        PhoneLineInCallService service = boundService;
        if (service != null) {
            service.setCallMuted(false);
        }
        PhoneLineCompanionService.stop(appContext);
        releaseWakeLock();
        if (boundService == null) {
            stateTracker.clearToIdle(System.currentTimeMillis());
        }
        refreshAudioAndRoleMetadata();
        notifyListeners(true);
        return CommandOutcome.success(
            targetCallId != null ? targetCallId : companionOutcome.callId()
        );
    }

    @SuppressLint("MissingPermission")
    CommandOutcome placeCall(String rawPhoneNumber, boolean manual) {
        boolean roleHeld = isDialerRoleHeld(appContext);
        boolean companionActive = isOutboundCompanionActive();
        if (!manual && !roleHeld && !companionActive) {
            return CommandOutcome.failure(
                "ROLE_DIALER or outbound companion mode is required to place remote outbound calls"
            );
        }
        String normalized = PhoneLineNumberNormalizer.normalizeDialableTarget(rawPhoneNumber);
        if (normalized == null) {
            return CommandOutcome.failure("Invalid outbound phone number: strict E.164 is required");
        }

        if (!roleHeld && companionActive) {
            return placeCompanionOutboundCall(normalized);
        }

        if (appContext.checkSelfPermission(Manifest.permission.CALL_PHONE)
                != PackageManager.PERMISSION_GRANTED) {
            return CommandOutcome.failure("CALL_PHONE permission is required to place outbound calls");
        }
        TelecomManager telecom = appContext.getSystemService(TelecomManager.class);
        if (telecom == null) {
            return CommandOutcome.failure("TelecomManager unavailable");
        }
        try {
            Uri uri = Uri.fromParts("tel", normalized, null);
            Bundle extras = new Bundle();
            telecom.placeCall(uri, extras);
            return CommandOutcome.success(null);
        } catch (RuntimeException error) {
            return CommandOutcome.failure("TelecomManager.placeCall failed: " + error.getMessage());
        }
    }

    @SuppressLint("MissingPermission")
    private boolean isCellularCallLiveForCompanion() {
        if (companionGuard.isCellularCallCurrentlyLive()) {
            return true;
        }
        if (appContext.checkSelfPermission(Manifest.permission.READ_PHONE_STATE)
                == PackageManager.PERMISSION_GRANTED) {
            try {
                TelecomManager telecom = appContext.getSystemService(TelecomManager.class);
                if (telecom != null && telecom.isInCall()) {
                    return true;
                }
            } catch (RuntimeException ignored) {
                // Fall back to PreciseCallState guard tracking.
            }
        }
        return false;
    }

    @SuppressLint("MissingPermission")
    private CommandOutcome placeCompanionOutboundCall(String normalizedE164) {
        if (companionGuard.hasActiveOrTakenOverCall()) {
            return CommandOutcome.failure("An Overseer companion outbound call is already active or taken over");
        }
        if (isCellularCallLiveForCompanion()) {
            return CommandOutcome.failure("Cannot place companion outbound call while another cellular call is active");
        }
        String observerError = ensureCompanionPreciseCallObserver();
        if (observerError != null) {
            return CommandOutcome.failure(observerError);
        }

        String callId = "companion-" + companionCallSeq.incrementAndGet();
        long now = System.currentTimeMillis();
        if (!companionGuard.armOutboundCall(callId, normalizedE164, now)) {
            return CommandOutcome.failure("Cannot place companion outbound call while a cellular call is active or taken over");
        }

        boolean dialed = false;
        String dialError = null;
        if (appContext.checkSelfPermission(Manifest.permission.CALL_PHONE)
                == PackageManager.PERMISSION_GRANTED) {
            TelecomManager telecom = appContext.getSystemService(TelecomManager.class);
            if (telecom != null) {
                try {
                    telecom.placeCall(Uri.fromParts("tel", normalizedE164, null), new Bundle());
                    dialed = true;
                } catch (RuntimeException err) {
                    dialError = "TelecomManager.placeCall failed: " + err.getMessage();
                }
            }
        }
        if (!dialed) {
            CommandOutcome shizukuDial = placeCallViaShizuku(normalizedE164);
            if (shizukuDial.ok()) {
                dialed = true;
            } else {
                dialError = dialError != null
                    ? dialError + "; " + shizukuDial.error()
                    : shizukuDial.error();
            }
        }

        if (!dialed) {
            companionGuard.disarmIfCallMatches(callId);
            return CommandOutcome.failure(
                dialError != null ? dialError : "Failed to dial outbound companion call"
            );
        }

        PhoneLineCompanionService.startOrUpdate(appContext, callId, normalizedE164, false);
        stateTracker.updateFromCompanionOutbound(
            callId,
            PhoneLineCallState.STATE_DIALING,
            normalizedE164,
            System.currentTimeMillis()
        );
        refreshAudioAndRoleMetadata();
        notifyListeners(true);
        return CommandOutcome.success(callId);
    }

    private void onCompanionPreciseCallStateChanged(
        int ringingState,
        int foregroundState,
        int backgroundState
    ) {
        if (boundService != null || isDialerRoleHeld(appContext)) return;
        long now = System.currentTimeMillis();
        PhoneLineCompanionGuard.Transition transition = companionGuard.onPreciseCallState(
            ringingState,
            foregroundState,
            backgroundState,
            now
        );
        switch (transition.action()) {
            case IGNORE -> {
                // Unarmed personal calls and inbound calls are strictly untouched.
            }
            case REPORT_DIALING -> {
                stateTracker.updateFromCompanionOutbound(
                    transition.callId(),
                    PhoneLineCallState.STATE_DIALING,
                    transition.phoneNumber(),
                    now
                );
                refreshAudioAndRoleMetadata();
                notifyListeners(true);
            }
            case START_NATIVE_DUPLEX -> {
                PhoneLineCallState.Snapshot snap = stateTracker.updateFromCompanionOutbound(
                    transition.callId(),
                    PhoneLineCallState.STATE_ACTIVE,
                    transition.phoneNumber(),
                    now
                );
                refreshAudioAndRoleMetadata();
                boolean started = maybeStartNativeAudioForActiveCall(snap, true);
                if (started) {
                    PhoneLineCompanionService.startOrUpdate(
                        appContext,
                        transition.callId(),
                        transition.phoneNumber(),
                        true
                    );
                }
                notifyListeners(true);
            }
            case STOP_AND_END -> {
                String endedCallId = transition.callId();
                cancelActiveDtmf(endedCallId);
                stopNativeAudioSession("companion_call_" + transition.mappedCallState());
                PhoneLineCompanionService.stop(appContext);
                releaseWakeLock();
                stateTracker.updateFromCompanionOutbound(
                    endedCallId,
                    PhoneLineCallState.STATE_ENDED,
                    transition.phoneNumber(),
                    now
                );
                refreshAudioAndRoleMetadata();
                notifyListeners(true);
                mainHandler.postDelayed(() -> {
                    PhoneLineCallState.Snapshot latest = stateTracker.snapshot();
                    if (boundService == null
                            && endedCallId != null
                            && endedCallId.equals(latest.callId())
                            && PhoneLineCallState.STATE_ENDED.equals(latest.state())) {
                        stateTracker.clearToIdle(System.currentTimeMillis());
                        refreshAudioAndRoleMetadata();
                        notifyListeners(true);
                    }
                }, 350L);
            }
        }
    }

    private String ensureCompanionPreciseCallObserver() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            return "Outbound companion PreciseCallState requires Android 12 (API 31+)";
        }
        synchronized (companionObserverLock) {
            if (privAppPreciseCallback != null) return null;
            if (appContext.checkSelfPermission(PERMISSION_READ_PRECISE_PHONE_STATE)
                    == PackageManager.PERMISSION_GRANTED) {
                TelephonyManager tm = appContext.getSystemService(TelephonyManager.class);
                if (tm != null) {
                    try {
                        registerPrivAppPreciseApi31Locked(tm);
                        return null;
                    } catch (Throwable err) {
                        Log.w(TAG, "Direct priv-app PreciseCallState registration failed: " + err.getMessage());
                    }
                }
            }
            if (shizukuPreciseCallbackRegistered
                    && companionShizukuService != null
                    && companionShizukuService.asBinder().pingBinder()) {
                return null;
            }
        }
        try {
            IPhoneLineNativeAudioService svc = bindCompanionShizukuService();
            if (svc == null) {
                return "Shizuku service is unavailable for outbound companion PreciseCallState";
            }
            String raw = svc.registerPreciseCallCallback(preciseCallbackStub);
            JSONObject res = new JSONObject(raw);
            if (!res.optBoolean("ok", false)) {
                synchronized (companionObserverLock) {
                    shizukuPreciseCallbackRegistered = false;
                }
                return res.optString("error", "Failed registering PreciseCallState callback via Shizuku");
            }
            synchronized (companionObserverLock) {
                if (companionShizukuService == svc) {
                    shizukuPreciseCallbackRegistered = true;
                }
            }
            return null;
        } catch (Throwable err) {
            synchronized (companionObserverLock) {
                shizukuPreciseCallbackRegistered = false;
            }
            return "Failed registering companion PreciseCallState observer: " + err.getMessage();
        }
    }

    @RequiresApi(api = Build.VERSION_CODES.S)
    private void registerPrivAppPreciseApi31Locked(TelephonyManager tm) {
        privAppPreciseCallback = PhoneLinePreciseCallListener.register(
            tm,
            controlExecutor,
            this::onCompanionPreciseCallStateChanged
        );
    }

    private IPhoneLineNativeAudioService bindCompanionShizukuService() throws Exception {
        Shizuku.UserServiceArgs staleArgs = null;
        ServiceConnection staleConn = null;
        synchronized (companionObserverLock) {
            if (companionShizukuService != null && companionShizukuService.asBinder().pingBinder()) {
                return companionShizukuService;
            }
            staleArgs = companionShizukuArgs;
            staleConn = companionShizukuConnection;
            companionShizukuService = null;
            companionShizukuArgs = null;
            companionShizukuConnection = null;
            shizukuPreciseCallbackRegistered = false;
        }
        if (staleArgs != null && staleConn != null) {
            try {
                Shizuku.unbindUserService(staleArgs, staleConn, true);
            } catch (Throwable ignored) {
                // Best-effort cleanup of prior dead connection.
            }
        }
        if (!Shizuku.pingBinder()) {
            throw new IllegalStateException("Shizuku binder is not running");
        }
        if (Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) {
            throw new IllegalStateException("Shizuku permission is required for outbound companion mode");
        }
        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<IPhoneLineNativeAudioService> ref = new AtomicReference<>();
        AtomicBoolean timedOut = new AtomicBoolean(false);
        Shizuku.UserServiceArgs args = new Shizuku.UserServiceArgs(
            new ComponentName(appContext, PhoneLineShizukuAudioService.class)
        )
            .daemon(false)
            .processNameSuffix("phone_line_companion")
            .debuggable(BuildConfig.DEBUG)
            .version(BuildConfig.VERSION_CODE);

        ServiceConnection conn = new ServiceConnection() {
            @Override
            public void onServiceConnected(ComponentName name, IBinder binder) {
                IPhoneLineNativeAudioService svc =
                    (binder != null && binder.pingBinder())
                        ? IPhoneLineNativeAudioService.Stub.asInterface(binder)
                        : null;
                boolean abandoned;
                synchronized (companionObserverLock) {
                    abandoned = timedOut.get() || companionShizukuConnection != this;
                    if (!abandoned) {
                        companionShizukuService = svc;
                        shizukuPreciseCallbackRegistered = false;
                    }
                }
                if (abandoned) {
                    try {
                        Shizuku.unbindUserService(args, this, true);
                    } catch (Throwable ignored) {
                        // Best-effort cleanup of late connection.
                    }
                    latch.countDown();
                    return;
                }
                if (svc != null) ref.set(svc);
                latch.countDown();
            }

            @Override
            public void onServiceDisconnected(ComponentName name) {
                synchronized (companionObserverLock) {
                    if (companionShizukuConnection == this) {
                        companionShizukuService = null;
                        shizukuPreciseCallbackRegistered = false;
                    }
                }
            }
        };

        synchronized (companionObserverLock) {
            companionShizukuArgs = args;
            companionShizukuConnection = conn;
        }
        Shizuku.bindUserService(args, conn);
        if (!latch.await(COMPANION_SHIZUKU_BIND_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
            timedOut.set(true);
            synchronized (companionObserverLock) {
                if (companionShizukuConnection == conn) {
                    companionShizukuService = null;
                    companionShizukuArgs = null;
                    companionShizukuConnection = null;
                    shizukuPreciseCallbackRegistered = false;
                }
            }
            try {
                Shizuku.unbindUserService(args, conn, true);
            } catch (Throwable ignored) {
                // Best-effort cleanup of timed-out bind.
            }
            throw new IllegalStateException("Timed out binding Shizuku companion service");
        }
        return ref.get();
    }

    private void teardownCompanionPreciseCallObserver() {
        IPhoneLineNativeAudioService svc;
        Shizuku.UserServiceArgs args;
        ServiceConnection conn;
        Object privCb;
        synchronized (companionObserverLock) {
            svc = companionShizukuService;
            companionShizukuService = null;
            args = companionShizukuArgs;
            companionShizukuArgs = null;
            conn = companionShizukuConnection;
            companionShizukuConnection = null;
            shizukuPreciseCallbackRegistered = false;
            privCb = privAppPreciseCallback;
            privAppPreciseCallback = null;
        }
        companionGuard.resetObservedCallState();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && privCb != null) {
            TelephonyManager tm = appContext.getSystemService(TelephonyManager.class);
            try {
                PhoneLinePreciseCallListener.unregister(tm, privCb);
            } catch (Throwable ignored) {
                // Best-effort cleanup.
            }
        }
        if (svc != null) {
            try {
                svc.unregisterPreciseCallCallback();
            } catch (Throwable ignored) {
                // Best-effort cleanup.
            }
        }
        if (args != null && conn != null) {
            try {
                Shizuku.unbindUserService(args, conn, true);
            } catch (Throwable ignored) {
                // Best-effort cleanup.
            }
        }
    }

    private CommandOutcome placeCallViaShizuku(String normalizedE164) {
        try {
            IPhoneLineNativeAudioService svc = bindCompanionShizukuService();
            if (svc == null) {
                return CommandOutcome.failure("Shizuku service unavailable for privileged dialing");
            }
            JSONObject res = new JSONObject(svc.placeCallPrivileged(normalizedE164));
            if (res.optBoolean("ok", false)) {
                return CommandOutcome.success(null);
            }
            return CommandOutcome.failure(
                res.optString("error", "Shizuku placeCallPrivileged failed")
            );
        } catch (Throwable err) {
            return CommandOutcome.failure("Shizuku placeCallPrivileged failed: " + err.getMessage());
        }
    }

    private CommandOutcome endCallViaShizuku() {
        try {
            IPhoneLineNativeAudioService svc = bindCompanionShizukuService();
            if (svc == null) {
                return CommandOutcome.failure("Shizuku service unavailable for privileged hangup");
            }
            JSONObject res = new JSONObject(svc.endCallPrivileged());
            if (res.optBoolean("ok", false)) {
                return CommandOutcome.success(stateTracker.snapshot().callId());
            }
            return CommandOutcome.failure(
                res.optString("error", "Shizuku endCallPrivileged failed")
            );
        } catch (Throwable err) {
            return CommandOutcome.failure("Shizuku endCallPrivileged failed: " + err.getMessage());
        }
    }

    static boolean matchesNativeCallId(String requestedCallId, String activeCallId) {
        if (requestedCallId == null || requestedCallId.isBlank()) return true;
        return activeCallId != null && requestedCallId.equals(activeCallId);
    }

    PhoneLineDtmfPlayer.Result sendDtmf(String callId, String digits, int pauseMs) {
        if (!PhoneLineNumberNormalizer.isValidDtmfSequence(digits)) {
            return PhoneLineDtmfPlayer.Result.failure(
                "",
                "Invalid DTMF digits: expected 1..32 characters from 0-9*#,wW"
            );
        }
        PhoneLineInCallService service = boundService;
        if (service != null) {
            return service.playDtmf(callId, digits, PhoneLineDtmfPlayer.DEFAULT_TONE_DURATION_MS, pauseMs);
        }
        PhoneLineNativeWebRtcSession nativeSession;
        String nativeCallId;
        synchronized (nativeAudioLock) {
            nativeSession = activeNativeSession;
            nativeCallId = activeNativeCallId;
        }
        if (nativeSession != null) {
            if (!matchesNativeCallId(callId, nativeCallId)) {
                return PhoneLineDtmfPlayer.Result.failure(
                    "",
                    "Requested callId does not match the active native cellular call"
                );
            }
            return nativeSession.sendInBandDtmf(
                digits,
                PhoneLineInBandDtmfSynthesizer.DEFAULT_TONE_DURATION_MS,
                pauseMs
            );
        }
        return PhoneLineDtmfPlayer.Result.failure(
            "",
            "Active InCallService or native cellular duplex session is required for mid-call DTMF"
        );
    }

    CommandOutcome routeAudio(String targetRoute, boolean manual) {
        PhoneLineInCallService service = boundService;
        if (service == null) {
            return CommandOutcome.failure("ROLE_DIALER (InCallService) is required for call audio routing");
        }
        if (manual) {
            manuallyRoutedCallId = stateTracker.snapshot().callId();
        }
        return service.requestAudioRoute(targetRoute);
    }

    CommandOutcome selectEndpointById(String endpointId, boolean manual) {
        PhoneLineInCallService service = boundService;
        if (service == null) {
            return CommandOutcome.failure("ROLE_DIALER (InCallService) is required for audio endpoint selection");
        }
        if (manual) {
            manuallyRoutedCallId = stateTracker.snapshot().callId();
        }
        return service.requestEndpointById(endpointId);
    }

    CommandOutcome setCallMuted(boolean nextMuted) {
        PhoneLineInCallService service = boundService;
        if (service == null) {
            return CommandOutcome.failure("ROLE_DIALER (InCallService) is required to toggle call mute");
        }
        service.setCallMuted(nextMuted);
        return CommandOutcome.success(stateTracker.snapshot().callId());
    }

    static boolean isDialerRoleAvailable(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            RoleManager roles = context.getSystemService(RoleManager.class);
            return roles != null && roles.isRoleAvailable(RoleManager.ROLE_DIALER);
        }
        return context.getSystemService(TelecomManager.class) != null;
    }

    static boolean isDialerRoleHeld(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            RoleManager roles = context.getSystemService(RoleManager.class);
            if (roles != null && roles.isRoleAvailable(RoleManager.ROLE_DIALER)) {
                return roles.isRoleHeld(RoleManager.ROLE_DIALER);
            }
        }
        TelecomManager telecom = context.getSystemService(TelecomManager.class);
        return telecom != null && context.getPackageName().equals(telecom.getDefaultDialerPackage());
    }

    DialerRoleStatus dialerRoleStatus() {
        TelecomManager telecom = appContext.getSystemService(TelecomManager.class);
        String defaultPkg = telecom != null ? telecom.getDefaultDialerPackage() : null;
        return new DialerRoleStatus(
            isDialerRoleAvailable(appContext),
            isDialerRoleHeld(appContext),
            boundService != null,
            defaultPkg
        );
    }

    @SuppressWarnings("deprecation")
    static Intent createRequestDialerRoleIntent(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            RoleManager roles = context.getSystemService(RoleManager.class);
            if (roles != null && roles.isRoleAvailable(RoleManager.ROLE_DIALER)) {
                return roles.createRequestRoleIntent(RoleManager.ROLE_DIALER);
            }
        }
        return new Intent(TelecomManager.ACTION_CHANGE_DEFAULT_DIALER)
            .putExtra(TelecomManager.EXTRA_CHANGE_DEFAULT_DIALER_PACKAGE_NAME, context.getPackageName());
    }

    static boolean openDefaultAppsSettings(Activity activity) {
        String[] actions = {
            Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS,
            Settings.ACTION_SETTINGS,
        };
        for (String action : actions) {
            try {
                activity.startActivity(new Intent(action));
                return true;
            } catch (ActivityNotFoundException | SecurityException ignored) {
                // Try fallback.
            }
        }
        return false;
    }

    private void notifyListeners(boolean protocolStateMayHaveChanged) {
        PhoneLineCallState.Snapshot callSnap = stateTracker.snapshot();
        PhoneLineAutoAnswerScheduler.Snapshot autoSnap = autoAnswerScheduler.snapshot();
        boolean currentMuted = muted;
        List<PhoneLineAudioRouteSelector.EndpointInfo> endpoints = availableEndpoints;
        PhoneLineAudioRouteSelector.EndpointInfo active = activeEndpoint;

        if (protocolStateMayHaveChanged && daemonTransport.isRunning()) {
            daemonTransport.queueCallStateUpload(callSnap, false);
        }

        for (StateListener listener : listeners) {
            try {
                listener.onStateUpdated(callSnap, autoSnap, currentMuted, endpoints, active);
            } catch (RuntimeException error) {
                Log.w(TAG, "StateListener threw: " + error.getMessage());
            }
        }
    }
}
