package com.heliasar.overseer.wear;

import android.content.Context;
import android.os.Handler;
import android.os.SystemClock;
import android.util.Log;
import com.heliasar.overseer.media.OpenAiRtcPeer;
import java.util.function.LongSupplier;
import livekit.org.webrtc.audio.JavaAudioDeviceModule;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * A fresh audio-only peer and a fixed phone/thread/call binding for the lifetime of one wrist call.
 * Supports both direct cold calls ({@link WearProtocol#OFFER}) and pre-warmed Instant Connect
 * offers ({@link WearProtocol#WARM_OFFER}) with tap-to-session stage latency telemetry.
 */
final class WristPeer extends OpenAiRtcPeer {
    static final long WARM_EXPIRY_SAFETY_MARGIN_MS = 30_000L;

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
            return expiresAtMs <= 0L || wallNowMs < (expiresAtMs - Math.max(0L, safetyMarginMs));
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

        LatencySnapshot(
            ConnectMode connectMode,
            String fallbackReason,
            long tapAtMs,
            long offerReadyAtMs,
            long answerAppliedAtMs,
            long channelOpenAtMs,
            long sessionStartedAtMs
        ) {
            this.connectMode = connectMode;
            this.fallbackReason = fallbackReason;
            this.tapAtMs = tapAtMs;
            this.offerReadyAtMs = offerReadyAtMs;
            this.answerAppliedAtMs = answerAppliedAtMs;
            this.channelOpenAtMs = channelOpenAtMs;
            this.sessionStartedAtMs = sessionStartedAtMs;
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
        default void onLatencyUpdated(LatencySnapshot latency) {}
    }

    private final Context app;
    private final WearCallService.State binding;
    private final Listener listener;
    private final LongSupplier elapsedClock;
    private final LongSupplier wallClock;

    private ConnectMode connectMode = ConnectMode.DIRECT;
    private String fallbackReason;
    private long tapAtMs = -1L;
    private long offerReadyAtMs = -1L;
    private long answerAppliedAtMs = -1L;
    private long channelOpenAtMs = -1L;
    private long sessionStartedAtMs = -1L;

    private boolean warmOfferInFlight;
    private boolean activateRequested;
    private String localOfferSdp;
    private WarmTicket warmTicket;
    private boolean offerSent;
    private boolean ended;

    WristPeer(Context app, Handler main, WearCallService.State binding, Listener listener) {
        this(app, main, binding, listener, WristPeer::defaultElapsedRealtimeMs, System::currentTimeMillis);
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
        super(main, true);
        this.app = app;
        this.binding = binding;
        this.listener = listener;
        this.elapsedClock = elapsedClock;
        this.wallClock = wallClock;
    }

    /** Ensures watch offers and answers remain strictly audio-only. */
    static boolean isAudioOnlySdp(String sdp) {
        if (sdp == null || !sdp.startsWith("v=0")) return false;
        return !sdp.startsWith("m=video ")
            && !sdp.contains("\nm=video ")
            && !sdp.contains("\rm=video ");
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
        connectMode = ConnectMode.DIRECT;
        fallbackReason = null;
        activateRequested = true;
        tapAtMs = elapsedClock.getAsLong();
        emitLatency();
        initialize(app);
        // Wait for session.started on the negotiated channel before opening the microphone.
        open(JavaAudioDeviceModule.builder(app).createAudioDeviceModule(), false, false, true, this::sendOffer);
    }

    /**
     * Pre-warms an audio-only WebRTC offer over {@link WearProtocol#WARM_OFFER} while keeping
     * microphone and speaker muted until {@link #activateWarm()} is called on user tap.
     */
    void prewarm() {
        connectMode = ConnectMode.INSTANT_CONNECT;
        fallbackReason = null;
        warmOfferInFlight = true;
        initialize(app);
        open(JavaAudioDeviceModule.builder(app).createAudioDeviceModule(), false, false, false, this::sendWarmOffer);
    }

    /**
     * Activates a pre-warmed audio-only ticket on user tap without an extra phone/daemon round-trip,
     * falling back cleanly to {@link WearProtocol#OFFER} if the ticket expired or failed.
     */
    boolean activateWarm() {
        if (ended) return false;
        tapAtMs = elapsedClock.getAsLong();
        activateRequested = true;
        emitLatency();

        if (warmTicket != null) {
            WarmTicket candidate = warmTicket;
            warmTicket = null;
            if (candidate.isValidAt(wallClock.getAsLong(), WARM_EXPIRY_SAFETY_MARGIN_MS)) {
                applyWarmAnswer(candidate.answerSdp);
                return true;
            }
            return fallbackToDirectOffer("expired");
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
            sessionStartedAtMs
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

    private void sendWarmOffer(String offer) {
        localOfferSdp = offer;
        if (!isAudioOnlySdp(offer)) {
            warmOfferInFlight = false;
            fallbackReason = "non_audio_sdp";
            listener.onWarmFailed("Watch warm offer must be audio-only.");
            if (activateRequested) listener.finished("Watch audio offer was invalid.");
            return;
        }
        JSONObject body = buildOfferRequest(binding.sessionId, binding.callId, offer, true);
        WearPhone.request(app, binding.nodeId, WearProtocol.WARM_OFFER, body, 20).addOnCompleteListener(task -> {
            warmOfferInFlight = false;
            if (ended) return;
            if (!task.isSuccessful()) {
                Exception error = task.getException();
                String detail = error instanceof WearPhone.PhoneError
                    ? error.getMessage() : "Warm offer unavailable.";
                fallbackReason = "warm_offer_failed";
                listener.onWarmFailed(detail);
                if (activateRequested) fallbackToDirectOffer("warm_offer_failed");
                return;
            }
            WarmTicket parsed = parseWarmAnswer(binding, task.getResult(), wallClock.getAsLong());
            if (parsed == null) {
                fallbackReason = "invalid_warm_answer";
                listener.onWarmFailed("The phone returned an invalid warm call answer.");
                if (activateRequested) fallbackToDirectOffer("invalid_warm_answer");
                return;
            }
            warmTicket = parsed;
            listener.onWarmReady(parsed.ticketId, parsed.expiresAtMs);
            if (activateRequested) {
                WarmTicket ready = warmTicket;
                warmTicket = null;
                applyWarmAnswer(ready.answerSdp);
            }
        });
    }

    private void applyWarmAnswer(String answerSdp) {
        connectMode = ConnectMode.INSTANT_CONNECT;
        fallbackReason = null;
        offerSent = true;
        setAudio(false, true);
        try {
            acceptAnswer(answerSdp, unused -> {});
        } catch (RuntimeException error) {
            listener.finished("Unable to connect watch audio.");
        }
    }

    private boolean fallbackToDirectOffer(String reason) {
        connectMode = ConnectMode.INSTANT_CONNECT_FALLBACK;
        fallbackReason = reason;
        emitLatency();
        if (localOfferSdp == null || app == null || binding == null) return false;
        setAudio(false, true);
        sendOffer(localOfferSdp);
        return true;
    }

    private void sendOffer(String offer) {
        localOfferSdp = offer;
        if (!isAudioOnlySdp(offer)) {
            listener.finished("Watch audio offer was invalid.");
            return;
        }
        JSONObject body = buildOfferRequest(binding.sessionId, binding.callId, offer, false);
        offerSent = true;
        WearPhone.request(app, binding.nodeId, WearProtocol.OFFER, body, 60).addOnCompleteListener(task -> {
            if (ended) {
                // END can reach the phone before OFFER. Retire a late answer against its original ids.
                if (task.isSuccessful()) endOnPhone();
                return;
            }
            if (!task.isSuccessful()) {
                Exception error = task.getException();
                listener.finished(error instanceof WearPhone.PhoneError ? error.getMessage() : "The phone could not connect the call.");
                return;
            }
            JSONObject answer = task.getResult();
            if (!binding.matches(binding.nodeId, answer) || !isAudioOnlySdp(answer.optString("sdp"))) {
                listener.finished("The phone returned an invalid call answer.");
                return;
            }
            try {
                acceptAnswer(answer.optString("sdp"), unused -> {});
            } catch (RuntimeException error) {
                listener.finished("Unable to connect watch audio.");
            }
        });
    }

    @Override protected void mark(String stage) {
        long now = elapsedClock.getAsLong();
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
        try {
            switch (new JSONObject(message).optString("type")) {
                case "session.started" -> {
                    sessionStartedAtMs = elapsedClock.getAsLong();
                    emitLatency();
                    listener.connected();
                }
                case "session.closed" -> listener.finished("");
            }
        } catch (JSONException ignored) {}
    }

    @Override protected void onChannel(String state) {
        if ("closed".equals(state) || "failed".equals(state))
            listener.finished("The voice connection ended.");
    }

    @Override protected void onError(String reason) { listener.finished(reason); }

    void end() {
        if (ended) return;
        ended = true;
        warmOfferInFlight = false;
        warmTicket = null;
        dispose();
        if (offerSent) endOnPhone();
    }

    private void emitLatency() {
        if (listener != null) listener.onLatencyUpdated(currentLatency());
    }

    private void endOnPhone() {
        WearPhone.request(app, binding.nodeId, WearProtocol.END,
                WearPhone.identity(binding.sessionId, binding.callId), 15)
            .addOnFailureListener(error -> Log.w("OverseerWear", "Phone hangup was not acknowledged"));
    }
}
