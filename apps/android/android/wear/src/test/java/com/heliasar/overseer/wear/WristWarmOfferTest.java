package com.heliasar.overseer.wear;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONObject;
import org.junit.Test;

import static org.junit.Assert.*;

public class WristWarmOfferTest {
    private static final String AUDIO_ONLY_SDP =
        "v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
    private static final String VIDEO_SDP =
        AUDIO_ONLY_SDP + "m=video 9 UDP/TLS/RTP/SAVPF 108\r\na=rtpmap:108 H264/90000\r\n";

    @Test public void protocolDefinesDistinctWarmOfferPathAlongsideLegacyOffer() {
        assertEquals("/overseer/wear/v1/offer", WearProtocol.OFFER);
        assertEquals("/overseer/wear/v1/warm_offer", WearProtocol.WARM_OFFER);
        assertNotEquals(WearProtocol.OFFER, WearProtocol.WARM_OFFER);
    }

    @Test public void warmOfferRequestEnforcesAudioOnlySdpAndBackwardCompatibleFields() throws Exception {
        assertTrue(WristPeer.isAudioOnlySdp(AUDIO_ONLY_SDP));
        assertFalse(WristPeer.isAudioOnlySdp(VIDEO_SDP));
        assertFalse(WristPeer.isAudioOnlySdp("invalid"));
        assertFalse(WristPeer.isAudioOnlySdp(null));

        JSONObject warmBody = WristPeer.buildOfferRequest("sess-1", "call-1", AUDIO_ONLY_SDP, true);
        assertEquals("sess-1", warmBody.getString("sessionId"));
        assertEquals("call-1", warmBody.getString("callId"));
        assertEquals(AUDIO_ONLY_SDP, warmBody.getString("sdp"));
        assertTrue(warmBody.getBoolean("audioOnly"));

        JSONObject legacyBody = WristPeer.buildOfferRequest("sess-1", "call-1", AUDIO_ONLY_SDP, false);
        assertEquals("sess-1", legacyBody.getString("sessionId"));
        assertEquals("call-1", legacyBody.getString("callId"));
        assertFalse(legacyBody.has("audioOnly"));

        try {
            WristPeer.buildOfferRequest("sess-1", "call-1", VIDEO_SDP, true);
            fail("Expected video SDP to be rejected on watch peer");
        } catch (IllegalArgumentException expected) {
            assertTrue(expected.getMessage().contains("audio-only"));
        }
    }

    @Test public void parseWarmAnswerValidatesIdentityAudioOnlyAndExpiryMargin() throws Exception {
        WearCallService.State binding = new WearCallService.State(
            WearCallService.Phase.CONNECTING, "phone-1", "sess-1", "Work", "call-1", false, false, "");
        long nowWall = 1_797_687_583_000L;

        JSONObject validReply = new JSONObject()
            .put("sessionId", "sess-1")
            .put("callId", "call-1")
            .put("sdp", AUDIO_ONLY_SDP)
            .put("ticketId", "ticket_123")
            .put("expiresAtMs", nowWall + 18_000_000L);
        WristPeer.WarmTicket parsed = WristPeer.parseWarmAnswer(binding, validReply, nowWall);
        assertNotNull(parsed);
        assertEquals("ticket_123", parsed.ticketId);
        assertEquals(AUDIO_ONLY_SDP, parsed.answerSdp);

        // Within 30s safety margin -> treated as expired.
        JSONObject almostExpired = new JSONObject(validReply.toString())
            .put("expiresAtMs", nowWall + 15_000L);
        assertNull(WristPeer.parseWarmAnswer(binding, almostExpired, nowWall));

        // Video answer SDP -> rejected.
        JSONObject videoReply = new JSONObject(validReply.toString())
            .put("sdp", VIDEO_SDP);
        assertNull(WristPeer.parseWarmAnswer(binding, videoReply, nowWall));

        // Wrong session -> rejected.
        JSONObject mismatched = new JSONObject(validReply.toString())
            .put("sessionId", "sess-other");
        assertNull(WristPeer.parseWarmAnswer(binding, mismatched, nowWall));
    }

    @Test public void latencyHooksRecordDirectAndPrewarmedStageDeltas() throws Exception {
        AtomicLong elapsed = new AtomicLong(1_000L);
        AtomicLong wall = new AtomicLong(1_797_687_583_000L);
        List<WristPeer.LatencySnapshot> snapshots = new ArrayList<>();
        List<String> events = new ArrayList<>();

        WristPeer directPeer = new WristPeer(null, null, null, new WristPeer.Listener() {
            @Override public void connected() { events.add("connected"); }
            @Override public void finished(String error) { events.add("finished:" + error); }
            @Override public void onLatencyUpdated(WristPeer.LatencySnapshot latency) { snapshots.add(latency); }
        }, elapsed::get, wall::get);

        directPeer.recordTapForTest();
        elapsed.set(1_120L);
        directPeer.mark("offerReady");
        elapsed.set(1_840L);
        directPeer.mark("answerApplied");
        elapsed.set(2_210L);
        directPeer.mark("channelOpen");
        elapsed.set(2_360L);
        directPeer.onText("{\"type\":\"session.started\"}");

        assertEquals(List.of("connected"), events);
        assertEquals(5, snapshots.size());
        WristPeer.LatencySnapshot last = directPeer.currentLatency();
        assertEquals(WristPeer.ConnectMode.DIRECT, last.connectMode);
        assertEquals(Long.valueOf(120L), last.tapToOfferReadyMs());
        assertEquals(Long.valueOf(720L), last.offerToAnswerAppliedMs());
        assertEquals(Long.valueOf(370L), last.answerToChannelOpenMs());
        assertEquals(Long.valueOf(150L), last.channelToSessionStartedMs());
        assertEquals(Long.valueOf(1_360L), last.tapToSessionStartedMs());

        JSONObject json = last.toJson();
        assertEquals("watch", json.getString("surface"));
        assertEquals("direct", json.getString("connectMode"));
        assertEquals(120L, json.getLong("tapToOfferReadyMs"));
        assertEquals(720L, json.getLong("offerToAnswerAppliedMs"));
        assertEquals(370L, json.getLong("answerToChannelOpenMs"));
        assertEquals(150L, json.getLong("channelToSessionStartedMs"));
        assertEquals(1_360L, json.getLong("tapToSessionStartedMs"));

        // Pre-warmed offer ready 5 minutes BEFORE tap -> tapToOfferReadyMs = 0, answer anchored at tap.
        AtomicLong warmElapsed = new AtomicLong(10_000L);
        WristPeer warmPeer = new WristPeer(null, null, null, new WristPeer.Listener() {
            @Override public void connected() {}
            @Override public void finished(String error) {}
        }, warmElapsed::get, wall::get);

        warmPeer.mark("offerReady");
        warmPeer.cacheWarmTicketForTest(
            new WristPeer.WarmTicket(AUDIO_ONLY_SDP, "ticket_warm", wall.get() + 18_000_000L));
        assertTrue(warmPeer.hasUsableWarmTicket());

        warmElapsed.set(310_000L);
        assertTrue(warmPeer.consumeWarmTicketForTest());
        // Single-use: ticket is consumed.
        assertFalse(warmPeer.hasUsableWarmTicket());

        warmElapsed.set(310_009L);
        warmPeer.mark("answerApplied");
        warmElapsed.set(310_520L);
        warmPeer.mark("channelOpen");
        warmElapsed.set(310_658L);
        warmPeer.onText("{\"type\":\"session.started\"}");

        WristPeer.LatencySnapshot warmLatency = warmPeer.currentLatency();
        assertEquals(WristPeer.ConnectMode.INSTANT_CONNECT, warmLatency.connectMode);
        assertEquals(Long.valueOf(0L), warmLatency.tapToOfferReadyMs());
        assertEquals(Long.valueOf(9L), warmLatency.offerToAnswerAppliedMs());
        assertEquals(Long.valueOf(511L), warmLatency.answerToChannelOpenMs());
        assertEquals(Long.valueOf(138L), warmLatency.channelToSessionStartedMs());
        assertEquals(Long.valueOf(658L), warmLatency.tapToSessionStartedMs());

        // Expired warm ticket falls back cleanly with fallbackReason = "expired".
        WristPeer expiredPeer = new WristPeer(null, null, null, new WristPeer.Listener() {
            @Override public void connected() {}
            @Override public void finished(String error) {}
        }, warmElapsed::get, wall::get);
        expiredPeer.cacheWarmTicketForTest(
            new WristPeer.WarmTicket(AUDIO_ONLY_SDP, "ticket_old", wall.get() + 5_000L));
        assertFalse(expiredPeer.hasUsableWarmTicket());
        assertFalse(expiredPeer.consumeWarmTicketForTest());
        assertEquals(WristPeer.ConnectMode.INSTANT_CONNECT_FALLBACK, expiredPeer.currentLatency().connectMode);
        assertEquals("expired", expiredPeer.currentLatency().fallbackReason);
        assertEquals("expired", expiredPeer.currentLatency().toJson().getString("fallbackReason"));
    }
}
