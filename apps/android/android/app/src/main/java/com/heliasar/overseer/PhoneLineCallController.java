package com.heliasar.overseer;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AppOpsManager;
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
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.Process;
import android.provider.Settings;
import android.telecom.DisconnectCause;
import android.telecom.PhoneAccountHandle;
import android.telecom.TelecomManager;
import android.telephony.ServiceState;
import android.telephony.TelephonyCallback;
import android.telephony.TelephonyManager;
import android.util.Log;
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
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Supplier;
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
    private static final String PREF_CALL_STATE_GENERATION = "call_state_generation";
    private static final String PREF_DEVICE_ROLE = "device_role";
    private static final int SHIZUKU_PERMISSION_REQUEST_CODE = 4817;
    private static final long COMPANION_SHIZUKU_BIND_TIMEOUT_MS = 5_000L;
    private static final long FCM_WAKE_LOCK_TIMEOUT_MS = 20_000L;
    private static final long COMPANION_CAUSE_WAIT_MS = 500L;
    /** The radio and Telecom are normally a few hundred milliseconds apart at most. */
    private static final long LINE_SETTLE_MS = 2_000L;
    private static final long TAKE_OVER_TEARDOWN_TIMEOUT_MS = 2_000L;
    private static final long ENDED_STATE_MS = 350L;
    private static final String ANOTHER_CALL_MAY_BE_OPEN =
        "Another call may be open on this phone, so this one was not hung up from here";
    private static final String OP_MANAGE_ONGOING_CALLS = "android:manage_ongoing_calls";
    private static final String PERMISSION_READ_PRECISE_PHONE_STATE =
        "android.permission.READ_PRECISE_PHONE_STATE";

    static final String DEVICE_ROLE_FULL_LINE = "full_line";
    static final String DEVICE_ROLE_OUTBOUND_COMPANION = "outbound_companion";
    static final String DEVICE_ROLE_DISABLED = "disabled";

    record CompanionStatus(
        boolean companionModeEnabled,
        String deviceRole,
        boolean roleConflict,
        boolean allowBluetoothListenIn,
        boolean activeCompanionCall,
        String activeCompanionCallId,
        boolean manualFallbackActive,
        String manualFallbackReason,
        /** Chosen during a call, and taken once that is over. */
        String waitingDeviceRole
    ) {}

    interface TelemetryListener {
        default void onDeviceHealthChanged(PhoneLineReadinessGate.ReadinessSnapshot health) {}

        default void onReadinessAlert(String eventType, JSONObject alertPayload) {}

        default void onCallLatencyMetrics(PhoneLineDuplexMonitor.LatencyMetricsSnapshot metrics) {}
    }

    /** Pure-Java decision for the pre-auto-answer readiness gate. */
    record AutoAnswerGateDecision(
        boolean allowAnswer,
        String eventType,
        PhoneLineReadinessGate.ReadinessSnapshot readiness,
        List<String> failureReasons,
        List<PhoneLineReadinessGate.ActionableAlert> actionableAlerts
    ) {}

    /** Pure-Java decision for ringing/dialing signaling prewarm vs promotion/abort. */
    record PrewarmAction(
        boolean startPrewarm,
        boolean promotePrewarmToActive,
        boolean abortPrewarm,
        String abortReason
    ) {}

    static AutoAnswerGateDecision evaluateAutoAnswerGate(PhoneLineReadinessGate.Inputs inputs) {
        PhoneLineReadinessGate.ReadinessSnapshot readiness =
            PhoneLineReadinessGate.evaluateForAutoAnswer(inputs);
        if (readiness.autoAnswerReady()) {
            return new AutoAnswerGateDecision(true, null, readiness, List.of(), List.of());
        }
        return new AutoAnswerGateDecision(
            false,
            PhoneLineReadinessGate.EVENT_AUTO_ANSWER_SKIPPED_NOT_READY,
            readiness,
            readiness.failureReasons(),
            readiness.actionableAlerts()
        );
    }

    /**
     * S1: On Redmi {@code full_line}, ringing prewarm only runs when auto-answer is enabled AND
     * {@link #evaluateAutoAnswerGate(PhoneLineReadinessGate.Inputs)} passes.
     */
    static boolean shouldPrewarmOnRinging(
        boolean autoAnswerEnabled,
        PhoneLineReadinessGate.Inputs inputs
    ) {
        return autoAnswerEnabled && evaluateAutoAnswerGate(inputs).allowAnswer();
    }

    /** S8: Rejects non-manual remote commands whenever an outbound_companion device has a role conflict. */
    static CommandOutcome checkRoleConflictCommandGuard(
        boolean manual,
        boolean roleConflict,
        String summary
    ) {
        if (!manual && roleConflict) {
            return CommandOutcome.failure(
                (summary != null && !summary.isBlank())
                    ? summary
                    : "Role conflict: outbound_companion device unexpectedly holds ROLE_DIALER"
            );
        }
        return null;
    }

    /** S9: Enforces {@code outboundDialReady()} on remote (non-manual) {@code full_line} dials. */
    static CommandOutcome evaluateFullLineOutboundDialGate(
        PhoneLineReadinessGate.Inputs inputs,
        boolean manual
    ) {
        if (manual) return null;
        PhoneLineReadinessGate.ReadinessSnapshot readiness = PhoneLineReadinessGate.evaluate(inputs);
        if (!readiness.outboundDialReady()) {
            return CommandOutcome.failure(readiness.primaryFailureSummary());
        }
        return null;
    }

    /** S10: Eliminates Redmi audio-route race on native attach failure by choosing exactly one path. */
    enum FullLineAttachFailureAction {
        FALLBACK_TO_VOCALIS_USB,
        TRIGGER_MANUAL_FALLBACK,
    }

    static FullLineAttachFailureAction planFullLineAttachFailureAction(
        boolean usbFallbackEligible,
        boolean usbHeadsetConnected
    ) {
        if (usbFallbackEligible && usbHeadsetConnected) {
            return FullLineAttachFailureAction.FALLBACK_TO_VOCALIS_USB;
        }
        return FullLineAttachFailureAction.TRIGGER_MANUAL_FALLBACK;
    }

    static PrewarmAction planPrewarmTransition(
        String nextState,
        String nextCallId,
        String activeNativeCallId,
        boolean activeSessionPrewarmOnly,
        String failedNativeCallId,
        String takenOverCallId,
        boolean roleConflict
    ) {
        if (roleConflict) {
            return new PrewarmAction(false, false, activeSessionPrewarmOnly, "role_conflict");
        }
        if (PhoneLineCallState.STATE_RINGING.equals(nextState)
                || PhoneLineCallState.STATE_DIALING.equals(nextState)) {
            if (nextCallId == null
                    || Objects.equals(nextCallId, failedNativeCallId)
                    || Objects.equals(nextCallId, takenOverCallId)) {
                return new PrewarmAction(false, false, false, null);
            }
            if (Objects.equals(activeNativeCallId, nextCallId)) {
                return new PrewarmAction(false, false, false, null);
            }
            return new PrewarmAction(
                true,
                false,
                activeSessionPrewarmOnly,
                activeSessionPrewarmOnly ? "replaced_by_new_prewarm" : null
            );
        }
        if (PhoneLineCallState.STATE_ACTIVE.equals(nextState)) {
            if (activeSessionPrewarmOnly
                    && nextCallId != null
                    && Objects.equals(activeNativeCallId, nextCallId)
                    && !Objects.equals(nextCallId, takenOverCallId)) {
                return new PrewarmAction(false, true, false, null);
            }
            if (activeSessionPrewarmOnly && !Objects.equals(activeNativeCallId, nextCallId)) {
                return new PrewarmAction(false, false, true, "replaced_by_new_active_call");
            }
            return new PrewarmAction(false, false, false, null);
        }
        if (activeSessionPrewarmOnly) {
            return new PrewarmAction(
                false,
                false,
                true,
                "cellular_" + nextState + "_before_active"
            );
        }
        return new PrewarmAction(false, false, false, null);
    }

    static CompanionStatus resolveCompanionStatus(
        String waitingDeviceRole,
        String configuredRole,
        boolean companionModeEnabled,
        boolean dialerRoleHeld,
        boolean allowBluetoothListenIn,
        PhoneLineCompanionGuard guard,
        boolean manualFallbackActive,
        String manualFallbackReason
    ) {
        boolean roleConflict = PhoneLineReadinessGate.detectRoleConflict(
            configuredRole,
            companionModeEnabled,
            dialerRoleHeld
        );
        String effectiveRole = PhoneLineReadinessGate.resolveAuthoritativeRole(
            configuredRole,
            companionModeEnabled,
            dialerRoleHeld
        );
        boolean activeCall = guard != null && guard.hasOverseerOwnedCall();
        String activeCallId = guard != null ? guard.activeCallId() : null;
        String effectiveFallbackReason = manualFallbackReason != null
            ? manualFallbackReason
            : (guard != null ? guard.manualFallbackReason() : null);
        boolean effectiveFallbackActive = manualFallbackActive
            || (guard != null && guard.phase() == PhoneLineCompanionGuard.Phase.MANUAL_FALLBACK);
        return new CompanionStatus(
            companionModeEnabled,
            effectiveRole,
            roleConflict,
            allowBluetoothListenIn,
            activeCall,
            activeCallId,
            effectiveFallbackActive,
            effectiveFallbackReason,
            waitingDeviceRole
        );
    }

    interface StateListener {
        void onStateUpdated(
            PhoneLineCallState.Snapshot callState,
            PhoneLineAutoAnswerScheduler.Snapshot autoAnswer,
            boolean muted,
            List<PhoneLineAudioRouteSelector.EndpointInfo> endpoints,
            PhoneLineAudioRouteSelector.EndpointInfo activeEndpoint
        );
    }

    record CommandOutcome(boolean ok, String callId, String error, String code) {
        /** Another call has the phone. Nothing was dialed, and the daemon can ask again later. */
        static final String LINE_BUSY = "line_busy";

        static CommandOutcome success(String callId) {
            return new CommandOutcome(true, callId, null, null);
        }

        static CommandOutcome failure(String error) {
            return new CommandOutcome(false, null, error, null);
        }

        static CommandOutcome busy(String error) {
            return new CommandOutcome(false, null, error, LINE_BUSY);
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
        private final BooleanSupplier pairingCurrent;
        private final Consumer<PhoneLineDtmfPlayer.Result> callback;
        private final AtomicBoolean delivered = new AtomicBoolean(false);
        private final AtomicBoolean cancelled = new AtomicBoolean(false);
        private volatile Future<?> future;

        CancellableDtmfTask(BooleanSupplier pairingCurrent, Consumer<PhoneLineDtmfPlayer.Result> callback) {
            this.pairingCurrent = pairingCurrent;
            this.callback = callback;
        }

        void attachFuture(Future<?> future) {
            this.future = future;
            if (cancelled.get() && future != null) {
                future.cancel(true);
            }
        }

        boolean isCancelled() {
            return cancelled.get() || !pairingCurrent.getAsBoolean();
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

    /** The controller if this process has one, without starting it. */
    static PhoneLineCallController existingInstance() {
        return instance;
    }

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
    // One thread for every way that keys can take, so two sequences never mix.
    private final ExecutorService dtmfExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "overseer-phone-line-dtmf");
        t.setDaemon(true);
        return t;
    });
    // Reaching Shizuku can take seconds, and a call has to end or change hands meanwhile.
    private final ExecutorService companionAccessExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "overseer-phone-line-access");
        t.setDaemon(true);
        return t;
    });
    private final AtomicBoolean companionAccessPending = new AtomicBoolean(false);
    private final ConcurrentHashMap<String, Set<CancellableDtmfTask>> activeDtmfTasks =
        new ConcurrentHashMap<>();
    private final AtomicInteger fallbackCallSeq = new AtomicInteger(0);
    private final AtomicInteger companionCallSeq = new AtomicInteger(0);
    private final CopyOnWriteArrayList<StateListener> listeners = new CopyOnWriteArrayList<>();
    private final CopyOnWriteArrayList<TelemetryListener> telemetryListeners = new CopyOnWriteArrayList<>();

    private final PhoneLineCallState.Tracker stateTracker;
    final PhoneLineCompanionGuard companionGuard = new PhoneLineCompanionGuard();
    private final PhoneLineAutoAnswerScheduler.SystemTimerScheduler timerScheduler =
        new PhoneLineAutoAnswerScheduler.SystemTimerScheduler();
    private final PhoneLineAutoAnswerScheduler autoAnswerScheduler;
    private final PhoneLineDaemonTransport daemonTransport;

    private volatile PhoneLineInCallService boundService;
    final PhoneLineCompanionCall companionCall = new PhoneLineCompanionCall();
    volatile PhoneLineCompanionInCallService companionKeys;
    private volatile boolean muted;
    private volatile List<PhoneLineAudioRouteSelector.EndpointInfo> availableEndpoints = List.of();
    private volatile PhoneLineAudioRouteSelector.EndpointInfo activeEndpoint;
    private volatile String manuallyRoutedCallId;
    private volatile String takenOverFullLineCallId;

    private final Object nativeAudioLock = new Object();
    private final Object lineLock = new Object();
    private volatile String audioBackendPreference = PhoneLineNativeAudioCapability.BACKEND_AUTO;
    private volatile boolean allowBluetoothListenIn = false;
    private volatile boolean companionModeEnabled = false;
    private volatile String waitingDeviceRole;
    private volatile String remoteDeviceRole = DEVICE_ROLE_DISABLED;
    private volatile PhoneLineNativeWebRtcSession activeNativeSession;
    private volatile String activeNativeCallId;
    private volatile String failedNativeCallId;
    private volatile String activeNativeTxStrategy;
    private volatile boolean activeNativeDuplex;
    private volatile boolean vocalisGatewayHealthy = false;
    private volatile boolean manualFallbackActive = false;
    private volatile String manualFallbackReason;
    private volatile String manualFallbackCallId;
    /** The assistant spoke or pressed keys on it, so the other side knows that somebody is there. */
    private volatile String takenPartCallId;
    private volatile PhoneLineDuplexMonitor.LatencyMetricsSnapshot lastCallLatencyMetrics;

    private final Object standbyLock = new Object();
    private final Object companionBindLock = new Object();
    private final Object companionObserverLock = new Object();
    private IPhoneLineNativeAudioService companionShizukuService;
    private Shizuku.UserServiceArgs companionShizukuArgs;
    private ServiceConnection companionShizukuConnection;
    private boolean shizukuPreciseCallbackRegistered;
    private Object privAppPreciseCallback;
    private final PhoneLineCallEnd.Recorder callEnds = new PhoneLineCallEnd.Recorder();
    /** Reports the end of a companion call once its cause is known. */
    private final AtomicReference<Runnable> companionEnd = new AtomicReference<>();
    private final Object wakeLockSync = new Object();
    private PowerManager.WakeLock companionWakeLock;

    private final Shizuku.OnBinderReceivedListener shizukuBinderReceivedListener = () -> {
        Log.i(TAG, "Shizuku binder received; refreshing native audio status");
        if (isOutboundCompanionActive()) {
            ensureCompanionObserverAsync();
        }
        refreshAudioAndRoleMetadata();
        publishDeviceHealthAsync();
        notifyListeners(true);
    };

    private final Shizuku.OnBinderDeadListener shizukuBinderDeadListener = () -> {
        Log.i(TAG, "Shizuku binder dead; refreshing native audio status");
        synchronized (companionObserverLock) {
            companionShizukuService = null;
            shizukuPreciseCallbackRegistered = false;
        }
        PhoneLineNativeWebRtcSession currentSession;
        synchronized (nativeAudioLock) {
            currentSession = activeNativeSession;
        }
        if (currentSession != null) {
            currentSession.notifyShizukuBinderDead();
        }
        keepWatchingCompanionCallAsync();
        refreshAudioAndRoleMetadata();
        publishDeviceHealthAsync();
        notifyListeners(true);
    };

    private Object telephonyCallback;
    private AudioDeviceCallback audioDeviceCallback;

    private PhoneLineCallController(Context appContext) {
        this.appContext = appContext;
        SharedPreferences prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        long generation = prefs.getLong(PREF_CALL_STATE_GENERATION, 0L) + 1;
        if (!prefs.edit().putLong(PREF_CALL_STATE_GENERATION, generation).commit()) {
            Log.w(TAG, "Could not persist phone state generation for the next process");
        }
        this.stateTracker = new PhoneLineCallState.Tracker(System.currentTimeMillis(), generation);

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
                ensureCompanionObserverAsync();
            }
        }
        syncStandby();
    }

    /** Starts the phone line after a reboot or an app update, without anybody opening the app. */
    static void resumeLine(Context context) {
        if (isDialerRoleHeld(context) && SecureCredentialPlugin.hasStoredEnrollment(context)) {
            getInstance(context).syncStandby();
        }
    }

    /** Call this after anything that decides whether this phone is the full line. */
    void syncStandby() {
        // The last look decides, also when two threads get here at once.
        synchronized (standbyLock) {
            PhoneLineStandbyService.sync(appContext, PhoneLineStandbyService.isNeeded(
                remoteDeviceRole,
                isDialerRoleHeld(appContext),
                SecureCredentialPlugin.hasStoredEnrollment(appContext),
                daemonTransport.isTurnedAway()
            ));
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

    /** The process can outlive both the WebView and the computer that configured this line. */
    void forgetPairing() {
        daemonTransport.forgetPairing();
        autoAnswerScheduler.forgetPairing();
        cancelActiveDtmf(null);
        companionGuard.disarmIfCallMatches(null);
        companionCall.disarm();
        companionEnd.set(null);
        manuallyRoutedCallId = null;
        takenOverFullLineCallId = null;
        stopNativeAudioSession("pairing_ended");
        PhoneLineCompanionService.stop(appContext);
        releaseWakeLock();
        teardownCompanionPreciseCallObserver();
        // Keep the process generation monotonic. An absent ring preference defaults to two rings.
        appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            .putBoolean(PREF_AUTO_ANSWER_DESIRED, false)
            .putInt(PREF_ANSWER_RING_DELAY, 0)
            .remove(PREF_DEVICE_ROLE)
            .remove(PREF_COMPANION_MODE_ENABLED)
            .remove(PREF_AUDIO_BACKEND)
            .remove(PREF_ALLOW_BLUETOOTH_LISTEN_IN)
            .apply();
        waitingDeviceRole = null;
        syncCompanionPreferences();
        syncAudioBackendFromPreferences();
        vocalisGatewayHealthy = false;
        lastCallLatencyMetrics = null;
        failedNativeCallId = null;
        manualFallbackActive = false;
        manualFallbackReason = null;
        manualFallbackCallId = null;
        stateTracker.clearToIdle(System.currentTimeMillis());
        refreshAudioAndRoleMetadata();
        syncStandby();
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
        boolean asTone,
        BooleanSupplier pairingCurrent,
        Consumer<PhoneLineDtmfPlayer.Result> callback
    ) {
        String key = (callId != null && !callId.isBlank())
            ? callId
            : (stateTracker.snapshot().callId() != null ? stateTracker.snapshot().callId() : "_primary");
        CancellableDtmfTask task = new CancellableDtmfTask(pairingCurrent, callback);
        Set<CancellableDtmfTask> bucket = activeDtmfTasks.computeIfAbsent(key, k -> ConcurrentHashMap.newKeySet());
        bucket.add(task);

        Future<?> future = dtmfExecutor.submit(() -> {
            try {
                if (task.isCancelled()) {
                    task.deliverOnce(PhoneLineDtmfPlayer.Result.failure("", "Call or pairing ended"));
                    return;
                }
                task.deliverOnce(sendDtmf(callId, digits, pauseMs, asTone, task::isCancelled));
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

    void addTelemetryListener(TelemetryListener listener) {
        if (listener != null) telemetryListeners.addIfAbsent(listener);
    }

    void removeTelemetryListener(TelemetryListener listener) {
        if (listener != null) telemetryListeners.remove(listener);
    }

    void updateVocalisGatewayHealthy(boolean healthy) {
        if (this.vocalisGatewayHealthy == healthy) return;
        this.vocalisGatewayHealthy = healthy;
        publishDeviceHealthAsync();
    }

    PhoneLineDuplexMonitor.LatencyMetricsSnapshot lastCallLatencyMetrics() {
        PhoneLineNativeWebRtcSession current;
        synchronized (nativeAudioLock) {
            current = activeNativeSession;
        }
        if (current != null) {
            return current.latencyMetricsSnapshot();
        }
        return lastCallLatencyMetrics;
    }

    boolean isRoleConflict() {
        return PhoneLineReadinessGate.detectRoleConflict(
            remoteDeviceRole,
            companionModeEnabled,
            isDialerRoleHeld(appContext)
        );
    }

    PhoneLineReadinessGate.ReadinessSnapshot getDeviceHealthSnapshot() {
        TelephonyManager telephony = appContext.getSystemService(TelephonyManager.class);
        return PhoneLineReadinessGate.withoutNetwork(
            PhoneLineReadinessGate.evaluate(buildReadinessInputs()),
            telephony == null || telephony.getSimState() != TelephonyManager.SIM_STATE_ABSENT,
            isInFlight(telephony)
        );
    }

    /** In airplane mode, and without the Wi-Fi calling that works in it. */
    @SuppressLint("MissingPermission")
    private boolean isInFlight(TelephonyManager telephony) {
        if (Settings.Global.getInt(
                appContext.getContentResolver(), Settings.Global.AIRPLANE_MODE_ON, 0) == 0) {
            return false;
        }
        try {
            ServiceState service = telephony != null ? telephony.getServiceState() : null;
            return service == null || service.getState() != ServiceState.STATE_IN_SERVICE;
        } catch (SecurityException notAllowed) {
            return true;
        }
    }

    void publishDeviceHealthAsync() {
        PhoneLineReadinessGate.ReadinessSnapshot health = getDeviceHealthSnapshot();
        for (TelemetryListener listener : telemetryListeners) {
            try {
                listener.onDeviceHealthChanged(health);
            } catch (RuntimeException err) {
                Log.w(TAG, "TelemetryListener.onDeviceHealthChanged threw: " + err.getMessage());
            }
        }
        try {
            JSONObject report = health.toDeviceHealthJson();
            String country = simCountryIso();
            if (country != null) report.put("simCountryIso", country);
            daemonTransport.postDeviceHealthAsync(report);
        } catch (Exception err) {
            Log.w(TAG, "Unable to serialize device health snapshot: " + err.getMessage());
        }
    }

    /** Of the SIM and not of the network, which abroad is another one. */
    private String simCountryIso() {
        TelephonyManager telephony = appContext.getSystemService(TelephonyManager.class);
        String country = telephony != null
            ? PhoneLineNumberNormalizer.normalizeCountryIso(telephony.getSimCountryIso())
            : null;
        return country != null ? country.toLowerCase(Locale.ROOT) : null;
    }

    private void emitReadinessAlert(
        String eventType,
        PhoneLineReadinessGate.ReadinessSnapshot snapshot,
        String callId,
        List<String> extraReasons,
        List<PhoneLineReadinessGate.ActionableAlert> extraAlerts
    ) {
        try {
            JSONObject payload = PhoneLineReadinessGate.buildAlertEventJson(
                eventType,
                snapshot,
                callId,
                extraReasons,
                extraAlerts,
                System.currentTimeMillis()
            );
            daemonTransport.postReadinessAlertAsync(payload);
            for (TelemetryListener listener : telemetryListeners) {
                try {
                    listener.onReadinessAlert(eventType, payload);
                } catch (RuntimeException err) {
                    Log.w(TAG, "TelemetryListener.onReadinessAlert threw: " + err.getMessage());
                }
            }
        } catch (Exception err) {
            Log.w(TAG, "Unable to emit readiness alert " + eventType + ": " + err.getMessage());
        }
    }

    private void emitCallLatencyMetrics(PhoneLineDuplexMonitor.LatencyMetricsSnapshot metrics) {
        if (metrics == null) return;
        this.lastCallLatencyMetrics = metrics;
        for (TelemetryListener listener : telemetryListeners) {
            try {
                listener.onCallLatencyMetrics(metrics);
            } catch (RuntimeException err) {
                Log.w(TAG, "TelemetryListener.onCallLatencyMetrics threw: " + err.getMessage());
            }
        }
        try {
            daemonTransport.postCallLatencyMetricsAsync(metrics.toProtocolJson());
        } catch (Exception err) {
            Log.w(TAG, "Unable to serialize call latency metrics: " + err.getMessage());
        }
    }

    private boolean isCompanionPreciseCallObserverAvailable() {
        synchronized (companionObserverLock) {
            if (privAppPreciseCallback != null) return true;
            if (shizukuPreciseCallbackRegistered
                    && companionShizukuService != null
                    && companionShizukuService.asBinder().pingBinder()) {
                return true;
            }
        }
        if (appContext.checkSelfPermission(PERMISSION_READ_PRECISE_PHONE_STATE)
                == PackageManager.PERMISSION_GRANTED) {
            return true;
        }
        PhoneLineNativeAudioCapability.Status status = getNativeAudioStatus();
        return status.shizukuRunning() && status.shizukuPermissionGranted();
    }

    private boolean isUsbOrBluetoothHeadsetConnected() {
        if (PhoneLineAudioRouteSelector.isUsbHeadsetConnected(
                availableEndpoints,
                isAudioManagerUsbHeadsetPresent())) {
            return true;
        }
        for (PhoneLineAudioRouteSelector.EndpointInfo endpoint : availableEndpoints) {
            if (endpoint != null
                    && PhoneLineAudioRouteSelector.ROUTE_BLUETOOTH.equals(
                        PhoneLineAudioRouteSelector.canonicalRouteName(endpoint)
                    )) {
                return true;
            }
        }
        AudioManager audioManager = appContext.getSystemService(AudioManager.class);
        if (audioManager != null) {
            try {
                for (AudioDeviceInfo device : audioManager.getDevices(AudioManager.GET_DEVICES_ALL)) {
                    int type = device.getType();
                    if (type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
                            || type == PhoneLineNativeAudioEngine.AUDIO_DEVICE_TYPE_BLE_HEADSET) {
                        return true;
                    }
                }
            } catch (RuntimeException ignored) {
                // Treat unreadable audio device list as disconnected.
            }
        }
        return false;
    }

    private PhoneLineReadinessGate.Inputs buildReadinessInputs() {
        boolean enrolled = SecureCredentialPlugin.hasStoredEnrollment(appContext);
        String deviceId = "android-device";
        if (enrolled) {
            try {
                deviceId = SecureCredentialPlugin.config(appContext).deviceId();
            } catch (Exception ignored) {
                // Keep fallback deviceId if config read fails.
            }
        }
        return new PhoneLineReadinessGate.Inputs(
            deviceId,
            remoteDeviceRole,
            companionModeEnabled,
            isDialerRoleHeld(appContext),
            boundService != null,
            enrolled,
            daemonTransport.isDaemonConnected(),
            daemonTransport.lastDaemonActivityMs(),
            System.currentTimeMillis(),
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            audioBackendPreference,
            getNativeAudioStatus(),
            isUsbOrBluetoothHeadsetConnected(),
            vocalisGatewayHealthy,
            isCompanionPreciseCallObserverAvailable(),
            manualFallbackActive,
            manualFallbackReason
        );
    }

    PhoneLineCallState.Snapshot currentCallState() {
        refreshAudioAndRoleMetadata();
        return stateTracker.snapshot();
    }

    PhoneLineCallState.Snapshot recoverRejectedUpload(long submitted, JSONObject response) {
        return stateTracker.recoverRejectedUpload(submitted, response);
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
        boolean runtimeEnabled = effectiveDesired && isDialerRoleHeld(appContext) && !isRoleConflict();
        return autoAnswerScheduler.configure(runtimeEnabled, clamped);
    }

    /** Re-evaluates runtime auto-answer and daemon transport after ROLE_DIALER grant/revocation. */
    void onDialerRoleStateChanged() {
        boolean roleHeld = isDialerRoleHeld(appContext);
        boolean conflict = isRoleConflict();
        syncAutoAnswerFromPreferences();
        if (conflict) {
            handleRoleConflictEnforcement();
        } else if (roleHeld) {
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
        syncStandby();
        refreshAudioAndRoleMetadata();
        publishDeviceHealthAsync();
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
        return resolveCompanionStatus(
            waitingDeviceRole,
            remoteDeviceRole,
            companionModeEnabled,
            isDialerRoleHeld(appContext),
            allowBluetoothListenIn,
            companionGuard,
            manualFallbackActive,
            manualFallbackReason
        );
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

    /**
     * The daemon keeps which role each phone has, and this one follows. During a call it would take
     * the sound away and leave the line open, so then the new role waits for the end of the call.
     */
    void applyRemoteDeviceRole(String rawRole) {
        String normalized = normalizeDeviceRole(rawRole);
        // Noted before the look at the call, so that a call which ends meanwhile finds it.
        waitingDeviceRole = normalized.equals(remoteDeviceRole) ? null : normalized;
        if (waitingDeviceRole != null && isAssistantsCallOpen()) return;
        waitingDeviceRole = null;
        remoteDeviceRole = normalized;
        boolean nextCompanion = DEVICE_ROLE_OUTBOUND_COMPANION.equals(normalized);
        companionModeEnabled = nextCompanion;
        appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(PREF_DEVICE_ROLE, normalized)
            .putBoolean(PREF_COMPANION_MODE_ENABLED, nextCompanion)
            .apply();
        syncAutoAnswerFromPreferences();
        if (isRoleConflict()) {
            handleRoleConflictEnforcement();
        } else if (isPhoneLineTransportEligible()) {
            daemonTransport.start();
            if (isOutboundCompanionActive()) {
                ensureCompanionObserverAsync();
            }
        } else if (!isDialerRoleHeld(appContext)) {
            stopNativeAudioSession("device_role_disabled");
            companionGuard.disarmIfCallMatches(null);
            PhoneLineCompanionService.stop(appContext);
            releaseWakeLock();
            teardownCompanionPreciseCallObserver();
            daemonTransport.stop();
        }
        syncStandby();
        refreshAudioAndRoleMetadata();
        publishDeviceHealthAsync();
        notifyListeners(false);
    }

    private boolean isAssistantsCallOpen() {
        return companionGuard.hasActiveOrTakenOverCall()
            || !PhoneLineCallState.STATE_IDLE.equals(stateTracker.snapshot().state());
    }

    /** The daemon knows of the end of a call by then, which a role that ends the connection could stop. */
    void onCallStatesSent() {
        String role = waitingDeviceRole;
        if (role != null && !isAssistantsCallOpen()) applyRemoteDeviceRole(role);
    }

    private void handleRoleConflictEnforcement() {
        autoAnswerScheduler.cancelForCall(null, PhoneLineReadinessGate.REASON_ROLE_CONFLICT);
        abortPrewarmedSessionForCall(null, PhoneLineReadinessGate.REASON_ROLE_CONFLICT);
        stopNativeAudioSession(PhoneLineReadinessGate.REASON_ROLE_CONFLICT);
        emitReadinessAlert(
            PhoneLineReadinessGate.EVENT_ROLE_CONFLICT_DETECTED,
            getDeviceHealthSnapshot(),
            null,
            List.of(PhoneLineReadinessGate.REASON_ROLE_CONFLICT),
            List.of()
        );
    }

    /**
     * A phone that has no role yet connects too, because the owner may have given it one since then.
     * The daemon tells it, or turns it away.
     *
     * Invoked by {@link HandoffMessagingService} on a strict zero-PII {@code phoneLineWake} FCM
     * push to wake a Doze-sleeping phone and immediately reconnect the SSE command stream.
     */
    void onFcmWakeReceived() {
        if (!SecureCredentialPlugin.hasStoredEnrollment(appContext)) return;
        acquireWakeLockBounded(FCM_WAKE_LOCK_TIMEOUT_MS);
        Log.i(TAG, "FCM phoneLineWake received; nudging daemon transport immediately");
        daemonTransport.nudgeForWake();
        syncStandby();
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
                publishDeviceHealthAsync();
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
                publishDeviceHealthAsync();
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
        String savedRole = prefs.getString(PREF_DEVICE_ROLE, null);
        if ((savedRole == null || savedRole.isBlank()) && companionModeEnabled) {
            remoteDeviceRole = DEVICE_ROLE_OUTBOUND_COMPANION;
        } else {
            remoteDeviceRole = normalizeDeviceRole(savedRole);
        }
    }

    private boolean maybePrewarmNativeAudio(
        PhoneLineCallState.Snapshot snap,
        boolean companionOutboundArmed
    ) {
        if (snap == null || snap.callId() == null) return false;
        if (isRoleConflict()) return false;
        boolean roleHeld = isDialerRoleHeld(appContext);
        if (!roleHeld && !companionOutboundArmed) return false;
        if (!PhoneLineCallState.STATE_RINGING.equals(snap.state())
                && !PhoneLineCallState.STATE_DIALING.equals(snap.state())) {
            return false;
        }
        // S1: On Redmi full_line RINGING, skip prewarm unless auto-answer is enabled AND readiness gate passes.
        if (roleHeld && PhoneLineCallState.STATE_RINGING.equals(snap.state())) {
            boolean autoAnswerEnabled = autoAnswerScheduler.snapshot().enabled();
            if (!shouldPrewarmOnRinging(autoAnswerEnabled, buildReadinessInputs())) {
                return false;
            }
        }
        if (PhoneLineNativeAudioCapability.BACKEND_VOCALIS.equals(audioBackendPreference)) {
            return false;
        }
        PhoneLineNativeAudioCapability.Status capability = PhoneLineNativeAudioCapability.detect(
            appContext,
            audioBackendPreference,
            false,
            null
        );
        if (!capability.available()
                || (!PhoneLineNativeAudioCapability.MODE_PRIV_APP.equals(capability.mode())
                    && !PhoneLineNativeAudioCapability.MODE_SHIZUKU.equals(capability.mode()))) {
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
            created = createNativeWebRtcSessionLocked(snap, capability.mode(), roleHeld, companionOutboundArmed, false);
        }
        if (replaced != null) {
            if (replaced.isPrewarmedOnly()) {
                replaced.abortPrewarm("replaced_by_new_prewarm");
            } else {
                replaced.stop("replaced_by_new_prewarm");
            }
        }
        created.startPrewarm();
        refreshAudioAndRoleMetadata();
        return true;
    }

    private boolean maybeStartNativeAudioForActiveCall(PhoneLineCallState.Snapshot snap) {
        return maybeStartNativeAudioForActiveCall(snap, false);
    }

    private boolean maybeStartNativeAudioForActiveCall(
        PhoneLineCallState.Snapshot snap,
        boolean companionOutboundArmedActive
    ) {
        if (snap == null || snap.callId() == null) return false;
        if (isRoleConflict()) return false;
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
        PhoneLineNativeWebRtcSession existingToPromote = null;
        PhoneLineNativeWebRtcSession replaced = null;
        PhoneLineNativeWebRtcSession created = null;
        synchronized (nativeAudioLock) {
            if (activeNativeSession != null && Objects.equals(activeNativeCallId, snap.callId())) {
                if (activeNativeSession.isPrewarmedOnly()) {
                    existingToPromote = activeNativeSession;
                    activeNativeDuplex = true;
                } else {
                    return true;
                }
            } else {
                replaced = detachNativeAudioSessionLocked();
                created = createNativeWebRtcSessionLocked(
                    snap,
                    capability.mode(),
                    roleHeld,
                    companionOutboundArmedActive,
                    true
                );
            }
        }
        if (existingToPromote != null) {
            existingToPromote.activateMedia();
            refreshAudioAndRoleMetadata();
            return true;
        }
        if (replaced != null) {
            if (replaced.isPrewarmedOnly()) {
                replaced.abortPrewarm("replaced_by_new_call");
            } else {
                replaced.stop("replaced_by_new_call");
            }
        }
        if (created != null) {
            created.start();
        }
        refreshAudioAndRoleMetadata();
        return true;
    }

    private PhoneLineNativeWebRtcSession createNativeWebRtcSessionLocked(
        PhoneLineCallState.Snapshot snap,
        String mode,
        boolean roleHeld,
        boolean companionOutbound,
        boolean markActiveImmediately
    ) {
        String pairing = SecureCredentialPlugin.pairing(appContext);
        final PhoneLineNativeWebRtcSession[] holder = new PhoneLineNativeWebRtcSession[1];
        final AtomicBoolean duplexFailureHandled = new AtomicBoolean(false);
        PhoneLineNativeWebRtcSession created = new PhoneLineNativeWebRtcSession(
            appContext,
            snap.callId(),
            mode,
            snap.callerNumber(),
            snap.direction(),
            allowBluetoothListenIn,
            companionOutbound && !roleHeld
                ? PhoneLineDuplexMonitor.Config.hangingUpUnheard()
                : PhoneLineDuplexMonitor.Config.defaults(),
            new PhoneLineNativeWebRtcSession.Listener() {
                @Override
                public void onDuplexActive(String activeCallId, String activeMode, String txStrategy) {
                    if (!daemonTransport.current(pairing)) return;
                    synchronized (nativeAudioLock) {
                        if (activeNativeSession != holder[0]
                                || !Objects.equals(activeNativeCallId, activeCallId)) {
                            return;
                        }
                        activeNativeDuplex = true;
                        activeNativeTxStrategy = txStrategy;
                    }
                    refreshAudioAndRoleMetadata();
                    publishDeviceHealthAsync();
                    notifyListeners(true);
                }

                @Override
                public void onDuplexFailure(
                    String failedCallId,
                    String reason,
                    PhoneLineReadinessGate.ActionableAlert alert,
                    PhoneLineDuplexMonitor.LatencyMetricsSnapshot metrics
                ) {
                    if (!daemonTransport.current(pairing)) return;
                    duplexFailureHandled.set(true);
                    emitCallLatencyMetrics(metrics);
                    controlExecutor.execute(() -> {
                        if (!daemonTransport.current(pairing)) return;
                        // S10: On Redmi full_line native attach failure, cleanly choose EITHER
                        // Vocalis USB fallback OR safe manual handset fallback — never race both!
                        if (roleHeld && PhoneLineDuplexMonitor.REASON_NATIVE_AUDIO_ATTACH_FAILED.equals(reason)) {
                            PhoneLineCallState.Snapshot latest = stateTracker.snapshot();
                            boolean usbEligible = shouldRetryUsbFallbackOnNativeFailure(
                                failedCallId,
                                latest.state(),
                                latest.callId(),
                                audioBackendPreference,
                                manuallyRoutedCallId
                            );
                            boolean usbConnected = PhoneLineAudioRouteSelector.isUsbHeadsetConnected(
                                availableEndpoints,
                                isAudioManagerUsbHeadsetPresent()
                            );
                            if (planFullLineAttachFailureAction(usbEligible, usbConnected)
                                    == FullLineAttachFailureAction.FALLBACK_TO_VOCALIS_USB) {
                                synchronized (nativeAudioLock) {
                                    failedNativeCallId = failedCallId;
                                }
                                stopNativeAudioSession("usb_fallback_after_native_attach_failed");
                                maybeAutoRouteUsbHeadsetAsync(pairing, true);
                                return;
                            }
                        }
                        if (companionOutbound && !roleHeld && !hasTakenPart(failedCallId, metrics)) {
                            endUnheardCompanionCall(failedCallId, snap.callerNumber(), reason, alert);
                            return;
                        }
                        triggerSafeManualFallback(
                            failedCallId,
                            snap.callerNumber(),
                            reason,
                            companionOutbound,
                            alert
                        );
                    });
                }

                @Override
                public void onLatencyMetrics(PhoneLineDuplexMonitor.LatencyMetricsSnapshot metrics) {
                    if (daemonTransport.current(pairing)) emitCallLatencyMetrics(metrics);
                }

                @Override
                public void onSessionEnded(String endedCallId, String reason) {
                    if (!daemonTransport.current(pairing)) return;
                    boolean failedUnexpectedly = false;
                    // S2: Check wasNeverActivated() (does NOT check !closed.get()) so prewarm
                    // failures before ACTIVE never poison failedNativeCallId or trigger fallback!
                    boolean neverActivated = holder[0] != null && holder[0].wasNeverActivated();
                    boolean alreadyHandledByDuplex = duplexFailureHandled.get();
                    synchronized (nativeAudioLock) {
                        if (activeNativeSession == holder[0]) {
                            activeNativeSession = null;
                            activeNativeCallId = null;
                            activeNativeDuplex = false;
                            activeNativeTxStrategy = null;
                            if (!neverActivated
                                    && !"daemon_phone_call_ended".equals(reason)
                                    && !"owner_take_over".equals(reason)
                                    && !"usb_fallback_after_native_attach_failed".equals(reason)
                                    && (reason == null || !reason.startsWith("manual_fallback:"))) {
                                failedNativeCallId = endedCallId;
                                failedUnexpectedly = true;
                            }
                        }
                    }
                    refreshAudioAndRoleMetadata();
                    notifyListeners(true);
                    if (alreadyHandledByDuplex || neverActivated) {
                        return;
                    }
                    if (failedUnexpectedly && companionOutbound && !roleHeld) {
                        controlExecutor.execute(() -> {
                            if (!daemonTransport.current(pairing)) return;
                            if (!hasTakenPart(endedCallId, holder[0].latencyMetricsSnapshot())) {
                                endUnheardCompanionCall(
                                    endedCallId,
                                    snap.callerNumber(),
                                    PhoneLineDuplexMonitor.REASON_NATIVE_AUDIO_ATTACH_FAILED,
                                    null
                                );
                                return;
                            }
                            triggerSafeManualFallback(
                                endedCallId,
                                snap.callerNumber(),
                                PhoneLineDuplexMonitor.REASON_NATIVE_AUDIO_ATTACH_FAILED,
                                true,
                                null
                            );
                        });
                    } else if (failedUnexpectedly && roleHeld) {
                        PhoneLineCallState.Snapshot latest = stateTracker.snapshot();
                        if (shouldRetryUsbFallbackOnNativeFailure(
                                endedCallId,
                                latest.state(),
                                latest.callId(),
                                audioBackendPreference,
                                manuallyRoutedCallId
                            )) {
                            maybeAutoRouteUsbHeadsetAsync(pairing, true);
                        }
                    }
                }
            }
        );
        holder[0] = created;
        activeNativeSession = created;
        activeNativeCallId = snap.callId();
        activeNativeDuplex = markActiveImmediately;
        activeNativeTxStrategy = null;
        return created;
    }

    /**
     * Safe manual fallback triggered on mid-call broken duplex (RX/TX stall, AudioTrack/AudioRecord
     * error, Shizuku death) or companion native audio attach failure: immediately stops AI audio,
     * unmutes physical mic and restores normal handset/speaker audio routing, switches companion
     * notification to explicit {@code manual_fallback} state, and notifies daemon with an
     * actionable failure alert.
     */
    private void triggerSafeManualFallback(
        String callId,
        String phoneNumber,
        String reason,
        boolean companionCall,
        PhoneLineReadinessGate.ActionableAlert explicitAlert
    ) {
        String resolvedReason = (reason != null && !reason.isBlank())
            ? reason
            : PhoneLineDuplexMonitor.REASON_AUDIO_TRACK_ERROR;
        // S3: Deduplicate per active callId so overlapping duplex/session-ended callbacks never
        // fire a second fallback or reset MANUAL_FALLBACK mid-call.
        boolean alreadyInFallback = manualFallbackActive
            && ((callId != null && Objects.equals(manualFallbackCallId, callId))
                || Objects.equals(manualFallbackReason, resolvedReason));
        if (alreadyInFallback) return;

        manualFallbackActive = true;
        manualFallbackReason = resolvedReason;
        manualFallbackCallId = callId;
        if (boundService != null && callId != null) {
            takenOverFullLineCallId = callId;
        }
        if (companionCall || (boundService == null && companionGuard.hasActiveOrTakenOverCall())) {
            companionGuard.markManualFallback(resolvedReason);
        }

        cancelActiveDtmf(callId);
        autoAnswerScheduler.cancelForCall(callId, "manual_fallback:" + resolvedReason);
        stopNativeAudioSessionForTakeOver("manual_fallback:" + resolvedReason, TAKE_OVER_TEARDOWN_TIMEOUT_MS);
        PhoneLineNativeAudioEngine.restoreForOwnerTakeOver(appContext);
        PhoneLineInCallService service = boundService;
        if (service != null) {
            service.setCallMuted(false);
        } else if (companionCall || companionGuard.phase() == PhoneLineCompanionGuard.Phase.MANUAL_FALLBACK) {
            PhoneLineCompanionService.startOrUpdateManualFallback(
                appContext,
                callId,
                phoneNumber,
                resolvedReason
            );
        }

        PhoneLineReadinessGate.ActionableAlert alert = explicitAlert != null
            ? explicitAlert
            : PhoneLineReadinessGate.alertForDuplexFailure(resolvedReason);
        String eventType = PhoneLineDuplexMonitor.REASON_NATIVE_AUDIO_ATTACH_FAILED.equals(resolvedReason)
            && companionCall
            && !Objects.equals(callId, takenPartCallId)
            ? PhoneLineReadinessGate.EVENT_COMPANION_NATIVE_AUDIO_ATTACH_FAILED
            : PhoneLineReadinessGate.EVENT_DUPLEX_MANUAL_FALLBACK;

        refreshAudioAndRoleMetadata();
        PhoneLineReadinessGate.ReadinessSnapshot health = getDeviceHealthSnapshot();
        emitReadinessAlert(
            eventType,
            health,
            callId,
            List.of(resolvedReason),
            List.of(alert)
        );
        publishDeviceHealthAsync();
        notifyListeners(true);
    }

    private void abortPrewarmedSessionForCall(String callId, String reason) {
        PhoneLineNativeWebRtcSession toAbort = null;
        synchronized (nativeAudioLock) {
            if (activeNativeSession != null
                    && activeNativeSession.isPrewarmedOnly()
                    && (callId == null || Objects.equals(activeNativeCallId, callId))) {
                toAbort = detachNativeAudioSessionLocked();
            }
        }
        if (toAbort != null) {
            toAbort.abortPrewarm(reason);
            refreshAudioAndRoleMetadata();
        }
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
        boolean runtimeEnabled = desired && savedRings > 0 && isDialerRoleHeld(appContext) && !isRoleConflict();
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
        syncStandby();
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
            clearManualFallbackState();
            stateTracker.clearToIdle(System.currentTimeMillis());
            refreshAudioAndRoleMetadata();
            publishDeviceHealthAsync();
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
        Integer disconnectCode,
        PhoneAccountHandle accountHandle
    ) {
        PhoneLineCallState.Snapshot previous = stateTracker.snapshot();
        if (PhoneLineCallState.STATE_ENDED.equals(PhoneLineCallState.mapInCallState(telecomState))) {
            Integer cause = PhoneLineCallEnd.causeIn(telecomState, disconnectCode);
            stateTracker.noteCallEnd(callEnds.ended(callId, cause));
        }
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
        PrewarmAction prewarmAction;
        PhoneLineNativeWebRtcSession toStop = null;
        PhoneLineNativeWebRtcSession toAbortPrewarm = null;
        boolean nativeActiveForCall;
        boolean conflict = isRoleConflict();
        synchronized (nativeAudioLock) {
            boolean existingPrewarmOnly = activeNativeSession != null && activeNativeSession.isPrewarmedOnly();
            prewarmAction = planPrewarmTransition(
                snap.state(),
                snap.callId(),
                activeNativeCallId,
                existingPrewarmOnly,
                failedNativeCallId,
                takenOverFullLineCallId,
                conflict
            );
            action = planPrimaryCallTransition(
                previous.state(),
                previous.callId(),
                snap.state(),
                snap.callId(),
                existingPrewarmOnly ? null : activeNativeCallId,
                failedNativeCallId,
                manuallyRoutedCallId
            );
            if (action.clearFailedCallId()) {
                failedNativeCallId = null;
            }
            if (prewarmAction.abortPrewarm() && existingPrewarmOnly) {
                toAbortPrewarm = detachNativeAudioSessionLocked();
            } else if (action.stopExisting() && !existingPrewarmOnly) {
                toStop = detachNativeAudioSessionLocked();
            }
            nativeActiveForCall = activeNativeSession != null
                && !activeNativeSession.isPrewarmedOnly()
                && Objects.equals(activeNativeCallId, snap.callId());
        }
        if (toAbortPrewarm != null) {
            toAbortPrewarm.abortPrewarm(prewarmAction.abortReason());
            refreshAudioAndRoleMetadata();
        }
        if (toStop != null) {
            toStop.stop(action.stopReason());
            refreshAudioAndRoleMetadata();
        }
        if (PhoneLineCallState.STATE_ENDED.equals(snap.state())
                || PhoneLineCallState.STATE_IDLE.equals(snap.state())) {
            clearManualFallbackState();
        }
        if (prewarmAction.startPrewarm()) {
            maybePrewarmNativeAudio(snap, false);
        }
        if ((prewarmAction.promotePrewarmToActive() || action.startNative())
                && !conflict
                && !Objects.equals(snap.callId(), takenOverFullLineCallId)) {
            nativeActiveForCall = maybeStartNativeAudioForActiveCall(snap, false);
        }
        if (!nativeActiveForCall && action.autoRouteUsb()) {
            maybeAutoRouteUsbHeadsetAsync(SecureCredentialPlugin.pairing(appContext), action.forceUsbFallback());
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

        if (accountHandle != null) {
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
            if (toStop.isPrewarmedOnly()) {
                toStop.abortPrewarm("call_removed_before_active");
            } else {
                toStop.stop("call_removed");
            }
        }
        cancelActiveDtmf(callId);
        callEnds.forget(callId);
        autoAnswerScheduler.onCallRemoved(callId);
        if (callId != null && callId.equals(manuallyRoutedCallId)) {
            manuallyRoutedCallId = null;
        }
        if (callId != null && callId.equals(takenOverFullLineCallId)) {
            takenOverFullLineCallId = null;
        }
        if (!hasRemainingCalls) {
            takenOverFullLineCallId = null;
            clearManualFallbackState();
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
        if (!isDialerRoleHeld(appContext)) return;
        if (appContext.checkSelfPermission(Manifest.permission.READ_PHONE_STATE)
                != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        synchronized (this) {
            if (telephonyCallback != null) return;
            TelephonyManager telephony = appContext.getSystemService(TelephonyManager.class);
            if (telephony == null) return;
            registerTelephonyCallback(telephony);
        }
    }

    private void registerTelephonyCallback(TelephonyManager telephony) {
        TelephonyCallback cb = new CallStateFallbackCallback();
        try {
            telephony.registerTelephonyCallback(controlExecutor, cb);
            telephonyCallback = cb;
        } catch (RuntimeException error) {
            Log.w(TAG, "Unable to register TelephonyCallback fallback: " + error.getMessage());
        }
    }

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
            if (type == AudioDeviceInfo.TYPE_USB_HEADSET) {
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
        String pairing = SecureCredentialPlugin.pairing(appContext);
        // Strict pre-auto-answer readiness gate: never auto-answer into silence!
        AutoAnswerGateDecision decision = evaluateAutoAnswerGate(buildReadinessInputs());
        if (!daemonTransport.current(pairing)) return false;
        if (!decision.allowAnswer()) {
            Log.w(
                TAG,
                "Auto-answer skipped (not ready) callId=" + callId
                    + " reasons=" + decision.failureReasons()
                    + " summary=" + decision.readiness().primaryFailureSummary()
            );
            autoAnswerScheduler.cancelForCall(
                callId,
                PhoneLineReadinessGate.EVENT_AUTO_ANSWER_SKIPPED_NOT_READY
            );
            abortPrewarmedSessionForCall(
                callId,
                PhoneLineReadinessGate.EVENT_AUTO_ANSWER_SKIPPED_NOT_READY
            );
            emitReadinessAlert(
                PhoneLineReadinessGate.EVENT_AUTO_ANSWER_SKIPPED_NOT_READY,
                decision.readiness(),
                callId,
                decision.failureReasons(),
                decision.actionableAlerts()
            );
            publishDeviceHealthAsync();
            notifyListeners(false);
            return false;
        }
        return answerCall(callId, false).ok();
    }

    private void clearManualFallbackState() {
        manualFallbackActive = false;
        manualFallbackReason = null;
        manualFallbackCallId = null;
    }

    private void maybeAutoRouteUsbHeadsetAsync(String pairing, boolean forceFallback) {
        if (isRoleConflict()) return;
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
            if (daemonTransport.current(pairing) && service == boundService) {
                service.requestAudioRoute(PhoneLineAudioRouteSelector.ROUTE_USB_HEADSET);
            }
        });
    }

    CommandOutcome answerCall(String callId, boolean manual) {
        CommandOutcome conflictRejection = checkRoleConflictCommandGuard(
            manual,
            isRoleConflict(),
            isRoleConflict() ? getDeviceHealthSnapshot().primaryFailureSummary() : null
        );
        if (conflictRejection != null) {
            return conflictRejection;
        }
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
        return endCall(callId, manual, manual ? PhoneLineCallEnd.BY_OWNER : PhoneLineCallEnd.BY_SERVICE);
    }

    private CommandOutcome endCall(String callId, boolean manual, String by) {
        CommandOutcome conflictRejection = checkRoleConflictCommandGuard(
            manual,
            isRoleConflict(),
            isRoleConflict() ? getDeviceHealthSnapshot().primaryFailureSummary() : null
        );
        if (conflictRejection != null) {
            return conflictRejection;
        }
        boolean roleHeld = isDialerRoleHeld(appContext);
        boolean companionActive = isOutboundCompanionActive();
        if (!manual && !roleHeld && !companionActive) {
            return CommandOutcome.failure("ROLE_DIALER or outbound companion mode is required for remote call hangup");
        }
        if (!manual && !roleHeld && !companionGuard.hasOverseerOwnedCall()
                && companionGuard.phase() != PhoneLineCompanionGuard.Phase.MANUAL_FALLBACK) {
            return CommandOutcome.failure("No Overseer-initiated outbound companion call to end");
        }
        autoAnswerScheduler.cancelForCall(callId, manual ? "manual_hangup" : "remote_hangup");
        PhoneLineInCallService service = boundService;
        if (service != null) {
            cancelActiveDtmf(callId);
            return service.endCall(callId, endingId -> callEnds.hangingUp(endingId, by));
        }
        String ownCallId = companionGuard.openCallId();
        boolean isNamed = callId != null && !callId.isBlank();
        if (!manual && !roleHeld && isNamed && ownCallId != null && !callId.equals(ownCallId)) {
            return CommandOutcome.failure("Requested callId does not match the active Overseer companion call");
        }
        String endingCallId = isNamed
            ? callId
            : (ownCallId != null ? ownCallId : stateTracker.snapshot().callId());

        // Hang up FIRST, and keep the companion guard as it is if that fails.
        String pairing = SecureCredentialPlugin.pairing(appContext);
        boolean isOver = isCompanionCallOver(endingCallId);
        if (!isOver && endingCallId != null) callEnds.hangingUp(endingCallId, by);
        CommandOutcome hangupOutcome = isOver
            ? CommandOutcome.success(endingCallId)
            : hangUp(endingCallId, manual || roleHeld, manual, pairing);
        if (!hangupOutcome.ok() && endingCallId != null) callEnds.notHungUp(endingCallId);
        if (!hangupOutcome.ok() || (!manual && !daemonTransport.current(pairing))) {
            return hangupOutcome;
        }

        String endedNumber = companionGuard.openPhoneNumber() != null
            ? companionGuard.openPhoneNumber()
            : stateTracker.snapshot().callerNumber();
        companionGuard.disarmIfCallMatches(endingCallId);
        closeCompanionCall(pairing, endingCallId, endedNumber, manual ? "manual_hangup" : "remote_hangup");
        return CommandOutcome.success(endingCallId);
    }

    enum HangUpWay { EXACT_CALL, OPEN_CALL, NONE }

    /**
     * Android can hang up either exactly one call that Telecom handed over, or whatever call rings
     * or is in front. Only the owner's own hand may do the second without knowing whose that is, and
     * nobody knows it while the radio is out of sight.
     */
    static HangUpWay planHangUp(
        boolean holdsExactCall, boolean mayEndAnyCall, boolean isRadioInSight, boolean isOnlyOwnCallOpen
    ) {
        if (holdsExactCall) return HangUpWay.EXACT_CALL;
        return mayEndAnyCall || (isRadioInSight && isOnlyOwnCallOpen) ? HangUpWay.OPEN_CALL : HangUpWay.NONE;
    }

    private CommandOutcome hangUp(
        String callId, boolean mayEndAnyCall, boolean manual, String pairing
    ) {
        PhoneLineCompanionInCallService service = companionKeys;
        boolean isHeld = service != null && callId != null && service.holds(callId);
        Supplier<HangUpWay> way = () -> planHangUp(
            isHeld,
            mayEndAnyCall,
            isCompanionObserverRegistered(),
            companionGuard.isOnlyOwnCallOpen(System.currentTimeMillis())
        );
        return switch (way.get()) {
            case EXACT_CALL -> service.disconnect(callId) || isCompanionCallOver(callId)
                ? CommandOutcome.success(callId)
                : CommandOutcome.failure("Telecom has just taken this call back");
            case OPEN_CALL -> {
                CommandOutcome outcome = endViaTelecomFallback();
                yield outcome.ok()
                    ? outcome
                    : endCallViaShizuku(manual, pairing, () -> way.get() == HangUpWay.OPEN_CALL);
            }
            case NONE -> CommandOutcome.failure(ANOTHER_CALL_MAY_BE_OPEN);
        };
    }

    private boolean isCompanionCallOver(String callId) {
        PhoneLineCompanionCall.Status status = companionCallStatus();
        return status != null && status.callId().equals(callId) && status.ended();
    }

    @SuppressLint("MissingPermission")
    @SuppressWarnings("deprecation")
    private CommandOutcome endViaTelecomFallback() {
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
        clearManualFallbackState();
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
        publishDeviceHealthAsync();
        notifyListeners(true);
        return CommandOutcome.success(
            targetCallId != null ? targetCallId : companionOutcome.callId()
        );
    }

    /** An incoming call can be what brought the phone back to a daemon with a call to place. */
    static CommandOutcome refuseWhileRinging(String lineState) {
        return PhoneLineCallState.STATE_RINGING.equals(lineState)
            ? CommandOutcome.busy("The phone is taking an incoming call")
            : null;
    }

    @SuppressLint("MissingPermission")
    CommandOutcome placeCall(String rawPhoneNumber, boolean manual) {
        boolean roleHeld = isDialerRoleHeld(appContext);
        boolean companionActive = isOutboundCompanionActive();
        if (isRoleConflict()) {
            PhoneLineReadinessGate.ReadinessSnapshot health = getDeviceHealthSnapshot();
            emitReadinessAlert(
                PhoneLineReadinessGate.EVENT_ROLE_CONFLICT_DETECTED,
                health,
                null,
                List.of(PhoneLineReadinessGate.REASON_ROLE_CONFLICT),
                List.of()
            );
            return CommandOutcome.failure(health.primaryFailureSummary());
        }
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

        if (!manual) {
            CommandOutcome refusal = refuseWhileRinging(stateTracker.snapshot().state());
            if (refusal != null) return refusal;
        }

        // S9: Enforce outboundDialReady() on remote (non-manual) full_line dials while keeping
        // manual on-device dials unblocked.
        if (!manual && roleHeld) {
            PhoneLineReadinessGate.ReadinessSnapshot readiness = getDeviceHealthSnapshot();
            if (!readiness.outboundDialReady()) {
                emitReadinessAlert(
                    PhoneLineReadinessGate.EVENT_OUTBOUND_DIAL_BLOCKED_NOT_READY,
                    readiness,
                    null,
                    List.of(),
                    List.of()
                );
                publishDeviceHealthAsync();
                return CommandOutcome.failure(readiness.primaryFailureSummary());
            }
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

    boolean busyForUpdates() {
        return companionGuard.hasActiveOrTakenOverCall() || hasBoundCall() || isCellularCallLive();
    }

    boolean hasBoundCall() {
        if (boundService == null) return false;
        String state = stateTracker.snapshot().state();
        return PhoneLineCallState.STATE_RINGING.equals(state)
            || PhoneLineCallState.STATE_DIALING.equals(state)
            || PhoneLineCallState.STATE_ACTIVE.equals(state);
    }

    @SuppressLint("MissingPermission")
    private boolean isCellularCallLive() {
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
        if (isRoleConflict()) {
            PhoneLineReadinessGate.ReadinessSnapshot health = getDeviceHealthSnapshot();
            emitReadinessAlert(
                PhoneLineReadinessGate.EVENT_ROLE_CONFLICT_DETECTED,
                health,
                null,
                List.of(PhoneLineReadinessGate.REASON_ROLE_CONFLICT),
                List.of()
            );
            return CommandOutcome.failure(health.primaryFailureSummary());
        }
        settleUnseenDial(companionGuard.openCallId());
        if (companionGuard.hasActiveOrTakenOverCall()) {
            return CommandOutcome.busy("An Overseer companion outbound call is already active or taken over");
        }
        if (isCellularCallLive()) {
            return CommandOutcome.busy("Cannot place companion outbound call while another cellular call is active");
        }
        String pairing = SecureCredentialPlugin.pairing(appContext);
        String observerError = ensureCompanionPreciseCallObserver(pairing);
        PhoneLineReadinessGate.ReadinessSnapshot readiness = getDeviceHealthSnapshot();
        if (!daemonTransport.current(pairing)) return CommandOutcome.failure("Pairing changed");
        if (observerError != null || !readiness.outboundDialReady()) {
            List<String> extraReasons = observerError != null
                ? List.of(PhoneLineReadinessGate.REASON_PRECISE_CALL_OBSERVER_UNAVAILABLE)
                : List.of();
            emitReadinessAlert(
                PhoneLineReadinessGate.EVENT_COMPANION_DIAL_BLOCKED_NOT_READY,
                readiness,
                null,
                extraReasons,
                List.of()
            );
            publishDeviceHealthAsync();
            return CommandOutcome.failure(
                observerError != null ? observerError : readiness.primaryFailureSummary()
            );
        }

        reportCompanionEndNow();
        clearManualFallbackState();
        takenPartCallId = null;
        allowCompanionKeysAsync(pairing);

        String callId = "companion-" + companionCallSeq.incrementAndGet();
        long now = System.currentTimeMillis();
        if (!companionGuard.armOutboundCall(callId, normalizedE164, now)) {
            return CommandOutcome.busy("Cannot place companion outbound call while a cellular call is active or taken over");
        }

        String companionToken = companionCall.arm(callId, now);
        boolean dialed = false;
        String dialError = null;
        if (appContext.checkSelfPermission(Manifest.permission.CALL_PHONE)
                == PackageManager.PERMISSION_GRANTED) {
            TelecomManager telecom = appContext.getSystemService(TelecomManager.class);
            if (telecom != null) {
                try {
                    telecom.placeCall(Uri.fromParts("tel", normalizedE164, null), PhoneLineCompanionCall.dialExtras(companionToken));
                    dialed = true;
                } catch (RuntimeException err) {
                    dialError = "TelecomManager.placeCall failed: " + err.getMessage();
                }
            }
        }
        if (!dialed) {
            CommandOutcome shizukuDial = placeCallViaShizuku(normalizedE164, companionToken, pairing);
            if (shizukuDial.ok()) {
                dialed = true;
            } else {
                dialError = dialError != null
                    ? dialError + "; " + shizukuDial.error()
                    : shizukuDial.error();
            }
        }

        if (!daemonTransport.current(pairing)) return CommandOutcome.failure("Pairing changed");
        if (!dialed) {
            companionGuard.disarmIfCallMatches(callId);
            companionCall.disarm();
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
        onControlLater(
            pairing,
            () -> settleUnseenDial(callId),
            PhoneLineCompanionGuard.DEFAULT_ARM_WINDOW_MS + 1L
        );
        return CommandOutcome.success(callId);
    }

    /** Whatever changes the companion call runs there, one after the other. */
    private void onControlLater(String pairing, Runnable task, long delayMs) {
        mainHandler.postDelayed(() -> controlExecutor.execute(() -> {
            if (daemonTransport.current(pairing)) task.run();
        }), delayMs);
    }

    /**
     * The radio never showed this dial, so nobody would notice when somebody picks up. If Telecom
     * has it as a call, exactly that one is hung up. Otherwise no call came of it.
     */
    private void settleUnseenDial(String callId) {
        if (callId == null || companionGuard.isFollowing(callId, System.currentTimeMillis())) return;
        PhoneLineCallState.Snapshot current = stateTracker.snapshot();
        boolean isDialing = callId.equals(current.callId())
            && PhoneLineCallState.STATE_DIALING.equals(current.state());
        if (!isDialing) return;

        String pairing = SecureCredentialPlugin.pairing(appContext);
        PhoneLineCompanionInCallService service = companionKeys;
        boolean isHeld = service != null && service.holds(callId);
        if (isHeld) {
            callEnds.hangingUp(callId, PhoneLineCallEnd.BY_APP);
            service.disconnect(callId);
        } else if (callId.equals(companionGuard.openCallId())
                && !isCompanionCallOver(callId)
                && !isCompanionObserverRegistered()) {
            // Without the radio's word it may have become a call after all.
            triggerSafeManualFallback(
                callId, current.callerNumber(), PhoneLineDuplexMonitor.REASON_SHIZUKU_DIED, true, null
            );
            return;
        }
        Log.w(TAG, "The radio never showed companion call " + callId + ", held by Telecom: " + isHeld);
        companionGuard.disarmIfCallMatches(callId);
        closeCompanionCall(pairing, callId, current.callerNumber(), "dial_not_seen");
    }

    /**
     * Keeps the assistant out of a call of the owner that is in front of hers. Telecom and the radio
     * report in any order and on their own threads, so each word of theirs looks at how it stands now.
     * If they do not agree and nothing more comes, it looks once more.
     */
    private void followOwnLine() {
        synchronized (lineLock) {
            PhoneLineNativeWebRtcSession session = activeNativeSession;
            String callId = companionGuard.activeCallId();
            if (session == null || !session.callId().equals(callId)) return;
            Integer telecomState = companionCall.stateOf(callId);
            session.setInConference(companionCall.isInConference(callId));
            boolean onHold = !companionGuard.hasLine(telecomState);
            boolean isOver = telecomState != null && PhoneLineCallState.STATE_ENDED.equals(
                PhoneLineCallState.mapInCallState(telecomState)
            );
            if (session.setOnHold(onHold) && !isOver) session.tellHold();

            Integer word = companionGuard.wordToSettle(telecomState);
            if (word == null) return;
            onControlLater(SecureCredentialPlugin.pairing(appContext), () -> {
                if (companionGuard.settleLine(word)) followOwnLine();
            }, LINE_SETTLE_MS);
        }
    }

    private void onCompanionPreciseCallStateChanged(
        String pairing,
        int ringingState,
        int foregroundState,
        int backgroundState
    ) {
        if (!daemonTransport.current(pairing) || boundService != null || isDialerRoleHeld(appContext)) return;
        long now = System.currentTimeMillis();
        PhoneLineCompanionGuard.Transition transition = companionGuard.onPreciseCallState(
            ringingState,
            foregroundState,
            backgroundState,
            now
        );
        switch (transition.action()) {
            case IGNORE -> {
                // Unarmed personal calls and inbound calls are strictly untouched. This can be the end
                // of a call that the owner took over, which was reported as idle when they did.
                if (waitingDeviceRole != null) daemonTransport.onceStatesAreSent(pairing);
            }
            case REPORT_DIALING -> {
                callEnds.dialing(
                    transition.callId(),
                    foregroundState == PhoneLineCompanionGuard.PRECISE_ALERTING
                );
                PhoneLineCallState.Snapshot snap = stateTracker.updateFromCompanionOutbound(
                    transition.callId(),
                    PhoneLineCallState.STATE_DIALING,
                    transition.phoneNumber(),
                    now
                );
                refreshAudioAndRoleMetadata();
                // Signaling-only prewarm for armed Overseer outbound call (media gate stays closed until ACTIVE).
                maybePrewarmNativeAudio(snap, true);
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
                } else {
                    endUnheardCompanionCall(
                        transition.callId(),
                        transition.phoneNumber(),
                        PhoneLineDuplexMonitor.REASON_NATIVE_AUDIO_ATTACH_FAILED,
                        null
                    );
                }
                notifyListeners(true);
            }
            case STOP_AND_END -> closeCompanionCall(pairing, transition);
        }
        followOwnLine();
    }

    private void closeCompanionCall(String pairing, PhoneLineCompanionGuard.Transition end) {
        closeCompanionCall(
            pairing, end.callId(), end.phoneNumber(), "companion_call_" + end.mappedCallState()
        );
    }

    private void closeCompanionCall(String pairing, String callId, String phoneNumber, String reason) {
        clearManualFallbackState();
        cancelActiveDtmf(callId);
        abortPrewarmedSessionForCall(callId, reason);
        stopNativeAudioSession(reason);
        PhoneLineCompanionService.stop(appContext);
        releaseWakeLock();
        publishDeviceHealthAsync();
        reportCompanionEnd(pairing, callId, phoneNumber);
    }

    /**
     * Telecom can give the cause a moment after the radio says that the call is over. The daemon
     * reads the end only once, so a cause that is still to come is waited for, but not for long.
     */
    private void reportCompanionEnd(String pairing, String endedCallId, String phoneNumber) {
        if (endedCallId == null) {
            stateTracker.clearToIdle(System.currentTimeMillis());
            refreshAudioAndRoleMetadata();
            notifyListeners(true);
            return;
        }
        Runnable report = () -> {
            PhoneLineCallEnd end = callEnds.ended(endedCallId, companionCauseOf(endedCallId));
            callEnds.forget(endedCallId);
            // The next call can have begun meanwhile, and what is said now is said of that one.
            PhoneLineCallState.Snapshot current = stateTracker.snapshot();
            boolean isCurrent = endedCallId.equals(current.callId());
            boolean isTold = PhoneLineCallState.STATE_ENDED.equals(current.state());
            if (!isCurrent || isTold || !daemonTransport.current(pairing)) return;
            stateTracker.noteCallEnd(end);
            stateTracker.updateFromCompanionOutbound(
                endedCallId,
                PhoneLineCallState.STATE_ENDED,
                phoneNumber,
                System.currentTimeMillis()
            );
            refreshAudioAndRoleMetadata();
            notifyListeners(true);
            onControlLater(pairing, () -> clearEndedCompanionCall(endedCallId), ENDED_STATE_MS);
        };
        PhoneLineCompanionCall.Status status = companionCallStatus();
        if (status == null || !status.callId().equals(endedCallId) || status.ended()) {
            report.run();
            return;
        }
        companionEnd.set(report);
        onControlLater(pairing, () -> {
            if (companionEnd.compareAndSet(report, null)) report.run();
        }, COMPANION_CAUSE_WAIT_MS);
    }

    private void reportCompanionEndNow() {
        Runnable report = companionEnd.getAndSet(null);
        if (report != null) report.run();
    }

    private void clearEndedCompanionCall(String endedCallId) {
        PhoneLineCallState.Snapshot latest = stateTracker.snapshot();
        if (boundService == null
                && endedCallId.equals(latest.callId())
                && PhoneLineCallState.STATE_ENDED.equals(latest.state())) {
            stateTracker.clearToIdle(System.currentTimeMillis());
            refreshAudioAndRoleMetadata();
            notifyListeners(true);
        }
    }

    /** Null while Telecom has not said why this call ended, or does not hand such calls over. */
    private Integer companionCauseOf(String callId) {
        PhoneLineCompanionCall.Status status = companionCallStatus();
        if (status == null || !status.callId().equals(callId)) return null;
        DisconnectCause cause = status.disconnectCause();
        return PhoneLineCallEnd.causeIn(status.telecomState(), cause != null ? cause.getCode() : null);
    }

    /**
     * Whoever picks up hears nothing, and nobody looks at this phone, so the call must not stay open.
     * If it cannot be ended from here, the owner gets the usual notice and takes it over.
     */
    private void endUnheardCompanionCall(
        String callId,
        String phoneNumber,
        String reason,
        PhoneLineReadinessGate.ActionableAlert alert
    ) {
        if (callId == null || !callId.equals(companionGuard.activeCallId())) return;
        Log.w(TAG, "Ending companion call " + callId + " without sound: " + reason);
        if (!endCall(callId, false, PhoneLineCallEnd.BY_APP).ok()) {
            triggerSafeManualFallback(callId, phoneNumber, reason, true, alert);
        }
    }

    /** Speaking counts, and so does a key pressed in a phone menu. */
    private boolean hasTakenPart(String callId, PhoneLineDuplexMonitor.LatencyMetricsSnapshot metrics) {
        if (metrics.activeToFirstGreetingMs() != null) takenPartCallId = callId;
        return callId != null && callId.equals(takenPartCallId);
    }

    /**
     * What tells this app about the radio has gone. If it does not come back, nothing tells when
     * somebody picks up, and she could not speak to them.
     */
    private void keepWatchingCompanionCallAsync() {
        if (!isCompanionObserverRegistered()) {
            companionGuard.noteRadioOutOfSight();
            followOwnLine();
        }
        String pairing = SecureCredentialPlugin.pairing(appContext);
        companionAccessExecutor.execute(() -> {
            String callId = companionGuard.openCallId();
            if (callId == null || !daemonTransport.current(pairing)) return;
            if (ensureCompanionPreciseCallObserver(pairing) == null) return;
            controlExecutor.execute(() -> {
                // Everything can have changed in the seconds that this took.
                if (!daemonTransport.current(pairing)
                        || isCompanionObserverRegistered()
                        || !callId.equals(companionGuard.activeCallId())
                        || !companionGuard.isUnanswered()) {
                    return;
                }
                endUnheardCompanionCall(
                    callId,
                    companionGuard.activePhoneNumber(),
                    PhoneLineDuplexMonitor.REASON_SHIZUKU_DIED,
                    null
                );
            });
        });
    }

    private boolean isCompanionObserverRegistered() {
        synchronized (companionObserverLock) {
            return privAppPreciseCallback != null
                || (shizukuPreciseCallbackRegistered
                    && companionShizukuService != null
                    && companionShizukuService.asBinder().pingBinder());
        }
    }

    private void ensureCompanionObserverAsync() {
        String pairing = SecureCredentialPlugin.pairing(appContext);
        companionAccessExecutor.execute(() -> {
            if (daemonTransport.current(pairing) && isOutboundCompanionActive()) {
                ensureCompanionPreciseCallObserver(pairing);
                allowCompanionKeysAsync(pairing);
            }
        });
    }

    private String ensureCompanionPreciseCallObserver(String pairing) {
        synchronized (companionObserverLock) {
            if (privAppPreciseCallback != null) return null;
            if (appContext.checkSelfPermission(PERMISSION_READ_PRECISE_PHONE_STATE)
                    == PackageManager.PERMISSION_GRANTED) {
                TelephonyManager tm = appContext.getSystemService(TelephonyManager.class);
                if (tm != null) {
                    try {
                        privAppPreciseCallback = PhoneLinePreciseCallListener.register(
                            tm, controlExecutor, (ringing, foreground, background) ->
                                onCompanionPreciseCallStateChanged(pairing, ringing, foreground, background)
                        );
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
            if (!daemonTransport.current(pairing)) return "Pairing changed";
            String raw = svc.registerPreciseCallCallback(new IPhoneLinePreciseCallCallback.Stub() {
                @Override
                public void onPreciseCallStateChanged(int ringing, int foreground, int background) {
                    companionGuard.noteOtherCall(ringing, background);
                    controlExecutor.execute(() ->
                        onCompanionPreciseCallStateChanged(pairing, ringing, foreground, background)
                    );
                }
            });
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

    /** One thread at a time, because a second one would take the binding of the first for a dead one. */
    private IPhoneLineNativeAudioService bindCompanionShizukuService() throws Exception {
        synchronized (companionBindLock) {
            return bindCompanionShizukuServiceLocked();
        }
    }

    private IPhoneLineNativeAudioService bindCompanionShizukuServiceLocked() throws Exception {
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
                    if (companionShizukuConnection != this) return;
                    companionShizukuService = null;
                    shizukuPreciseCallbackRegistered = false;
                }
                keepWatchingCompanionCallAsync();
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
        if (privCb != null) {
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

    private void allowCompanionKeysAsync(String pairing) {
        if (!companionAccessPending.compareAndSet(false, true)) return;
        companionAccessExecutor.execute(() -> {
            try {
                allowCompanionKeys(pairing);
            } finally {
                companionAccessPending.set(false);
            }
        });
    }

    /**
     * Lets Telecom bind {@link PhoneLineCompanionInCallService}. A phone that refuses still dials,
     * and its keys go out as tones in the call audio.
     */
    void allowCompanionKeys(String pairing) {
        try {
            int mode = appContext.getSystemService(AppOpsManager.class).unsafeCheckOpNoThrow(
                OP_MANAGE_ONGOING_CALLS, Process.myUid(), appContext.getPackageName()
            );
            if (mode == AppOpsManager.MODE_ALLOWED) return;
            IPhoneLineNativeAudioService svc = bindCompanionShizukuService();
            if (svc == null || !daemonTransport.current(pairing)) return;
            JSONObject res = new JSONObject(svc.allowOngoingCallAccess());
            if (!res.optBoolean("ok", false)) {
                Log.w(TAG, "No access to ongoing calls: " + res.optString("error"));
            }
        } catch (Throwable err) {
            Log.w(TAG, "No access to ongoing calls: " + err.getMessage());
        }
    }

    boolean isCompanionCallExpectedOrLive() {
        return companionCall.isExpectedOrLive(System.currentTimeMillis());
    }

    String claimCompanionCall(
        PhoneLineCompanionInCallService service, String token, int telecomState, DisconnectCause cause
    ) {
        String callId = companionCall.claim(token, telecomState, cause);
        if (callId == null) return null;
        companionKeys = service;
        companionGuard.onTelecomState(telecomState);
        followOwnLine();
        onCompanionCallEnd(companionCall.status());
        return callId;
    }

    void releaseCompanionKeys(PhoneLineCompanionInCallService service) {
        if (companionKeys != service) return;
        companionKeys = null;
        companionCall.release();
        followOwnLine();
    }

    void onCompanionConference(String callId, boolean isInConference) {
        companionCall.setInConference(callId, isInConference);
        followOwnLine();
    }

    void onCompanionCallUpdated(String callId, int telecomState, DisconnectCause cause) {
        PhoneLineCompanionCall.Status status = companionCall.update(callId, telecomState, cause);
        if (status != null) companionGuard.onTelecomState(telecomState);
        followOwnLine();
        onCompanionCallEnd(status);
    }

    private void onCompanionCallEnd(PhoneLineCompanionCall.Status status) {
        if (status == null || !status.ended()) return;
        Log.i(TAG, "Companion call " + status.callId() + " ended, cause=" + status.disconnectCause());
        String pairing = SecureCredentialPlugin.pairing(appContext);
        controlExecutor.execute(() -> {
            if (!daemonTransport.current(pairing)) return;
            reportCompanionEndNow();
            PhoneLineCompanionGuard.Transition end = companionGuard.onOwnCallEnded(status.callId());
            if (end.action() == PhoneLineCompanionGuard.ActionType.STOP_AND_END) {
                closeCompanionCall(pairing, end);
            }
        });
    }

    /**
     * What Telecom says about the assistant's current or last call on a phone where another app is
     * the phone app, with the reason it ended. Null if Telecom did not hand the call over.
     */
    PhoneLineCompanionCall.Status companionCallStatus() {
        return companionCall.status();
    }

    private CommandOutcome placeCallViaShizuku(String normalizedE164, String callToken, String pairing) {
        try {
            IPhoneLineNativeAudioService svc = bindCompanionShizukuService();
            if (svc == null) {
                return CommandOutcome.failure("Shizuku service unavailable for privileged dialing");
            }
            if (!daemonTransport.current(pairing)) return CommandOutcome.failure("Pairing changed");
            JSONObject res = new JSONObject(svc.placeCallPrivileged(normalizedE164, callToken));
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

    /** Binding can take seconds, in which another call can come in. */
    private CommandOutcome endCallViaShizuku(boolean manual, String pairing, BooleanSupplier mayEndOpenCall) {
        try {
            IPhoneLineNativeAudioService svc = bindCompanionShizukuService();
            if (svc == null) {
                return CommandOutcome.failure("Shizuku service unavailable for privileged hangup");
            }
            if (!manual && !daemonTransport.current(pairing)) return CommandOutcome.failure("Pairing changed");
            if (!mayEndOpenCall.getAsBoolean()) return CommandOutcome.failure(ANOTHER_CALL_MAY_BE_OPEN);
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

    enum KeyPath { DIALER, COMPANION, TONE, WRONG_CALL, NONE }

    /**
     * {@code asTone} is a wish: while Overseer carries no audio of the call, it gets key presses.
     *
     * @param nativeCallId the call whose audio runs through Overseer or soon will, or null
     * @param canSendTones whether that audio already runs
     */
    static KeyPath planKeyPath(
        String callId,
        boolean asTone,
        boolean isDialerBound,
        String nativeCallId,
        boolean canSendTones,
        boolean companionHoldsCall
    ) {
        boolean isNativeCall = nativeCallId != null && matchesNativeCallId(callId, nativeCallId);
        boolean pressesKeys = !(asTone && isNativeCall && canSendTones);
        if (isDialerBound && pressesKeys) return KeyPath.DIALER;
        if (nativeCallId == null) return KeyPath.NONE;
        if (!isNativeCall) return KeyPath.WRONG_CALL;
        return companionHoldsCall && pressesKeys ? KeyPath.COMPANION : KeyPath.TONE;
    }

    private PhoneLineDtmfPlayer.Result sendDtmf(
        String callId, String digits, int pauseMs, boolean asTone, BooleanSupplier cancelled
    ) {
        if (!PhoneLineNumberNormalizer.isValidDtmfSequence(digits)) {
            return PhoneLineDtmfPlayer.Result.failure(
                "",
                "Invalid DTMF digits: expected 1..32 characters from 0-9*#,wW"
            );
        }
        PhoneLineNativeWebRtcSession nativeSession;
        String nativeCallId;
        synchronized (nativeAudioLock) {
            nativeSession = activeNativeSession;
            nativeCallId = activeNativeCallId;
        }
        PhoneLineInCallService service = boundService;
        PhoneLineCompanionInCallService keys = companionKeys;

        KeyPath path = planKeyPath(
            callId,
            asTone,
            service != null,
            nativeSession != null ? nativeCallId : null,
            nativeSession != null && nativeSession.canSendTones(),
            keys != null && keys.holds(nativeCallId)
        );
        PhoneLineDtmfPlayer.Result result = switch (path) {
            case DIALER -> service.playDtmf(
                callId, digits, PhoneLineDtmfPlayer.DEFAULT_TONE_DURATION_MS, pauseMs, cancelled
            );
            case COMPANION -> {
                PhoneLineDtmfPlayer.Result pressed = keys.playDtmf(nativeCallId, digits, pauseMs, cancelled);
                // Null if Telecom took the call back just now.
                yield pressed != null ? pressed : sendTones(nativeSession, digits, pauseMs, cancelled);
            }
            case TONE -> sendTones(nativeSession, digits, pauseMs, cancelled);
            case WRONG_CALL -> PhoneLineDtmfPlayer.Result.failure(
                "",
                "Requested callId does not match the active native cellular call"
            );
            case NONE -> PhoneLineDtmfPlayer.Result.failure(
                "",
                "Active InCallService or native cellular duplex session is required for mid-call DTMF"
            );
        };
        if (nativeCallId != null && !result.digitsSent().isEmpty()) takenPartCallId = nativeCallId;
        return result;
    }

    private static PhoneLineDtmfPlayer.Result sendTones(
        PhoneLineNativeWebRtcSession session, String digits, int pauseMs, BooleanSupplier cancelled
    ) {
        return session.sendInBandDtmf(
            digits, PhoneLineInBandDtmfSynthesizer.DEFAULT_TONE_DURATION_MS, pauseMs, cancelled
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
        RoleManager roles = context.getSystemService(RoleManager.class);
        return roles != null && roles.isRoleAvailable(RoleManager.ROLE_DIALER);
    }

    static boolean isDialerRoleHeld(Context context) {
        RoleManager roles = context.getSystemService(RoleManager.class);
        if (roles != null && roles.isRoleAvailable(RoleManager.ROLE_DIALER)) {
            return roles.isRoleHeld(RoleManager.ROLE_DIALER);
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
        RoleManager roles = context.getSystemService(RoleManager.class);
        if (roles != null && roles.isRoleAvailable(RoleManager.ROLE_DIALER)) {
            return roles.createRequestRoleIntent(RoleManager.ROLE_DIALER);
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
        } else if (protocolStateMayHaveChanged) {
            onCallStatesSent();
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
