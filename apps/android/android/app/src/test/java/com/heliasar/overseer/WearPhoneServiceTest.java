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

    @Test public void lostActivationAndCleanupResponsesKeepBindingMonitored() throws Exception {
        assertAmbiguousActivation(new java.io.IOException("lost response"));
        for (int code : new int[] {502, 503, 504}) {
            assertAmbiguousActivation(new SecureCredentialPlugin.HttpStatusException(code));
        }
    }

    @Test public void invalidActivationReplyRetainsBindingUntilReconciled() throws Exception {
        for (JSONObject reply : List.of(new JSONObject(),
            new JSONObject().put("providerSessionId", "sess_provider_1"),
            new JSONObject().put("ok", "true").put("providerSessionId", "sess_provider_1"),
            new JSONObject().put("ok", "false"),
            new JSONObject().put("ok", true),
            new JSONObject().put("ok", true).put("providerSessionId", "wrong"))) {
            assertAmbiguousActivation(null, reply);
        }
    }

    private void assertAmbiguousActivation(java.io.IOException error) throws Exception {
        assertAmbiguousActivation(error, null);
    }

    private void assertAmbiguousActivation(java.io.IOException error, JSONObject reply) throws Exception {
        WearPhoneService.clearTrackedWarmTicketsForTest();
        List<Integer> monitored = new ArrayList<>();
        try {
            WearPhoneService.executeWarmActivate("node-1", "sess-1", "call-1", "tkt_watch_1",
                "sess_provider_1", new WearPhoneService.WarmActivateDaemon() {
                    @Override public int establishControl() { return 9; }
                    @Override public JSONObject activateOnDaemon(String path, JSONObject body) throws Exception {
                        if (error != null) throw error;
                        return reply;
                    }
                    @Override public void finishActivatedCall(int epoch) throws Exception {
                        throw new java.io.IOException("offline");
                    }
                    @Override public void clearUnactivatedCall() { throw new AssertionError(); }
                    @Override public void startMonitoring(int epoch) { monitored.add(epoch); }
                });
            throw new AssertionError("Expected activation failure");
        } catch (java.io.IOException failure) {
            if (error != null) assertEquals(error, failure);
            else assertEquals("Invalid activation reply", failure.getMessage());
            assertEquals(1, failure.getSuppressed().length);
        }
        assertEquals(List.of(9), monitored);
    }

    @Test public void warmActivateSucceedsPostsAudioOnlyWatchPayloadAndMonitorsCall() throws Exception {
        WearPhoneService.clearTrackedWarmTicketsForTest();
        WearPhoneService.trackWarmTicket("node-1", "sess-1", "call-1", "tkt_watch_1");

        List<String> daemonPaths = new ArrayList<>();
        List<JSONObject> daemonBodies = new ArrayList<>();
        List<Integer> monitoredEpochs = new ArrayList<>();
        List<String> cleanupEvents = new ArrayList<>();

        JSONObject reply = WearPhoneService.executeWarmActivate(
            "node-1",
            "sess-1",
            "call-1",
            "tkt_watch_1",
            "sess_provider_1",
            new WearPhoneService.WarmActivateDaemon() {
                @Override public int establishControl() { return 9; }
                @Override public JSONObject activateOnDaemon(String path, JSONObject body) throws Exception {
                    daemonPaths.add(path);
                    daemonBodies.add(body);
                    return new JSONObject()
                        .put("ok", true)
                        .put("providerSessionId", "sess_provider_1")
                        .put("connectMode", "instant_connect")
                        .put("ticketAgeMs", 2500L)
                        .put("refreshedCount", 1);
                }
                @Override public void finishActivatedCall(int epoch) { cleanupEvents.add("finish:" + epoch); }
                @Override public void clearUnactivatedCall() { cleanupEvents.add("clear"); }
                @Override public void startMonitoring(int epoch) { monitoredEpochs.add(epoch); }
            }
        );

        assertEquals(List.of("/v1/openai/connections/activate"), daemonPaths);
        JSONObject sent = daemonBodies.get(0);
        assertEquals("sess-1", sent.getString("sessionId"));
        assertEquals(9, sent.getInt("connectionEpoch"));
        assertEquals("tkt_watch_1", sent.getString("ticketId"));
        assertEquals("sess_provider_1", sent.getString("providerSessionId"));
        assertEquals("watch", sent.getString("surface"));
        assertEquals("call-1", sent.getString("voiceCallId"));
        assertTrue(sent.getBoolean("audioOnly"));
        assertFalse(sent.has("videoEnabled"));

        assertTrue(reply.getBoolean("ok"));
        assertEquals("WARM_ACTIVATED", reply.getString("type"));
        assertEquals("instant_connect", reply.getString("connectMode"));
        assertEquals(2500L, reply.getLong("ticketAgeMs"));
        assertEquals(1, reply.getInt("refreshedCount"));
        assertEquals(List.of(9), monitoredEpochs);
        assertEquals(List.of(), cleanupEvents);
        // Consumed warm ticket is untracked cleanly.
        assertEquals(List.of(), WearPhoneService.collectWarmTicketsForEnd("node-1", "sess-1", "call-1", "", false));
    }

    @Test public void warmActivateFallbackClearsUnactivatedBindingWithoutDeletingCall() throws Exception {
        WearPhoneService.clearTrackedWarmTicketsForTest();
        WearPhoneService.trackWarmTicket("node-1", "sess-1", "call-fb", "tkt_fb_1");

        List<String> events = new ArrayList<>();
        JSONObject reply = WearPhoneService.executeWarmActivate(
            "node-1",
            "sess-1",
            "call-fb",
            "tkt_fb_1",
            "sess_provider_fb",
            new WearPhoneService.WarmActivateDaemon() {
                @Override public int establishControl() { return 5; }
                @Override public JSONObject activateOnDaemon(String path, JSONObject body) throws Exception {
                    return new JSONObject()
                        .put("ok", false)
                        .put("connectMode", "instant_connect_fallback")
                        .put("fallbackReason", "expired");
                }
                @Override public void finishActivatedCall(int epoch) { events.add("finish:" + epoch); }
                @Override public void clearUnactivatedCall() { events.add("clear"); }
                @Override public void startMonitoring(int epoch) { events.add("monitor:" + epoch); }
            }
        );

        assertFalse(reply.getBoolean("ok"));
        assertEquals("instant_connect_fallback", reply.getString("connectMode"));
        assertEquals("expired", reply.getString("fallbackReason"));
        assertEquals(List.of("clear"), events);
        assertEquals(List.of(), WearPhoneService.collectWarmTicketsForEnd("node-1", "sess-1", "call-fb", "", false));
    }

    @Test public void warmActivateHandlesConcurrentEndRaceBeforeAndDuringDaemonActivation() throws Exception {
        WearPhoneService.clearTrackedWarmTicketsForTest();

        // 1. END already arrived before WARM_ACTIVATE -> skips control & daemon completely.
        WearPhoneService.markWarmCallEnded("node-1", "sess-1", "call-ended-before");
        List<String> beforeEvents = new ArrayList<>();
        JSONObject beforeReply = WearPhoneService.executeWarmActivate(
            "node-1",
            "sess-1",
            "call-ended-before",
            "tkt_before",
            "sess_before",
            new WearPhoneService.WarmActivateDaemon() {
                @Override public int establishControl() { beforeEvents.add("control"); return 1; }
                @Override public JSONObject activateOnDaemon(String path, JSONObject body) { beforeEvents.add("daemon"); return new JSONObject(); }
                @Override public void finishActivatedCall(int epoch) { beforeEvents.add("finish"); }
                @Override public void clearUnactivatedCall() { beforeEvents.add("clear"); }
                @Override public void startMonitoring(int epoch) { beforeEvents.add("monitor"); }
            }
        );
        assertFalse(beforeReply.getBoolean("ok"));
        assertEquals("ended", beforeReply.getString("fallbackReason"));
        assertEquals(List.of(), beforeEvents);

        // 2. END races in while daemon /v1/openai/connections/activate is in flight and returns ok:true -> finishes activated call cleanly.
        List<String> duringEvents = new ArrayList<>();
        JSONObject duringReply = WearPhoneService.executeWarmActivate(
            "node-1",
            "sess-1",
            "call-ended-during",
            "tkt_during",
            "sess_during",
            new WearPhoneService.WarmActivateDaemon() {
                @Override public int establishControl() { duringEvents.add("control"); return 12; }
                @Override public JSONObject activateOnDaemon(String path, JSONObject body) throws Exception {
                    duringEvents.add("daemon");
                    // Simulate concurrent END arriving during the HTTP call.
                    WearPhoneService.markWarmCallEnded("node-1", "sess-1", "call-ended-during");
                    return new JSONObject().put("ok", true).put("providerSessionId", "sess_during");
                }
                @Override public void finishActivatedCall(int epoch) { duringEvents.add("finish:" + epoch); }
                @Override public void clearUnactivatedCall() { duringEvents.add("clear"); }
                @Override public void startMonitoring(int epoch) { duringEvents.add("monitor:" + epoch); }
            }
        );
        assertFalse(duringReply.getBoolean("ok"));
        assertEquals("ended", duringReply.getString("fallbackReason"));
        assertEquals(List.of("control", "daemon", "finish:12"), duringEvents);

        // 3. Invalid/path-traversal ticketId or providerSessionId returns structured fallback without hitting daemon.
        JSONObject invalidReply = WearPhoneService.executeWarmActivate(
            "node-1",
            "sess-1",
            "call-bad",
            "../escape",
            "sess_ok",
            new WearPhoneService.WarmActivateDaemon() {
                @Override public int establishControl() { fail("Must not establish control"); return 0; }
                @Override public JSONObject activateOnDaemon(String path, JSONObject body) { fail("Must not call daemon"); return null; }
                @Override public void finishActivatedCall(int epoch) {}
                @Override public void clearUnactivatedCall() {}
                @Override public void startMonitoring(int epoch) {}
            }
        );
        assertFalse(invalidReply.getBoolean("ok"));
        assertEquals("invalid_activate_args", invalidReply.getString("fallbackReason"));
    }
}
