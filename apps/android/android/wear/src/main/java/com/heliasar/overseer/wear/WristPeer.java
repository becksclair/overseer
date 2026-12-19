package com.heliasar.overseer.wear;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import com.heliasar.overseer.media.ActivationResult;
import com.heliasar.overseer.media.OpenAiRtcPeer;
import java.util.Locale;
import java.util.function.BiConsumer;
import java.util.function.Consumer;
import java.util.function.LongSupplier;
import java.util.regex.Pattern;
import livekit.org.webrtc.audio.JavaAudioDeviceModule;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * A fresh audio-only peer and a fixed phone/thread/call binding for the lifetime of one wrist call.
 * Supports both direct cold calls ({@link WearProtocol#OFFER}) and pre-warmed Instant Connect
 * offers ({@link WearProtocol#WARM_OFFER}) with tap-to-session stage latency telemetry.
 */
class WristPeer extends OpenAiRtcPeer {
    static final long WARM_EXPIRY_SAFETY_MARGIN_MS = 30_000L;
    private static final Pattern SESSION_ID_PATTERN = Pattern.compile("^[A-Za-z0-9_-]{1,256}$");

    enum ConnectMode {
        DIRECT("direct"),
        INSTANT_CONNECT("instant_connect"),
        INSTANT_CONNECT_FALLBACK("instant_connect_fallback");

        final String wireValue;

        ConnectMode(String wireValue) {
            this.wireValue = wireValue;
        }
    }

    /** Audio-only pre-warmed ticket returned by the phone over {@link WearProtocol#WARM_OFFER}. */
    static final class WarmTicket {
        final String answerSdp;
        final String ticketId;
        final long expiresAtMs;

        WarmTicket(String answerSdp, String ticketId, long expiresAtMs) {
            this.answerSdp = answerSdp;
            this.ticketId = ticketId == null ? "" : ticketId;
            this.expiresAtMs = expiresAtMs;
        }

        boolean isValidAt(long wallNowMs, long safetyMarginMs) {
            if (!isAudioOnlySdp(answerSdp)) return false;
            if (expiresAtMs <= 0L) return false;
            return wallNowMs < (expiresAtMs - Math.max(0L, safetyMarginMs));
        }
    }

    /** Immutable snapshot of monotonic stage timestamps and computed tap-to-session deltas. */
    static final class LatencySnapshot {
        static final String SURFACE = "watch";

        final ConnectMode connectMode;
        final String fallbackReason;
        final long tapAtMs;
        final long offerReadyAtMs;
        final long answerAppliedAtMs;
        final long channelOpenAtMs;
        final long sessionStartedAtMs;
        final Long ticketAgeMs;

        LatencySnapshot(
            ConnectMode connectMode,
            String fallbackReason,
            long tapAtMs,
            long offerReadyAtMs,
            long answerAppliedAtMs,
            long channelOpenAtMs,
            long sessionStartedAtMs
        ) {
            this(connectMode, fallbackReason, tapAtMs, offerReadyAtMs, answerAppliedAtMs,
                channelOpenAtMs, sessionStartedAtMs, null);
        }

        LatencySnapshot(
            ConnectMode connectMode,
            String fallbackReason,
            long tapAtMs,
            long offerReadyAtMs,
            long answerAppliedAtMs,
            long channelOpenAtMs,
            long sessionStartedAtMs,
            Long ticketAgeMs
        ) {
            this.connectMode = connectMode;
            this.fallbackReason = fallbackReason;
            this.tapAtMs = tapAtMs;
            this.offerReadyAtMs = offerReadyAtMs;
            this.answerAppliedAtMs = answerAppliedAtMs;
            this.channelOpenAtMs = channelOpenAtMs;
            this.sessionStartedAtMs = sessionStartedAtMs;
            this.ticketAgeMs = ticketAgeMs;
        }

        Long tapToOfferReadyMs() {
            if (tapAtMs < 0L || offerReadyAtMs < 0L) return null;
            return Math.max(0L, offerReadyAtMs - tapAtMs);
        }

        Long offerToAnswerAppliedMs() {
            if (offerReadyAtMs < 0L || answerAppliedAtMs < 0L) return null;
            long anchor = tapAtMs >= 0L ? Math.max(offerReadyAtMs, tapAtMs) : offerReadyAtMs;
            return answerAppliedAtMs >= anchor ? (answerAppliedAtMs - anchor) : null;
        }

        Long answerToChannelOpenMs() {
            if (answerAppliedAtMs < 0L || channelOpenAtMs < 0L || channelOpenAtMs < answerAppliedAtMs) return null;
            return channelOpenAtMs - answerAppliedAtMs;
        }

        Long channelToSessionStartedMs() {
            if (channelOpenAtMs < 0L || sessionStartedAtMs < 0L || sessionStartedAtMs < channelOpenAtMs) return null;
            return sessionStartedAtMs - channelOpenAtMs;
        }

        Long tapToSessionStartedMs() {
            if (tapAtMs < 0L || sessionStartedAtMs < 0L || sessionStartedAtMs < tapAtMs) return null;
            return sessionStartedAtMs - tapAtMs;
        }

        JSONObject toJson() throws JSONException {
            JSONObject out = new JSONObject()
                .put("surface", SURFACE)
                .put("connectMode", connectMode.wireValue);
            if (fallbackReason != null && !fallbackReason.isEmpty()) {
                out.put("fallbackReason", fallbackReason);
            }
            putIfPresent(out, "tapToOfferReadyMs", tapToOfferReadyMs());
            putIfPresent(out, "offerToAnswerAppliedMs", offerToAnswerAppliedMs());
            putIfPresent(out, "answerToChannelOpenMs", answerToChannelOpenMs());
            putIfPresent(out, "channelToSessionStartedMs", channelToSessionStartedMs());
            putIfPresent(out, "tapToSessionStartedMs", tapToSessionStartedMs());
            putIfPresent(out, "ticketAgeMs", ticketAgeMs);
            return out;
        }

        private static void putIfPresent(JSONObject target, String key, Long value) throws JSONException {
            if (value != null) target.put(key, value.longValue());
        }
    }

    interface Listener {
        void connected();
        void finished(String error);
        default void onWarmReady(String ticketId, long expiresAtMs) {}
        default void onWarmFailed(String reason) {}
        /**
         * Invoked when {@link WearProtocol#WARM_ACTIVATE} returns {@code ok: false} so the call
         * owner can swap in a fresh direct-{@link WearProtocol#OFFER} peer without double-ending.
         * Returning {@code false} lets {@link WristPeer} perform in-place fallback over its transport.
         */
        default boolean onWarmActivateFallback(String reason) { return false; }
        default void onLatencyUpdated(LatencySnapshot latency) {}
    }

    interface PhoneTransport {
        void request(String path, JSONObject body, int timeoutSeconds, BiConsumer<JSONObject, Exception> onComplete);
    }

    private final Context app;
    private final Handler mainHandler;
    private final WearCallService.State binding;
    private Listener listener;

    void bindListener(Listener next) { listener = next; }
    private final LongSupplier elapsedClock;
    private final LongSupplier wallClock;
    private final PhoneTransport phoneTransport;
    private final Consumer<Runnable> mainDispatcher;

    private ConnectMode connectMode = ConnectMode.DIRECT;
    private String fallbackReason;
    private long tapAtMs = -1L;
    private long offerReadyAtMs = -1L;
    private long answerAppliedAtMs = -1L;
    private long channelOpenAtMs = -1L;
    private long sessionStartedAtMs = -1L;
    private Long ticketAgeMs;

    private boolean opened;
    private boolean warmOfferInFlight;
    private boolean warmAnswerApplied;
    private boolean warmActivateInFlight;
    private boolean warmActivated;
    private boolean activateRequested;
    private String localOfferSdp;
    private WarmTicket warmTicket;
    private String warmTicketId;
    private boolean warmTicketIssued;
    private boolean offerSent;
    private boolean ended;

    WristPeer(Context app, Handler main, WearCallService.State binding, Listener listener) {
        this(app, main, binding, listener, WristPeer::defaultElapsedRealtimeMs, System::currentTimeMillis, null, null);
    }

    private static long defaultElapsedRealtimeMs() {
        try {
            return SystemClock.elapsedRealtime();
        } catch (RuntimeException unmocked) {
            return System.nanoTime() / 1_000_000L;
        }
    }

    WristPeer(
        Context app,
        Handler main,
        WearCallService.State binding,
        Listener listener,
        LongSupplier elapsedClock,
        LongSupplier wallClock
    ) {
        this(app, main, binding, listener, elapsedClock, wallClock, null, null);
    }

    WristPeer(
        Context app,
        Handler main,
        WearCallService.State binding,
        Listener listener,
        LongSupplier elapsedClock,
        LongSupplier wallClock,
        PhoneTransport phoneTransport,
        Consumer<Runnable> mainDispatcher
    ) {
        super(main, true);
        this.app = app;
        this.mainHandler = main;
        this.binding = binding;
        this.listener = listener;
        this.elapsedClock = elapsedClock;
        this.wallClock = wallClock;
        this.phoneTransport = phoneTransport;
        this.mainDispatcher = mainDispatcher;
    }

    /** Ensures watch offers and answers remain strictly audio-only. */
    static boolean isAudioOnlySdp(String sdp) {
        if (sdp == null) return false;
        String lower = sdp.toLowerCase(Locale.ROOT);
        if (!(lower.startsWith("v=0\r\n") || lower.startsWith("v=0\n") || lower.startsWith("v=0\r"))) {
            return false;
        }
        boolean hasAudio = lower.contains("\nm=audio ") || lower.contains("\rm=audio ");
        boolean hasVideo = lower.startsWith("m=video ")
            || lower.contains("\nm=video ")
            || lower.contains("\rm=video ");
        return hasAudio && !hasVideo;
    }

    static JSONObject buildEndRequest(String sessionId, String callId, String ticketId) {
        return buildEndRequest(sessionId, callId, ticketId, false);
    }

    static JSONObject buildEndRequest(
        String sessionId,
        String callId,
        String ticketId,
        boolean warmTicketOnly
    ) {
        JSONObject body = WearPhone.identity(sessionId, callId);
        try {
            if (ticketId != null && !ticketId.isEmpty()) {
                body.put("ticketId", ticketId);
            }
            if (warmTicketOnly) {
                body.put("warmTicketOnly", true);
            }
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
        return body;
    }

    static JSONObject buildOfferRequest(String sessionId, String callId, String offerSdp, boolean warm) {
        if (!isAudioOnlySdp(offerSdp)) {
            throw new IllegalArgumentException("Watch peer only supports audio-only WebRTC SDP.");
        }
        JSONObject body = WearPhone.identity(sessionId, callId);
        try {
            body.put("sdp", offerSdp);
            if (warm) body.put("audioOnly", true);
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
        return body;
    }

    static JSONObject buildWarmActivateRequest(
        String sessionId,
        String callId,
        String ticketId,
        String providerSessionId
    ) {
        if (ticketId == null || !SESSION_ID_PATTERN.matcher(ticketId).matches()) {
            throw new IllegalArgumentException("Invalid warm ticket ID.");
        }
        if (providerSessionId == null || !SESSION_ID_PATTERN.matcher(providerSessionId).matches()) {
            throw new IllegalArgumentException("Invalid provider session ID.");
        }
        JSONObject body = WearPhone.identity(sessionId, callId);
        try {
            body.put("ticketId", ticketId);
            body.put("providerSessionId", providerSessionId);
            body.put("audioOnly", true);
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
        return body;
    }

    static String extractProviderSessionId(JSONObject event) {
        if (event == null || !"session.started".equals(event.optString("type"))) return null;
        JSONObject session = event.optJSONObject("session");
        if (session == null) return null;
        Object rawId = session.opt("id");
        if (!(rawId instanceof String id)) return null;
        return SESSION_ID_PATTERN.matcher(id).matches() ? id : null;
    }

    static WarmTicket parseWarmAnswer(WearCallService.State binding, JSONObject reply, long wallNowMs) {
        if (binding == null || reply == null) return null;
        if (!binding.matches(binding.nodeId, reply)) return null;
        String sdp = reply.optString("sdp", "");
        String ticketId = reply.optString("ticketId", "");
        long expiresAtMs = reply.optLong("expiresAtMs", 0L);
        WarmTicket ticket = new WarmTicket(sdp, ticketId, expiresAtMs);
        return ticket.isValidAt(wallNowMs, WARM_EXPIRY_SAFETY_MARGIN_MS) ? ticket : null;
    }

    /** Starts a standard direct audio-only call over {@link WearProtocol#OFFER}. */
    void start() {
        startInternal(ConnectMode.DIRECT, null, elapsedClock.getAsLong());
    }

    /** Starts a fresh direct audio-only fallback peer preserving the original tap timestamp. */
    void startFallback(long originalTapAtMs, String reason) {
        startInternal(
            ConnectMode.INSTANT_CONNECT_FALLBACK,
            reason,
            originalTapAtMs >= 0L ? originalTapAtMs : elapsedClock.getAsLong()
        );
    }

    private void startInternal(ConnectMode mode, String reason, long tapTimestampMs) {
        if (ended || peer != null || opened) return;
        opened = true;
        connectMode = mode;
        fallbackReason = reason;
        activateRequested = true;
        tapAtMs = tapTimestampMs;
        emitLatency();
        if (ended) return;
        initialize(app);
        // Wait for session.started on the negotiated channel before opening the microphone.
        open(JavaAudioDeviceModule.builder(app).createAudioDeviceModule(), false, false, true, this::sendOffer);
    }

    /**
     * Pre-warms an audio-only WebRTC offer over {@link WearProtocol#WARM_OFFER} while keeping
     * microphone and speaker muted until {@link #activateWarm()} is called on user tap.
     */
    void prewarm() {
        if (ended || peer != null || opened) return;
        opened = true;
        connectMode = ConnectMode.INSTANT_CONNECT;
        fallbackReason = null;
        warmOfferInFlight = true;
        initialize(app);
        open(JavaAudioDeviceModule.builder(app).createAudioDeviceModule(), false, false, false, false, true, this::sendWarmOffer);
    }

    /**
     * Activates a pre-warmed audio-only ticket on user tap without an extra phone/daemon round-trip.
     * Returns {@code false} if the cached ticket has expired so the caller creates a fresh peer
     * instead of re-sending stale ICE candidates over {@link WearProtocol#OFFER}.
     */
    boolean activateWarm() {
        if (ended) return false;
        tapAtMs = elapsedClock.getAsLong();
        activateRequested = true;
        emitLatency();
        if (ended) return false;

        if (warmTicket != null) {
            WarmTicket candidate = warmTicket;
            warmTicket = null;
            if (candidate.isValidAt(wallClock.getAsLong(), WARM_EXPIRY_SAFETY_MARGIN_MS)) {
                applyWarmAnswer(candidate.answerSdp);
                return true;
            }
            connectMode = ConnectMode.INSTANT_CONNECT_FALLBACK;
            fallbackReason = "expired";
            emitLatency();
            return false;
        }

        if (warmOfferInFlight) {
            return true;
        }

        return fallbackToDirectOffer(fallbackReason != null ? fallbackReason : "not_warmed");
    }

    boolean hasUsableWarmTicket() {
        return !ended && warmTicket != null
            && warmTicket.isValidAt(wallClock.getAsLong(), WARM_EXPIRY_SAFETY_MARGIN_MS);
    }

    LatencySnapshot currentLatency() {
        return new LatencySnapshot(
            connectMode,
            fallbackReason,
            tapAtMs,
            offerReadyAtMs,
            answerAppliedAtMs,
            channelOpenAtMs,
            sessionStartedAtMs,
            ticketAgeMs
        );
    }

    // Package-private hooks for pure JVM unit testing of latency & warm state transitions.
    void recordTapForTest() {
        tapAtMs = elapsedClock.getAsLong();
        emitLatency();
    }

    void cacheWarmTicketForTest(WarmTicket ticket) {
        connectMode = ConnectMode.INSTANT_CONNECT;
        fallbackReason = null;
        warmOfferInFlight = false;
        warmTicket = ticket;
        warmTicketId = ticket != null ? ticket.ticketId : null;
        warmTicketIssued = ticket != null;
    }

    boolean consumeWarmTicketForTest() {
        tapAtMs = elapsedClock.getAsLong();
        activateRequested = true;
        if (warmTicket != null) {
            WarmTicket candidate = warmTicket;
            warmTicket = null;
            if (candidate.isValidAt(wallClock.getAsLong(), WARM_EXPIRY_SAFETY_MARGIN_MS)) {
                connectMode = ConnectMode.INSTANT_CONNECT;
                fallbackReason = null;
                emitLatency();
                return true;
            }
            connectMode = ConnectMode.INSTANT_CONNECT_FALLBACK;
            fallbackReason = "expired";
            emitLatency();
            return false;
        }
        connectMode = ConnectMode.INSTANT_CONNECT_FALLBACK;
        fallbackReason = fallbackReason != null ? fallbackReason : "not_warmed";
        emitLatency();
        return false;
    }

    void sendWarmOffer(String offer) {
        if (ended) return;
        localOfferSdp = offer;
        if (!isAudioOnlySdp(offer)) {
            warmOfferInFlight = false;
            fallbackReason = "non_audio_sdp";
            listener.onWarmFailed("Watch warm offer must be audio-only.");
            if (!ended && activateRequested) listener.finished("Watch audio offer was invalid.");
            return;
        }
        warmOfferInFlight = true;
        JSONObject body = buildOfferRequest(binding.sessionId, binding.callId, offer, true);
        phoneRequest(WearProtocol.WARM_OFFER, body, 20, (reply, error) -> {
            warmOfferInFlight = false;
            if (ended) {
                if (error == null && reply != null && binding.matches(binding.nodeId, reply)) {
                    String lateTicketId = reply.optString("ticketId", "");
                    if (!lateTicketId.isEmpty()) endOnPhone(lateTicketId, true);
                }
                return;
            }
            if (error != null) {
                String detail = error instanceof WearPhone.PhoneError
                    ? error.getMessage() : "Warm offer unavailable.";
                fallbackReason = "warm_offer_failed";
                listener.onWarmFailed(detail);
                if (!ended && activateRequested) fallbackToDirectOffer("warm_offer_failed");
                return;
            }
            WarmTicket parsed = parseWarmAnswer(binding, reply, wallClock.getAsLong());
            if (parsed == null) {
                if (reply != null && binding.matches(binding.nodeId, reply)) {
                    String rejectedTicketId = reply.optString("ticketId", "");
                    if (!rejectedTicketId.isEmpty()) endOnPhone(rejectedTicketId, true);
                }
                fallbackReason = "invalid_warm_answer";
                listener.onWarmFailed("The phone returned an invalid warm call answer.");
                if (!ended && activateRequested) fallbackToDirectOffer("invalid_warm_answer");
                return;
            }
            warmTicket = parsed;
            warmTicketId = parsed.ticketId;
            warmTicketIssued = true;
            listener.onWarmReady(parsed.ticketId, parsed.expiresAtMs);
            if (!ended && activateRequested && warmTicket != null) {
                WarmTicket ready = warmTicket;
                warmTicket = null;
                applyWarmAnswer(ready.answerSdp);
            }
        });
    }

    private void applyWarmAnswer(String answerSdp) {
        if (ended) return;
        connectMode = ConnectMode.INSTANT_CONNECT;
        fallbackReason = null;
        warmAnswerApplied = true;
        warmActivated = false;
        // Keep mic and speaker muted until WARM_ACTIVATED confirms sideband attachment.
        setAudio(false, false);
        try {
            acceptAnswer(answerSdp, unused -> {});
        } catch (RuntimeException error) {
            listener.finished("Unable to connect watch audio.");
        }
    }

    private void sendWarmActivate(String providerSessionId) {
        if (ended) return;
        String ticketId = warmTicketId;
        if (binding == null || (app == null && phoneTransport == null)
                || ticketId == null || !SESSION_ID_PATTERN.matcher(ticketId).matches()) {
            handleWarmActivateFallback("missing_warm_ticket");
            return;
        }
        if (providerSessionId == null || !SESSION_ID_PATTERN.matcher(providerSessionId).matches()) {
            if (!ticketId.isEmpty()) endOnPhone(ticketId, true);
            handleWarmActivateFallback("missing_provider_session_id");
            return;
        }
        warmActivateInFlight = true;
        JSONObject body = buildWarmActivateRequest(binding.sessionId, binding.callId, ticketId, providerSessionId);
        phoneRequest(WearProtocol.WARM_ACTIVATE, body, 20, (reply, error) -> {
            warmActivateInFlight = false;
            ActivationResult result = error == null && reply != null && binding.matches(binding.nodeId, reply)
                ? ActivationResult.parse(reply, providerSessionId) : ActivationResult.UNKNOWN;
            if (ended) {
                if (result != ActivationResult.REJECTED) endOnPhone(ticketId, false);
                return;
            }
            if (result == ActivationResult.ACTIVE) {
                try {
                    ensureAudioTrackAttached(false, false);
                } catch (RuntimeException failure) {
                    // The phone already has a live call. Retire it under the original binding.
                    end();
                    listener.finished("Unable to attach watch microphone.");
                    return;
                }
                warmActivated = true;
                warmAnswerApplied = false;
                offerSent = true;
                if (reply.has("ticketAgeMs") && !reply.isNull("ticketAgeMs")) {
                    long age = reply.optLong("ticketAgeMs", -1L);
                    if (age >= 0L) ticketAgeMs = age;
                }
                emitLatency();
                listener.connected();
                return;
            }
            String reason;
            if (reply != null && !reply.optString("fallbackReason", "").isEmpty()) {
                reason = reply.optString("fallbackReason");
            } else if (error != null) {
                reason = "warm_activate_failed";
            } else {
                reason = "invalid_warm_activate_reply";
            }
            // A timeout or malformed response may hide an already activated binding.
            if (result == ActivationResult.UNKNOWN) endOnPhone(ticketId, false);
            handleWarmActivateFallback(reason);
        });
    }

    private void handleWarmActivateFallback(String reason) {
        if (ended) return;
        warmAnswerApplied = false;
        warmActivateInFlight = false;
        warmActivated = false;
        warmTicket = null;
        warmTicketId = null;
        warmTicketIssued = false;
        connectMode = ConnectMode.INSTANT_CONNECT_FALLBACK;
        fallbackReason = reason;
        emitLatency();
        if (ended) return;
        if (listener != null && listener.onWarmActivateFallback(reason)) {
            return;
        }
        fallbackToDirectOffer(reason);
    }

    private boolean fallbackToDirectOffer(String reason) {
        if (ended) return false;
        connectMode = ConnectMode.INSTANT_CONNECT_FALLBACK;
        fallbackReason = reason;
        emitLatency();
        if (ended || localOfferSdp == null || binding == null || (app == null && phoneTransport == null)) {
            return false;
        }
        setAudio(false, true);
        sendOffer(localOfferSdp);
        return true;
    }

    private void sendOffer(String offer) {
        if (ended) return;
        localOfferSdp = offer;
        if (!isAudioOnlySdp(offer)) {
            listener.finished("Watch audio offer was invalid.");
            return;
        }
        JSONObject body = buildOfferRequest(binding.sessionId, binding.callId, offer, false);
        offerSent = true;
        phoneRequest(WearProtocol.OFFER, body, 60, (answer, error) -> {
            if (ended) {
                // END can reach the phone before OFFER. Retire a late answer against its original ids.
                if (error == null) endOnPhone(null);
                return;
            }
            if (error != null) {
                listener.finished(error instanceof WearPhone.PhoneError ? error.getMessage() : "The phone could not connect the call.");
                return;
            }
            if (answer == null || !binding.matches(binding.nodeId, answer) || !isAudioOnlySdp(answer.optString("sdp"))) {
                listener.finished("The phone returned an invalid call answer.");
                return;
            }
            try {
                acceptAnswer(answer.optString("sdp"), unused -> {});
            } catch (RuntimeException failure) {
                listener.finished("Unable to connect watch audio.");
            }
        });
    }

    @Override protected void mark(String stage) {
        final long now = elapsedClock.getAsLong();
        if (shouldPostStageToMain(stage)) {
            dispatchToMain(() -> {
                if (ended) return;
                applyStageMark(stage, now);
            });
            return;
        }
        applyStageMark(stage, now);
    }

    private boolean shouldPostStageToMain(String stage) {
        if (mainDispatcher != null) {
            return "channelOpen".equals(stage);
        }
        if (mainHandler == null) return false;
        if ("channelOpen".equals(stage)) return true;
        try {
            Looper target = mainHandler.getLooper();
            return target != null && Looper.myLooper() != target;
        } catch (RuntimeException unmocked) {
            return false;
        }
    }

    private void dispatchToMain(Runnable task) {
        if (mainDispatcher != null) {
            mainDispatcher.accept(task);
            return;
        }
        post(task);
    }

    private void applyStageMark(String stage, long now) {
        switch (stage) {
            case "offerReady" -> {
                offerReadyAtMs = now;
                emitLatency();
            }
            case "answerApplied" -> {
                answerAppliedAtMs = now;
                emitLatency();
            }
            case "channelOpen" -> {
                channelOpenAtMs = now;
                emitLatency();
            }
            default -> {}
        }
    }

    @Override protected void onText(String message) {
        if (ended) return;
        try {
            JSONObject event = new JSONObject(message);
            switch (event.optString("type")) {
                case "session.started" -> {
                    sessionStartedAtMs = elapsedClock.getAsLong();
                    if (warmAnswerApplied && !warmActivated) {
                        if (warmActivateInFlight) return;
                        emitLatency();
                        sendWarmActivate(extractProviderSessionId(event));
                    } else {
                        emitLatency();
                        listener.connected();
                    }
                }
                case "session.closed" -> listener.finished("");
            }
        } catch (JSONException ignored) {}
    }

    @Override protected void onChannel(String state) {
        if (ended) return;
        if ("closed".equals(state) || "failed".equals(state))
            listener.finished("The voice connection ended.");
    }

    @Override protected void onError(String reason) { if (!ended) listener.finished(reason); }

    /**
     * Disposes local WebRTC resources without sending {@link WearProtocol#END} to the phone
     * (used when {@link WearProtocol#WARM_ACTIVATE} already returned fallback and the owner is
     * replacing this peer with a fresh direct-{@link WearProtocol#OFFER} peer).
     */
    void abandonWithoutPhoneEnd() {
        if (ended) return;
        ended = true;
        warmOfferInFlight = false;
        warmAnswerApplied = false;
        warmActivateInFlight = false;
        warmActivated = false;
        warmTicket = null;
        warmTicketId = null;
        warmTicketIssued = false;
        offerSent = false;
        if (mainHandler != null) dispose();
    }

    void end() {
        if (ended) return;
        ended = true;
        warmOfferInFlight = false;
        String ticketToRetire = warmTicket != null && !warmTicket.ticketId.isEmpty()
            ? warmTicket.ticketId
            : warmTicketId;
        boolean shouldEndOnPhone = offerSent || warmTicket != null || warmTicketIssued
            || warmAnswerApplied || warmActivateInFlight;
        warmAnswerApplied = false;
        warmActivateInFlight = false;
        warmActivated = false;
        warmTicket = null;
        warmTicketId = null;
        warmTicketIssued = false;
        if (mainHandler != null) dispose();
        if (shouldEndOnPhone) endOnPhone(ticketToRetire);
    }

    private void emitLatency() {
        if (listener != null) listener.onLatencyUpdated(currentLatency());
    }

    private void phoneRequest(
        String path,
        JSONObject body,
        int timeoutSeconds,
        BiConsumer<JSONObject, Exception> onComplete
    ) {
        if (phoneTransport != null) {
            phoneTransport.request(path, body, timeoutSeconds, onComplete);
            return;
        }
        if (app == null || binding == null) return;
        WearPhone.request(app, binding.nodeId, path, body, timeoutSeconds).addOnCompleteListener(task -> {
            if (task.isSuccessful()) {
                onComplete.accept(task.getResult(), null);
            } else {
                onComplete.accept(null, task.getException());
            }
        });
    }

    private void endOnPhone(String ticketId) {
        endOnPhone(ticketId, false);
    }

    private void endOnPhone(String ticketId, boolean warmTicketOnly) {
        if (binding == null || (app == null && phoneTransport == null)) return;
        JSONObject body = buildEndRequest(binding.sessionId, binding.callId, ticketId, warmTicketOnly);
        phoneRequest(WearProtocol.END, body, 15, (reply, error) -> {
            if (error != null) {
                try {
                    Log.w("OverseerWear", "Phone hangup was not acknowledged");
                } catch (RuntimeException ignored) {
                    // android.util.Log is unmocked in pure JVM unit tests.
                }
            }
        });
    }
}
