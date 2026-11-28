package com.heliasar.overseer;

import org.json.JSONException;
import org.json.JSONObject;

/** The only wrist call this phone may signal or end. Contains no credentials or SDP. */
record WearCallBinding(String node, String session, String call, int epoch) {
    boolean matches(String nodeId, String sessionId, String callId) {
        return node.equals(nodeId) && session.equals(sessionId) && call.equals(callId);
    }

    boolean blocksThreadChange(String type, JSONObject command) {
        return switch (type) {
            case "HistoryDeleteAll" -> true;
            case "SessionReset" -> session.equals(command.optString("sessionId"));
            case "HistoryDeleteSession" -> {
                JSONObject payload = command.optJSONObject("payload");
                yield payload != null && session.equals(payload.optString("targetSessionId"));
            }
            default -> false;
        };
    }

    JSONObject identity() throws JSONException {
        return new JSONObject().put("sessionId", session).put("callId", call);
    }

    JSONObject daemonFence() throws JSONException {
        return new JSONObject().put("sessionId", session).put("voiceCallId", call).put("connectionEpoch", epoch);
    }

    String encode() throws JSONException {
        return identity().put("node", node).put("epoch", epoch).toString();
    }

    static WearCallBinding decode(String encoded) {
        if (encoded == null) return null;
        try {
            JSONObject v = new JSONObject(encoded);
            return new WearCallBinding(v.getString("node"), v.getString("sessionId"), v.getString("callId"), v.getInt("epoch"));
        } catch (JSONException e) {
            throw new IllegalStateException("Invalid saved watch call", e);
        }
    }
}
