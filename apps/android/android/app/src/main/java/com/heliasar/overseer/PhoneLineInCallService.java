package com.heliasar.overseer;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Person;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.IBinder;
import android.os.OutcomeReceiver;
import android.telecom.Call;
import android.telecom.CallEndpoint;
import android.telecom.CallEndpointException;
import android.telecom.DisconnectCause;
import android.telecom.InCallService;
import android.telecom.PhoneAccountHandle;
import android.telecom.TelecomManager;
import android.telecom.VideoProfile;
import android.util.Log;
import androidx.annotation.NonNull;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

/**
 * Public-SDK {@link InCallService} active ONLY when Overseer holds {@code RoleManager.ROLE_DIALER}
 * on a dedicated phone-line device.
 *
 * Provides authoritative cellular call state, lock-screen answer/disconnect, sequential mid-call
 * DTMF playback, ongoing {@code CallStyle} notification actions (Answer / Decline / Hang Up), and
 * USB UAC2 {@code VocalisHeadset} audio endpoint switching. Never persists call audio on disk and
 * never uses root or privileged APIs.
 */
public final class PhoneLineInCallService extends InCallService {
    private static final String TAG = "PhoneLineInCallService";
    static final String LEGACY_CALL_NOTIFICATION_CHANNEL_ID = "overseer_phone_line_calls";
    static final String INCOMING_CALL_NOTIFICATION_CHANNEL_ID = "overseer_phone_line_incoming";
    static final String ONGOING_CALL_NOTIFICATION_CHANNEL_ID = "overseer_phone_line_ongoing";
    static final int INCOMING_CALL_NOTIFICATION_ID = 41019;
    static final int ONGOING_CALL_NOTIFICATION_ID = 41020;
    private static final int REQ_OPEN_UI = 41019;
    private static final int REQ_ACTION_ANSWER = 41020;
    private static final int REQ_ACTION_DECLINE = 41021;
    private static final int REQ_ACTION_HANGUP = 41022;
    private static final long ENDPOINT_SWITCH_TIMEOUT_SECONDS = 3L;

    record CallNotificationPlan(
        boolean cancelIncoming,
        boolean cancelOngoing,
        boolean postIncoming,
        boolean postOngoing
    ) {}

    /**
     * Pure-Java notification lifecycle plan: incoming calls use a dedicated high-importance
     * channel/ID that is explicitly cancelled the moment the call leaves ringing, while active or
     * dialing calls use a separate silent ongoing channel/ID so incoming heads-up banners never
     * remain stuck above {@link PhoneLineInCallActivity}.
     */
    static CallNotificationPlan planCallNotification(int callState) {
        if (callState == PhoneLineCallState.TELECOM_STATE_DISCONNECTED
                || callState == PhoneLineCallState.TELECOM_STATE_DISCONNECTING) {
            return new CallNotificationPlan(true, true, false, false);
        }
        if (callState == PhoneLineCallState.TELECOM_STATE_RINGING
                || callState == PhoneLineCallState.TELECOM_STATE_SIMULATED_RINGING) {
            return new CallNotificationPlan(false, true, true, false);
        }
        return new CallNotificationPlan(true, false, false, true);
    }

    private final AtomicInteger idCounter = new AtomicInteger(0);
    private final Object callsLock = new Object();
    private final Map<Call, String> callToId = new LinkedHashMap<>();
    private final Map<String, Call> idToCall = new LinkedHashMap<>();
    private final Map<Call, Call.Callback> callCallbacks = new HashMap<>();
    private final AtomicReference<Map<String, CallEndpoint>> endpointsById =
        new AtomicReference<>(Map.of());
    private final ExecutorService routeExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread thread = new Thread(r, "overseer-phone-route-cb");
        thread.setDaemon(true);
        return thread;
    });

    private PhoneLineCallController controller() {
        return PhoneLineCallController.getInstance(getApplicationContext());
    }

    @Override
    public IBinder onBind(Intent intent) {
        IBinder binder = super.onBind(intent);
        Log.i(TAG, "PhoneLineInCallService bound");
        ensureCallNotificationChannel();
        controller().attachInCallService(this);
        return binder;
    }

    @Override
    public boolean onUnbind(Intent intent) {
        Log.i(TAG, "PhoneLineInCallService unbound");
        boolean result = super.onUnbind(intent);
        cleanupAllCalls();
        cancelCallNotification();
        controller().detachInCallService(this);
        return result;
    }

    @Override
    public void onDestroy() {
        cleanupAllCalls();
        cancelCallNotification();
        routeExecutor.shutdownNow();
        super.onDestroy();
    }

    private void cleanupAllCalls() {
        List<Map.Entry<Call, Call.Callback>> callbacks;
        synchronized (callsLock) {
            callbacks = new ArrayList<>(callCallbacks.entrySet());
            callCallbacks.clear();
            callToId.clear();
            idToCall.clear();
        }
        for (Map.Entry<Call, Call.Callback> entry : callbacks) {
            try {
                entry.getKey().unregisterCallback(entry.getValue());
            } catch (RuntimeException ignored) {
                // Best-effort cleanup on unbind/destroy.
            }
        }
        endpointsById.set(Map.of());
    }

    @Override
    public void onCallAdded(Call call) {
        super.onCallAdded(call);
        String callId = "call-" + idCounter.incrementAndGet();
        long monoNow = monotonicNowMs();

        Call.Callback callback = new Call.Callback() {
            @Override
            public void onStateChanged(Call updatedCall, int state) {
                controller().onPerCallStateChanged(callId, state, monotonicNowMs());
                publishPrimaryCall();
            }

            @Override
            public void onDetailsChanged(Call updatedCall, Call.Details details) {
                publishPrimaryCall();
            }

            @Override
            public void onCallDestroyed(Call destroyedCall) {
                publishPrimaryCall();
            }
        };

        synchronized (callsLock) {
            callToId.put(call, callId);
            idToCall.put(callId, call);
            callCallbacks.put(call, callback);
        }
        call.registerCallback(callback);

        int initialState = callStateOf(call);
        Log.i(TAG, "Call added id=" + callId + " state=" + initialState);
        controller().onPerCallStateChanged(callId, initialState, monoNow);
        publishPrimaryCall();

        // Always surface the fail-safe native in-call screen (including over lock screen).
        Intent uiIntent = buildInCallActivityIntent();
        try {
            startActivity(uiIntent);
        } catch (RuntimeException error) {
            Log.w(TAG, "Unable to launch PhoneLineInCallActivity: " + error.getMessage());
        }
    }

    @Override
    public void onCallRemoved(Call call) {
        super.onCallRemoved(call);
        Call.Callback callback;
        String callId;
        boolean remaining;
        synchronized (callsLock) {
            callback = callCallbacks.remove(call);
            callId = callToId.remove(call);
            if (callId != null) {
                idToCall.remove(callId);
            }
            remaining = !idToCall.isEmpty();
        }
        if (callback != null) {
            call.unregisterCallback(callback);
        }
        if (callId == null) return;
        Log.i(TAG, "Call removed id=" + callId);
        controller().onInCallRemoved(callId, remaining);
        if (remaining) {
            publishPrimaryCall();
        } else {
            cancelCallNotification();
        }
    }

    @Override
    public void onMuteStateChanged(boolean isMuted) {
        super.onMuteStateChanged(isMuted);
        controller().onMuteStateChanged(isMuted);
    }

    @Override
    public void onCallEndpointChanged(@NonNull CallEndpoint callEndpoint) {
        super.onCallEndpointChanged(callEndpoint);
        String id = callEndpoint.getIdentifier().toString();
        Map<String, CallEndpoint> next = new HashMap<>(endpointsById.get());
        next.put(id, callEndpoint);
        endpointsById.set(Collections.unmodifiableMap(next));
        controller().onActiveAudioEndpointChanged(endpointInfo(callEndpoint));
    }

    @Override
    public void onAvailableCallEndpointsChanged(@NonNull List<CallEndpoint> availableEndpoints) {
        super.onAvailableCallEndpointsChanged(availableEndpoints);
        Map<String, CallEndpoint> next = new HashMap<>(availableEndpoints.size());
        List<PhoneLineAudioRouteSelector.EndpointInfo> infos = new ArrayList<>(availableEndpoints.size());
        for (CallEndpoint ep : availableEndpoints) {
            String id = ep.getIdentifier().toString();
            next.put(id, ep);
            infos.add(endpointInfo(ep));
        }
        endpointsById.set(Collections.unmodifiableMap(next));
        controller().onAvailableAudioEndpointsChanged(infos);
    }

    PhoneLineCallController.CommandOutcome answerCall(String requestedCallId) {
        Map.Entry<String, Call> target = resolveCall(requestedCallId, call ->
            callStateOf(call) == Call.STATE_RINGING || callStateOf(call) == Call.STATE_SIMULATED_RINGING
        );
        if (target == null) {
            return PhoneLineCallController.CommandOutcome.failure("No ringing cellular call available");
        }
        target.getValue().answer(VideoProfile.STATE_AUDIO_ONLY);
        return PhoneLineCallController.CommandOutcome.success(target.getKey());
    }

    PhoneLineCallController.CommandOutcome endCall(String requestedCallId, Consumer<String> beforeEnd) {
        Map.Entry<String, Call> target = (requestedCallId != null && !requestedCallId.isBlank())
            ? resolveCall(requestedCallId, call -> callStateOf(call) != Call.STATE_DISCONNECTED)
            : selectPrimaryCall(true);
        if (target == null) {
            return PhoneLineCallController.CommandOutcome.failure("No active or ringing cellular call available");
        }
        Call call = target.getValue();
        int state = callStateOf(call);
        beforeEnd.accept(target.getKey());
        if (state == Call.STATE_RINGING || state == Call.STATE_SIMULATED_RINGING) {
            call.reject(Call.REJECT_REASON_DECLINED);
        } else {
            call.disconnect();
        }
        return PhoneLineCallController.CommandOutcome.success(target.getKey());
    }

    PhoneLineDtmfPlayer.Result playDtmf(
        String requestedCallId, String digits, long toneDurationMs, int pauseMs, BooleanSupplier cancelled
    ) {
        Map.Entry<String, Call> target = resolveCall(requestedCallId, call -> {
            int state = callStateOf(call);
            return state == Call.STATE_ACTIVE || state == Call.STATE_DIALING;
        });
        if (target == null) {
            return PhoneLineDtmfPlayer.Result.failure("", "No active cellular call available for DTMF");
        }
        return pressKeys(target.getValue(), digits, toneDurationMs, pauseMs, cancelled);
    }

    /** Presses keys through Telecom, which the network carries apart from the call audio. */
    static PhoneLineDtmfPlayer.Result pressKeys(
        Call call, String digits, long toneDurationMs, int pauseMs, BooleanSupplier cancelled
    ) {
        return PhoneLineDtmfPlayer.playSequence(
            digits,
            toneDurationMs,
            pauseMs,
            () -> {
                int s = callStateOf(call);
                return !cancelled.getAsBoolean() && (s == Call.STATE_ACTIVE || s == Call.STATE_DIALING);
            },
            new PhoneLineDtmfPlayer.ToneSink() {
                @Override
                public void playTone(char digit) {
                    call.playDtmfTone(digit);
                }

                @Override
                public void stopTone() {
                    call.stopDtmfTone();
                }
            },
            Thread::sleep
        ).via(PhoneLineDtmfPlayer.SENT_AS_NETWORK_KEY);
    }

    PhoneLineCallController.CommandOutcome requestAudioRoute(String targetRoute) {
        PhoneLineAudioRouteSelector.EndpointInfo match =
            PhoneLineAudioRouteSelector.selectForTargetRoute(targetRoute, controller().availableEndpoints());
        if (match == null) {
            return PhoneLineCallController.CommandOutcome.failure(
                "Requested audio route unavailable: " + targetRoute
            );
        }
        return requestEndpointById(match.id());
    }

    PhoneLineCallController.CommandOutcome requestEndpointById(String endpointId) {
        CallEndpoint target = endpointId != null ? endpointsById.get().get(endpointId) : null;
        if (target == null) {
            return PhoneLineCallController.CommandOutcome.failure("Unknown audio endpoint: " + endpointId);
        }
        if (routeExecutor.isShutdown()) {
            return PhoneLineCallController.CommandOutcome.failure("InCallService is shutting down");
        }
        CountDownLatch latch = new CountDownLatch(1);
        AtomicBoolean succeeded = new AtomicBoolean(false);
        AtomicReference<String> errorMsg = new AtomicReference<>("");

        OutcomeReceiver<Void, CallEndpointException> receiver = new OutcomeReceiver<>() {
            @Override
            public void onResult(Void result) {
                succeeded.set(true);
                latch.countDown();
            }

            @Override
            public void onError(@NonNull CallEndpointException error) {
                succeeded.set(false);
                errorMsg.set(error.getCode() + ": " + error.getMessage());
                latch.countDown();
            }
        };

        try {
            requestCallEndpointChange(target, routeExecutor, receiver);
        } catch (RuntimeException error) {
            return PhoneLineCallController.CommandOutcome.failure("Failed to request audio route: " + error.getMessage());
        }

        try {
            boolean completed = latch.await(ENDPOINT_SWITCH_TIMEOUT_SECONDS, TimeUnit.SECONDS);
            if (!completed) {
                return PhoneLineCallController.CommandOutcome.failure("Timed out switching audio endpoint");
            }
            if (succeeded.get()) {
                return PhoneLineCallController.CommandOutcome.success(endpointId);
            }
            return PhoneLineCallController.CommandOutcome.failure(errorMsg.get());
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return PhoneLineCallController.CommandOutcome.failure("Interrupted switching audio endpoint");
        }
    }

    void setCallMuted(boolean muted) {
        setMuted(muted);
    }

    private void publishPrimaryCall() {
        Map.Entry<String, Call> primary = selectPrimaryCall(false);
        if (primary == null) {
            cancelCallNotification();
            return;
        }
        String callId = primary.getKey();
        Call call = primary.getValue();
        Call.Details details = call.getDetails();
        int state = callStateOf(call);
        String direction = directionOf(details, state);

        // Enforce Telecom presentation privacy: never expose restricted/withheld caller IDs.
        String rawHandle = null;
        String displayName = null;
        if (details != null) {
            if (details.getHandlePresentation() == TelecomManager.PRESENTATION_ALLOWED
                    && details.getHandle() != null) {
                rawHandle = details.getHandle().getSchemeSpecificPart();
            }
            if (details.getCallerDisplayNamePresentation() == TelecomManager.PRESENTATION_ALLOWED) {
                displayName = details.getCallerDisplayName();
            }
        }
        long connectTime = details != null ? details.getConnectTimeMillis() : 0L;
        String disconnectLabel = disconnectLabelOf(details, state);
        PhoneAccountHandle accountHandle = details != null ? details.getAccountHandle() : null;

        PhoneLineCallState.Snapshot snapshot = controller().onPrimaryCallUpdated(
            callId,
            state,
            direction,
            rawHandle,
            displayName,
            connectTime,
            disconnectLabel,
            disconnectCodeOf(details),
            accountHandle
        );

        String normalizedCaller = snapshot.callerNumber();
        String callerLabel = displayName != null && !displayName.isBlank()
            ? displayName.trim()
            : normalizedCaller != null ? normalizedCaller : CallPersona.language(this).text(
                "Private / Unknown Caller", "Número oculto o desconocido", "Numero privato o sconosciuto"
            );
        updateCallNotification(callId, state, callerLabel);
    }

    /**
     * Shared deterministic primary-call selector used by BOTH current-state reporting and
     * omitted-callId {@link #endCall}.
     */
    private Map.Entry<String, Call> selectPrimaryCall(boolean excludeDisconnected) {
        synchronized (callsLock) {
            if (idToCall.isEmpty()) return null;
            List<PhoneLineCallState.CallEntry> ordered = new ArrayList<>(idToCall.size());
            for (Map.Entry<String, Call> entry : idToCall.entrySet()) {
                ordered.add(new PhoneLineCallState.CallEntry(entry.getKey(), callStateOf(entry.getValue())));
            }
            String selectedId = PhoneLineCallState.selectPrimaryCallId(ordered, excludeDisconnected);
            if (selectedId == null) return null;
            Call selectedCall = idToCall.get(selectedId);
            return selectedCall != null ? Map.entry(selectedId, selectedCall) : null;
        }
    }

    private interface CallPredicate {
        boolean test(Call call);
    }

    private Map.Entry<String, Call> resolveCall(String callId, CallPredicate predicate) {
        synchronized (callsLock) {
            if (callId != null && !callId.isBlank()) {
                Call call = idToCall.get(callId);
                if (call == null || !predicate.test(call)) return null;
                return Map.entry(callId, call);
            }
            for (Map.Entry<String, Call> entry : idToCall.entrySet()) {
                if (predicate.test(entry.getValue())) {
                    return Map.entry(entry.getKey(), entry.getValue());
                }
            }
            return null;
        }
    }

    private Intent buildInCallActivityIntent() {
        return new Intent(this, PhoneLineInCallActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
    }

    private PendingIntent buildNotificationActionIntent(String action, int requestCode, String callId) {
        Intent intent = new Intent(this, PhoneLineCallNotificationReceiver.class)
            .setAction(action)
            .putExtra(PhoneLineCallNotificationReceiver.EXTRA_CALL_ID, callId);
        return PendingIntent.getBroadcast(
            this,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private void ensureCallNotificationChannel() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;

        NotificationChannel incomingChannel = new NotificationChannel(
            INCOMING_CALL_NOTIFICATION_CHANNEL_ID,
            CallPersona.language(this).text("Incoming Phone Line Calls", "Llamadas entrantes", "Chiamate in arrivo"),
            NotificationManager.IMPORTANCE_HIGH
        );
        incomingChannel.setDescription(CallPersona.language(this).text(
            "Incoming cellular calls handled by Overseer", "Llamadas entrantes gestionadas por Overseer", "Chiamate in arrivo gestite da Overseer"
        ));
        incomingChannel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(incomingChannel);

        NotificationChannel ongoingChannel = new NotificationChannel(
            ONGOING_CALL_NOTIFICATION_CHANNEL_ID,
            CallPersona.language(this).text("Ongoing Phone Line Calls", "Llamadas en curso", "Chiamate in corso"),
            NotificationManager.IMPORTANCE_DEFAULT
        );
        ongoingChannel.setDescription(CallPersona.language(this).text(
            "Active and dialing cellular calls handled by Overseer", "Llamadas en curso y en marcación gestionadas por Overseer", "Chiamate in corso e in uscita gestite da Overseer"
        ));
        ongoingChannel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        ongoingChannel.setSound(null, null);
        ongoingChannel.enableVibration(false);
        manager.createNotificationChannel(ongoingChannel);

        try {
            manager.deleteNotificationChannel(LEGACY_CALL_NOTIFICATION_CHANNEL_ID);
        } catch (RuntimeException ignored) {
            // Best-effort cleanup of deprecated shared channel.
        }
    }

    private void updateCallNotification(String callId, int callState, String callerLabel) {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;

        CallNotificationPlan plan = planCallNotification(callState);
        if (plan.cancelIncoming()) {
            manager.cancel(INCOMING_CALL_NOTIFICATION_ID);
        }
        if (plan.cancelOngoing()) {
            manager.cancel(ONGOING_CALL_NOTIFICATION_ID);
        }
        if (!plan.postIncoming() && !plan.postOngoing()) {
            return;
        }
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
            return;
        }

        PendingIntent openUiIntent = PendingIntent.getActivity(
            this,
            REQ_OPEN_UI,
            buildInCallActivityIntent(),
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        PendingIntent answerIntent = buildNotificationActionIntent(
            PhoneLineCallNotificationReceiver.ACTION_ANSWER,
            REQ_ACTION_ANSWER,
            callId
        );
        PendingIntent declineIntent = buildNotificationActionIntent(
            PhoneLineCallNotificationReceiver.ACTION_DECLINE,
            REQ_ACTION_DECLINE,
            callId
        );
        PendingIntent hangupIntent = buildNotificationActionIntent(
            PhoneLineCallNotificationReceiver.ACTION_HANGUP,
            REQ_ACTION_HANGUP,
            callId
        );

        boolean ringing = plan.postIncoming();
        String channelId = ringing
            ? INCOMING_CALL_NOTIFICATION_CHANNEL_ID
            : ONGOING_CALL_NOTIFICATION_CHANNEL_ID;
        int notificationId = ringing
            ? INCOMING_CALL_NOTIFICATION_ID
            : ONGOING_CALL_NOTIFICATION_ID;

        Notification.Builder builder = new Notification.Builder(this, channelId);
        builder.setSmallIcon(android.R.drawable.sym_action_call)
            .setContentTitle(ringing
                ? CallPersona.language(this).text("Incoming call", "Llamada entrante", "Chiamata in arrivo")
                : CallPersona.language(this).text("Active call", "Llamada en curso", "Chiamata in corso"))
            .setContentText(callerLabel)
            .setCategory(Notification.CATEGORY_CALL)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(openUiIntent);

        if (ringing) {
            builder.setFullScreenIntent(openUiIntent, true);
        }
        Person caller = new Person.Builder().setName(callerLabel).setImportant(true).build();
        Notification.CallStyle style = ringing
            ? Notification.CallStyle.forIncomingCall(caller, declineIntent, answerIntent)
            : Notification.CallStyle.forOngoingCall(caller, hangupIntent);
        builder.setStyle(style);

        try {
            manager.notify(notificationId, builder.build());
        } catch (RuntimeException error) {
            Log.w(TAG, "Unable to post call notification: " + error.getMessage());
        }
    }

    private void cancelCallNotification() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) {
            manager.cancel(INCOMING_CALL_NOTIFICATION_ID);
            manager.cancel(ONGOING_CALL_NOTIFICATION_ID);
        }
    }

    private static long monotonicNowMs() {
        return System.nanoTime() / 1_000_000L;
    }

    @SuppressWarnings("deprecation")
    private static int callStateOf(Call call) {
        Call.Details details = call.getDetails();
        if (details != null) return details.getState();
        return call.getState();
    }

    private static String directionOf(Call.Details details, int state) {
        if (details != null) {
            int dir = details.getCallDirection();
            if (dir == Call.Details.DIRECTION_INCOMING) return PhoneLineCallState.DIRECTION_INBOUND;
            if (dir == Call.Details.DIRECTION_OUTGOING) return PhoneLineCallState.DIRECTION_OUTBOUND;
        }
        if (state == Call.STATE_RINGING || state == Call.STATE_SIMULATED_RINGING) {
            return PhoneLineCallState.DIRECTION_INBOUND;
        }
        if (state == Call.STATE_DIALING || state == Call.STATE_CONNECTING) {
            return PhoneLineCallState.DIRECTION_OUTBOUND;
        }
        return null;
    }

    private static Integer disconnectCodeOf(Call.Details details) {
        DisconnectCause cause = details != null ? details.getDisconnectCause() : null;
        return cause != null ? cause.getCode() : null;
    }

    private static String disconnectLabelOf(Call.Details details, int state) {
        if (details == null) return null;
        DisconnectCause cause = details.getDisconnectCause();
        if (cause == null) return null;
        if (state != Call.STATE_DISCONNECTED && cause.getCode() == DisconnectCause.UNKNOWN) {
            return null;
        }
        CharSequence label = cause.getLabel();
        if (label != null && !label.toString().isBlank()) return label.toString();
        return switch (cause.getCode()) {
            case DisconnectCause.LOCAL -> "LOCAL";
            case DisconnectCause.REMOTE -> "REMOTE";
            case DisconnectCause.CANCELED -> "CANCELED";
            case DisconnectCause.MISSED -> "MISSED";
            case DisconnectCause.REJECTED -> "REJECTED";
            case DisconnectCause.BUSY -> "BUSY";
            case DisconnectCause.RESTRICTED -> "RESTRICTED";
            case DisconnectCause.ERROR -> "ERROR";
            default -> "ENDED";
        };
    }

    private static PhoneLineAudioRouteSelector.EndpointInfo endpointInfo(CallEndpoint ep) {
        String type = switch (ep.getEndpointType()) {
            case CallEndpoint.TYPE_EARPIECE -> PhoneLineAudioRouteSelector.ROUTE_EARPIECE;
            case CallEndpoint.TYPE_BLUETOOTH -> PhoneLineAudioRouteSelector.ROUTE_BLUETOOTH;
            case CallEndpoint.TYPE_WIRED_HEADSET -> PhoneLineAudioRouteSelector.ROUTE_WIRED_HEADSET;
            case CallEndpoint.TYPE_SPEAKER -> PhoneLineAudioRouteSelector.ROUTE_SPEAKER;
            case CallEndpoint.TYPE_STREAMING -> PhoneLineAudioRouteSelector.ROUTE_STREAMING;
            default -> PhoneLineAudioRouteSelector.ROUTE_UNKNOWN;
        };
        CharSequence name = ep.getEndpointName();
        return new PhoneLineAudioRouteSelector.EndpointInfo(
            ep.getIdentifier().toString(),
            name != null ? name.toString() : "",
            type
        );
    }
}
