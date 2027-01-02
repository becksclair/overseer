package com.heliasar.overseer;

import java.io.IOException;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.TimeZone;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Brings what was dictated on the watch into the conversation once, however often the watch asks.
 * Each step is saved before the next one depends on it, so a retry goes on from there.
 */
final class WearDictation {
    enum Outcome { SENT, SILENT, AUDIO }

    interface Daemon {
        String transcribe(byte[] audio, double seconds) throws Exception;
        JSONObject leg() throws Exception;
        /** Whether the daemon has the command. Throws when nobody knows. */
        boolean deliver(JSONObject leg, String commandId, Frame frame) throws Exception;
    }

    /** What goes out over a connection, which has this epoch. */
    interface Frame { JSONObject at(int epoch) throws Exception; }

    interface Store {
        /** Null if there is none. */
        JSONObject read() throws JSONException;
        void write(JSONObject state) throws Exception;
    }

    private final Daemon daemon;
    private final Store store;

    WearDictation(Daemon daemon, Store store) {
        this.daemon = daemon;
        this.store = store;
    }

    /** The audio is null if the watch only asks how far this is. */
    Outcome send(String id, byte[] audio, double seconds) throws Exception {
        JSONObject saved = store.read();
        // The watch begins another recording only when it is done with the one before.
        JSONObject state = saved != null && id.equals(saved.getString("id")) ? saved : new JSONObject().put("id", id);
        if (state.optBoolean("sent")) return Outcome.SENT;
        if (!state.has("text")) {
            if (audio == null) return Outcome.AUDIO;
            String text = daemon.transcribe(audio, seconds).trim();
            if (text.isEmpty()) return Outcome.SILENT;
            store.write(state.put("text", text));
        }
        if (!hasArrived(state)) {
            JSONObject leg = daemon.leg();
            boolean isTaken = daemon.deliver(leg, id, epoch -> {
                JSONObject command = command(id, leg, epoch, state.getString("text"));
                store.write(state.put("leg", leg).put("command", command));
                return command;
            });
            if (!isTaken) throw new IllegalStateException("The message was refused");
        }
        store.write(state.put("sent", true));
        return Outcome.SENT;
    }

    /** Only the session that it was sent to knows. The new connection makes sure that it cannot arrive later. */
    private boolean hasArrived(JSONObject state) throws Exception {
        JSONObject command = state.optJSONObject("command");
        if (command == null) return false;
        JSONObject visit = new JSONObject(state.getJSONObject("leg").toString()).put("mode", "resume").put("visit", true);
        return daemon.deliver(visit, command.getString("commandId"),
            epoch -> new JSONObject().put("type", "client.command.lookup").put("command", command));
    }

    static JSONObject bootstrap(JSONObject leg, String phoneName) throws JSONException {
        JSONObject message = new JSONObject().put("type", leg.getString("mode")).put("owner", "android")
            .put("sessionId", leg.getString("sessionId")).put("provider", leg.getString("provider"))
            .put("afterSequence", leg.getInt("afterSequence"))
            .put("callDevice", new JSONObject().put("kind", "phone").put("name", phoneName)
                .put("timeZone", TimeZone.getDefault().getID()));
        return leg.optBoolean("visit") ? message.put("visit", true) : message;
    }

    /** Whether the daemon has the command, or null if this is about something else. */
    static Boolean answer(JSONObject message, String commandId) throws IOException, JSONException {
        boolean isError = "error".equals(message.getString("type"));
        if (!commandId.equals(message.optString("commandId"))) {
            // The session itself was refused.
            if (isError && !message.has("commandId")) throw new IOException("Overseer refused the connection");
            return null;
        }
        if (!isError) return true;
        JSONObject error = message.getJSONObject("error");
        if ("unavailable".equals(error.optString("code"))) throw new IOException("Overseer is busy");
        return false;
    }

    /** Older daemons ignore the origin on the envelope but reject unknown payload fields. */
    static JSONObject command(String id, JSONObject leg, int epoch, String text) throws JSONException {
        return new JSONObject().put("protocolVersion", 1).put("type", "TaskSteer")
            .put("sessionId", leg.getString("sessionId")).put("provider", leg.getString("provider"))
            .put("connectionEpoch", epoch).put("eventId", "android:" + id).put("commandId", id).put("taskId", id)
            .put("source", "android").put("ingestionPolicy", "eligible").put("watchDictation", true)
            .put("createdAt", Instant.now().truncatedTo(ChronoUnit.MILLIS).toString())
            .put("payload", new JSONObject().put("instruction", text));
    }
}
