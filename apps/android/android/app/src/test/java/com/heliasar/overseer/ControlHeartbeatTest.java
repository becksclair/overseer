package com.heliasar.overseer;

import static org.junit.Assert.*;
import java.util.ArrayList;
import java.util.List;
import java.util.TreeMap;
import org.junit.Test;

public class ControlHeartbeatTest {
    private long now;
    private final TreeMap<Long, List<Runnable>> timers = new TreeMap<>();
    private final List<String> sent = new ArrayList<>();
    private boolean disconnected;
    private long queued;

    private Runnable later(Runnable task, long delay) {
        List<Runnable> tasks = timers.computeIfAbsent(now + delay, ignored -> new ArrayList<>());
        tasks.add(task);
        return () -> tasks.remove(task);
    }

    private void pass(long ms) {
        long end = now + ms;
        while (!timers.isEmpty() && timers.firstKey() <= end) {
            now = timers.firstKey();
            for (Runnable action : List.copyOf(timers.pollFirstEntry().getValue())) action.run();
        }
        now = end;
    }

    private ControlHeartbeat start(boolean negotiated) {
        return new ControlHeartbeat(negotiated, false, () -> now, this::later, sent::add, () -> queued, () -> disconnected = true);
    }

    @Test public void threeChecksPerIdleMinuteAndNoneAfterSuspend() {
        var control = start(true);
        for (int i = 1; i <= 3; i++) {
            pass(20_000);
            assertEquals(i, sent.size());
            assertEquals(ControlHeartbeat.CHECK, sent.get(i - 1));
            assertTrue(control.received("control.alive", ""));
        }
        control.stop();
        pass(60_000);
        assertEquals(3, sent.size());
        assertFalse(disconnected);
    }

    @Test public void streamingAcknowledgementsCannotCreateAPingLoop() {
        var control = start(true);
        for (int i = 1; i <= 600; i++) {
            control.activity();
            pass(100);
            if (i % 50 == 1) control.received("control.alive", "");
        }
        assertEquals(12, sent.size());
        assertFalse(disconnected);
    }

    @Test public void waitingForWorkOrAnApprovalKeepsTheFastCadenceBetweenCommands() {
        var control = start(true);
        control.busy(true);
        for (int i = 1; i <= 12; i++) {
            pass(5000);
            assertEquals(i, sent.size());
            control.received("control.alive", "");
        }
        control.busy(false);
        pass(5000);
        control.received("control.alive", "");
        pass(19_999);
        assertEquals(13, sent.size());
        pass(1);
        assertEquals(14, sent.size());
    }

    @Test public void theReplyQueuedBehindAPhotoCanStillArriveAndTheNextCheckIsFastAgain() {
        var control = start(true);
        control.busy(true);
        pass(5000);
        control.uploading(true);
        pass(6600);
        assertFalse(disconnected);
        assertTrue(control.received("control.alive", ""));
        control.uploading(false);
        pass(10_000);
        assertTrue(disconnected);
    }

    @Test public void evenDuringAnUploadAMissingReplyEndsTheConnection() {
        var control = start(true);
        control.busy(true);
        control.uploading(true);
        pass(25_000);
        assertTrue(disconnected);
    }

    @Test public void callAndVisitChecksStayFastEvenWhenTheComposerIsIdle() {
        var control = new ControlHeartbeat(false, true, () -> now, this::later, sent::add, () -> queued, () -> disconnected = true);
        control.busy(false);
        control.uploading(true);
        // Upload receipts come back on the control socket while our checks are queued behind the body.
        for (int i = 0; i < 10; i++) {
            pass(5000);
            assertEquals(i + 1, sent.size());
            assertEquals(ControlHeartbeat.CHECK, sent.get(i));
            assertTrue(control.received("control.alive", ""));
        }
        pass(9999);
        assertFalse(disconnected);
        pass(1);
        assertTrue(disconnected);
    }

    @Test public void aScreenOnASlowUplinkDoesNotCostTheCallAndASilentPeerStillTimesOut() {
        var control = new ControlHeartbeat(true, true, () -> now, this::later, sent::add,
            () -> queued, () -> disconnected = true);
        queued = 3_600_000;
        pass(14_400);
        assertFalse(disconnected);
        queued = 0;
        pass(600);
        assertEquals(List.of(ControlHeartbeat.CHECK), sent);
        pass(4_999);
        assertFalse(disconnected);
        assertTrue(control.received("control.alive", ""));
        pass(10_000);
        assertTrue(disconnected);
    }

    @Test public void aDeadIdleSocketGetsFiveSecondsToAnswer() {
        start(true);
        pass(24_999);
        assertFalse(disconnected);
        pass(1);
        assertTrue(disconnected);
    }

    @Test public void aSendOrNetworkChangeRestoresTheTenSecondBoundEvenDuringAStream() {
        var control = start(true);
        for (int i = 0; i < 10; i++) {
            control.activity();
            assertFalse(control.received("event", ""));
            assertFalse(disconnected);
            pass(1000);
        }
        assertEquals(1, sent.size());
        assertTrue(disconnected);
    }

    @Test public void activityDoesNotPostponeAnImminentCheckOrTrustAnEarlierReply() {
        var control = start(true);
        pass(19_999);
        control.activity();
        pass(1);
        assertEquals(1, sent.size());
        control.activity();
        pass(4999);
        control.received("control.alive", "");
        pass(1);
        assertEquals(2, sent.size());
        pass(5000);
        assertTrue(disconnected);
    }

    @Test public void legacyPanelReadsAreAlreadyProofAndTheNativeFallbackNeverReachesThePanel() {
        var control = start(false);
        for (int i = 0; i < 30; i++) {
            pass(2000);
            assertFalse(control.received("phone_line.active_call.response", "page"));
        }
        assertTrue(sent.isEmpty());
        pass(5000);
        assertEquals(List.of(ControlHeartbeat.LEGACY), sent);
        assertTrue(control.received("phone_line.active_call.response", "native-heartbeat"));
        control.stop();
        pass(60_000);
        assertFalse(disconnected);
    }
}
