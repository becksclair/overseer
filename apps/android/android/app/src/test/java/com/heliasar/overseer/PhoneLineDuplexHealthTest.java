package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public final class PhoneLineDuplexHealthTest {
    private static byte[] pcm16Constant(int sampleCount, short value) {
        byte[] bytes = new byte[sampleCount * 2];
        for (int i = 0; i < sampleCount; i++) {
            bytes[i * 2] = (byte) (value & 0xFF);
            bytes[i * 2 + 1] = (byte) ((value >> 8) & 0xFF);
        }
        return bytes;
    }

    @Test
    public void detectsRxStallAfterBoundedThresholdAndTriggersManualFallbackOnce() {
        AtomicLong clock = new AtomicLong(10_000L);
        List<String> triggeredReasons = new ArrayList<>();
        List<PhoneLineReadinessGate.ActionableAlert> alerts = new ArrayList<>();

        var monitor = new PhoneLineDuplexMonitor(
            "call-rx-stall",
            "redmi-15c",
            new PhoneLineDuplexMonitor.Config(3_500L, 3_500L, 3, 250.0, 400L, 64),
            clock::get,
            (callId, reason, alert, metrics) -> {
                triggeredReasons.add(reason);
                alerts.add(alert);
            }
        );

        monitor.markCellularActive(10_000L);
        monitor.markMediaGateOpened(10_010L);
        monitor.onRxFrame(960, 500.0, 10_500L);

        // Within threshold -> healthy.
        assertNull(monitor.checkHealth(13_999L));
        assertFalse(monitor.isFallbackTriggered());

        // Crosses 3.5s RX stall threshold -> triggers duplex_rx_stalled once.
        assertEquals(PhoneLineDuplexMonitor.REASON_DUPLEX_RX_STALLED, monitor.checkHealth(14_000L));
        assertTrue(monitor.isFallbackTriggered());
        assertEquals(PhoneLineDuplexMonitor.REASON_DUPLEX_RX_STALLED, monitor.failureReason());
        assertEquals(List.of(PhoneLineDuplexMonitor.REASON_DUPLEX_RX_STALLED), triggeredReasons);
        assertEquals(1, alerts.size());
        assertEquals(PhoneLineDuplexMonitor.REASON_DUPLEX_RX_STALLED, alerts.get(0).code());

        // Repeated health checks must not fire duplicate fallback callbacks.
        assertNull(monitor.checkHealth(20_000L));
        assertEquals(1, triggeredReasons.size());
    }

    private static PhoneLineDuplexMonitor hangingUpUnheard() {
        var monitor = new PhoneLineDuplexMonitor(
            "companion-1", "phone", PhoneLineDuplexMonitor.Config.hangingUpUnheard(), () -> 0L, null
        );
        monitor.markCellularActive(10_000L);
        monitor.markMediaGateOpened(10_000L);
        return monitor;
    }

    @Test
    public void aSlowStartIsNoCallWithoutSound() {
        long limit = PhoneLineDuplexMonitor.UNHEARD_STALL_THRESHOLD_MS;
        var monitor = hangingUpUnheard();
        // Nothing can move before the connection is up, however long that takes.
        assertNull(monitor.checkHealth(40_000L));

        monitor.markMediaConnected(40_000L);
        assertNull(monitor.checkHealth(40_000L + limit - 1));
        assertEquals(PhoneLineDuplexMonitor.REASON_DUPLEX_RX_STALLED, monitor.checkHealth(40_000L + limit));
    }

    @Test
    public void herWordsThatNeverGetOutAreAStallToo() {
        long limit = PhoneLineDuplexMonitor.UNHEARD_STALL_THRESHOLD_MS;
        var monitor = hangingUpUnheard();
        monitor.markMediaConnected(11_000L);
        monitor.onTxFrameQueued(12_000L);
        monitor.onRxFrame(960, 0.0, 12_000L + limit - 1);
        assertNull(monitor.checkHealth(12_000L + limit - 1));
        assertEquals(PhoneLineDuplexMonitor.REASON_DUPLEX_TX_STALLED, monitor.checkHealth(12_000L + limit));
    }

    @Test
    public void onceSheWasHeardTheOwnerGetsTheCallAsSoonAsEver() {
        var monitor = hangingUpUnheard();
        monitor.markMediaConnected(10_500L);
        monitor.onRxFrame(960, 0.0, 11_000L);
        monitor.onTxFrameWritten(960, 3_000.0, 11_000L);
        assertEquals(
            PhoneLineDuplexMonitor.REASON_DUPLEX_RX_STALLED,
            monitor.checkHealth(11_000L + PhoneLineDuplexMonitor.DEFAULT_RX_STALL_THRESHOLD_MS)
        );
    }

    @Test
    public void detectsTxStallRepeatedAudioTrackErrorsAndShizukuDeath() {
        // 1. TX stall when frames are queued and fail to write within threshold.
        List<String> txReasons = new ArrayList<>();
        var txMonitor = new PhoneLineDuplexMonitor(
            "call-tx-stall",
            "redmi-15c",
            new PhoneLineDuplexMonitor.Config(4_000L, 3_000L, 3, 250.0, 400L, 64),
            () -> 20_000L,
            (callId, reason, alert, metrics) -> txReasons.add(reason)
        );
        txMonitor.markCellularActive(10_000L);
        txMonitor.markMediaGateOpened(10_000L);
        txMonitor.onRxFrame(960, 400.0, 12_500L); // RX stays healthy!
        txMonitor.onTxFrameQueued(10_500L);
        assertNull(txMonitor.checkHealth(13_499L));
        txMonitor.onRxFrame(960, 400.0, 13_400L);
        assertEquals(PhoneLineDuplexMonitor.REASON_DUPLEX_TX_STALLED, txMonitor.checkHealth(13_500L));
        assertEquals(List.of(PhoneLineDuplexMonitor.REASON_DUPLEX_TX_STALLED), txReasons);

        // 2. Repeated AudioTrack write errors trigger audio_track_error at threshold.
        List<String> trackReasons = new ArrayList<>();
        var trackMonitor = new PhoneLineDuplexMonitor(
            "call-track-err",
            "galaxy-s26-ultra",
            new PhoneLineDuplexMonitor.Config(4_000L, 4_000L, 3, 250.0, 400L, 64),
            () -> 30_000L,
            (callId, reason, alert, metrics) -> trackReasons.add(reason)
        );
        trackMonitor.markMediaGateOpened(25_000L);
        assertFalse(trackMonitor.onAudioTrackError(-1, 25_100L));
        assertFalse(trackMonitor.onAudioTrackError(-1, 25_200L));
        assertTrue(trackMonitor.onAudioTrackError(-1, 25_300L));
        assertEquals(List.of(PhoneLineDuplexMonitor.REASON_AUDIO_TRACK_ERROR), trackReasons);

        // 3. Shizuku binder death triggers shizuku_died immediately with actionable alert.
        List<PhoneLineReadinessGate.ActionableAlert> shizukuAlerts = new ArrayList<>();
        var shizukuMonitor = new PhoneLineDuplexMonitor(
            "call-shizuku-died",
            "galaxy-s26-ultra",
            PhoneLineDuplexMonitor.Config.defaults(),
            () -> 40_000L,
            (callId, reason, alert, metrics) -> shizukuAlerts.add(alert)
        );
        shizukuMonitor.markMediaGateOpened(35_000L);
        assertTrue(shizukuMonitor.onShizukuBinderDied(36_000L));
        assertEquals(PhoneLineDuplexMonitor.REASON_SHIZUKU_DIED, shizukuMonitor.failureReason());
        assertEquals(1, shizukuAlerts.size());
        assertEquals(PhoneLineDuplexMonitor.REASON_SHIZUKU_DIED, shizukuAlerts.get(0).code());
        assertTrue(shizukuAlerts.get(0).summary().contains("Shizuku"));
    }

    @Test
    public void recordsZeroAudioGreetingTurnAndBargeInLatencyMetricsAccurately() throws Exception {
        var monitor = new PhoneLineDuplexMonitor(
            "call-metrics-1",
            "redmi-15c",
            new PhoneLineDuplexMonitor.Config(4_000L, 4_000L, 3, 250.0, 300L, 64),
            () -> 55_000L,
            null
        );
        monitor.setSessionId("phone-line-native-99");

        // Verify scalar RMS computation with zero audio retained.
        double speechRms = PhoneLineDuplexMonitor.computePcm16Rms(pcm16Constant(480, (short) 3000), 0, 960);
        double silenceRms = PhoneLineDuplexMonitor.computePcm16Rms(pcm16Constant(480, (short) 0), 0, 960);
        assertEquals(3000.0, speechRms, 1.0);
        assertEquals(0.0, silenceRms, 0.01);

        // Prewarm during ringing (310 ms) -> ACTIVE -> media gate opens (12 ms) -> first greeting (260 ms).
        monitor.markPrewarmStarted(50_000L);
        monitor.markPrewarmReady(50_310L);
        monitor.markCellularActive(52_000L);
        monitor.markMediaGateOpened(52_012L);
        monitor.onTxFrameWritten(960, speechRms, 52_260L);

        // Caller interrupts assistant at 52_400 -> assistant stops playback at 52_515 -> barge-in = 115 ms.
        assertEquals(new OwnerSpeech("start", 52_390L, 52_400L), monitor.onRxFrame(960, speechRms, 52_400L));
        monitor.onAssistantPlaybackStopped(52_515L);

        // Caller finishes speaking (last speech at 52_800, silence confirmed at 53_150) -> assistant replies at 53_420 -> turn = 620 ms.
        assertNull(monitor.onRxFrame(960, speechRms, 52_800L));
        assertEquals(new OwnerSpeech("end", 52_800L, 53_150L), monitor.onRxFrame(960, silenceRms, 53_150L));
        monitor.onTxFrameWritten(960, speechRms, 53_420L);

        PhoneLineDuplexMonitor.LatencyMetricsSnapshot snap = monitor.snapshotMetrics(54_000L);
        assertEquals(Long.valueOf(310L), snap.ringToPrewarmReadyMs());
        assertEquals(Long.valueOf(12L), snap.activeToMediaGateOpenMs());
        assertEquals(Long.valueOf(260L), snap.activeToFirstGreetingMs());
        assertEquals(List.of(115L), snap.bargeInLatencyMs());
        assertEquals(List.of(620L), snap.turnLatencyMs());
        assertEquals(new OwnerSpeech("quiet", 54_150L, 54_150L), monitor.onRxFrame(960, silenceRms, 54_150L));
        assertFalse(snap.duplexFallbackTriggered());
        assertNull(snap.duplexFailureReason());
        assertFalse("Zero audio retention invariant: recordCalls must be false", snap.recordCalls());

        JSONObject json = snap.toProtocolJson();
        assertEquals("call-metrics-1", json.getString("callId"));
        assertEquals("redmi-15c", json.getString("deviceId"));
        assertEquals("phone-line-native-99", json.getString("sessionId"));
        assertEquals(310L, json.getLong("ringToPrewarmReadyMs"));
        assertEquals(12L, json.getLong("activeToMediaGateOpenMs"));
        assertEquals(260L, json.getLong("activeToFirstGreetingMs"));
        assertFalse(json.getBoolean("duplexFallbackTriggered"));
        assertFalse(json.getBoolean("recordCalls"));
        JSONArray turns = json.getJSONArray("turnLatencyMs");
        assertEquals(1, turns.length());
        assertEquals(620L, turns.getLong(0));
        JSONArray bargeIns = json.getJSONArray("bargeInLatencyMs");
        assertEquals(1, bargeIns.length());
        assertEquals(115L, bargeIns.getLong(0));
        assertNotNull(json.getString("recordedAt"));
    }

    @Test
    public void watchdogFailureCallbackRunsWithoutInterruptingWatchdogThread() throws Exception {
        AtomicLong clock = new AtomicLong(10_000L);
        java.util.concurrent.CountDownLatch fired = new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.atomic.AtomicBoolean wasInterruptedInCallback =
            new java.util.concurrent.atomic.AtomicBoolean(true);

        var monitor = new PhoneLineDuplexMonitor(
            "call-watchdog-clean",
            "redmi-15c",
            new PhoneLineDuplexMonitor.Config(200L, 200L, 3, 250.0, 300L, 64),
            clock::get,
            (callId, reason, alert, metrics) -> {
                wasInterruptedInCallback.set(Thread.currentThread().isInterrupted());
                fired.countDown();
            }
        );

        monitor.markCellularActive(10_000L);
        monitor.markMediaGateOpened(10_000L);
        monitor.startWatchdog(100L);
        clock.set(10_500L);

        assertTrue("Watchdog should detect RX stall", fired.await(2, java.util.concurrent.TimeUnit.SECONDS));
        assertFalse(
            "S11: triggerFailure must use exec.shutdown() so callback thread is never interrupted",
            wasInterruptedInCallback.get()
        );
        monitor.stop();
    }

    @Test
    public void aHoldIsNoDeadLineHoweverLongItTakes() {
        for (boolean isHeard : new boolean[] { false, true }) {
            var monitor = hangingUpUnheard();
            monitor.markMediaConnected(10_000L);
            if (isHeard) monitor.onTxFrameWritten(960, 500.0, 10_100L);
            monitor.onRxFrame(960, 0.0, 10_200L);
            monitor.onTxFrameQueued(10_200L);

            monitor.pause();
            assertNull(monitor.checkHealth(3_600_000L));
            assertFalse(monitor.onAudioRecordError(-32, 3_600_000L));
            assertFalse(monitor.onAudioTrackError(-32, 3_600_000L));
            assertNull(monitor.onRxFrame(960, 500.0, 3_600_000L));

            monitor.resume(3_600_000L);
            assertNull(monitor.checkHealth(3_603_999L));
            long limit = isHeard
                ? PhoneLineDuplexMonitor.DEFAULT_RX_STALL_THRESHOLD_MS
                : PhoneLineDuplexMonitor.UNHEARD_STALL_THRESHOLD_MS;
            assertNull(monitor.checkHealth(3_600_000L + limit - 1));
            assertEquals(
                PhoneLineDuplexMonitor.REASON_DUPLEX_RX_STALLED,
                monitor.checkHealth(3_600_000L + limit)
            );
        }
    }

    @Test
    public void aHoldCountsInNoAnswerTime() {
        var monitor = hangingUpUnheard();
        monitor.onRxFrame(960, 500.0, 10_100L);
        monitor.onRxFrame(960, 0.0, 11_000L);
        monitor.pause();
        monitor.resume(600_000L);
        monitor.onTxFrameWritten(960, 500.0, 600_100L);
        assertEquals(List.of(), monitor.snapshotMetrics(600_200L).turnLatencyMs());
    }
}
