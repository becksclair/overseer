package com.heliasar.overseer;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import static org.junit.Assert.*;

public class WearPhoneServiceTest {
    @Test public void exposesOnlyCallableThreadsAndTheirDisplayNames() throws Exception {
        JSONObject persona = new JSONObject().put("displayName", "Kate");
        JSONObject first = new JSONObject().put("sessionId", "one").put("provider", "openai").put("persona", persona)
            .put("library", new JSONObject().put("title", "Release Android")).put("privateContext", "never sent");
        JSONObject second = new JSONObject().put("sessionId", "two").put("provider", "openai").put("persona", persona);
        JSONArray result = WearPhoneService.threadRows(new JSONArray()
            .put(first).put(new JSONObject(first.toString()).put("deletion", new JSONObject()))
            .put(new JSONObject(second.toString()).put("provider", "gemini")).put(second));
        assertEquals(2, result.length());
        assertEquals(2, result.getJSONObject(0).length());
        assertEquals("one", result.getJSONObject(0).getString("id"));
        assertEquals("Release Android", result.getJSONObject(0).getString("title"));
        assertEquals("Conversation with Kate", result.getJSONObject(1).getString("title"));
    }

    @Test public void resetAndDeletionCannotReplaceTheThreadBeneathAnActiveWatchCall() throws Exception {
        WearCallBinding wrist = new WearCallBinding("w1", "s1", "a", 7);
        JSONObject command = new JSONObject().put("sessionId", "s1");
        assertTrue(wrist.blocksThreadChange("SessionReset", command));
        assertFalse(wrist.blocksThreadChange("SessionReset", command.put("sessionId", "s2")));
        command.put("payload", new JSONObject().put("targetSessionId", "s1"));
        assertTrue(wrist.blocksThreadChange("HistoryDeleteSession", command));
        command.getJSONObject("payload").put("targetSessionId", "s2");
        assertFalse(wrist.blocksThreadChange("HistoryDeleteSession", command));
        assertTrue(wrist.blocksThreadChange("HistoryDeleteAll", command));
        assertFalse(wrist.blocksThreadChange("TaskSteer", command));
    }

    @Test public void persistedHangupRequiresTheExactNodeThreadAndCall() throws Exception {
        WearCallBinding saved = WearCallBinding.decode(new WearCallBinding("w1", "s1", "a", 7).encode());
        assertTrue(saved.matches("w1", "s1", "a"));
        assertFalse(saved.matches("w2", "s1", "a"));
        assertFalse(saved.matches("w1", "s2", "a"));
        assertFalse(saved.matches("w1", "s1", "b"));
        assertEquals("a", saved.daemonFence().getString("voiceCallId"));
        assertEquals("s1", saved.daemonFence().getString("sessionId"));
        assertEquals(7, saved.daemonFence().getInt("connectionEpoch"));
        assertFalse(saved.identity().has("connectionEpoch"));
        assertFalse(saved.identity().has("node"));
    }
}
