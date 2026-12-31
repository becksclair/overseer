package com.heliasar.overseer;

import androidx.annotation.NonNull;
import java.util.function.BooleanSupplier;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The daemon's connection to a call on the assistant's line. The voice does not run over it, so a call
 * that has begun goes on while it is opened again. A phone that changes networks loses it, and a proxy
 * can close it at any time.
 */
final class PhoneLineControl {
    interface Call {
        Request request() throws Exception;
        /** The voice has the call, which can go on without this connection. */
        boolean isUnderway();
        /** Called with a lock held, so it only takes note. */
        void resumed(int connectionEpoch);
        void ended(String reason);
        void later(Runnable reopen, long delayMs);
    }

    private final OkHttpClient client;
    private final String callDirection;
    private final Call call;
    private final PhoneLineNativeWebRtcSession.HoldNews holdNews = new PhoneLineNativeWebRtcSession.HoldNews();
    private WebSocket socket;
    /** A new connection has to begin with which call it is for. The daemon refuses anything ahead of that. */
    private boolean isReady;
    private boolean isClosed;
    private String sessionId;
    private int epoch;
    private boolean isSpeechUnderstood;
    private boolean isHoldUnderstood;
    private int sequence;
    private int reopens;
    /** Null until she takes part in the call. */
    private Boolean onHold;
    private OwnerSpeech speech;

    PhoneLineControl(OkHttpClient client, String callDirection, Call call) {
        this.client = client;
        this.callDirection = callDirection;
        this.call = call;
    }

    /** The first connection. False if the call is over already. */
    synchronized boolean opened(WebSocket first) {
        if (isClosed) return false;
        socket = first;
        return true;
    }

    synchronized void begun(String sessionId, int epoch, boolean isSpeechUnderstood, boolean isHoldUnderstood) {
        if (isClosed) return;
        this.sessionId = sessionId;
        this.epoch = epoch;
        this.isSpeechUnderstood = isSpeechUnderstood;
        this.isHoldUnderstood = isHoldUnderstood;
        isReady = true;
    }

    /** Returns the connection that is left to be closed. */
    synchronized WebSocket close() {
        isClosed = true;
        isReady = false;
        WebSocket last = socket;
        socket = null;
        return last;
    }

    /** Lets the assistant know how it stands now, if that is news to her. */
    synchronized void hold(BooleanSupplier isOnHold) {
        onHold = isOnHold.getAsBoolean();
        // Nobody listens to the line during a hold.
        if (onHold) speech = null;
        if (holdNews.isNews(onHold, isReady && isHoldUnderstood)) sendHold();
    }

    synchronized void speech(OwnerSpeech event) {
        speech = event;
        if (isReady && isSpeechUnderstood) sendSpeech(event);
    }

    private void sendHold() {
        try {
            socket.send(PhoneLineNativeWebRtcSession.buildPhoneHold(sessionId, epoch, onHold).toString());
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private void sendSpeech(OwnerSpeech event) {
        socket.send(OwnerSpeechCapture.frame(sessionId, epoch, event).toString());
    }

    synchronized void noteSequence(JSONObject msg) {
        JSONObject event = "event".equals(msg.optString("type")) ? msg.optJSONObject("event") : null;
        if (event != null) sequence = Math.max(sequence, event.optInt("sequence"));
    }

    void lost(WebSocket lost, String reason) {
        long delay;
        synchronized (this) {
            if (isClosed || socket != lost) return;
            isReady = false;
            delay = Math.min(10_000L, 250L << Math.min(reopens++, 6));
        }
        if (call.isUnderway()) call.later(() -> reopen(lost), delay);
        else call.ended(reason);
    }

    private void reopen(WebSocket lost) {
        try {
            Request request = call.request();
            synchronized (this) {
                if (isClosed || socket != lost) return;
                socket = client.newWebSocket(request, new Resumed());
            }
        } catch (Exception unpaired) {
            call.ended("control_ws_closed");
        }
    }

    private synchronized void resumed(WebSocket current, int nextEpoch) {
        if (isClosed || socket != current) return;
        epoch = nextEpoch;
        reopens = 0;
        isReady = true;
        call.resumed(nextEpoch);

        // What was said meanwhile, or on the connection as it broke, may not have reached her.
        if (onHold != null && isHoldUnderstood) {
            holdNews.isNews(onHold, true);
            sendHold();
        }
        if (speech != null && isSpeechUnderstood) sendSpeech(speech);
    }

    private final class Resumed extends WebSocketListener {
        @Override public void onOpen(@NonNull WebSocket ws, @NonNull Response response) {
            synchronized (PhoneLineControl.this) {
                try {
                    ws.send(PhoneLineNativeWebRtcSession.buildControlResume(sessionId, sequence, callDirection).toString());
                } catch (JSONException impossible) {
                    throw new IllegalStateException(impossible);
                }
            }
        }

        @Override public void onMessage(@NonNull WebSocket ws, @NonNull String text) {
            try {
                JSONObject msg = new JSONObject(text);
                noteSequence(msg);
                switch (msg.optString("type")) {
                    case "session" -> {
                        if (msg.optString("sessionId").equals(sessionId)) resumed(ws, msg.getInt("connectionEpoch"));
                    }
                    case "error" -> {
                        JSONObject error = msg.optJSONObject("error");
                        // The daemon no longer has this call, unless it is only busy.
                        if (error != null && "unavailable".equals(error.optString("code"))) ws.cancel();
                        else call.ended("control_ws_closed");
                    }
                    case "phone_call_ended" -> call.ended("daemon_phone_call_ended");
                    default -> {}
                }
            } catch (JSONException ignored) {
                // Ignore non-JSON frames.
            }
        }

        @Override public void onClosing(@NonNull WebSocket ws, int code, @NonNull String reason) {
            ws.close(1000, null);
        }

        @Override public void onClosed(@NonNull WebSocket ws, int code, @NonNull String reason) {
            lost(ws, "control_ws_closed");
        }

        @Override public void onFailure(@NonNull WebSocket ws, @NonNull Throwable t, Response response) {
            if (response != null && (response.code() == 401 || response.code() == 403)) call.ended("control_ws_failed");
            else lost(ws, "control_ws_failed");
        }
    }
}
