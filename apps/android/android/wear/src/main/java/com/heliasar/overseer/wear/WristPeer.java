package com.heliasar.overseer.wear;

import android.content.Context;
import android.os.Handler;
import android.util.Log;
import com.heliasar.overseer.media.OpenAiRtcPeer;
import livekit.org.webrtc.audio.JavaAudioDeviceModule;
import org.json.JSONException;
import org.json.JSONObject;

/** A fresh peer and a fixed phone/thread/call binding for the lifetime of one wrist call. */
final class WristPeer extends OpenAiRtcPeer {
    interface Listener {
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

    void start() {
        initialize(app);
        // Wait for session.started on the negotiated channel before opening the microphone.
        open(JavaAudioDeviceModule.builder(app).createAudioDeviceModule(), false, false, true, this::sendOffer);
    }

    private void sendOffer(String offer) {
        JSONObject body = WearPhone.identity(binding.sessionId, binding.callId);
        try {
            body.put("sdp", offer);
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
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
            if (!binding.matches(binding.nodeId, answer) || !answer.optString("sdp").startsWith("v=0")) {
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

    @Override protected void onText(String message) {
        try {
            switch (new JSONObject(message).optString("type")) {
                case "session.started" -> listener.connected();
                case "session.closed" -> listener.finished("");
                case "error" -> listener.finished("OpenAI reported a voice error.");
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
        dispose();
        if (offerSent) endOnPhone();
    }

    private void endOnPhone() {
        WearPhone.request(app, binding.nodeId, WearProtocol.END,
                WearPhone.identity(binding.sessionId, binding.callId), 15)
            .addOnFailureListener(error -> Log.w("OverseerWear", "Phone hangup was not acknowledged"));
    }
}
