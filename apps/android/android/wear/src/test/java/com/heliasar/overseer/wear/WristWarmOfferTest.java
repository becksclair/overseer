package com.heliasar.overseer.wear;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BiConsumer;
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
        assertEquals("/overseer/wear/v1/warm_activate", WearProtocol.WARM_ACTIVATE);

        assertNotEquals(WearProtocol.OFFER, WearProtocol.WARM_OFFER);
        assertNotEquals(WearProtocol.WARM_OFFER, WearProtocol.WARM_ACTIVATE);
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

    @Test public void audioOnlySdpCheckIsCaseInsensitiveAndRequiresAudioSection() {
        assertTrue(WristPeer.isAudioOnlySdp("V=0\r\nO=- 1 2 IN IP4 127.0.0.1\r\nM=AUDIO 9 UDP/TLS/RTP/SAVPF 111\r\n"));
        assertFalse(WristPeer.isAudioOnlySdp(AUDIO_ONLY_SDP + "M=VIDEO 9 UDP/TLS/RTP/SAVPF 108\r\n"));
        assertFalse(WristPeer.isAudioOnlySdp("v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"));
        assertFalse(WristPeer.isAudioOnlySdp("v=0"));
        assertFalse(WristPeer.isAudioOnlySdp("v=0\r\n"));
    }

    @Test public void zeroOrNegativeExpiryFailsClosedOnWarmTicket() throws Exception {
        long nowWall = 1_797_687_583_000L;
        assertFalse(new WristPeer.WarmTicket(AUDIO_ONLY_SDP, "t0", 0L).isValidAt(nowWall, WristPeer.WARM_EXPIRY_SAFETY_MARGIN_MS));
        assertFalse(new WristPeer.WarmTicket(AUDIO_ONLY_SDP, "tneg", -5_000L).isValidAt(nowWall, WristPeer.WARM_EXPIRY_SAFETY_MARGIN_MS));

        WearCallService.State binding = new WearCallService.State(
            WearCallService.Phase.CONNECTING, "phone-1", "sess-1", "Work", "call-1", false, false, "");
        JSONObject missingExpiry = new JSONObject()
            .put("sessionId", "sess-1")
            .put("callId", "call-1")
            .put("sdp", AUDIO_ONLY_SDP)
            .put("ticketId", "t_no_exp");
        assertNull(WristPeer.parseWarmAnswer(binding, missingExpiry, nowWall));
    }

    @Test public void endRetiresCachedActiveAndLateWarmTicketsWithTicketId() throws Exception {
        WearCallService.State binding = new WearCallService.State(
            WearCallService.Phase.CONNECTING, "phone-1", "sess-1", "Work", "call-1", false, false, "");
        long nowWall = 1_797_687_583_000L;

        // Case A: end() while warmTicket is cached -> sends END with ticketId.
        List<String> pathsA = new ArrayList<>();
        List<JSONObject> bodiesA = new ArrayList<>();
        WristPeer cachedPeer = new WristPeer(null, null, binding, new WristPeer.Listener() {
            @Override public void connected() {}
            @Override public void finished(String error) {}
        }, () -> 1_000L, () -> nowWall, (path, body, timeout, cb) -> {
            pathsA.add(path);
            bodiesA.add(body);
            if (WearProtocol.WARM_OFFER.equals(path)) {
                try {
                    cb.accept(new JSONObject()
                        .put("sessionId", "sess-1")
                        .put("callId", "call-1")
                        .put("sdp", AUDIO_ONLY_SDP)
                        .put("ticketId", "ticket_cached")
                        .put("expiresAtMs", nowWall + 18_000_000L), null);
                } catch (Exception e) {
                    throw new RuntimeException(e);
                }
            }
        }, null);
        cachedPeer.sendWarmOffer(AUDIO_ONLY_SDP);
        assertTrue(cachedPeer.hasUsableWarmTicket());
        cachedPeer.end();
        assertEquals(List.of(WearProtocol.WARM_OFFER, WearProtocol.END), pathsA);
        assertEquals("ticket_cached", bodiesA.get(1).getString("ticketId"));

        // Case B: end() while WARM_OFFER is in flight -> retires late answer with END + ticketId.
        List<String> pathsB = new ArrayList<>();
        List<JSONObject> bodiesB = new ArrayList<>();
        AtomicReference<BiConsumer<JSONObject, Exception>> pendingWarm = new AtomicReference<>();
        WristPeer latePeer = new WristPeer(null, null, binding, new WristPeer.Listener() {
            @Override public void connected() {}
            @Override public void finished(String error) {}
        }, () -> 1_000L, () -> nowWall, (path, body, timeout, cb) -> {
            pathsB.add(path);
            bodiesB.add(body);
            if (WearProtocol.WARM_OFFER.equals(path)) {
                pendingWarm.set(cb);
            }
        }, null);
        latePeer.sendWarmOffer(AUDIO_ONLY_SDP);
        latePeer.end();
        assertEquals(List.of(WearProtocol.WARM_OFFER), pathsB);
        pendingWarm.get().accept(new JSONObject()
            .put("sessionId", "sess-1")
            .put("callId", "call-1")
            .put("sdp", AUDIO_ONLY_SDP)
            .put("ticketId", "ticket_late")
            .put("expiresAtMs", nowWall + 18_000_000L), null);
        assertEquals(List.of(WearProtocol.WARM_OFFER, WearProtocol.END), pathsB);
        assertEquals("ticket_late", bodiesB.get(1).getString("ticketId"));

        // Case C: end() after activateWarm() -> still passes ticketId to END.
        List<String> pathsC = new ArrayList<>();
        List<JSONObject> bodiesC = new ArrayList<>();
        WristPeer activePeer = new WristPeer(null, null, binding, new WristPeer.Listener() {
            @Override public void connected() {}
            @Override public void finished(String error) {}
        }, () -> 1_000L, () -> nowWall, (path, body, timeout, cb) -> {
            pathsC.add(path);
            bodiesC.add(body);
            if (WearProtocol.WARM_OFFER.equals(path)) {
                try {
                    cb.accept(new JSONObject()
                        .put("sessionId", "sess-1")
                        .put("callId", "call-1")
                        .put("sdp", AUDIO_ONLY_SDP)
                        .put("ticketId", "ticket_active")
                        .put("expiresAtMs", nowWall + 18_000_000L), null);
                } catch (Exception e) {
                    throw new RuntimeException(e);
                }
            }
        }, null);
        activePeer.sendWarmOffer(AUDIO_ONLY_SDP);
        assertTrue(activePeer.activateWarm());
        activePeer.end();
        assertEquals(List.of(WearProtocol.WARM_OFFER, WearProtocol.END), pathsC);
        assertEquals("ticket_active", bodiesC.get(1).getString("ticketId"));
    }

    @Test public void reentrantCallbacksAndExpiredActivateNeverThrowOrDispatchStaleOffers() throws Exception {
        WearCallService.State binding = new WearCallService.State(
            WearCallService.Phase.CONNECTING, "phone-1", "sess-1", "Work", "call-1", false, false, "");
        AtomicLong wall = new AtomicLong(1_797_687_583_000L);

        // 1. Re-entrant activateWarm() inside onWarmReady must not NPE.
        AtomicReference<WristPeer> reentrantActivateRef = new AtomicReference<>();
        WristPeer reentrantActivate = new WristPeer(null, null, binding, new WristPeer.Listener() {
            @Override public void connected() {}
            @Override public void finished(String error) {}
            @Override public void onWarmReady(String ticketId, long expiresAtMs) {
                assertTrue(reentrantActivateRef.get().activateWarm());
            }
        }, () -> 1_000L, wall::get, (path, body, timeout, cb) -> {
            if (WearProtocol.WARM_OFFER.equals(path)) {
                try {
                    cb.accept(new JSONObject()
                        .put("sessionId", "sess-1")
                        .put("callId", "call-1")
                        .put("sdp", AUDIO_ONLY_SDP)
                        .put("ticketId", "ticket_reentrant")
                        .put("expiresAtMs", wall.get() + 18_000_000L), null);
                } catch (Exception e) {
                    throw new RuntimeException(e);
                }
            }
        }, null);
        reentrantActivateRef.set(reentrantActivate);
        reentrantActivate.sendWarmOffer(AUDIO_ONLY_SDP);
        assertFalse(reentrantActivate.hasUsableWarmTicket());

        // 2. Re-entrant end() inside onWarmFailed must NOT dispatch fallback OFFER.
        List<String> failedPaths = new ArrayList<>();
        AtomicReference<WristPeer> reentrantEndOnFailRef = new AtomicReference<>();
        AtomicReference<BiConsumer<JSONObject, Exception>> failCallback = new AtomicReference<>();
        WristPeer reentrantEndOnFail = new WristPeer(null, null, binding, new WristPeer.Listener() {
            @Override public void connected() {}
            @Override public void finished(String error) {}
            @Override public void onWarmFailed(String reason) {
                reentrantEndOnFailRef.get().end();
            }
        }, () -> 1_000L, wall::get, (path, body, timeout, cb) -> {
            failedPaths.add(path);
            if (WearProtocol.WARM_OFFER.equals(path)) {
                failCallback.set(cb);
            }
        }, null);
        reentrantEndOnFailRef.set(reentrantEndOnFail);
        reentrantEndOnFail.sendWarmOffer(AUDIO_ONLY_SDP);
        assertTrue(reentrantEndOnFail.activateWarm());
        failCallback.get().accept(null, new WearPhone.PhoneError("warm failed"));
        assertEquals(List.of(WearProtocol.WARM_OFFER), failedPaths);

        // 3. Expired ticket in activateWarm() returns false and does NOT send stale localOfferSdp over OFFER.
        List<String> expiredPaths = new ArrayList<>();
        List<JSONObject> expiredBodies = new ArrayList<>();
        WristPeer expiredPeer = new WristPeer(null, null, binding, new WristPeer.Listener() {
            @Override public void connected() {}
            @Override public void finished(String error) {}
        }, () -> 1_000L, wall::get, (path, body, timeout, cb) -> {
            expiredPaths.add(path);
            expiredBodies.add(body);
            if (WearProtocol.WARM_OFFER.equals(path)) {
                try {
                    cb.accept(new JSONObject()
                        .put("sessionId", "sess-1")
                        .put("callId", "call-1")
                        .put("sdp", AUDIO_ONLY_SDP)
                        .put("ticketId", "ticket_expiring")
                        .put("expiresAtMs", wall.get() + 60_000L), null);
                } catch (Exception e) {
                    throw new RuntimeException(e);
                }
            }
        }, null);
        expiredPeer.sendWarmOffer(AUDIO_ONLY_SDP);
        wall.addAndGet(45_000L); // Now within 30s expiry safety margin.
        assertFalse(expiredPeer.activateWarm());
        assertEquals(WristPeer.ConnectMode.INSTANT_CONNECT_FALLBACK, expiredPeer.currentLatency().connectMode);
        assertEquals("expired", expiredPeer.currentLatency().fallbackReason);
        assertEquals(List.of(WearProtocol.WARM_OFFER), expiredPaths);
        // Disposing the expired peer still retires the expired ticket on the phone.
        expiredPeer.end();
        assertEquals(List.of(WearProtocol.WARM_OFFER, WearProtocol.END), expiredPaths);
        assertEquals("ticket_expiring", expiredBodies.get(1).getString("ticketId"));

        // 4. start() and prewarm() after end() return immediately without opening native resources.
        expiredPeer.start();
        expiredPeer.prewarm();
        assertEquals(List.of(WearProtocol.WARM_OFFER, WearProtocol.END), expiredPaths);
    }

    @Test public void channelOpenMarkCapturesTimestampImmediatelyAndPostsToMainDispatcher() {
        AtomicLong elapsed = new AtomicLong(2_210L);
        List<Runnable> mainQueue = new ArrayList<>();
        AtomicInteger latencyCallbacks = new AtomicInteger();
        WristPeer peer = new WristPeer(null, null, null, new WristPeer.Listener() {
            @Override public void connected() {}
            @Override public void finished(String error) {}
            @Override public void onLatencyUpdated(WristPeer.LatencySnapshot latency) {
                latencyCallbacks.incrementAndGet();
            }
        }, elapsed::get, () -> 1_797_687_583_000L, null, mainQueue::add);

        peer.mark("channelOpen");
        // Must not mutate field or invoke listener synchronously before main dispatcher runs.
        assertEquals(-1L, peer.currentLatency().channelOpenAtMs);
        assertEquals(0, latencyCallbacks.get());
        assertEquals(1, mainQueue.size());

        // Advance clock before running main queue -> timestamp must reflect immediate capture (2210).
        elapsed.set(9_999L);
        mainQueue.remove(0).run();
        assertEquals(2_210L, peer.currentLatency().channelOpenAtMs);
        assertEquals(1, latencyCallbacks.get());

        // If end() runs before a queued channelOpen task executes, the task is dropped cleanly.
        elapsed.set(12_000L);
        peer.mark("channelOpen");
        peer.end();
        mainQueue.remove(0).run();
        assertEquals(2_210L, peer.currentLatency().channelOpenAtMs);
        assertEquals(1, latencyCallbacks.get());
    }

    @Test public void rejectedWarmAnswerRetiresTicketWithWarmTicketOnlyFlagBeforeFallbackOffer() throws Exception {
        WearCallService.State binding = new WearCallService.State(
            WearCallService.Phase.CONNECTING, "phone-1", "sess-1", "Work", "call-1", false, false, "");
        long nowWall = 1_797_687_583_000L;
        List<String> paths = new ArrayList<>();
        List<JSONObject> bodies = new ArrayList<>();
        AtomicReference<BiConsumer<JSONObject, Exception>> pendingWarm = new AtomicReference<>();

        WristPeer peer = new WristPeer(null, null, binding, new WristPeer.Listener() {
            @Override public void connected() {}
            @Override public void finished(String error) {}
        }, () -> 1_000L, () -> nowWall, (path, body, timeout, cb) -> {
            paths.add(path);
            bodies.add(body);
            if (WearProtocol.WARM_OFFER.equals(path)) {
                pendingWarm.set(cb);
            }
        }, null);

        peer.sendWarmOffer(AUDIO_ONLY_SDP);
        // Activate while WARM_OFFER is still in flight.
        assertTrue(peer.activateWarm());
        // Reply matches binding and has a ticketId, but expiresAtMs is missing/zero -> rejected -> fallback OFFER.
        pendingWarm.get().accept(new JSONObject()
            .put("sessionId", "sess-1")
            .put("callId", "call-1")
            .put("sdp", AUDIO_ONLY_SDP)
            .put("ticketId", "ticket_rejected")
            .put("expiresAtMs", 0L), null);

        assertEquals(List.of(WearProtocol.WARM_OFFER, WearProtocol.END, WearProtocol.OFFER), paths);
        assertEquals("ticket_rejected", bodies.get(1).getString("ticketId"));
        assertTrue(bodies.get(1).optBoolean("warmTicketOnly", false));
        assertEquals(AUDIO_ONLY_SDP, bodies.get(2).getString("sdp"));
        // Normal end() does NOT set warmTicketOnly so active fallback call tears down cleanly.
        assertFalse(WristPeer.buildEndRequest("sess-1", "call-1", "ticket_ok").optBoolean("warmTicketOnly", false));
    }

    @Test public void serviceAdoptsReadySlotOnceAndWaitsForWarmActivation() throws Exception {
        WearCallService.State binding = new WearCallService.State(
            WearCallService.Phase.CONNECTING, "phone-1", "sess-1", "Work", "call-1", false, false, "");
        AtomicLong elapsed = new AtomicLong(1_000L);
        long nowWall = 1_797_687_583_000L;
        List<String> paths = new ArrayList<>();
        List<JSONObject> bodies = new ArrayList<>();
        List<String> events = new ArrayList<>();
        AtomicReference<BiConsumer<JSONObject, Exception>> pendingActivate = new AtomicReference<>();

        WristPeer peer = new WristPeer(null, null, binding, new WristPeer.Listener() {
            @Override public void connected() { events.add("connected"); }
            @Override public void finished(String error) { events.add("finished:" + error); }
        }, elapsed::get, () -> nowWall, (path, body, timeout, cb) -> {
            paths.add(path);
            bodies.add(body);
            if (WearProtocol.WARM_OFFER.equals(path)) {
                try {
                    cb.accept(new JSONObject()
                        .put("sessionId", "sess-1")
                        .put("callId", "call-1")
                        .put("sdp", AUDIO_ONLY_SDP)
                        .put("ticketId", "ticket_watch_1")
                        .put("expiresAtMs", nowWall + 18_000_000L), null);
                } catch (Exception e) {
                    throw new RuntimeException(e);
                }
            } else if (WearProtocol.WARM_ACTIVATE.equals(path)) {
                pendingActivate.set(cb);
            }
        }, null) {
            @Override protected boolean attachDeferredMicrophone() {
                events.add("attached");
                return true;
            }
        };

        WearCallService.WarmSlot slot = new WearCallService.WarmSlot();
        slot.put(binding, peer, () -> {});
        peer.mark("offerReady");
        peer.sendWarmOffer(AUDIO_ONLY_SDP);
        assertEquals("call-1", slot.readyId("phone-1", "sess-1"));
        assertEquals(List.of(WearProtocol.WARM_OFFER), paths);
        assertFalse(binding.microphoneEnabled());
        WristPeer.Listener live = new WristPeer.Listener() {
            @Override public void connected() { events.add("connected"); }
            @Override public void finished(String error) { events.add("failed"); }
        };
        elapsed.set(5_000L);
        assertEquals(peer, slot.take(binding, live));
        assertNull(slot.take(binding, live));
        assertTrue(peer.activateWarm());
        elapsed.set(5_020L);
        peer.mark("answerApplied");
        elapsed.set(5_210L);
        peer.mark("channelOpen");
        elapsed.set(5_320L);
        peer.onText("{\"type\":\"session.started\",\"session\":{\"id\":\"sess_oai_watch_1\"}}");

        // Must NOT fire connected() until phone confirms WARM_ACTIVATED.
        assertEquals(List.of(), events);
        assertEquals(List.of(WearProtocol.WARM_OFFER, WearProtocol.WARM_ACTIVATE), paths);
        JSONObject activateReq = bodies.get(1);
        assertEquals("sess-1", activateReq.getString("sessionId"));
        assertEquals("call-1", activateReq.getString("callId"));
        assertEquals("ticket_watch_1", activateReq.getString("ticketId"));
        assertEquals("sess_oai_watch_1", activateReq.getString("providerSessionId"));
        assertTrue(activateReq.getBoolean("audioOnly"));

        // Phone completes sideband handoff and replies WARM_ACTIVATED.
        pendingActivate.get().accept(new JSONObject()
            .put("type", "WARM_ACTIVATED")
            .put("ok", true)
            .put("sessionId", "sess-1")
            .put("callId", "call-1")
            .put("ticketId", "ticket_watch_1")
            .put("providerSessionId", "sess_oai_watch_1")
            .put("connectMode", "instant_connect")
            .put("ticketAgeMs", 4_000L)
            .put("refreshedCount", 0), null);

        assertEquals(List.of("attached", "connected"), events);
        WristPeer.LatencySnapshot latency = peer.currentLatency();
        assertEquals(WristPeer.ConnectMode.INSTANT_CONNECT, latency.connectMode);
        assertEquals(Long.valueOf(320L), latency.tapToSessionStartedMs());
        assertEquals(Long.valueOf(4_000L), latency.ticketAgeMs);
        assertEquals(4_000L, latency.toJson().getLong("ticketAgeMs"));

        // Normal hangup after activation sends a single full END.
        peer.end();
        assertEquals(List.of(WearProtocol.WARM_OFFER, WearProtocol.WARM_ACTIVATE, WearProtocol.END), paths);
        assertFalse(bodies.get(2).optBoolean("warmTicketOnly", false));
    }

    @Test public void warmActivateFallbackTransitionsToDirectOfferWithoutDoubleEnding() throws Exception {
        WearCallService.State binding = new WearCallService.State(
            WearCallService.Phase.CONNECTING, "phone-1", "sess-1", "Work", "call-1", false, false, "");
        long nowWall = 1_797_687_583_000L;
        List<String> paths = new ArrayList<>();
        List<JSONObject> bodies = new ArrayList<>();
        List<String> events = new ArrayList<>();

        WristPeer peer = new WristPeer(null, null, binding, new WristPeer.Listener() {
            @Override public void connected() { events.add("connected"); }
            @Override public void finished(String error) { events.add("finished:" + error); }
        }, () -> 1_000L, () -> nowWall, (path, body, timeout, cb) -> {
            paths.add(path);
            bodies.add(body);
            try {
                if (WearProtocol.WARM_OFFER.equals(path)) {
                    cb.accept(new JSONObject()
                        .put("sessionId", "sess-1")
                        .put("callId", "call-1")
                        .put("sdp", AUDIO_ONLY_SDP)
                        .put("ticketId", "ticket_fallback_1")
                        .put("expiresAtMs", nowWall + 18_000_000L), null);
                } else if (WearProtocol.WARM_ACTIVATE.equals(path)) {
                    cb.accept(new JSONObject()
                        .put("ok", false)
                        .put("sessionId", "sess-1")
                        .put("callId", "call-1")
                        .put("ticketId", "ticket_fallback_1")
                        .put("connectMode", "instant_connect_fallback")
                        .put("fallbackReason", "config_mismatch"), null);
                }
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
        }, null);

        peer.sendWarmOffer(AUDIO_ONLY_SDP);
        assertTrue(peer.activateWarm());
        peer.onText("{\"type\":\"session.started\",\"session\":{\"id\":\"sess_oai_fallback\"}}");

        // Must fall back directly to audio-only OFFER with NO intermediate END (no double-end!).
        assertEquals(List.of(WearProtocol.WARM_OFFER, WearProtocol.WARM_ACTIVATE, WearProtocol.OFFER), paths);
        assertEquals(AUDIO_ONLY_SDP, bodies.get(2).getString("sdp"));
        assertTrue(WristPeer.isAudioOnlySdp(bodies.get(2).getString("sdp")));
        assertEquals(WristPeer.ConnectMode.INSTANT_CONNECT_FALLBACK, peer.currentLatency().connectMode);
        assertEquals("config_mismatch", peer.currentLatency().fallbackReason);
        assertEquals(List.of(), events);

        // Subsequent session.started on direct OFFER connects normally.
        peer.onText("{\"type\":\"session.started\"}");
        assertEquals(List.of("connected"), events);

        // Ending the active fallback call sends exactly one END.
        peer.end();
        assertEquals(List.of(
            WearProtocol.WARM_OFFER,
            WearProtocol.WARM_ACTIVATE,
            WearProtocol.OFFER,
            WearProtocol.END
        ), paths);
        assertFalse(bodies.get(3).optBoolean("warmTicketOnly", false));
    }

    @Test public void concurrentEndDuringInFlightWarmActivatePreventsLeakAndDoubleEnd() throws Exception {
        WearCallService.State binding = new WearCallService.State(
            WearCallService.Phase.CONNECTING, "phone-1", "sess-1", "Work", "call-1", false, false, "");
        long nowWall = 1_797_687_583_000L;

        // Case 1: end() runs while WARM_ACTIVATE is in flight, then phone replies ok:true -> sends END to retire live call.
        List<String> pathsOkRace = new ArrayList<>();
        List<JSONObject> bodiesOkRace = new ArrayList<>();
        AtomicReference<BiConsumer<JSONObject, Exception>> pendingOk = new AtomicReference<>();
        WristPeer peerOkRace = new WristPeer(null, null, binding, new WristPeer.Listener() {
            @Override public void connected() { fail("Ended peer must not connect"); }
            @Override public void finished(String error) {}
        }, () -> 1_000L, () -> nowWall, (path, body, timeout, cb) -> {
            pathsOkRace.add(path);
            bodiesOkRace.add(body);
            if (WearProtocol.WARM_OFFER.equals(path)) {
                try {
                    cb.accept(new JSONObject()
                        .put("sessionId", "sess-1")
                        .put("callId", "call-1")
                        .put("sdp", AUDIO_ONLY_SDP)
                        .put("ticketId", "ticket_race_ok")
                        .put("expiresAtMs", nowWall + 18_000_000L), null);
                } catch (Exception e) {
                    throw new RuntimeException(e);
                }
            } else if (WearProtocol.WARM_ACTIVATE.equals(path)) {
                pendingOk.set(cb);
            }
        }, null);

        peerOkRace.sendWarmOffer(AUDIO_ONLY_SDP);
        assertTrue(peerOkRace.activateWarm());
        peerOkRace.onText("{\"type\":\"session.started\",\"session\":{\"id\":\"sess_race_1\"}}");
        peerOkRace.end();
        assertEquals(List.of(WearProtocol.WARM_OFFER, WearProtocol.WARM_ACTIVATE, WearProtocol.END), pathsOkRace);
        pendingOk.get().accept(new JSONObject()
            .put("type", "WARM_ACTIVATED")
            .put("ok", true)
            .put("sessionId", "sess-1")
            .put("callId", "call-1")
            .put("ticketId", "ticket_race_ok")
            .put("providerSessionId", "sess_race_1"), null);
        // Late ok:true after end() dispatches a compensating full END so the activated daemon call cannot leak.
        assertEquals(List.of(
            WearProtocol.WARM_OFFER,
            WearProtocol.WARM_ACTIVATE,
            WearProtocol.END,
            WearProtocol.END
        ), pathsOkRace);
        assertFalse(bodiesOkRace.get(3).optBoolean("warmTicketOnly", false));

        // Case 2: end() runs while WARM_ACTIVATE is in flight, then phone replies ok:false -> NO second END and NO fallback OFFER.
        List<String> pathsFallbackRace = new ArrayList<>();
        AtomicReference<BiConsumer<JSONObject, Exception>> pendingFallback = new AtomicReference<>();
        WristPeer peerFallbackRace = new WristPeer(null, null, binding, new WristPeer.Listener() {
            @Override public void connected() { fail("Ended peer must not connect"); }
            @Override public void finished(String error) {}
        }, () -> 1_000L, () -> nowWall, (path, body, timeout, cb) -> {
            pathsFallbackRace.add(path);
            if (WearProtocol.WARM_OFFER.equals(path)) {
                try {
                    cb.accept(new JSONObject()
                        .put("sessionId", "sess-1")
                        .put("callId", "call-1")
                        .put("sdp", AUDIO_ONLY_SDP)
                        .put("ticketId", "ticket_race_fb")
                        .put("expiresAtMs", nowWall + 18_000_000L), null);
                } catch (Exception e) {
                    throw new RuntimeException(e);
                }
            } else if (WearProtocol.WARM_ACTIVATE.equals(path)) {
                pendingFallback.set(cb);
            }
        }, null);

        peerFallbackRace.sendWarmOffer(AUDIO_ONLY_SDP);
        assertTrue(peerFallbackRace.activateWarm());
        peerFallbackRace.onText("{\"type\":\"session.started\",\"session\":{\"id\":\"sess_race_2\"}}");
        peerFallbackRace.end();
        pendingFallback.get().accept(new JSONObject()
            .put("ok", false)
            .put("sessionId", "sess-1")
            .put("callId", "call-1")
            .put("ticketId", "ticket_race_fb")
            .put("fallbackReason", "expired"), null);
        assertEquals(List.of(WearProtocol.WARM_OFFER, WearProtocol.WARM_ACTIVATE, WearProtocol.END), pathsFallbackRace);
    }

    @Test public void ownerDrivenWarmActivateFallbackAbandonsWithoutDoubleEndOrStaleOffer() throws Exception {
        WearCallService.State binding = new WearCallService.State(
            WearCallService.Phase.CONNECTING, "phone-1", "sess-1", "Work", "call-1", false, false, "");
        long nowWall = 1_797_687_583_000L;
        List<String> paths = new ArrayList<>();
        List<String> fallbacks = new ArrayList<>();
        AtomicReference<WristPeer> peerRef = new AtomicReference<>();

        WristPeer peer = new WristPeer(null, null, binding, new WristPeer.Listener() {
            @Override public void connected() {}
            @Override public void finished(String error) {}
            @Override public boolean onWarmActivateFallback(String reason) {
                fallbacks.add(reason);
                peerRef.get().abandonWithoutPhoneEnd();
                return true;
            }
        }, () -> 1_000L, () -> nowWall, (path, body, timeout, cb) -> {
            paths.add(path);
            try {
                if (WearProtocol.WARM_OFFER.equals(path)) {
                    cb.accept(new JSONObject()
                        .put("sessionId", "sess-1")
                        .put("callId", "call-1")
                        .put("sdp", AUDIO_ONLY_SDP)
                        .put("ticketId", "ticket_owner_fb")
                        .put("expiresAtMs", nowWall + 18_000_000L), null);
                } else if (WearProtocol.WARM_ACTIVATE.equals(path)) {
                    cb.accept(new JSONObject()
                        .put("ok", false)
                        .put("sessionId", "sess-1")
                        .put("callId", "call-1")
                        .put("ticketId", "ticket_owner_fb")
                        .put("fallbackReason", "ticket_expired"), null);
                }
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
        }, null);
        peerRef.set(peer);

        peer.sendWarmOffer(AUDIO_ONLY_SDP);
        assertTrue(peer.activateWarm());
        peer.onText("{\"type\":\"session.started\",\"session\":{\"id\":\"sess_owner_fb\"}}");

        assertEquals(List.of("ticket_expired"), fallbacks);
        assertEquals(List.of(WearProtocol.WARM_OFFER, WearProtocol.WARM_ACTIVATE), paths);
        // Calling end() on an already-abandoned peer is a no-op (never sends END).
        peer.end();
        assertEquals(List.of(WearProtocol.WARM_OFFER, WearProtocol.WARM_ACTIVATE), paths);
    }

    @Test public void invalidAcknowledgmentOrUnavailableSenderEndsOriginalCallWithoutConnecting() throws Exception {
        for (String outcome : List.of("missing", "string", "wrong", "no-peer", "sender-rejected")) {
            WearCallService.State warm = new WearCallService.State(
                WearCallService.Phase.CONNECTING, "phone", "thread", "Work", "old-call", false, false, "");
            List<String> events = new ArrayList<>();
            JSONObject reply = new JSONObject().put("sessionId", "thread").put("callId", "old-call")
                .put("providerSessionId", outcome.equals("wrong") ? "wrong" : "sess_old");
            if (!outcome.equals("missing")) reply.put("ok", outcome.equals("string") ? "true" : Boolean.TRUE);
            WristPeer peer = new WristPeer(null, null, warm, new WristPeer.Listener() {
                @Override public void connected() { fail("Cannot connect without confirmed audio"); }
                @Override public void finished(String error) { events.add("finished"); }
                @Override public boolean onWarmActivateFallback(String reason) {
                    events.add("fallback");
                    return true;
                }
            }, () -> 100L, () -> 1000L, (path, body, timeout, cb) -> {
                if (WearProtocol.WARM_ACTIVATE.equals(path)) cb.accept(reply, null);
                else {
                    assertEquals(WearProtocol.END, path);
                    assertEquals("old-call", body.optString("callId"));
                    assertFalse(body.optBoolean("warmTicketOnly"));
                    events.add("end");
                }
            }, null) {
                @Override protected boolean attachDeferredMicrophone() {
                    if (outcome.equals("no-peer")) return super.attachDeferredMicrophone();
                    assertEquals("sender-rejected", outcome);
                    return false;
                }
            };
            peer.cacheWarmTicketForTest(new WristPeer.WarmTicket(AUDIO_ONLY_SDP, "ticket_1", 100000L));
            assertTrue(peer.activateWarm());
            peer.onText("{\"type\":\"session.started\",\"session\":{\"id\":\"sess_old\"}}");
            peer.end();
            boolean attachmentFailed = outcome.equals("no-peer") || outcome.equals("sender-rejected");
            assertEquals(List.of("end", attachmentFailed ? "finished" : "fallback"), events);
        }
    }

    @Test public void serviceTimeoutFallbackRetiresAmbiguousBindingBeforeDirectRetry() {
        WearCallService.State warm = new WearCallService.State(
            WearCallService.Phase.CONNECTING, "phone", "thread", "Work", "old-call", false, true, "");
        List<String> paths = new ArrayList<>();
        AtomicReference<WearCallService.State> direct = new AtomicReference<>();
        WristPeer peer = new WristPeer(null, null, warm, new WristPeer.Listener() {
            @Override public void connected() { throw new AssertionError(); }
            @Override public void finished(String error) { throw new AssertionError(error); }
            @Override public boolean onWarmActivateFallback(String reason) {
                assertEquals("warm_activate_failed", reason);
                direct.set(WearCallService.fallbackBinding(warm));
                return true;
            }
        }, () -> 100L, () -> 1000L, (path, body, timeout, cb) -> {
            paths.add(path);
            if (WearProtocol.WARM_ACTIVATE.equals(path)) {
                assertEquals(20, timeout);
                cb.accept(null, new java.util.concurrent.TimeoutException());
            } else {
                assertEquals("old-call", body.optString("callId"));
                assertFalse(body.optBoolean("warmTicketOnly"));
            }
        }, null);
        peer.cacheWarmTicketForTest(new WristPeer.WarmTicket(AUDIO_ONLY_SDP, "ticket_1", 100000L));
        assertTrue(peer.activateWarm());
        peer.onText("{\"type\":\"session.started\",\"session\":{\"id\":\"sess_old\"}}");
        assertEquals(List.of(WearProtocol.WARM_ACTIVATE, WearProtocol.END), paths);
        assertEquals(warm.sessionId, direct.get().sessionId);
        assertEquals(warm.nodeId, direct.get().nodeId);
        assertFalse(warm.callId.equals(direct.get().callId));
        assertTrue(direct.get().interrupted);
        assertFalse(direct.get().microphoneEnabled());
    }
    @Test public void warmActivateValidatesProviderSessionIdAndRejectsMissingOrMalformedIds() throws Exception {
        assertEquals("sess_abc-123",
            WristPeer.extractProviderSessionId(new JSONObject("{\"type\":\"session.started\",\"session\":{\"id\":\"sess_abc-123\"}}")));
        assertNull(WristPeer.extractProviderSessionId(new JSONObject("{\"type\":\"session.started\",\"session\":{\"id\":\"../bad\"}}")));
        assertNull(WristPeer.extractProviderSessionId(new JSONObject("{\"type\":\"session.started\"}")));
        assertNull(WristPeer.extractProviderSessionId(new JSONObject("{\"type\":\"other\",\"session\":{\"id\":\"sess_abc\"}}")));

        JSONObject req = WristPeer.buildWarmActivateRequest("sess-1", "call-1", "tkt_1", "sess_p1");
        assertEquals("sess-1", req.getString("sessionId"));
        assertEquals("call-1", req.getString("callId"));
        assertEquals("tkt_1", req.getString("ticketId"));
        assertEquals("sess_p1", req.getString("providerSessionId"));
        assertTrue(req.getBoolean("audioOnly"));

        try {
            WristPeer.buildWarmActivateRequest("sess-1", "call-1", "../bad", "sess_p1");
            fail("Expected invalid ticketId to throw");
        } catch (IllegalArgumentException expected) {
            assertTrue(expected.getMessage().contains("ticket"));
        }
        try {
            WristPeer.buildWarmActivateRequest("sess-1", "call-1", "tkt_1", "bad/id");
            fail("Expected invalid providerSessionId to throw");
        } catch (IllegalArgumentException expected) {
            assertTrue(expected.getMessage().contains("provider"));
        }
    }
}
