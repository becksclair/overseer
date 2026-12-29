package com.heliasar.overseer;

import android.os.Build;
import android.os.Handler;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.TimeZone;
import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONException;
import org.json.JSONObject;

/** One authenticated daemon connection and its fenced media negotiation. Callbacks run on the main looper. */
final class AssistantVoiceControl extends WebSocketListener {
    static final String OUT_OF_CREDITS =
        "Calls stopped because your OpenAI account is out of credits. Top it up to call again. You can still type.";

    static String startupFailure(Exception error) {
        if (error instanceof SecureCredentialPlugin.HttpStatusException status && status.code == 402)
            return OUT_OF_CREDITS;
        return "Could not connect to GPT-Live voice.";
    }

    static String controlEndReason(JSONObject frame) {
        // Other reasons are internal notes from the assistant.
        return OUT_OF_CREDITS.equals(frame.optString("reason")) ? OUT_OF_CREDITS : "Voice call ended.";
    }

    static String mediaEndReason(JSONObject event) {
        String type = event.optString("type");
        if (!"error".equals(type) && !"session.closed".equals(type)) return null;
        JSONObject error = event.optJSONObject("error");
        if (error != null) {
            String code = error.optString("code");
            if ("credit_balance_exhausted".equals(code) || "insufficient_quota".equals(code) ||
                (!"rate_limit_exceeded".equals(code) && "insufficient_quota".equals(error.optString("type"))))
                return OUT_OF_CREDITS;
        }
        return "session.closed".equals(type) ? "Voice call ended." : null;
    }

    private static final String CALLS = "/v1/openai/calls";
    private static final int DCID = 4;
    private static final int MAX_CONTROL_BYTES = 256 * 1024;
    private static final OkHttpClient HTTP = new OkHttpClient.Builder()
        .callTimeout(20, TimeUnit.SECONDS).pingInterval(20, TimeUnit.SECONDS).build();

    private final AssistantVoice owner;
    private final SecureCredentialPlugin.DeviceConfig device;
    private final Handler main;
    private final ControlResume session;
    private volatile WebSocket socket;

    AssistantVoiceControl(AssistantVoice owner, SecureCredentialPlugin.DeviceConfig device,
                          Handler main, String sessionId, String callId) {
        this.owner = owner;
        this.device = device;
        this.main = main;
        session = new ControlResume(sessionId, "openai", callId, 0);
    }

    boolean acceptsSpeech() { return session.ownerSpeech; }

    void open() {
        Request request = new Request.Builder()
            .url(SecureCredentialPlugin.endpointFor(device, "/v1/control"))
            .header("Authorization", "Bearer " + device.credential())
            .header("X-Overseer-OpenAI-Dcid", Integer.toString(DCID)).build();
        socket = HTTP.newWebSocket(request, this);
    }

    static JSONObject bootstrap(String sessionId, String callId, String phoneName) throws JSONException {
        return new JSONObject().put("type", "start").put("sessionId", sessionId)
            .put("provider", "openai").put("owner", "android").put("voiceCallId", callId)
            .put("callDevice", new JSONObject().put("kind", "phone").put("name", phoneName)
                .put("timeZone", TimeZone.getDefault().getID()))
            .put("callLocality", 1).put("callCalendar", 1).put("callCalendarAnswers", 1).put("ownerSpeech", 1);
    }

    @Override public void onOpen(WebSocket ws, Response response) {
        main.post(() -> {
            if (ws != socket) return;
            try {
                if (!owner.mayContinueStartup()) return;
                if (!send(bootstrap(session.sessionId, session.voiceCallId, Build.MODEL)))
                    owner.finish("Voice control is unavailable.");
            } catch (JSONException invalid) {
                owner.finish("Voice control is unavailable.");
            }
        });
    }

    static boolean acceptsSession(JSONObject frame, String deviceId) {
        return ("android:" + deviceId).equals(frame.optString("recipientId")) &&
            frame.optInt("openaiDataChannelId") == DCID;
    }

    static boolean matches(JSONObject frame, AssistantVoice.Binding binding) {
        return binding.sessionId().equals(frame.optString("sessionId"))
            && binding.epoch() == frame.optInt("connectionEpoch");
    }

    @Override public void onMessage(WebSocket ws, String text) {
        boolean oversized = text.length() > MAX_CONTROL_BYTES ||
            text.getBytes(StandardCharsets.UTF_8).length > MAX_CONTROL_BYTES;
        main.post(() -> {
            if (ws != socket) return;
            if (oversized) {
                owner.finish("Voice control sent an oversized message.");
                return;
            }
            try {
                receive(new JSONObject(text));
            } catch (JSONException invalid) {
                if (!session.ready) owner.finish("Voice control returned an invalid session.");
            }
        });
    }

    private void receive(JSONObject frame) throws JSONException {
        String type = frame.optString("type");
        if (!session.ready) {
            switch (type) {
                case "session" -> {
                    if (session.acceptsCommands() || !acceptsSession(frame, device.deviceId()) ||
                        !session.session(frame, "android:" + device.deviceId())) {
                        owner.finish("Voice control returned an invalid session.");
                    }
                }
                case "event" -> {
                    JSONObject event = frame.getJSONObject("event");
                    if (!"SessionReady".equals(event.optString("type"))) return;
                    session.ready(event.optString("sessionId"), event.optInt("connectionEpoch"),
                        frame.optBoolean("replay"));
                    if (session.ready) owner.controlReady(new AssistantVoice.Binding(
                        session.sessionId, session.epoch, session.voiceCallId), session.takeCalendarRequest(),
                        session.calendarAnswers);
                }
                case "error" -> owner.finish("The server could not start a voice session.");
                default -> {}
            }
            return;
        }
        owner.controlFrame(frame);
    }

    @Override public void onClosing(WebSocket ws, int code, String reason) {
        ws.close(1000, null);
        lost(ws, code == 4003);
    }

    @Override public void onFailure(WebSocket ws, Throwable failure, Response response) {
        lost(ws, response != null && (response.code() == 401 || response.code() == 403));
    }

    private void lost(WebSocket ws, boolean revoked) {
        main.post(() -> {
            if (ws == socket) owner.finish(revoked ? "Enroll this phone to use Overseer voice."
                : "Voice control disconnected.");
        });
    }

    boolean send(JSONObject frame) { return send(frame.toString()); }

    boolean send(String frame) {
        WebSocket open = socket;
        return open != null && open.send(frame);
    }

    void close() {
        WebSocket closing = socket;
        socket = null;
        if (closing != null && !closing.close(1000, null)) closing.cancel();
    }

    static JSONObject fence(AssistantVoice.Binding binding) throws JSONException {
        return new JSONObject().put("sessionId", binding.sessionId()).put("connectionEpoch", binding.epoch())
            .put("voiceCallId", binding.callId());
    }

    String answer(AssistantVoice.Binding binding, String sdp) throws Exception {
        if (!SecureCredentialPlugin.isValidOpenAiSdp(sdp)) throw new IOException("Invalid voice offer");
        JSONObject response = SecureCredentialPlugin.executeRequest(HTTP, device, CALLS, "POST",
            fence(binding).put("sdp", sdp).put("dcid", DCID), 1024 * 1024);
        String answer = response.getString("answerSdp");
        if (!SecureCredentialPlugin.isValidOpenAiSdp(answer)) throw new IOException("Invalid voice answer");
        return answer;
    }

    JSONObject hangup(AssistantVoice.Binding binding) throws Exception {
        return SecureCredentialPlugin.executeRequest(HTTP, device, CALLS, "DELETE",
            fence(binding).put("includeCallCostText", true), 1024 * 1024);
    }
}
