package com.heliasar.overseer;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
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

    @Test public void packMessagesReplyPaginatesInsteadOfDroppingWhenByteBudgetIsExceeded() throws Exception {
        JSONArray rows = new JSONArray()
            .put(new JSONObject().put("id", "m1").put("sequence", 10).put("role", "user")
                .put("text", "First message with enough text to matter").put("createdAt", "2026-12-18T07:00:00Z"))
            .put(new JSONObject().put("id", "m2").put("sequence", 15).put("role", "assistant")
                .put("text", "Second message right in the middle").put("createdAt", "2026-12-18T07:01:00Z"))
            .put(new JSONObject().put("id", "m3").put("sequence", 22).put("role", "user")
                .put("text", "Newest message").put("createdAt", "2026-12-18T07:02:00Z"));
        JSONObject page = new JSONObject()
            .put("sessionId", "s1")
            .put("assistantName", "Kate")
            .put("messages", rows)
            .put("hasMore", false)
            .put("nextBeforeSequence", JSONObject.NULL);

        JSONObject packed = WearPhoneService.packMessagesReply(page, 400);
        assertTrue(packed.toString().getBytes(StandardCharsets.UTF_8).length <= 400);
        JSONArray kept = packed.getJSONArray("messages");
        assertEquals(2, kept.length());
        assertEquals("m2", kept.getJSONObject(0).getString("id"));
        assertEquals("m3", kept.getJSONObject(1).getString("id"));
        assertTrue(packed.getBoolean("hasMore"));
        assertEquals(15, packed.getInt("nextBeforeSequence"));
    }

    @Test public void packMessagesReplyMarksOversizedSingleMessageExplicitly() throws Exception {
        String huge = "A".repeat(2000);
        JSONArray rows = new JSONArray()
            .put(new JSONObject().put("id", "m1").put("sequence", 9).put("role", "assistant")
                .put("text", huge).put("createdAt", "2026-12-18T07:00:00Z"));
        JSONObject page = new JSONObject()
            .put("sessionId", "s1")
            .put("assistantName", "Kate")
            .put("messages", rows)
            .put("hasMore", false)
            .put("nextBeforeSequence", JSONObject.NULL);

        JSONObject packed = WearPhoneService.packMessagesReply(page, 320);
        assertTrue(packed.toString().getBytes(StandardCharsets.UTF_8).length <= 320);
        JSONObject item = packed.getJSONArray("messages").getJSONObject(0);
        assertTrue(item.getBoolean("truncated"));
        assertTrue(item.getString("text").endsWith("… (continued on phone)"));
    }

    @Test public void liveChatMessageDeduplicatesDisplayedAndCompletedSummaries() throws Exception {
        Map<String, List<String>> replies = new HashMap<>();
        JSONObject displayed = new JSONObject()
            .put("eventId", "e1").put("sequence", 1).put("type", "AssistantTurnFinal")
            .put("source", "operator").put("taskId", "t1").put("createdAt", "2026-12-18T07:00:00Z")
            .put("payload", new JSONObject().put("text", "Done").put("displayed", true));
        assertNull(WearPhoneService.liveChatMessage(displayed, "t1", replies));

        JSONObject dupComplete = new JSONObject()
            .put("eventId", "e2").put("sequence", 2).put("type", "TaskCompleted")
            .put("source", "operator").put("taskId", "t1").put("createdAt", "2026-12-18T07:00:01Z")
            .put("payload", new JSONObject().put("summary", "Done"));
        assertNull(WearPhoneService.liveChatMessage(dupComplete, "t1", replies));

        JSONObject spoken = new JSONObject()
            .put("eventId", "e3").put("sequence", 3).put("type", "UserTurnFinal")
            .put("source", "openai").put("createdAt", "2026-12-18T07:00:02Z")
            .put("payload", new JSONObject().put("text", "Hello Kate"));
        JSONObject projected = WearPhoneService.liveChatMessage(spoken, "", replies);
        assertNotNull(projected);
        assertEquals("user", projected.getString("role"));
        assertEquals("Hello Kate", projected.getString("text"));
    }

    @Test public void liveChatTrackerWarmsFromReplayAndFlagsPreCallCompletionsForVerification() throws Exception {
        WearPhoneService.LiveChatTracker tracker = new WearPhoneService.LiveChatTracker();
        JSONObject replayedAccept = new JSONObject()
            .put("eventId", "e1").put("sequence", 1).put("type", "TaskAccepted")
            .put("source", "operator").put("taskId", "t-replay").put("createdAt", "2026-12-18T07:00:00Z")
            .put("payload", new JSONObject().put("title", "Check").put("queued", false));
        assertNull(tracker.apply(replayedAccept, true));

        JSONObject replayedReply = new JSONObject()
            .put("eventId", "e2").put("sequence", 2).put("type", "AssistantTurnFinal")
            .put("source", "operator").put("createdAt", "2026-12-18T07:00:01Z")
            .put("payload", new JSONObject().put("text", "Already spoken"));
        assertNull(tracker.apply(replayedReply, true));

        JSONObject liveDupComplete = new JSONObject()
            .put("eventId", "e3").put("sequence", 3).put("type", "TaskCompleted")
            .put("source", "operator").put("taskId", "t-replay").put("createdAt", "2026-12-18T07:00:02Z")
            .put("payload", new JSONObject().put("summary", "Already spoken"));
        assertNull(tracker.apply(liveDupComplete, false));

        JSONObject preCallComplete = new JSONObject()
            .put("eventId", "e4").put("sequence", 4).put("type", "TaskCompleted")
            .put("source", "operator").put("taskId", "t-pre-call").put("createdAt", "2026-12-18T07:00:03Z")
            .put("payload", new JSONObject().put("summary", "Finished pre-call task"));
        WearPhoneService.LiveChatTracker.Result result = tracker.apply(preCallComplete, false);
        assertNotNull(result);
        assertTrue(result.verifyWithServer);
        assertEquals("Finished pre-call task", result.message.getString("text"));
    }

    @Test public void warmOfferEnforcesAudioOnlySdpOnPhoneBridge() {
        String audioOnly = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
        String upperAudioOnly = "V=0\r\nO=- 1 2 IN IP4 127.0.0.1\r\nM=AUDIO 9 UDP/TLS/RTP/SAVPF 111\r\n";
        String withVideo = audioOnly + "m=video 9 UDP/TLS/RTP/SAVPF 108\r\n";
        String withUpperVideo = audioOnly + "M=VIDEO 9 UDP/TLS/RTP/SAVPF 108\r\n";
        String dataOnly = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
        assertTrue(WearPhoneService.isAudioOnlyWatchSdp(audioOnly));
        assertTrue(WearPhoneService.isAudioOnlyWatchSdp(upperAudioOnly));
        assertFalse(WearPhoneService.isAudioOnlyWatchSdp(withVideo));
        assertFalse(WearPhoneService.isAudioOnlyWatchSdp(withUpperVideo));
        assertFalse(WearPhoneService.isAudioOnlyWatchSdp(dataOnly));
        assertFalse(WearPhoneService.isAudioOnlyWatchSdp("v=0"));
        assertFalse(WearPhoneService.isAudioOnlyWatchSdp(null));
    }

    @Test public void endResolvesAndRevokesWarmTicketsGracefully() throws Exception {
        WearPhoneService.clearTrackedWarmTicketsForTest();

        // 1. Tracked ticket is retained until revocation succeeds (survives transient 503).
        WearPhoneService.trackWarmTicket("node-1", "sess-1", "call-1", "ticket_tracked_1");
        assertEquals(
            List.of("ticket_tracked_1"),
            WearPhoneService.collectWarmTicketsForEnd("node-1", "sess-1", "call-1", "", false)
        );
        try {
            WearPhoneService.revokeWarmTicketsForEnd(path -> {
                throw new SecureCredentialPlugin.HttpStatusException(503);
            }, "node-1", "sess-1", "call-1", "", false);
            fail("Expected transient 503 to propagate");
        } catch (SecureCredentialPlugin.HttpStatusException expected) {
            assertEquals(503, expected.code);
        }
        // Still tracked for retry after failed revoke!
        assertEquals(
            List.of("ticket_tracked_1"),
            WearPhoneService.collectWarmTicketsForEnd("node-1", "sess-1", "call-1", "", false)
        );
        List<String> retryDeleted = new ArrayList<>();
        WearPhoneService.revokeWarmTicketsForEnd(retryDeleted::add, "node-1", "sess-1", "call-1", "", false);
        assertEquals(List.of("/v1/openai/connections/ticket_tracked_1"), retryDeleted);
        assertEquals(
            List.of(),
            WearPhoneService.collectWarmTicketsForEnd("node-1", "sess-1", "call-1", "", false)
        );

        // 2. Mismatched request ticketId on full END revokes BOTH request ticket and tracked ticket.
        WearPhoneService.trackWarmTicket("node-1", "sess-1", "call-mismatch", "ticket_tracked_2");
        List<String> mismatchDeleted = new ArrayList<>();
        WearPhoneService.revokeWarmTicketsForEnd(
            mismatchDeleted::add, "node-1", "sess-1", "call-mismatch", "ticket_request_other", false
        );
        assertEquals(
            List.of(
                "/v1/openai/connections/ticket_request_other",
                "/v1/openai/connections/ticket_tracked_2"
            ),
            mismatchDeleted
        );
        assertEquals(
            List.of(),
            WearPhoneService.collectWarmTicketsForEnd("node-1", "sess-1", "call-mismatch", "", false)
        );

        // 3. warmTicketOnly with a different request ticketId revokes only that ticket and keeps tracked ticket.
        WearPhoneService.trackWarmTicket("node-1", "sess-1", "call-only", "ticket_keep");
        List<String> onlyDeleted = new ArrayList<>();
        WearPhoneService.revokeWarmTicketsForEnd(
            onlyDeleted::add, "node-1", "sess-1", "call-only", "ticket_rejected_old", true
        );
        assertEquals(List.of("/v1/openai/connections/ticket_rejected_old"), onlyDeleted);
        assertEquals(
            List.of("ticket_keep"),
            WearPhoneService.collectWarmTicketsForEnd("node-1", "sess-1", "call-only", "", false)
        );

        // 4. Explicit ticketId in END works even when no tracked binding exists.
        assertEquals(
            List.of("ticket_from_end"),
            WearPhoneService.collectWarmTicketsForEnd("node-1", "sess-1", "call-2", "ticket_from_end", false)
        );

        // 5. Rejects path-traversal and invalid ticket IDs, and extracts ticketId safely from malformed JSON.
        for (String bad : List.of(".", "..", "../secret", "a/b", "id?x=1", "")) {
            assertFalse(WearPhoneService.isValidTicketId(bad));
            assertEquals(
                List.of(),
                WearPhoneService.collectWarmTicketsForEnd("node-1", "sess-1", "call-3", bad, false)
            );
        }
        assertEquals("ticket_safe_1",
            WearPhoneService.extractValidTicketId(new JSONObject().put("ticketId", "ticket_safe_1")));
        assertNull(WearPhoneService.extractValidTicketId(new JSONObject().put("ticketId", 12345)));
        assertNull(WearPhoneService.extractValidTicketId(new JSONObject().put("ticketId", "../escape")));

        // 6. Late warm offer after full END is rejected by tryTrackWarmTicket so it self-revokes.
        WearPhoneService.markWarmCallEnded("node-1", "sess-1", "call-ended");
        assertTrue(WearPhoneService.isWarmCallEnded("node-1", "sess-1", "call-ended"));
        assertFalse(WearPhoneService.tryTrackWarmTicket("node-1", "sess-1", "call-ended", "ticket_late_race"));
        assertEquals(
            List.of(),
            WearPhoneService.collectWarmTicketsForEnd("node-1", "sess-1", "call-ended", "", false)
        );

        // 7. Enrollment cleanup revokes all tracked warm tickets best-effort before clearing credentials.
        WearPhoneService.clearTrackedWarmTicketsForTest();
        WearPhoneService.trackWarmTicket("node-1", "sess-1", "call-a", "ticket_enroll_a");
        WearPhoneService.trackWarmTicket("node-1", "sess-1", "call-b", "ticket_enroll_b");
        List<String> enrollDeleted = new ArrayList<>();
        WearPhoneService.revokeTrackedWarmTicketsBestEffort(enrollDeleted::add);
        assertEquals(
            List.of(
                "/v1/openai/connections/ticket_enroll_a",
                "/v1/openai/connections/ticket_enroll_b"
            ),
            enrollDeleted
        );

        // 8. 404/405/410/501/401/403 are treated gracefully without throwing.
        for (int code : new int[] { 401, 403, 404, 405, 410, 501 }) {
            assertFalse(WearPhoneService.revokeWarmTicket(path -> {
                throw new SecureCredentialPlugin.HttpStatusException(code);
            }, "ticket_gone"));
        }

        // 9. warmTicketOnly END must never finish an active fallback WearCallBinding for the same call.
        WearCallBinding liveBinding = new WearCallBinding("node-1", "sess-1", "call-1", 4);
        assertFalse(WearPhoneService.shouldFinishCallOnEnd(true, liveBinding, "node-1", "sess-1", "call-1"));
        assertTrue(WearPhoneService.shouldFinishCallOnEnd(false, liveBinding, "node-1", "sess-1", "call-1"));
        assertFalse(WearPhoneService.shouldFinishCallOnEnd(false, liveBinding, "node-1", "sess-1", "call-2"));
    }
}
