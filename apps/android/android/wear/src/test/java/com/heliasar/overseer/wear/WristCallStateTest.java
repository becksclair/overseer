package com.heliasar.overseer.wear;

import static org.junit.Assert.*;
import org.json.JSONObject;
import org.junit.Test;

public class WristCallStateTest {
    private final WearCallService.State connecting = new WearCallService.State(
        WearCallService.Phase.CONNECTING, "phone", "thread", "Work", "call", false, false, "");

    @Test public void statusAndRemoteHangupRequireTheOriginatingPhoneThreadAndCall() throws Exception {
        JSONObject identity = WearPhone.identity("thread", "call");
        assertTrue(connecting.matches("phone", identity));
        assertFalse(connecting.matches("other phone", identity));
        assertFalse(connecting.matches("phone", WearPhone.identity("other thread", "call")));
        assertFalse(connecting.matches("phone", WearPhone.identity("thread", "previous call")));
        assertFalse(WearCallService.State.idle("").matches("phone", identity));
        assertFalse(WearCallService.State.idle("").matches("", new JSONObject()));
    }

    @Test public void microphoneRequiresAReadyFocusedUnmutedCall() {
        assertFalse(connecting.microphoneEnabled());
        WearCallService.State active = connecting.update(WearCallService.Phase.ACTIVE, false, false);
        assertTrue(active.microphoneEnabled());
        assertFalse(active.update(active.phase, true, false).microphoneEnabled());
        assertFalse(active.update(active.phase, false, true).microphoneEnabled());
        assertFalse(active.update(active.phase, true, true).microphoneEnabled());
        assertEquals("thread", active.sessionId);
        assertEquals("call", active.callId);
    }

    @Test public void analysisModePreservesAcrossAudioUpdatesAndClearsWhenIdle() {
        WearCallService.State active = connecting.update(WearCallService.Phase.ACTIVE, false, false);
        assertFalse(active.analysisMode);

        WearCallService.State analyzing = active.withAnalysisMode(true);
        assertTrue(analyzing.analysisMode);
        assertTrue(analyzing.update(WearCallService.Phase.ACTIVE, true, false).analysisMode);
        assertFalse(analyzing.withAnalysisMode(false).analysisMode);
        assertFalse(analyzing.update(WearCallService.Phase.IDLE, false, false).analysisMode);
        assertFalse(WearCallService.State.idle("").withAnalysisMode(true).analysisMode);
    }

    @Test public void chatPageParsesMessagesAndPaginationMetadata() throws Exception {
        org.json.JSONArray messages = new org.json.JSONArray()
            .put(new org.json.JSONObject()
                .put("id", "m1").put("sequence", 4).put("role", "user")
                .put("text", "Any updates?").put("createdAt", "2026-12-18T07:00:00Z"))
            .put(new org.json.JSONObject()
                .put("id", "m2").put("sequence", 5).put("role", "assistant")
                .put("text", "All green.").put("createdAt", "2026-12-18T07:00:05Z"));
        org.json.JSONObject payload = new org.json.JSONObject()
            .put("sessionId", "thread-1")
            .put("assistantName", "Kate")
            .put("messages", messages)
            .put("hasMore", true)
            .put("nextBeforeSequence", 4);

        WearPhone.ChatPage page = new WearPhone.ChatPage(payload);
        assertEquals("thread-1", page.sessionId);
        assertEquals("Kate", page.assistantName);
        assertEquals(2, page.messages.size());
        assertTrue(page.messages.get(0).isUser());
        assertFalse(page.messages.get(1).isUser());
        assertTrue(page.hasMore);
        assertEquals(Integer.valueOf(4), page.nextBeforeSequence);
    }
}
