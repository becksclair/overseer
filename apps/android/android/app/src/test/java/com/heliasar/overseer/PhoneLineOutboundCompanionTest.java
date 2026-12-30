package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONObject;
import org.junit.Test;

public final class PhoneLineOutboundCompanionTest {
    private static final double[] LOW_FREQS = { 697.0, 770.0, 852.0, 941.0 };
    private static final double[] HIGH_FREQS = { 1209.0, 1336.0, 1477.0, 1633.0 };

    /** Exact Goertzel magnitude at target frequency (Hz) over steady-state interior of PCM16 buffer. */
    private static double goertzelMagnitude(short[] samples, int start, int end, int sampleRate, double targetHz) {
        int n = end - start;
        double k = (n * targetHz) / sampleRate;
        double omega = (2.0 * Math.PI * k) / n;
        double coeff = 2.0 * Math.cos(omega);
        double sPrev = 0.0;
        double sPrev2 = 0.0;
        for (int i = start; i < end; i++) {
            double s = (samples[i] / 32_768.0) + coeff * sPrev - sPrev2;
            sPrev2 = sPrev;
            sPrev = s;
        }
        double real = sPrev - sPrev2 * Math.cos(omega);
        double imag = sPrev2 * Math.sin(omega);
        return (2.0 * Math.hypot(real, imag)) / n;
    }

    @Test
    public void dtmfSynthesizerProducesExactQ23FrequenciesBalanceAndHeadroomForAllDigits() {
        int sampleRate = PhoneLineInBandDtmfSynthesizer.DEFAULT_SAMPLE_RATE;
        // Long enough for this analysis to tell neighbouring frequencies apart.
        int durationMs = 200;
        char[] digits = { '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '#' };

        for (char digit : digits) {
            PhoneLineInBandDtmfSynthesizer.FrequencyPair expected =
                PhoneLineInBandDtmfSynthesizer.frequenciesFor(digit);
            assertNotNull("Expected frequency pair for " + digit, expected);

            short[] pcm = PhoneLineInBandDtmfSynthesizer.synthesizeDigitPcm16(digit, sampleRate, durationMs);
            assertEquals((sampleRate * durationMs) / 1000, pcm.length);

            // Verify zero clipping and safe headroom (< 0.80 full scale).
            int peak = 0;
            for (short s : pcm) {
                int abs = Math.abs((int) s);
                if (abs > peak) peak = abs;
            }
            assertTrue("Peak amplitude too low for " + digit + ": " + peak, peak > 16_000);
            assertTrue("Peak amplitude exceeded headroom / clipped for " + digit + ": " + peak, peak < 26_000);

            // Verify click-free raised-cosine endpoints start and end near zero.
            assertEquals("First sample must start at zero for " + digit, 0, pcm[0]);
            assertTrue("Last sample must taper near zero for " + digit, Math.abs(pcm[pcm.length - 1]) < 40);

            // Analyze steady-state interior (skip 5 ms ramps on each end).
            int margin = (sampleRate * 5) / 1000;
            int start = margin;
            int end = pcm.length - margin;

            double bestLowHz = -1;
            double bestLowMag = -1;
            for (double f : LOW_FREQS) {
                double mag = goertzelMagnitude(pcm, start, end, sampleRate, f);
                if (mag > bestLowMag) {
                    bestLowMag = mag;
                    bestLowHz = f;
                }
            }
            double bestHighHz = -1;
            double bestHighMag = -1;
            for (double f : HIGH_FREQS) {
                double mag = goertzelMagnitude(pcm, start, end, sampleRate, f);
                if (mag > bestHighMag) {
                    bestHighMag = mag;
                    bestHighHz = f;
                }
            }

            assertEquals("Low-group frequency mismatch for " + digit, expected.lowHz(), bestLowHz, 0.01);
            assertEquals("High-group frequency mismatch for " + digit, expected.highHz(), bestHighHz, 0.01);

            double twistDb = 20.0 * Math.log10(bestHighMag / bestLowMag);
            assertEquals("Twist dB mismatch for " + digit, 0.0, twistDb, 0.25);

            // Verify out-of-band frequencies are strongly suppressed (>25 dB below primary).
            for (double f : LOW_FREQS) {
                if (Math.abs(f - expected.lowHz()) < 1.0) continue;
                double spurious = goertzelMagnitude(pcm, start, end, sampleRate, f);
                assertTrue("Spurious low freq " + f + " too strong for " + digit, spurious < bestLowMag * 0.05);
            }
            for (double f : HIGH_FREQS) {
                if (Math.abs(f - expected.highHz()) < 1.0) continue;
                double spurious = goertzelMagnitude(pcm, start, end, sampleRate, f);
                assertTrue("Spurious high freq " + f + " too strong for " + digit, spurious < bestHighMag * 0.05);
            }
        }
    }

    @Test
    public void dtmfSynthesizerHandlesPausesInterDigitGapsAndImmediateCancellation() {
        int sampleRate = 48_000;
        // "1,2" -> 100ms silence + 140ms tone + 1000ms wait (',') + 140ms tone + 60ms silence, in 10ms frames.
        List<byte[]> framesWithWait =
            PhoneLineInBandDtmfSynthesizer.synthesizeSequenceFrames("1,2", sampleRate, 140, 100);
        assertEquals(144, framesWithWait.size());
        assertEquals(960, framesWithWait.get(0).length);

        // Middle of the ',' wait (frame 50 = 500ms) must be pure digital silence.
        byte[] silenceFrame = framesWithWait.get(50);
        for (byte b : silenceFrame) {
            assertEquals(0, b);
        }

        // "12" with custom 120ms inter-digit pause -> 100ms + 140ms + 120ms + 140ms + 60ms.
        List<byte[]> framesTwoDigits =
            PhoneLineInBandDtmfSynthesizer.synthesizeSequenceFrames("12", sampleRate, 140, 120);
        assertEquals(56, framesTwoDigits.size());

        // Speech never touches a tone.
        for (int i = 0; i < 56; i++) {
            boolean silence = i < 10 || (i >= 24 && i < 36) || i >= 50;
            assertEquals("Frame " + i, silence, Arrays.equals(new byte[960], framesTwoDigits.get(i)));
        }

        // Mid-sequence cancellation stops cleanly after 5 frames and returns failure result.
        AtomicInteger emitted = new AtomicInteger(0);
        PhoneLineDtmfPlayer.Result cancelled = PhoneLineInBandDtmfSynthesizer.streamSequence(
            "1234",
            sampleRate,
            140,
            100,
            () -> emitted.get() >= 5,
            frame -> {
                emitted.incrementAndGet();
                return true;
            }
        );
        assertFalse(cancelled.ok());
        assertEquals(5, emitted.get());
        assertEquals("", cancelled.digitsSent());
        assertNotNull(cancelled.error());
    }

    @Test
    public void companionGuardStrictlyBlocksPersonalOutboundAndInboundCalls() {
        PhoneLineCompanionGuard guard = new PhoneLineCompanionGuard(60_000L);

        // 1. Unarmed manual personal outbound call -> DIALING, ALERTING, ACTIVE, DISCONNECTED all IGNORED.
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_DIALING, 0, 1_000L).action()
        );
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_ALERTING, 0, 2_000L).action()
        );
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_ACTIVE, 0, 3_000L).action()
        );
        assertFalse(guard.isOverseerOwnedActive());

        // 2. Unarmed inbound ringing & answered call -> IGNORED, and live personal call blocks arming!
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onPreciseCallState(PhoneLineCompanionGuard.PRECISE_INCOMING, 0, 0, 4_000L).action()
        );
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_ACTIVE, 0, 5_000L).action()
        );
        assertTrue(guard.isCellularCallCurrentlyLive());
        assertFalse(guard.armOutboundCall("companion-blocked", "+34912345678", 5_500L));
        assertEquals(PhoneLineCompanionGuard.Phase.IDLE, guard.phase());

        // End personal call cleanly back to IDLE before arming.
        guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_IDLE, 0, 6_000L);
        assertFalse(guard.isCellularCallCurrentlyLive());

        // 3. Even if armed, inbound ringing immediately disarms (ARMED -> IDLE) and NEVER attaches Marta.
        assertTrue(guard.armOutboundCall("companion-1", "+34912345678", 10_000L));
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onPreciseCallState(PhoneLineCompanionGuard.PRECISE_INCOMING, 0, 0, 10_500L).action()
        );
        assertEquals(PhoneLineCompanionGuard.Phase.IDLE, guard.phase());
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onPreciseCallState(
                0,
                PhoneLineCompanionGuard.PRECISE_ACTIVE,
                0,
                11_000L
            ).action()
        );
        assertFalse(guard.isOverseerOwnedActive());

        // Clear call and verify direct ARMED -> ACTIVE without DIALING/ALERTING is strictly disallowed!
        guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_IDLE, 0, 12_000L);
        assertTrue(guard.armOutboundCall("companion-2", "+34912345678", 12_500L));
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_ACTIVE, 0, 13_000L).action()
        );
        assertEquals(PhoneLineCompanionGuard.Phase.IDLE, guard.phase());
        assertFalse(guard.isOverseerOwnedActive());

        // 4. DISCONNECTED while ARMED disarms immediately!
        guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_IDLE, 0, 14_000L);
        assertTrue(guard.armOutboundCall("companion-3", "+34912345678", 14_500L));
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_DISCONNECTED, 0, 15_000L).action()
        );
        assertEquals(PhoneLineCompanionGuard.Phase.IDLE, guard.phase());

        // 5. Default arm window is 15s and stale expired arming token fails closed.
        assertEquals(15_000L, PhoneLineCompanionGuard.DEFAULT_ARM_WINDOW_MS);
        PhoneLineCompanionGuard defaultGuard = new PhoneLineCompanionGuard();
        assertTrue(defaultGuard.armOutboundCall("companion-4", "+34912345678", 10_000L));
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            defaultGuard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_DIALING, 0, 26_000L).action()
        );
        assertEquals(PhoneLineCompanionGuard.Phase.IDLE, defaultGuard.phase());
    }

    @Test
    public void companionGuardStartsNativeOnlyOnPreciseActiveNeverOnDialingOrAlerting() {
        PhoneLineCompanionGuard guard = new PhoneLineCompanionGuard(60_000L);
        guard.armOutboundCall("companion-7", "+34912345678", 1_000L);

        // Initial IDLE callback while Telecom is still launching is ignored without disarming.
        var initialIdle = guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_IDLE, 0, 1_100L);
        assertEquals(PhoneLineCompanionGuard.ActionType.IGNORE, initialIdle.action());
        assertEquals(PhoneLineCompanionGuard.Phase.ARMED, guard.phase());

        // DIALING & ALERTING report dialing only — NEVER start Marta/WebRTC!
        var dialing = guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_DIALING, 0, 1_500L);
        assertEquals(PhoneLineCompanionGuard.ActionType.REPORT_DIALING, dialing.action());
        assertEquals("companion-7", dialing.callId());
        assertEquals(PhoneLineCallState.STATE_DIALING, dialing.mappedCallState());
        assertFalse(guard.isOverseerOwnedActive());

        var alerting = guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_ALERTING, 0, 2_500L);
        assertEquals(PhoneLineCompanionGuard.ActionType.REPORT_DIALING, alerting.action());
        assertFalse(guard.isOverseerOwnedActive());

        // Exact ACTIVE transition starts native duplex!
        var active = guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_ACTIVE, 0, 5_000L);
        assertEquals(PhoneLineCompanionGuard.ActionType.START_NATIVE_DUPLEX, active.action());
        assertEquals("companion-7", active.callId());
        assertEquals("+34912345678", active.phoneNumber());
        assertEquals(PhoneLineCallState.STATE_ACTIVE, active.mappedCallState());
        assertTrue(guard.isOverseerOwnedActive());

        // Duplicate ACTIVE callback is ignored (no double-start).
        var duplicateActive = guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_ACTIVE, 0, 6_000L);
        assertEquals(PhoneLineCompanionGuard.ActionType.IGNORE, duplicateActive.action());

        // DISCONNECTING / DISCONNECTED stops duplex and resets to IDLE.
        var ended = guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_DISCONNECTED, 0, 9_000L);
        assertEquals(PhoneLineCompanionGuard.ActionType.STOP_AND_END, ended.action());
        assertEquals(PhoneLineCallState.STATE_ENDED, ended.mappedCallState());
        assertEquals(PhoneLineCompanionGuard.Phase.IDLE, guard.phase());
        assertFalse(guard.isOverseerOwnedActive());
    }

    @Test
    public void companionGuardTakeOverDetachesMartaAndPreventsReattachWhileCallStaysAlive() {
        PhoneLineCompanionGuard guard = new PhoneLineCompanionGuard(60_000L);
        guard.armOutboundCall("companion-9", "+34910001111", 1_000L);
        guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_DIALING, 0, 1_500L);
        var active = guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_ACTIVE, 0, 3_000L);
        assertEquals(PhoneLineCompanionGuard.ActionType.START_NATIVE_DUPLEX, active.action());

        // Owner taps Take Over: Marta drops, ownership cleared, cellular call stays alive.
        var outcome = guard.markTakenOver();
        assertTrue(outcome.hadOwnedCall());
        assertEquals("companion-9", outcome.callId());
        assertEquals(PhoneLineCompanionGuard.Phase.TAKEN_OVER, outcome.phase());
        assertFalse(guard.hasOverseerOwnedCall());
        assertFalse(guard.isOverseerOwnedActive());
        assertTrue(guard.hasActiveOrTakenOverCall());

        // Re-arming / new place_call is strictly blocked while TAKEN_OVER!
        assertFalse(guard.armOutboundCall("companion-10", "+34919999999", 4_000L));
        assertEquals(PhoneLineCompanionGuard.Phase.TAKEN_OVER, guard.phase());

        // Continued ACTIVE / HOLDING / DISCONNECTING events while owner talks directly MUST NOT
        // re-attach Marta OR clear TAKEN_OVER!
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_ACTIVE, 0, 5_000L).action()
        );
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_HOLDING, 0, 6_000L).action()
        );
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_DISCONNECTING, 0, 7_000L).action()
        );
        assertEquals(PhoneLineCompanionGuard.Phase.TAKEN_OVER, guard.phase());
        assertTrue(guard.hasActiveOrTakenOverCall());
        assertFalse(guard.armOutboundCall("companion-11", "+34919999999", 7_500L));

        // When the owner finally hangs up natively, guard returns to IDLE cleanly and allows new dials.
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_DISCONNECTED, 0, 12_000L).action()
        );
        assertEquals(PhoneLineCompanionGuard.Phase.IDLE, guard.phase());
        assertFalse(guard.hasActiveOrTakenOverCall());
        assertTrue(guard.armOutboundCall("companion-12", "+34919999999", 12_500L));
    }

    @Test
    public void bluetoothListenInRoutingBlocksBtWhenFalseAndKeepsOrSelectsBtWhenTrue() {
        var earpiece = new PhoneLineNativeAudioEngine.CommunicationDeviceCandidate(
            1,
            PhoneLineNativeAudioEngine.AUDIO_DEVICE_TYPE_BUILTIN_EARPIECE,
            "Earpiece"
        );
        var galaxyBuds = new PhoneLineNativeAudioEngine.CommunicationDeviceCandidate(
            42,
            PhoneLineNativeAudioEngine.AUDIO_DEVICE_TYPE_BLE_HEADSET,
            "Galaxy Buds3 Pro"
        );
        var watchSco = new PhoneLineNativeAudioEngine.CommunicationDeviceCandidate(
            77,
            PhoneLineNativeAudioEngine.AUDIO_DEVICE_TYPE_BLUETOOTH_SCO,
            "Galaxy Watch"
        );
        List<PhoneLineNativeAudioEngine.CommunicationDeviceCandidate> available =
            List.of(earpiece, watchSco, galaxyBuds);

        // allowBluetoothListenIn = false while currently on Galaxy Buds -> switch to earpiece!
        var blocked = PhoneLineNativeAudioEngine.planCommunicationDeviceRoute(false, galaxyBuds, available);
        assertTrue(blocked.shouldSwitch());
        assertEquals(1, blocked.targetDeviceId());
        assertEquals(PhoneLineNativeAudioEngine.AUDIO_DEVICE_TYPE_BUILTIN_EARPIECE, blocked.targetDeviceType());
        assertEquals("block_bluetooth_route_to_earpiece", blocked.reason());

        // allowBluetoothListenIn = false while already on earpiece -> keep earpiece.
        var alreadyEarpiece = PhoneLineNativeAudioEngine.planCommunicationDeviceRoute(false, earpiece, available);
        assertFalse(alreadyEarpiece.shouldSwitch());
        assertEquals("already_earpiece", alreadyEarpiece.reason());

        // allowBluetoothListenIn = true while currently on Galaxy Buds -> keep BT route!
        var keepBt = PhoneLineNativeAudioEngine.planCommunicationDeviceRoute(true, galaxyBuds, available);
        assertFalse(keepBt.shouldSwitch());
        assertEquals("keep_bluetooth_route", keepBt.reason());

        // allowBluetoothListenIn = true while currently on earpiece -> select connected BT headset (BLE preferred over SCO).
        var selectBt = PhoneLineNativeAudioEngine.planCommunicationDeviceRoute(true, earpiece, available);
        assertTrue(selectBt.shouldSwitch());
        assertEquals(42, selectBt.targetDeviceId());
        assertEquals(PhoneLineNativeAudioEngine.AUDIO_DEVICE_TYPE_BLE_HEADSET, selectBt.targetDeviceType());
        assertEquals("select_bluetooth_listen_in", selectBt.reason());

        // allowBluetoothListenIn = true with no BT headset connected -> keep current route safely.
        var noBt = PhoneLineNativeAudioEngine.planCommunicationDeviceRoute(true, earpiece, List.of(earpiece));
        assertFalse(noBt.shouldSwitch());
        assertEquals("no_bluetooth_device", noBt.reason());
    }

    @Test
    public void handoffMessagingServiceStrictlyGatesZeroPiiPhoneLineWakePayload() {
        String validUuid = UUID.randomUUID().toString();

        // Valid single-key opaque UUID payload -> accepted!
        assertEquals(
            validUuid,
            HandoffMessagingService.extractPhoneLineWakeId(Map.of("phoneLineWake", validUuid))
        );

        // Any extra key (e.g. callerNumber / PII) -> rejected!
        Map<String, String> withPii = new LinkedHashMap<>();
        withPii.put("phoneLineWake", validUuid);
        withPii.put("phoneNumber", "+34669910242");
        assertNull(HandoffMessagingService.extractPhoneLineWakeId(withPii));

        // Non-UUID value, empty, wrong key, or null -> rejected!
        assertNull(HandoffMessagingService.extractPhoneLineWakeId(Map.of("phoneLineWake", "+34669910242")));
        assertNull(HandoffMessagingService.extractPhoneLineWakeId(Map.of("phoneLineWake", "")));
        assertNull(HandoffMessagingService.extractPhoneLineWakeId(Map.of("handoffId", validUuid)));
        assertNull(HandoffMessagingService.extractPhoneLineWakeId(Map.of()));
        assertNull(HandoffMessagingService.extractPhoneLineWakeId(null));
    }

    @Test
    public void nativeCapabilityAllowsActivationForArmedOutboundCompanionWithoutDialerRole() {
        var shizukuReady = PhoneLineNativeAudioCapability.evaluate(
            new PhoneLineNativeAudioCapability.ProbeInputs(false, false, true, true, true, true, true),
            "auto",
            false,
            null
        );

        // Without ROLE_DIALER AND without armed companion call -> blocked!
        assertFalse(
            PhoneLineNativeAudioCapability.shouldActivateNative(
                "auto",
                shizukuReady,
                false,
                false,
                PhoneLineCallState.STATE_ACTIVE
            )
        );

        // Without ROLE_DIALER WITH armed companion call on ACTIVE -> allowed!
        assertTrue(
            PhoneLineNativeAudioCapability.shouldActivateNative(
                "auto",
                shizukuReady,
                false,
                true,
                PhoneLineCallState.STATE_ACTIVE
            )
        );

        // Armed companion call still DIALING -> blocked!
        assertFalse(
            PhoneLineNativeAudioCapability.shouldActivateNative(
                "auto",
                shizukuReady,
                false,
                true,
                PhoneLineCallState.STATE_DIALING
            )
        );
    }

    private static long waitAfterMs(long writtenMs, long elapsedNs) {
        int rate = PhoneLineInBandDtmfSynthesizer.DEFAULT_SAMPLE_RATE;
        return PhoneLineInBandDtmfSynthesizer.waitNs(writtenMs * rate / 1000 * 2, rate, elapsedNs);
    }

    @Test
    public void tonesStayAheadOfThePlayerWithoutRunningAway() {
        // The first silence goes out at once, so a late frame inside a key still finds sound to play.
        assertEquals(0L, waitAfterMs(10, 0L));
        assertEquals(0L, waitAfterMs(100, 0L));
        assertEquals(10_000_000L, waitAfterMs(110, 0L));
        assertEquals(4_000_000L, waitAfterMs(200, 96_000_000L));
        // After a stall it catches up instead of waiting.
        assertEquals(0L, waitAfterMs(200, 150_000_000L));
        // A pause of 51 ms ends in a frame of 1 ms, which counts as no more than that.
        assertEquals(1_000_000L, waitAfterMs(101, 0L));
    }

    @Test
    public void keysTakeTheWayThatTheCallHas() {
        // The phone app presses keys itself.
        assertKeyPath("DIALER", "call-1", false, true, null, false, false);
        assertKeyPath("DIALER", "call-1", false, true, "call-1", true, false);
        // Next to another phone app, Telecom presses them if it handed the call over.
        assertKeyPath("COMPANION", "call-1", false, false, "call-1", true, true);
        assertKeyPath("TONE", "call-1", false, false, "call-1", true, false);
        // A command that names no call means the one there is.
        assertKeyPath("COMPANION", null, false, false, "call-1", true, true);

        assertKeyPath("WRONG_CALL", "call-2", false, false, "call-1", true, true);
        assertKeyPath("NONE", "call-1", false, false, null, false, false);
    }

    @Test
    public void aWishForTonesHoldsOnlyWhereTheyCanBeSent() {
        assertKeyPath("TONE", "call-1", true, true, "call-1", true, false);
        assertKeyPath("TONE", "call-1", true, false, "call-1", true, true);
        // The audio is only being prepared, or it is that of another call, or there is none.
        assertKeyPath("DIALER", "call-1", true, true, "call-1", false, false);
        assertKeyPath("DIALER", "call-2", true, true, "call-1", true, false);
        assertKeyPath("DIALER", "call-1", true, true, null, false, false);
        assertKeyPath("COMPANION", "call-1", true, false, "call-1", false, true);
    }

    private static void assertKeyPath(
        String expected,
        String callId,
        boolean asTone,
        boolean isDialerBound,
        String nativeCallId,
        boolean canSendTones,
        boolean companionHoldsCall
    ) {
        assertEquals(expected, PhoneLineCallController.planKeyPath(
            callId, asTone, isDialerBound, nativeCallId, canSendTones, companionHoldsCall
        ).name());
    }

    @Test
    public void anOlderServiceStillLearnsThatTheKeysWentOut() throws Exception {
        JSONObject ack = PhoneLineDaemonTransport.buildDtmfAck(
            "cmd-1", PhoneLineDtmfPlayer.Result.success("2").via(PhoneLineDtmfPlayer.SENT_AS_NETWORK_KEY)
        );
        List<JSONObject> posted = new ArrayList<>();
        PhoneLineDaemonTransport.postAck(ack, body -> {
            posted.add(body);
            if (body.has("dtmfSentAs")) throw new SecureCredentialPlugin.HttpStatusException(400);
            return new JSONObject();
        });
        assertEquals(2, posted.size());
        assertEquals("cmd-1", posted.get(1).getString("commandId"));
        assertEquals("2", posted.get(1).getString("dtmfDigitsSent"));
        assertTrue(ack.has("dtmfSentAs"));
    }

    @Test
    public void anAnswerIsRepeatedOnlyWhenTheFieldCanBeTheReason() {
        JSONObject plain = PhoneLineDaemonTransport.buildDtmfAck(
            "cmd-1", PhoneLineDtmfPlayer.Result.failure("", "no call")
        );
        JSONObject withWay = PhoneLineDaemonTransport.buildDtmfAck(
            "cmd-2", PhoneLineDtmfPlayer.Result.success("2").via(PhoneLineDtmfPlayer.SENT_AS_AUDIO_TONE)
        );
        assertEquals(1, postsUntilGivingUp(plain, 400));
        assertEquals(1, postsUntilGivingUp(withWay, 503));
        assertEquals(2, postsUntilGivingUp(withWay, 400));
    }

    private static int postsUntilGivingUp(JSONObject ack, int status) {
        AtomicInteger posts = new AtomicInteger();
        assertThrows(SecureCredentialPlugin.HttpStatusException.class, () ->
            PhoneLineDaemonTransport.postAck(ack, body -> {
                posts.incrementAndGet();
                throw new SecureCredentialPlugin.HttpStatusException(status);
            })
        );
        return posts.get();
    }

    @Test
    public void theAnswerToAKeyPressSaysWhichWayItWent() throws Exception {
        JSONObject network = PhoneLineDaemonTransport.buildDtmfAck(
            "cmd-1", PhoneLineDtmfPlayer.Result.success("2").via(PhoneLineDtmfPlayer.SENT_AS_NETWORK_KEY)
        );
        assertEquals("network_key", network.getString("dtmfSentAs"));

        JSONObject cutShort = PhoneLineDaemonTransport.buildDtmfAck(
            "cmd-2", PhoneLineDtmfPlayer.Result.failure("1", "cut").via(PhoneLineDtmfPlayer.SENT_AS_AUDIO_TONE)
        );
        assertFalse(cutShort.getBoolean("ok"));
        assertEquals("audio_tone", cutShort.getString("dtmfSentAs"));

        JSONObject nothingSent = PhoneLineDaemonTransport.buildDtmfAck(
            "cmd-3", PhoneLineDtmfPlayer.Result.failure("", "no call").via(PhoneLineDtmfPlayer.SENT_AS_AUDIO_TONE)
        );
        assertFalse(nothingSent.has("dtmfSentAs"));
    }

    @Test
    public void nativeDtmfCallIdValidationRejectsMismatchedAndAcceptsBlankOrMatching() {
        assertTrue(PhoneLineCallController.matchesNativeCallId(null, "companion-1"));
        assertTrue(PhoneLineCallController.matchesNativeCallId("   ", "companion-1"));
        assertTrue(PhoneLineCallController.matchesNativeCallId("companion-1", "companion-1"));
        assertFalse(PhoneLineCallController.matchesNativeCallId("companion-stale", "companion-1"));
        assertFalse(PhoneLineCallController.matchesNativeCallId("companion-1", null));
    }

    @Test
    public void txFrameGateSerializesDtmfAndBlocksConcurrentTtsEviction() throws Exception {
        PhoneLineNativeWebRtcSession.TxFrameGate gate =
            new PhoneLineNativeWebRtcSession.TxFrameGate(4);
        java.util.concurrent.atomic.AtomicBoolean closed =
            new java.util.concurrent.atomic.AtomicBoolean(false);
        byte[] ttsMarker = new byte[] { 1, 1 };
        byte[] dtmfMarkerA = new byte[] { 2, 2 };
        byte[] dtmfMarkerB = new byte[] { 3, 3 };

        // Fill queue with stale TTS frames before DTMF starts.
        for (int i = 0; i < 6; i++) {
            gate.offerTtsFrame(ttsMarker, closed);
        }

        List<Byte> observedOrder = java.util.Collections.synchronizedList(new ArrayList<>());
        java.util.concurrent.CountDownLatch dtmfAEntered = new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.CountDownLatch allowDtmfAFinish = new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.CountDownLatch dtmfBEntered = new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.CountDownLatch allowDtmfBFinish = new java.util.concurrent.CountDownLatch(1);

        // Concurrent TTS spam thread trying to push TTS frames during DTMF.
        Thread ttsSpammer = new Thread(() -> {
            while (!closed.get()) {
                gate.offerTtsFrame(ttsMarker, closed);
                Thread.yield();
            }
        });
        ttsSpammer.start();

        // First DTMF sequence holds dtmfLock while pushing 4 dtmfMarkerA frames (filling capacity).
        Thread dtmfA = new Thread(() -> gate.runSerializedDtmf(
            () -> null,
            () -> {
                dtmfAEntered.countDown();
                try {
                    for (int i = 0; i < 4; i++) {
                        assertTrue(gate.offerDtmfFrame(dtmfMarkerA, 200L, closed, () -> false));
                    }
                    allowDtmfAFinish.await(2, java.util.concurrent.TimeUnit.SECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
                return PhoneLineDtmfPlayer.Result.success("1");
            }
        ));
        dtmfA.start();
        assertTrue(dtmfAEntered.await(2, java.util.concurrent.TimeUnit.SECONDS));

        // Second overlapping DTMF sequence MUST block on dtmfLock until dtmfA completes!
        Thread dtmfB = new Thread(() -> gate.runSerializedDtmf(
            () -> null,
            () -> {
                dtmfBEntered.countDown();
                try {
                    for (int i = 0; i < 2; i++) {
                        assertTrue(gate.offerDtmfFrame(dtmfMarkerB, 200L, closed, () -> false));
                    }
                    allowDtmfBFinish.await(2, java.util.concurrent.TimeUnit.SECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
                return PhoneLineDtmfPlayer.Result.success("2");
            }
        ));
        dtmfB.start();

        // Drain the 4 frames from dtmfA — ZERO TTS frames may slip in or evict any dtmfA frame,
        // and dtmfB must remain blocked on dtmfLock!
        for (int i = 0; i < 4; i++) {
            byte[] frame = gate.take();
            observedOrder.add(frame[0]);
        }
        assertEquals(1L, dtmfBEntered.getCount());
        allowDtmfAFinish.countDown();
        dtmfA.join(2_000L);

        // Wait until dtmfB enters runSerializedDtmf (atomically incrementing activeDtmfCount and
        // clearing any TTS frames enqueued in the gap), then drain dtmfB's 2 frames.
        assertTrue(dtmfBEntered.await(2, java.util.concurrent.TimeUnit.SECONDS));
        for (int i = 0; i < 2; i++) {
            byte[] frame = gate.take();
            observedOrder.add(frame[0]);
        }
        allowDtmfBFinish.countDown();
        dtmfB.join(2_000L);
        closed.set(true);
        ttsSpammer.join(2_000L);

        // Verify strict serialization: 4x dtmfA followed by 2x dtmfB, zero TTS contamination!
        assertEquals(List.of((byte) 2, (byte) 2, (byte) 2, (byte) 2, (byte) 3, (byte) 3), observedOrder);
    }
}
