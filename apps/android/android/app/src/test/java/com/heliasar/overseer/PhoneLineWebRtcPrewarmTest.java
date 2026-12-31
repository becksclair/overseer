package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONObject;
import org.junit.Test;

public final class PhoneLineWebRtcPrewarmTest {
    @Test
    public void prewarmStartsOnRingingEnforcesStrictActiveMediaGateAndOpensImmediatelyOnActive() {
        var gate = new PhoneLineNativeWebRtcSession.MediaGate();

        // Initially IDLE: strict closed gate.
        assertEquals(PhoneLineNativeWebRtcSession.MediaGate.Phase.IDLE, gate.phase());
        assertTrue(gate.isTxMuted());
        assertTrue(gate.isRxMuted());
        assertFalse(gate.isMediaGateOpen());
        assertFalse(gate.telephonyAudioOpened());
        assertFalse(gate.allowCaptureToModel());
        assertFalse(gate.allowPlaybackToTelephony());

        // RINGING -> begin local-only prewarm (MUST NOT permit POST /v1/openai/calls yet!).
        assertTrue(gate.beginPrewarm(10_000L));
        assertEquals(PhoneLineNativeWebRtcSession.MediaGate.Phase.PREWARMING_SIGNALING, gate.phase());
        assertTrue(gate.isTxMuted());
        assertTrue(gate.isRxMuted());
        assertFalse(gate.isMediaGateOpen());
        assertFalse("POST /v1/openai/calls must NOT be permitted during RINGING prewarm", gate.canSubmitOpenAiCall());
        assertFalse(gate.markOpenAiCallSubmitted());
        assertFalse(gate.openAiCallSubmitted());
        assertFalse("Telephony audio must NOT open before ACTIVE", gate.markTelephonyAudioOpened());

        // 100% of TX (capture -> model) and RX (model -> telephony) frames dropped while prewarming.
        for (int i = 0; i < 5; i++) {
            assertFalse(gate.allowCaptureToModel());
            assertFalse(gate.allowPlaybackToTelephony());
        }
        assertEquals(5L, gate.droppedPreActiveCaptureFrames());
        assertEquals(5L, gate.droppedPreActivePlaybackFrames());
        assertEquals(0L, gate.forwardedCaptureFrames());
        assertEquals(0L, gate.forwardedPlaybackFrames());

        // Local SDP offer & ICE ready during RINGING -> STILL strictly barred from POST /v1/openai/calls & muted!
        assertTrue(gate.markSignalingReady(10_240L));
        assertEquals(
            PhoneLineNativeWebRtcSession.MediaGate.Phase.PREWARMED_WAITING_ACTIVE,
            gate.phase()
        );
        assertEquals(Long.valueOf(240L), gate.ringToPrewarmReadyMs());
        assertFalse("POST /v1/openai/calls must remain blocked until cellular ACTIVE", gate.canSubmitOpenAiCall());
        assertFalse(gate.markOpenAiCallSubmitted());
        assertFalse(gate.openAiCallSubmitted());
        assertTrue(gate.isTxMuted());
        assertTrue(gate.isRxMuted());
        assertFalse(gate.allowCaptureToModel());
        assertFalse(gate.allowPlaybackToTelephony());
        assertEquals(6L, gate.droppedPreActiveCaptureFrames());
        assertEquals(6L, gate.droppedPreActivePlaybackFrames());
        assertFalse(gate.telephonyAudioOpened());

        // Cellular call transitions strictly to ACTIVE -> NOW permits POST /v1/openai/calls once!
        assertTrue(gate.onCellularActiveRequested(12_000L));
        assertEquals(PhoneLineNativeWebRtcSession.MediaGate.Phase.ACTIVE_SIGNALING, gate.phase());
        assertTrue(gate.canSubmitOpenAiCall());
        assertTrue(gate.markOpenAiCallSubmitted());
        assertTrue(gate.openAiCallSubmitted());
        assertFalse("Duplicate POST /v1/openai/calls must be prevented", gate.markOpenAiCallSubmitted());
        // Media remains muted until duplex pipes & remote answer complete openMediaOnActive.
        assertFalse(gate.allowCaptureToModel());
        assertFalse(gate.allowPlaybackToTelephony());

        assertTrue(gate.openMediaOnActive(12_000L, 12_009L));
        assertEquals(PhoneLineNativeWebRtcSession.MediaGate.Phase.ACTIVE_MEDIA_OPEN, gate.phase());
        assertTrue(gate.isMediaGateOpen());
        assertFalse(gate.isTxMuted());
        assertFalse(gate.isRxMuted());
        assertEquals(Long.valueOf(9L), gate.activeToMediaGateOpenMs());
        assertTrue(gate.markTelephonyAudioOpened());
        assertTrue(gate.telephonyAudioOpened());

        // Now capture and playback frames flow normally.
        assertTrue(gate.allowCaptureToModel());
        assertTrue(gate.allowPlaybackToTelephony());
        assertEquals(1L, gate.forwardedCaptureFrames());
        assertEquals(1L, gate.forwardedPlaybackFrames());

    }

    @Test
    public void abortingPrewarmOnMissedRejectedOrTakeOverNeverOpensTelephonyAudio() {
        var gate = new PhoneLineNativeWebRtcSession.MediaGate();
        assertTrue(gate.beginPrewarm(20_000L));
        assertTrue(gate.markSignalingReady(20_190L));

        // Frames arriving before abort are dropped cleanly.
        assertFalse(gate.allowCaptureToModel());
        assertFalse(gate.allowPlaybackToTelephony());

        // Call missed / rejected / taken over before ACTIVE -> cleanly abort!
        assertTrue(gate.abortBeforeActive("cellular_ended_before_active"));
        assertEquals(PhoneLineNativeWebRtcSession.MediaGate.Phase.ABORTED, gate.phase());
        assertEquals("cellular_ended_before_active", gate.abortReason());
        assertFalse(gate.isMediaGateOpen());
        assertTrue(gate.isTxMuted());
        assertTrue(gate.isRxMuted());
        assertFalse(gate.telephonyAudioOpened());
        assertEquals(0L, gate.forwardedCaptureFrames());
        assertEquals(0L, gate.forwardedPlaybackFrames());

        // Late ACTIVE attempt on an aborted gate MUST fail closed and never submit OpenAI call or open media!
        assertFalse(gate.openAiCallSubmitted());
        assertFalse(gate.onCellularActiveRequested(21_000L));
        assertFalse(gate.canSubmitOpenAiCall());
        assertFalse(gate.openMediaOnActive(21_000L));
        assertFalse(gate.markTelephonyAudioOpened());
        assertFalse(gate.allowCaptureToModel());
        assertFalse(gate.allowPlaybackToTelephony());
        assertFalse(gate.telephonyAudioOpened());
    }

    @Test
    public void controllerPrewarmPlannerPromotesOnActiveAbortsOnMissedAndBlocksOnRoleConflict() {
        // 1. RINGING starts signaling-only prewarm.
        var ringAction = PhoneLineCallController.planPrewarmTransition(
            PhoneLineCallState.STATE_RINGING,
            "call-1",
            null,
            false,
            null,
            null,
            false
        );
        assertTrue(ringAction.startPrewarm());
        assertFalse(ringAction.promotePrewarmToActive());
        assertFalse(ringAction.abortPrewarm());

        // 2. ACTIVE with matching prewarmed session promotes it without starting a duplicate.
        var activeAction = PhoneLineCallController.planPrewarmTransition(
            PhoneLineCallState.STATE_ACTIVE,
            "call-1",
            "call-1",
            true,
            null,
            null,
            false
        );
        assertFalse(activeAction.startPrewarm());
        assertTrue(activeAction.promotePrewarmToActive());
        assertFalse(activeAction.abortPrewarm());

        // 3. ENDED before ACTIVE aborts prewarm cleanly.
        var missedAction = PhoneLineCallController.planPrewarmTransition(
            PhoneLineCallState.STATE_ENDED,
            "call-1",
            "call-1",
            true,
            null,
            null,
            false
        );
        assertFalse(missedAction.startPrewarm());
        assertFalse(missedAction.promotePrewarmToActive());
        assertTrue(missedAction.abortPrewarm());
        assertEquals("cellular_ended_before_active", missedAction.abortReason());

        // 4. Role conflict aborts any prewarm and blocks new prewarm.
        var conflictAction = PhoneLineCallController.planPrewarmTransition(
            PhoneLineCallState.STATE_RINGING,
            "call-2",
            "call-1",
            true,
            null,
            null,
            true
        );
        assertFalse(conflictAction.startPrewarm());
        assertTrue(conflictAction.abortPrewarm());
        assertEquals("role_conflict", conflictAction.abortReason());
    }

    @Test
    public void dialAcknowledgementCarriesTheCompanionCallId() throws Exception {
        PhoneLineCallController.CommandOutcome result = PhoneLineCallController.CommandOutcome.success("companion-1");
        assertEquals("companion-1", PhoneLineDaemonTransport.buildControlAck("dial", "place_call", result).getString("callId"));
        assertFalse(PhoneLineDaemonTransport.buildControlAck("end", "end_call", result).has("callId"));
    }

    @Test
    public void controlStartIdentifiesTheNativeCallBeforeMediaConnects() throws Exception {
        JSONObject start = PhoneLineNativeWebRtcSession.buildControlStart(
            "phone-line-native-abc", "in-1", "+34960000000", PhoneLineCallState.DIRECTION_INBOUND
        );
        assertEquals("in-1", start.getString("nativePhoneCallId"));
        assertEquals("inbound", start.getString("callDirection"));
        assertEquals("phone_call", start.getString("sessionChannel"));
        assertEquals("+34960000000", start.getString("callerNumber"));
    }

    @Test
    public void lostControlConnectionGoesOnWithTheSameCall() throws Exception {
        JSONObject resume = PhoneLineNativeWebRtcSession.buildControlResume(
            "phone-line-native-abc", 7, PhoneLineCallState.DIRECTION_OUTBOUND
        );
        assertEquals("resume", resume.getString("type"));
        assertEquals("phone-line-native-abc", resume.getString("sessionId"));
        assertEquals(7, resume.getInt("afterSequence"));
        assertEquals("phone_call", resume.getString("sessionChannel"));
        assertEquals("outbound", resume.getString("callDirection"));
        assertEquals(1, resume.getInt("callUnderway"));
    }

    @Test
    public void openAiCallCreatePayloadLeavesRecordingToDaemon() throws Exception {
        JSONObject payload = PhoneLineNativeWebRtcSession.buildOpenAiCallCreatePayload(
            "phone-line-native-abc",
            3,
            "v=0\r\ns=offer\r\n",
            "+34669910242",
            PhoneLineCallState.DIRECTION_INBOUND
        );

        assertEquals("phone-line-native-abc", payload.getString("sessionId"));
        assertEquals(3, payload.getInt("connectionEpoch"));
        assertEquals("phone_call", payload.getString("sessionChannel"));
        assertEquals("inbound", payload.getString("callDirection"));
        assertEquals("+34669910242", payload.getString("callerNumber"));
        assertFalse(payload.has("recordCalls"));
        assertNull(payload.opt("audioData"));
    }

    @Test
    public void offerActivationHandoffTransitionsMediaGateBeforePublishingActivationUnderConcurrency()
            throws Exception {
        for (int i = 0; i < 400; i++) {
            Object stateLock = new Object();
            var gate = new PhoneLineNativeWebRtcSession.MediaGate();
            gate.beginPrewarm(10_000L);
            var handoff = new PhoneLineNativeWebRtcSession.OfferActivationHandoff(stateLock, gate);
            var closed = new java.util.concurrent.atomic.AtomicBoolean(false);
            var startLatch = new java.util.concurrent.CountDownLatch(1);
            var submittedCount = new java.util.concurrent.atomic.AtomicInteger(0);
            var strandedCount = new java.util.concurrent.atomic.AtomicInteger(0);

            Thread offerThread = new Thread(() -> {
                try {
                    startLatch.await();
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    return;
                }
                if (handoff.onLocalOfferReady("v=0\r\ns=offer\r\n", 10_150L, closed)) {
                    if (gate.markOpenAiCallSubmitted()) {
                        submittedCount.incrementAndGet();
                    } else {
                        strandedCount.incrementAndGet();
                    }
                }
            });

            Thread activeThread = new Thread(() -> {
                try {
                    startLatch.await();
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    return;
                }
                String offer = handoff.onCellularActive(10_200L, closed);
                if (offer != null) {
                    if (gate.markOpenAiCallSubmitted()) {
                        submittedCount.incrementAndGet();
                    } else {
                        strandedCount.incrementAndGet();
                    }
                }
            });

            offerThread.start();
            activeThread.start();
            startLatch.countDown();
            offerThread.join(2_000L);
            activeThread.join(2_000L);

            assertEquals("Iteration " + i + " must never strand OpenAI call submission", 0, strandedCount.get());
            assertEquals("Iteration " + i + " must submit OpenAI call exactly once", 1, submittedCount.get());
            assertTrue("Iteration " + i + " must mark openAiCallSubmitted=true", gate.openAiCallSubmitted());
        }
    }

    @Test
    public void nothingPassesInEitherDirectionWhileTheCallIsOnHold() throws Exception {
        var gate = new PhoneLineNativeWebRtcSession.MediaGate();
        assertTrue(gate.openMediaOnActive(1_000L));
        assertFalse(gate.setOnHold(false));

        assertTrue(gate.setOnHold(true));
        assertFalse(gate.setOnHold(true));
        assertFalse(gate.isMediaGateOpen());
        assertFalse(gate.allowCaptureToModel());
        assertFalse(gate.allowPlaybackToTelephony());
        assertEquals(0L, gate.forwardedCaptureFrames());

        assertTrue(gate.setOnHold(false));
        assertTrue(gate.isMediaGateOpen());
        assertTrue(gate.allowCaptureToModel());
        assertTrue(gate.allowPlaybackToTelephony());

        // Media that is ready during a hold still waits for its end.
        var late = new PhoneLineNativeWebRtcSession.MediaGate();
        late.setOnHold(true);
        assertTrue(late.openMediaOnActive(1_000L));
        assertFalse(late.allowCaptureToModel());
        late.setOnHold(false);
        assertTrue(late.allowCaptureToModel());

        JSONObject held = PhoneLineNativeWebRtcSession.buildPhoneHold("phone-line-native-abc", 3, true);
        assertEquals("client.phone-hold", held.getString("type"));
        assertEquals("phone-line-native-abc", held.getString("sessionId"));
        assertEquals(3, held.getInt("connectionEpoch"));
        assertTrue(held.getBoolean("onHold"));
    }

    @Test
    public void whatWasOpenDuringAHoldIsNotUsedAfterIt() {
        var gate = new PhoneLineNativeWebRtcSession.MediaGate();
        gate.openMediaOnActive(1_000L);
        int opened = gate.holdChanges();
        assertTrue(gate.hasHadLineSince(opened));

        // Swapped there and back before anybody could put the pipes away.
        gate.setOnHold(true);
        int openedDuringHold = gate.holdChanges();
        assertFalse(gate.hasHadLineSince(opened));
        assertFalse(gate.hasHadLineSince(openedDuringHold));
        gate.setOnHold(false);
        assertFalse(gate.hasHadLineSince(opened));
        assertFalse(gate.hasHadLineSince(openedDuringHold));
        assertTrue(gate.hasHadLineSince(gate.holdChanges()));
    }

    @Test
    public void aHoldIsToldAsSoonAsSheListensAndOnlyOnce() {
        var news = new PhoneLineNativeWebRtcSession.HoldNews();
        assertFalse("it begins while her session is being made", news.isNews(true, false));
        assertTrue(news.isNews(true, true));
        assertFalse(news.isNews(true, true));
        assertTrue(news.isNews(false, true));
        assertFalse(news.isNews(false, true));

        var missed = new PhoneLineNativeWebRtcSession.HoldNews();
        assertFalse(missed.isNews(true, false));
        assertFalse("over before she took part", missed.isNews(false, true));
    }

    @Test
    public void theOwnersMicrophoneIsUnmutedWheneverTheAudioServiceDoesNotConfirmIt() {
        var microphone = new PhoneLineNativeWebRtcSession.BorrowedMicrophone();
        var unmuted = new AtomicInteger();
        microphone.giveBack(false, unmuted::incrementAndGet);
        assertEquals("it was never muted", 0, unmuted.get());

        microphone.take();
        microphone.giveBack(true, unmuted::incrementAndGet);
        microphone.giveBack(false, unmuted::incrementAndGet);
        assertEquals("the service dies after it gave it back", 0, unmuted.get());

        microphone.take();
        assertTrue(microphone.isTaken());
        microphone.giveBack(false, unmuted::incrementAndGet);
        microphone.giveBack(false, unmuted::incrementAndGet);
        assertEquals(1, unmuted.get());
        assertFalse(microphone.isTaken());
    }
}
