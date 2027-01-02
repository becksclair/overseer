package com.heliasar.overseer;

import java.io.IOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;

import static org.junit.Assert.*;

public class WearDictationTest {
    private static final byte[] AUDIO = {1, 2, 3};

    /** Takes each command once and looks commands up, as the daemon does. */
    private static final class FakeDaemon implements WearDictation.Daemon {
        final Map<String, String> chat = new HashMap<>();
        final List<JSONObject> visits = new ArrayList<>();
        String heard = " Buy milk ";
        int transcriptions;
        int epoch;
        boolean loseAnswer;
        boolean loseCommand;

        @Override public String transcribe(byte[] audio, double seconds) throws IOException {
            transcriptions++;
            if (heard == null) throw new IOException("offline");
            return heard;
        }

        @Override public JSONObject leg() throws JSONException {
            return new JSONObject().put("sessionId", "leg").put("provider", "openai").put("mode", "start").put("afterSequence", 7);
        }

        @Override public boolean deliver(JSONObject leg, String commandId, WearDictation.Frame frame) throws Exception {
            visits.add(leg);
            JSONObject sent = new JSONObject(frame.at(++epoch).toString());
            if ("client.command.lookup".equals(sent.getString("type")))
                return sent.getJSONObject("command").toString().equals(chat.get(commandId));
            assertEquals(epoch, sent.getInt("connectionEpoch"));
            if (loseCommand) throw new IOException("lost on the way");
            assertNull("sent twice", chat.put(commandId, sent.toString()));
            if (loseAnswer) throw new IOException("lost on the way back");
            return true;
        }
    }

    private final FakeDaemon daemon = new FakeDaemon();
    private String saved;

    /** Each try can be in a new process, which has only what was saved. */
    private WearDictation.Outcome send(String id, byte[] audio) throws Exception {
        return new WearDictation(daemon, new WearDictation.Store() {
            @Override public JSONObject read() throws JSONException { return saved == null ? null : new JSONObject(saved); }
            @Override public void write(JSONObject state) { saved = state.toString(); }
        }).send(id, audio, 3);
    }

    @Test public void sendsWhatWasSaidAsTheOwnersMessageOnce() throws Exception {
        assertEquals(WearDictation.Outcome.SENT, send("a", AUDIO));
        JSONObject command = new JSONObject(daemon.chat.get("a"));
        assertEquals("TaskSteer", command.getString("type"));
        assertEquals("android", command.getString("source"));
        assertTrue(command.getBoolean("watchDictation"));
        assertEquals("Buy milk", command.getJSONObject("payload").getString("instruction"));
        assertEquals(WearDictation.Outcome.SENT, send("a", null));
        assertEquals(1, daemon.visits.size());
        assertEquals(WearDictation.Outcome.SENT, send("b", AUDIO));
        assertEquals(2, daemon.chat.size());
    }

    @Test public void aLostAnswerIsLookedUpInsteadOfSentAgain() throws Exception {
        daemon.loseAnswer = true;
        assertThrows(IOException.class, () -> send("a", AUDIO));
        assertEquals(WearDictation.Outcome.SENT, send("a", null));
        assertEquals(1, daemon.chat.size());
        assertEquals(1, daemon.transcriptions);
        JSONObject visit = daemon.visits.get(1);
        assertEquals("resume", visit.getString("mode"));
        assertEquals("leg", visit.getString("sessionId"));
        assertTrue(visit.getBoolean("visit"));
    }

    @Test public void aMessageThatNeverArrivedGoesOutWithTheNewConnection() throws Exception {
        daemon.loseCommand = true;
        assertThrows(IOException.class, () -> send("a", AUDIO));
        daemon.loseCommand = false;
        assertEquals(WearDictation.Outcome.SENT, send("a", null));
        assertEquals(1, daemon.chat.size());
        assertEquals(1, daemon.transcriptions);
    }

    @Test public void asksForTheAudioOnlyWithoutATranscript() throws Exception {
        daemon.heard = null;
        assertThrows(IOException.class, () -> send("a", AUDIO));
        assertEquals(WearDictation.Outcome.AUDIO, send("a", null));
        daemon.heard = "  ";
        assertEquals(WearDictation.Outcome.SILENT, send("a", AUDIO));
        assertEquals(0, daemon.chat.size());
        daemon.heard = "Buy milk";
        assertEquals(WearDictation.Outcome.SENT, send("a", AUDIO));
    }

    @Test public void tellsARefusalFromAnUnknownOutcome() throws Exception {
        JSONObject refused = new JSONObject("{\"type\":\"error\",\"commandId\":\"a\",\"error\":{\"code\":\"invalid_message\"}}");
        assertEquals(false, WearDictation.answer(refused, "a"));
        assertNull(WearDictation.answer(refused, "b"));
        assertEquals(true, WearDictation.answer(new JSONObject("{\"type\":\"command\",\"commandId\":\"a\"}"), "a"));
        assertThrows(IOException.class, () -> WearDictation.answer(
            new JSONObject("{\"type\":\"error\",\"commandId\":\"a\",\"error\":{\"code\":\"unavailable\"}}"), "a"));
        assertThrows(IOException.class, () -> WearDictation.answer(
            new JSONObject("{\"type\":\"error\",\"error\":{\"code\":\"invalid_message\"}}"), "a"));
    }

    @Test public void onlyWhatNeedsTheOwnerEndsTheRetries() throws Exception {
        assertEquals("Reconnect Overseer on your phone.",
            WearPhoneService.dictationProblem(new SecureCredentialPlugin.HttpStatusException(401)).getString("error"));
        for (Exception passing : List.of(new SecureCredentialPlugin.HttpStatusException(503),
            new SecureCredentialPlugin.HttpStatusException(429), new IOException("offline"))) {
            JSONObject problem = WearPhoneService.dictationProblem(passing);
            assertFalse(problem.has("error"));
            assertEquals("OFFLINE", problem.getString("state"));
        }
        assertEquals("UNHEARD", WearPhoneService.dictationProblem(new JSONException("no text")).getString("state"));
    }
}
