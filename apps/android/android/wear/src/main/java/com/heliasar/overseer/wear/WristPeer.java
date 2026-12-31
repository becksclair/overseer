package com.heliasar.overseer.wear;

import android.content.Context;
import android.os.Handler;
import android.util.Log;
import com.heliasar.overseer.media.OpenAiRtcPeer;
import java.util.Locale;
import livekit.org.webrtc.audio.JavaAudioDeviceModule;
import org.json.JSONException;
import org.json.JSONObject;

/** A fresh peer and a fixed phone/call binding for the lifetime of one wrist call. */
final class WristPeer extends OpenAiRtcPeer {
    interface Listener {
        void named(WearPhone.Persona persona);
        void connected();
        void finished(String error);
    }

    private final Context app;
    private final WearCallService.State binding;
    private final Listener listener;
    private boolean offerSent;
    private boolean ended;

    WristPeer(Context app, Handler main, WearCallService.State binding, Listener listener) {
        super(main, true);
        this.app = app;
        this.binding = binding;
        this.listener = listener;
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

    void start() {
        initialize(app);
        // Wait for session.started on the negotiated channel before opening the microphone.
        open(JavaAudioDeviceModule.builder(app).createAudioDeviceModule(), false, false, true, this::sendOffer);
    }

    private void sendOffer(String offer) {
        if (ended) return;
        if (!isAudioOnlySdp(offer)) {
            listener.finished("Watch audio offer was invalid.");
            return;
        }
        JSONObject body = WearPhone.identity(binding.callId);
        try {
            body.put("sdp", offer);
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
        offerSent = true;
        WearPhone.request(app, binding.persona.nodeId(), WearProtocol.OFFER, body, 60).addOnCompleteListener(task -> {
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
            if (!binding.matches(binding.persona.nodeId(), answer) || !isAudioOnlySdp(answer.optString("sdp"))) {
                listener.finished("The phone returned an invalid call answer.");
                return;
            }
            try {
                listener.named(WearPhone.Persona.from(binding.persona.nodeId(), answer.getJSONObject("persona")));
                acceptAnswer(answer.optString("sdp"), unused -> {});
            } catch (RuntimeException | JSONException error) {
                listener.finished("Unable to connect watch audio.");
            }
        });
    }

    @Override protected void onText(String message) {
        if (ended) return;
        try {
            switch (new JSONObject(message).optString("type")) {
                case "session.started" -> listener.connected();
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

    void end() {
        if (ended) return;
        ended = true;
        dispose();
        if (offerSent) endOnPhone();
    }

    private void endOnPhone() {
        WearPhone.request(app, binding.persona.nodeId(), WearProtocol.END,
                WearPhone.identity(binding.callId), 15)
            .addOnFailureListener(error -> Log.w("OverseerWear", "Phone hangup was not acknowledged"));
    }
}
