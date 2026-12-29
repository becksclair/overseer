package com.heliasar.overseer;

import android.content.Context;
import android.os.Handler;
import com.heliasar.overseer.media.OpenAiRtcPeer;
import java.util.function.Consumer;
import livekit.org.webrtc.audio.JavaAudioDeviceModule;
import org.json.JSONException;
import org.json.JSONObject;

final class AssistantVoicePeer extends OpenAiRtcPeer {
    private final AssistantVoice owner;
    private final OwnerSpeechCapture speech;

    AssistantVoicePeer(AssistantVoice owner, Handler main) {
        super(main, true);
        this.owner = owner;
        speech = new OwnerSpeechCapture(this::post, this::echoCancellation, owner::reportSpeech);
    }

    void start(Context context, Consumer<String> offer) {
        initialize(context);
        var audio = JavaAudioDeviceModule.builder(context).setAudioRecordErrorCallback(
            new JavaAudioDeviceModule.AudioRecordErrorCallback() {
                private void failed() { post(() -> onError("Android could not record assistant call audio.")); }
                @Override public void onWebRtcAudioRecordInitError(String message) { failed(); }
                @Override public void onWebRtcAudioRecordStartError(
                    JavaAudioDeviceModule.AudioRecordStartErrorCode code, String message) { failed(); }
                @Override public void onWebRtcAudioRecordError(String message) { failed(); }
            });
        audio.setAudioBufferCallback((buffer, format, channels, rate, bytes, timestamp) -> {
            if (!acceptInputFrame()) return timestamp;
            speech.timestamp(timestamp);
            return timestamp;
        });
        if (!observeCapture(speech)) speech.unavailable();
        open(audio.createAudioDeviceModule(), false, false, false, offer);
    }

    void focus(boolean focused, CallAudioDevices devices) {
        speech.enabled(focused, devices);
        setAudio(focused, focused);
    }

    void answer(String sdp) { acceptAnswer(sdp, applied -> {}); }

    @Override protected void onText(String message) {
        try {
            JSONObject event = new JSONObject(message);
            if ("session.started".equals(event.optString("type"))) owner.mediaReady();
            String reason = AssistantVoiceControl.mediaEndReason(event);
            if (reason != null) owner.finish(reason);
        } catch (JSONException ignored) {}
    }

    @Override protected void onChannel(String state) {
        if ("closed".equals(state) || "failed".equals(state)) onError("Voice connection ended.");
    }

    @Override protected void onError(String reason) { owner.finish(reason); }
}
