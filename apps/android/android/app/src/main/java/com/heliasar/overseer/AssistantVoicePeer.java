package com.heliasar.overseer;

import android.content.Context;
import android.os.Handler;
import com.heliasar.overseer.media.OpenAiRtcPeer;
import java.util.function.Consumer;
import livekit.org.webrtc.audio.JavaAudioDeviceModule;
import org.json.JSONException;
import org.json.JSONObject;

/** The assistant's audio-only GPT-Live peer is independent of the Capacitor bridge. */
final class AssistantVoicePeer extends OpenAiRtcPeer {
    private final AssistantVoice owner;

    AssistantVoicePeer(AssistantVoice owner, Handler main) {
        super(main, true);
        this.owner = owner;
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
        open(audio.createAudioDeviceModule(), false, false, false, offer);
    }

    void answer(String sdp) { acceptAnswer(sdp, applied -> {}); }

    @Override protected void onText(String message) {
        try {
            switch (new JSONObject(message).optString("type")) {
                case "session.started" -> owner.mediaReady();
                case "session.closed" -> owner.finish("Voice call ended.");
                default -> {}
            }
        } catch (JSONException ignored) {}
    }

    @Override protected void onChannel(String state) {
        if ("closed".equals(state) || "failed".equals(state)) onError("Voice connection ended.");
    }

    @Override protected void onError(String reason) { owner.finish(reason); }
}
