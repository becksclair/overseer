package com.heliasar.overseer;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;
import org.junit.Test;

public final class PhoneLineNativeAudioTest {
    @Test
    public void capabilityPrefersPrivAppOverShizukuWhenTelephonyPresent() {
        var inputs = new PhoneLineNativeAudioCapability.ProbeInputs(
            true,
            true,
            true,
            true,
            true,
            true,
            true
        );
        var status = PhoneLineNativeAudioCapability.evaluate(
            inputs,
            "auto",
            true,
            PhoneLineNativeAudioEngine.TX_STRATEGY_MEDIA_INCALL_MUSIC
        );

        assertEquals("priv_app", status.mode());
        assertTrue(status.available());
        assertTrue(status.active());
        assertNull(status.reason());
        assertEquals("usage_media_incall_music", status.txStrategy());
    }

    @Test
    public void capabilityDetectsShizukuReadyPermissionRequiredNotRunningAndUnsupported() {
        var shizukuReady = PhoneLineNativeAudioCapability.evaluate(
            new PhoneLineNativeAudioCapability.ProbeInputs(false, false, true, true, true, true, true),
            "auto",
            false,
            null
        );
        assertEquals("shizuku", shizukuReady.mode());
        assertTrue(shizukuReady.available());
        assertFalse(shizukuReady.active());
        assertNull(shizukuReady.reason());
        assertTrue(shizukuReady.shizukuRunning());
        assertTrue(shizukuReady.shizukuPermissionGranted());

        var needsPermission = PhoneLineNativeAudioCapability.evaluate(
            new PhoneLineNativeAudioCapability.ProbeInputs(false, false, true, true, true, false, true),
            "auto",
            true,
            PhoneLineNativeAudioEngine.TX_STRATEGY_MEDIA_INCALL_MUSIC
        );
        assertEquals("unavailable", needsPermission.mode());
        assertFalse(needsPermission.available());
        assertFalse(needsPermission.active());
        assertNull(needsPermission.txStrategy());
        assertEquals("shizuku_permission_required", needsPermission.reason());

        var notRunning = PhoneLineNativeAudioCapability.evaluate(
            new PhoneLineNativeAudioCapability.ProbeInputs(false, false, true, true, false, false, true),
            "auto",
            false,
            null
        );
        assertEquals("unavailable", notRunning.mode());
        assertFalse(notRunning.available());
        assertEquals("shizuku_not_running", notRunning.reason());

        var unsupported = PhoneLineNativeAudioCapability.evaluate(
            new PhoneLineNativeAudioCapability.ProbeInputs(true, true, true, false, true, true, true),
            "auto",
            false,
            null
        );
        assertEquals("unavailable", unsupported.mode());
        assertFalse(unsupported.available());
        assertEquals("unsupported_device", unsupported.reason());
        assertFalse(unsupported.hasTelephonyDevices());
    }

    @Test
    public void backendPreferenceAndActivationGateEnforceDialerActiveAndPreference() {
        var ready = PhoneLineNativeAudioCapability.evaluate(
            new PhoneLineNativeAudioCapability.ProbeInputs(false, false, true, true, true, true, true),
            "auto",
            false,
            null
        );
        var unavailable = PhoneLineNativeAudioCapability.evaluate(
            new PhoneLineNativeAudioCapability.ProbeInputs(false, false, true, true, false, false, false),
            "auto",
            false,
            null
        );

        assertEquals("auto", PhoneLineNativeAudioCapability.normalizeBackend(null));
        assertEquals("auto", PhoneLineNativeAudioCapability.normalizeBackend("unknown"));
        assertEquals("native", PhoneLineNativeAudioCapability.normalizeBackend("NATIVE"));
        assertEquals("vocalis", PhoneLineNativeAudioCapability.normalizeBackend(" vocalis "));

        assertTrue(PhoneLineNativeAudioCapability.shouldActivateNative("auto", ready, true, PhoneLineCallState.STATE_ACTIVE));
        assertTrue(PhoneLineNativeAudioCapability.shouldActivateNative("native", ready, true, PhoneLineCallState.STATE_ACTIVE));
        assertFalse(PhoneLineNativeAudioCapability.shouldActivateNative("vocalis", ready, true, PhoneLineCallState.STATE_ACTIVE));
        assertFalse(PhoneLineNativeAudioCapability.shouldActivateNative("auto", ready, false, PhoneLineCallState.STATE_ACTIVE));
        assertFalse(PhoneLineNativeAudioCapability.shouldActivateNative("auto", ready, true, PhoneLineCallState.STATE_RINGING));
        assertFalse(PhoneLineNativeAudioCapability.shouldActivateNative("auto", ready, true, PhoneLineCallState.STATE_DIALING));
        assertFalse(PhoneLineNativeAudioCapability.shouldActivateNative("auto", unavailable, true, PhoneLineCallState.STATE_ACTIVE));

        assertTrue(PhoneLineNativeAudioCapability.shouldSkipUsbAutoRoute("auto", ready));
        assertTrue(PhoneLineNativeAudioCapability.shouldSkipUsbAutoRoute("native", ready));
        assertFalse(PhoneLineNativeAudioCapability.shouldSkipUsbAutoRoute("vocalis", ready));
        assertFalse(PhoneLineNativeAudioCapability.shouldSkipUsbAutoRoute("auto", unavailable));
    }

    @Test
    public void txChannelSelectionAndStereoUpmixDuplicateLeftAndRightSamples() {
        assertEquals(
            2,
            PhoneLineNativeAudioEngine.selectTxChannelCount(
                new int[] { PhoneLineNativeAudioEngine.CHANNEL_OUT_STEREO_MASK },
                new int[] { 2 }
            )
        );
        assertEquals(
            2,
            PhoneLineNativeAudioEngine.selectTxChannelCount(
                new int[] {
                    PhoneLineNativeAudioEngine.CHANNEL_OUT_MONO_MASK,
                    PhoneLineNativeAudioEngine.CHANNEL_OUT_STEREO_MASK,
                },
                new int[] { 1, 2 }
            )
        );
        assertEquals(
            1,
            PhoneLineNativeAudioEngine.selectTxChannelCount(
                new int[] { PhoneLineNativeAudioEngine.CHANNEL_OUT_MONO_MASK },
                new int[] { 1 }
            )
        );

        // Two mono PCM16 LE samples: 0x1234 and -0x0102 (0xFEFE).
        byte[] mono = new byte[] { 0x34, 0x12, (byte) 0xFE, (byte) 0xFE };
        byte[] stereo = new byte[8];
        int written = PhoneLineNativeAudioEngine.upmixMonoToStereoPcm16(mono, mono.length, stereo);
        assertEquals(8, written);
        assertArrayEquals(
            new byte[] {
                0x34, 0x12, 0x34, 0x12,
                (byte) 0xFE, (byte) 0xFE, (byte) 0xFE, (byte) 0xFE,
            },
            stereo
        );
    }

    @Test
    public void downmixResampleAndSoftLimitedOutputGainPreserveSignalWithoutClipping() {
        // Stereo frame: L=1000, R=3000 -> mono average 2000.
        short[] stereoSamples = new short[] { 1000, 3000, -2000, -4000 };
        byte[] stereoBytes = PhoneLineNativeAudioEngine.shortsToPcm16LeBytes(stereoSamples, stereoSamples.length);
        short[] mono = PhoneLineNativeAudioEngine.downmixToMonoPcm16(stereoBytes, stereoBytes.length, 2);
        assertArrayEquals(new short[] { 2000, -3000 }, mono);

        // Resample 24 kHz -> 48 kHz doubles frame count smoothly.
        short[] in24k = new short[] { 0, 1000, 2000, 3000 };
        short[] out48k = PhoneLineNativeAudioEngine.resampleMonoPcm16(in24k, in24k.length, 24_000, 48_000);
        assertEquals(8, out48k.length);
        assertEquals(0, out48k[0]);
        assertEquals(500, out48k[1]);
        assertEquals(1000, out48k[2]);

        // 0 dB gain is identity.
        short[] unchanged = PhoneLineNativeAudioEngine.applySoftLimitedOutputGain(mono, mono.length, 0.0);
        assertArrayEquals(mono, unchanged);

        // +5.5 dB gain boosts moderate signal (~1.8836x) linearly below 0.85 knee and soft-limits peaks.
        short[] testSignals = new short[] { 4000, -4000, 30000, -30000 };
        short[] boosted = PhoneLineNativeAudioEngine.applySoftLimitedOutputGain(testSignals, testSignals.length, 5.5);
        assertTrue("Expected linear boost around 7535, got " + boosted[0], Math.abs(boosted[0] - 7535) <= 5);
        assertEquals(-boosted[0], boosted[1]);
        assertTrue("Peak must be soft-limited above knee without wrapping", boosted[2] > 27850 && boosted[2] <= 32767);
        assertTrue("Negative peak must be soft-limited without wrapping", boosted[3] < -27850 && boosted[3] >= -32768);
    }

    @Test
    public void txStrategyUsesMediaIncallMusicWhenRoutedToTelephony() throws Exception {
        List<String> attempted = new ArrayList<>();
        AtomicBoolean released = new AtomicBoolean(false);

        var selection = PhoneLineNativeAudioEngine.openTxWithFallback(strategy -> {
            attempted.add(strategy);
            return new FakeTxCandidate(PhoneLineNativeAudioEngine.AUDIO_DEVICE_TYPE_TELEPHONY, released);
        });

        assertEquals(PhoneLineNativeAudioEngine.TX_STRATEGY_MEDIA_INCALL_MUSIC, selection.strategy());
        assertEquals(List.of(PhoneLineNativeAudioEngine.TX_STRATEGY_MEDIA_INCALL_MUSIC), attempted);
        assertFalse(released.get());
    }

    @Test
    public void txStrategyFallsBackToCallAssistantWhenMediaRoutesAwayFromTelephony() throws Exception {
        List<String> attempted = new ArrayList<>();
        AtomicBoolean primaryReleased = new AtomicBoolean(false);
        AtomicBoolean fallbackReleased = new AtomicBoolean(false);

        var selection = PhoneLineNativeAudioEngine.openTxWithFallback(strategy -> {
            attempted.add(strategy);
            if (PhoneLineNativeAudioEngine.TX_STRATEGY_MEDIA_INCALL_MUSIC.equals(strategy)) {
                // Routed to speaker (type 2) instead of TYPE_TELEPHONY (18) -> must release & fall back.
                return new FakeTxCandidate(2, primaryReleased);
            }
            return new FakeTxCandidate(PhoneLineNativeAudioEngine.AUDIO_DEVICE_TYPE_TELEPHONY, fallbackReleased);
        });

        assertEquals(PhoneLineNativeAudioEngine.TX_STRATEGY_CALL_ASSISTANT, selection.strategy());
        assertEquals(
            List.of(
                PhoneLineNativeAudioEngine.TX_STRATEGY_MEDIA_INCALL_MUSIC,
                PhoneLineNativeAudioEngine.TX_STRATEGY_CALL_ASSISTANT
            ),
            attempted
        );
        assertTrue("Primary non-telephony track must be released before fallback", primaryReleased.get());
        assertFalse(fallbackReleased.get());
    }

    @Test
    public void txStrategyFallsBackToCallAssistantWhenPrimaryThrowsAndPropagatesIfBothFail() throws Exception {
        List<String> attempted = new ArrayList<>();
        AtomicBoolean fallbackReleased = new AtomicBoolean(false);

        var selection = PhoneLineNativeAudioEngine.openTxWithFallback(strategy -> {
            attempted.add(strategy);
            if (PhoneLineNativeAudioEngine.TX_STRATEGY_MEDIA_INCALL_MUSIC.equals(strategy)) {
                throw new IllegalStateException("AudioTrack build failed");
            }
            return new FakeTxCandidate(PhoneLineNativeAudioEngine.AUDIO_DEVICE_TYPE_TELEPHONY, fallbackReleased);
        });
        assertEquals(PhoneLineNativeAudioEngine.TX_STRATEGY_CALL_ASSISTANT, selection.strategy());
        assertEquals(2, attempted.size());

        try {
            PhoneLineNativeAudioEngine.openTxWithFallback(strategy -> {
                throw new IllegalStateException("failed:" + strategy);
            });
            fail("Expected exception when both TX strategies fail");
        } catch (IllegalStateException expected) {
            assertEquals("failed:usage_call_assistant", expected.getMessage());
            assertEquals(1, expected.getSuppressed().length);
        }
    }

    @Test
    public void callStateTrackerSerializesNativeAudioWithoutMutatingCallState() throws Exception {
        PhoneLineCallState.Tracker tracker = new PhoneLineCallState.Tracker(1_000L);
        tracker.updateFromInCall(
            "call-1",
            PhoneLineCallState.TELECOM_STATE_ACTIVE,
            PhoneLineCallState.DIRECTION_INBOUND,
            "+34669910242",
            "Bex",
            2_000L,
            null,
            2_000L
        );

        var status = PhoneLineNativeAudioCapability.evaluate(
            new PhoneLineNativeAudioCapability.ProbeInputs(false, false, true, true, true, true, true),
            "auto",
            true,
            PhoneLineNativeAudioEngine.TX_STRATEGY_MEDIA_INCALL_MUSIC
        );
        assertTrue(tracker.updateNativeAudioMetadata(status, 3_000L));
        assertFalse("Identical nativeAudio status should not bump sequence", tracker.updateNativeAudioMetadata(status, 4_000L));

        PhoneLineCallState.Snapshot snap = tracker.snapshot();
        assertEquals(PhoneLineCallState.STATE_ACTIVE, snap.state());
        JSONObject json = snap.toProtocolJson();
        assertTrue(json.has("nativeAudio"));
        JSONObject nativeJson = json.getJSONObject("nativeAudio");
        assertEquals("shizuku", nativeJson.getString("mode"));
        assertTrue(nativeJson.getBoolean("available"));
        assertTrue(nativeJson.getBoolean("active"));
        assertEquals("usage_media_incall_music", nativeJson.getString("txStrategy"));
    }

    private record FakeTxCandidate(int routedType, AtomicBoolean released)
        implements PhoneLineNativeAudioEngine.TxCandidate {
        @Override
        public int routedDeviceType() {
            return routedType;
        }

        @Override
        public void release() {
            released.set(true);
        }
    }
}
