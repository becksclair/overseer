package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONObject;
import org.junit.Test;

public class PhoneLineCallControlTest {

    // ---------------------------------------------------------------------
    // PhoneLineAutoAnswerScheduler fakes
    // ---------------------------------------------------------------------

    private static final class FakeHandle implements PhoneLineAutoAnswerScheduler.TimerHandle {
        boolean cancelled;
        int cancelCount;

        @Override
        public void cancel() {
            cancelled = true;
            cancelCount++;
        }
    }

    private static final class ScheduledTask {
        final long delayMs;
        final Runnable action;
        final FakeHandle handle;

        ScheduledTask(long delayMs, Runnable action, FakeHandle handle) {
            this.delayMs = delayMs;
            this.action = action;
            this.handle = handle;
        }

        void fire() {
            action.run();
        }
    }

    private static final class FakeTimerScheduler implements PhoneLineAutoAnswerScheduler.TimerScheduler {
        long nowMs;
        final List<ScheduledTask> scheduled = new ArrayList<>();

        FakeTimerScheduler(long nowMs) {
            this.nowMs = nowMs;
        }

        @Override
        public long nowMs() {
            return nowMs;
        }

        @Override
        public PhoneLineAutoAnswerScheduler.TimerHandle schedule(long delayMs, Runnable action) {
            FakeHandle handle = new FakeHandle();
            scheduled.add(new ScheduledTask(delayMs, action, handle));
            return handle;
        }

        ScheduledTask last() {
            return scheduled.get(scheduled.size() - 1);
        }
    }

    private record SchedulerEvent(
        PhoneLineAutoAnswerScheduler.Snapshot snapshot,
        String eventType,
        String callId,
        String detail
    ) {}

    private static final class RecordingTrigger implements PhoneLineAutoAnswerScheduler.AnswerTrigger {
        final List<String> triggeredCallIds = new ArrayList<>();
        boolean accept = true;
        String nextCallId;

        @Override
        public boolean triggerAnswer(String callId) {
            triggeredCallIds.add(callId);
            nextCallId = callId;
            return accept;
        }
    }

    private static final class RecordingListener implements PhoneLineAutoAnswerScheduler.Listener {
        final List<SchedulerEvent> events = new ArrayList<>();

        @Override
        public void onSchedulerChanged(
            PhoneLineAutoAnswerScheduler.Snapshot snapshot,
            String eventType,
            String callId,
            String detail
        ) {
            events.add(new SchedulerEvent(snapshot, eventType, callId, detail));
        }

        SchedulerEvent last() {
            return events.get(events.size() - 1);
        }

        SchedulerEvent lastOfType(String eventType) {
            for (int i = events.size() - 1; i >= 0; i--) {
                if (eventType.equals(events.get(i).eventType())) return events.get(i);
            }
            return null;
        }

        boolean hasEvent(String eventType) {
            for (SchedulerEvent event : events) {
                if (eventType.equals(event.eventType)) return true;
            }
            return false;
        }
    }

    private static PhoneLineAutoAnswerScheduler buildScheduler(
        FakeTimerScheduler timer,
        RecordingTrigger trigger,
        RecordingListener listener
    ) {
        return new PhoneLineAutoAnswerScheduler(timer, trigger, listener);
    }

    // ---------------------------------------------------------------------
    // PhoneLineAutoAnswerScheduler tests
    // ---------------------------------------------------------------------

    @Test
    public void autoAnswerDelayForTwoRingsIsSevenSeconds() {
        assertEquals(2, PhoneLineAutoAnswerScheduler.DEFAULT_ANSWER_RING_DELAY);
        assertEquals(7_000L, PhoneLineAutoAnswerScheduler.delayMsForRings(2));
        assertEquals(0L, PhoneLineAutoAnswerScheduler.delayMsForRings(0));
        assertEquals(0L, PhoneLineAutoAnswerScheduler.delayMsForRings(-1));
        assertEquals(35_000L, PhoneLineAutoAnswerScheduler.delayMsForRings(10));
        assertEquals(35_000L, PhoneLineAutoAnswerScheduler.delayMsForRings(20));

        assertEquals(0, PhoneLineAutoAnswerScheduler.clampRingDelay(-3));
        assertEquals(2, PhoneLineAutoAnswerScheduler.clampRingDelay(2));
        assertEquals(10, PhoneLineAutoAnswerScheduler.clampRingDelay(42));
    }

    @Test
    public void aNewComputerCannotRearmThePreviousRingingCall() {
        var timer = new FakeTimerScheduler(10_000L);
        var trigger = new RecordingTrigger();
        var scheduler = buildScheduler(timer, trigger, new RecordingListener());
        scheduler.configure(true, 2);
        scheduler.onCallStateChanged("previous", PhoneLineCallState.STATE_RINGING, timer.nowMs);
        ScheduledTask previous = timer.last();

        scheduler.forgetPairing();
        assertTrue(previous.handle.cancelled);
        assertFalse(scheduler.snapshot().enabled());
        scheduler.configure(true, 1);
        assertNull(scheduler.snapshot().pendingCallId());
        timer.nowMs += 7_000L;
        previous.fire();
        assertTrue(trigger.triggeredCallIds.isEmpty());
        scheduler.onCallStateChanged("new", PhoneLineCallState.STATE_RINGING, timer.nowMs);
        assertEquals("new", scheduler.snapshot().pendingCallId());
    }

    @Test
    public void autoAnswerFiresAtExactTargetTimeWhenEnabledAndRinging() {
        FakeTimerScheduler timer = new FakeTimerScheduler(10_000L);
        RecordingTrigger trigger = new RecordingTrigger();
        RecordingListener listener = new RecordingListener();
        PhoneLineAutoAnswerScheduler scheduler = buildScheduler(timer, trigger, listener);

        PhoneLineAutoAnswerScheduler.Snapshot configured = scheduler.configure(true, 2);
        assertTrue(configured.enabled());
        assertEquals(2, configured.answerRingDelay());
        assertEquals(7_000L, configured.delayMs());
        assertNull(configured.pendingCallId());

        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 10_000L);

        assertEquals(1, timer.scheduled.size());
        assertEquals(7_000L, timer.last().delayMs);
        PhoneLineAutoAnswerScheduler.Snapshot armed = scheduler.snapshot();
        assertEquals("call-1", armed.pendingCallId());
        assertEquals(Long.valueOf(17_000L), armed.scheduledForEpochMs());
        assertEquals("call-1", listener.lastOfType("auto_answer_scheduled").callId());
        assertTrue(trigger.triggeredCallIds.isEmpty());

        // Fire the timer only once the fake clock reaches the exact target epoch.
        timer.nowMs = 17_000L;
        timer.last().fire();

        assertEquals(List.of("call-1"), trigger.triggeredCallIds);
        PhoneLineAutoAnswerScheduler.Snapshot after = scheduler.snapshot();
        assertNull(after.pendingCallId());
        assertNull(after.scheduledForEpochMs());
        SchedulerEvent triggeredEvent = listener.lastOfType("auto_answer_triggered");
        assertNotNull(triggeredEvent);
        assertEquals("call-1", triggeredEvent.callId());
        assertEquals("accepted", triggeredEvent.detail());
    }

    @Test
    public void autoAnswerUsesRemainingTimeWhenRingingAlreadyStarted() {
        FakeTimerScheduler timer = new FakeTimerScheduler(10_000L);
        RecordingTrigger trigger = new RecordingTrigger();
        RecordingListener listener = new RecordingListener();
        PhoneLineAutoAnswerScheduler scheduler = buildScheduler(timer, trigger, listener);

        scheduler.configure(true, 2);
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 7_500L);

        assertEquals(4_500L, timer.last().delayMs);
        assertEquals(Long.valueOf(14_500L), scheduler.snapshot().scheduledForEpochMs());

        timer.nowMs = 14_500L;
        timer.last().fire();
        assertEquals(List.of("call-1"), trigger.triggeredCallIds);
    }

    @Test
    public void autoAnswerTriggerRejectionIsReportedToListener() {
        FakeTimerScheduler timer = new FakeTimerScheduler(10_000L);
        RecordingTrigger trigger = new RecordingTrigger();
        trigger.accept = false;
        RecordingListener listener = new RecordingListener();
        PhoneLineAutoAnswerScheduler scheduler = buildScheduler(timer, trigger, listener);

        scheduler.configure(true, 2);
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 10_000L);
        timer.nowMs = 17_000L;
        timer.last().fire();

        assertEquals(List.of("call-1"), trigger.triggeredCallIds);
        assertEquals("rejected", listener.lastOfType("auto_answer_triggered").detail());
    }

    @Test
    public void zeroRingDelayDisablesAutoAnswerEvenWhenEnabled() {
        FakeTimerScheduler timer = new FakeTimerScheduler(10_000L);
        RecordingTrigger trigger = new RecordingTrigger();
        RecordingListener listener = new RecordingListener();
        PhoneLineAutoAnswerScheduler scheduler = buildScheduler(timer, trigger, listener);

        PhoneLineAutoAnswerScheduler.Snapshot configured = scheduler.configure(true, 0);
        assertTrue(configured.enabled());
        assertEquals(0, configured.answerRingDelay());
        assertEquals(0L, configured.delayMs());

        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 10_000L);

        assertTrue(timer.scheduled.isEmpty());
        assertNull(scheduler.snapshot().pendingCallId());
        assertTrue(trigger.triggeredCallIds.isEmpty());
        assertFalse(listener.hasEvent("auto_answer_scheduled"));
    }

    @Test
    public void reconfiguringToZeroCancelsPendingTimerImmediately() {
        FakeTimerScheduler timer = new FakeTimerScheduler(10_000L);
        RecordingTrigger trigger = new RecordingTrigger();
        RecordingListener listener = new RecordingListener();
        PhoneLineAutoAnswerScheduler scheduler = buildScheduler(timer, trigger, listener);

        scheduler.configure(true, 2);
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 10_000L);
        ScheduledTask task = timer.last();

        PhoneLineAutoAnswerScheduler.Snapshot reconfigured = scheduler.configure(true, 0);

        assertEquals(0L, reconfigured.delayMs());
        assertNull(reconfigured.pendingCallId());
        assertNull(reconfigured.scheduledForEpochMs());
        assertTrue(task.handle.cancelled);
        assertEquals(1, task.handle.cancelCount);
        SchedulerEvent cancelled = listener.lastOfType("auto_answer_cancelled");
        assertNotNull(cancelled);
        assertEquals("call-1", cancelled.callId());
        assertEquals("ring_delay_zero", cancelled.detail());

        // Even if the cancelled runnable executes anyway, it must not answer.
        task.fire();
        assertTrue(trigger.triggeredCallIds.isEmpty());
    }

    @Test
    public void disablingConfigCancelsPendingTimerImmediately() {
        FakeTimerScheduler timer = new FakeTimerScheduler(10_000L);
        RecordingTrigger trigger = new RecordingTrigger();
        RecordingListener listener = new RecordingListener();
        PhoneLineAutoAnswerScheduler scheduler = buildScheduler(timer, trigger, listener);

        scheduler.configure(true, 2);
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 10_000L);
        ScheduledTask task = timer.last();

        PhoneLineAutoAnswerScheduler.Snapshot disabled = scheduler.configure(false, 2);

        assertFalse(disabled.enabled());
        assertNull(disabled.pendingCallId());
        assertTrue(task.handle.cancelled);
        SchedulerEvent cancelled = listener.lastOfType("auto_answer_cancelled");
        assertNotNull(cancelled);
        assertEquals("auto_answer_disabled", cancelled.detail());

        task.fire();
        assertTrue(trigger.triggeredCallIds.isEmpty());
    }

    @Test
    public void manualAnswerCancelsPendingTimer() {
        FakeTimerScheduler timer = new FakeTimerScheduler(10_000L);
        RecordingTrigger trigger = new RecordingTrigger();
        RecordingListener listener = new RecordingListener();
        PhoneLineAutoAnswerScheduler scheduler = buildScheduler(timer, trigger, listener);

        scheduler.configure(true, 2);
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 10_000L);
        ScheduledTask task = timer.last();

        scheduler.cancelForCall("call-1", "manual_answer");

        assertTrue(task.handle.cancelled);
        assertEquals(1, task.handle.cancelCount);
        assertNull(scheduler.snapshot().pendingCallId());
        assertNull(scheduler.snapshot().scheduledForEpochMs());
        SchedulerEvent cancelled = listener.lastOfType("auto_answer_cancelled");
        assertNotNull(cancelled);
        assertEquals("call-1", cancelled.callId());
        assertEquals("manual_answer", cancelled.detail());

        task.fire();
        assertTrue(trigger.triggeredCallIds.isEmpty());
    }

    @Test
    public void cancelForDifferentOrNullCallDoesNotCancelPendingTimer() {
        FakeTimerScheduler timer = new FakeTimerScheduler(10_000L);
        RecordingTrigger trigger = new RecordingTrigger();
        RecordingListener listener = new RecordingListener();
        PhoneLineAutoAnswerScheduler scheduler = buildScheduler(timer, trigger, listener);

        scheduler.configure(true, 2);
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 10_000L);
        ScheduledTask task = timer.last();

        scheduler.cancelForCall("other-call", "manual_answer");
        assertFalse(task.handle.cancelled);
        assertEquals("call-1", scheduler.snapshot().pendingCallId());

        // A null callId cancels any pending timer.
        scheduler.cancelForCall(null, "global_cancel");
        assertTrue(task.handle.cancelled);
        assertNull(scheduler.snapshot().pendingCallId());
        assertEquals("global_cancel", listener.lastOfType("auto_answer_cancelled").detail());

        task.fire();
        assertTrue(trigger.triggeredCallIds.isEmpty());
    }

    @Test
    public void transitionToActiveCancelsPendingTimer() {
        FakeTimerScheduler timer = new FakeTimerScheduler(10_000L);
        RecordingTrigger trigger = new RecordingTrigger();
        RecordingListener listener = new RecordingListener();
        PhoneLineAutoAnswerScheduler scheduler = buildScheduler(timer, trigger, listener);

        scheduler.configure(true, 2);
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 10_000L);
        ScheduledTask task = timer.last();

        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_ACTIVE, 11_000L);

        assertTrue(task.handle.cancelled);
        assertNull(scheduler.snapshot().pendingCallId());
        SchedulerEvent cancelled = listener.lastOfType("auto_answer_cancelled");
        assertNotNull(cancelled);
        assertEquals("call-1", cancelled.callId());
        assertEquals("state_changed_to_active", cancelled.detail());

        task.fire();
        assertTrue(trigger.triggeredCallIds.isEmpty());
    }

    @Test
    public void transitionToEndedCancelsPendingTimer() {
        FakeTimerScheduler timer = new FakeTimerScheduler(10_000L);
        RecordingTrigger trigger = new RecordingTrigger();
        RecordingListener listener = new RecordingListener();
        PhoneLineAutoAnswerScheduler scheduler = buildScheduler(timer, trigger, listener);

        scheduler.configure(true, 2);
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 10_000L);
        ScheduledTask task = timer.last();

        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_ENDED, 11_000L);

        assertTrue(task.handle.cancelled);
        assertNull(scheduler.snapshot().pendingCallId());
        SchedulerEvent cancelled = listener.lastOfType("auto_answer_cancelled");
        assertNotNull(cancelled);
        assertEquals("state_changed_to_ended", cancelled.detail());

        task.fire();
        assertTrue(trigger.triggeredCallIds.isEmpty());
    }

    @Test
    public void callRemovalCancelsPendingTimer() {
        FakeTimerScheduler timer = new FakeTimerScheduler(10_000L);
        RecordingTrigger trigger = new RecordingTrigger();
        RecordingListener listener = new RecordingListener();
        PhoneLineAutoAnswerScheduler scheduler = buildScheduler(timer, trigger, listener);

        scheduler.configure(true, 2);
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 10_000L);
        ScheduledTask task = timer.last();

        scheduler.onCallRemoved("call-1");

        assertTrue(task.handle.cancelled);
        assertNull(scheduler.snapshot().pendingCallId());
        assertNull(scheduler.snapshot().scheduledForEpochMs());
        SchedulerEvent cancelled = listener.lastOfType("auto_answer_cancelled");
        assertNotNull(cancelled);
        assertEquals("call-1", cancelled.callId());
        assertEquals("call_removed", cancelled.detail());

        task.fire();
        assertTrue(trigger.triggeredCallIds.isEmpty());
    }

    @Test
    public void secondRingingCallSupersedesAndCancelsFirst() {
        FakeTimerScheduler timer = new FakeTimerScheduler(10_000L);
        RecordingTrigger trigger = new RecordingTrigger();
        RecordingListener listener = new RecordingListener();
        PhoneLineAutoAnswerScheduler scheduler = buildScheduler(timer, trigger, listener);

        scheduler.configure(true, 2);
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 10_000L);
        ScheduledTask firstTask = timer.last();

        timer.nowMs = 12_000L;
        scheduler.onCallStateChanged("call-2", PhoneLineCallState.STATE_RINGING, 12_000L);

        assertTrue(firstTask.handle.cancelled);
        assertEquals(1, firstTask.handle.cancelCount);
        assertEquals(2, timer.scheduled.size());
        ScheduledTask secondTask = timer.last();
        assertEquals(7_000L, secondTask.delayMs);
        assertEquals("call-2", scheduler.snapshot().pendingCallId());
        assertEquals(Long.valueOf(19_000L), scheduler.snapshot().scheduledForEpochMs());

        SchedulerEvent cancelled = listener.lastOfType("auto_answer_cancelled");
        assertNotNull(cancelled);
        assertEquals("call-1", cancelled.callId());
        assertEquals("superseded_by_call-2", cancelled.detail());

        // Stale first timer must never answer even if it fires.
        firstTask.fire();
        assertTrue(trigger.triggeredCallIds.isEmpty());

        timer.nowMs = 19_000L;
        secondTask.fire();
        assertEquals(List.of("call-2"), trigger.triggeredCallIds);
    }

    @Test
    public void staleCancelledTokenCannotFireAfterNewScheduleWithSameCallId() {
        FakeTimerScheduler timer = new FakeTimerScheduler(10_000L);
        RecordingTrigger trigger = new RecordingTrigger();
        RecordingListener listener = new RecordingListener();
        PhoneLineAutoAnswerScheduler scheduler = buildScheduler(timer, trigger, listener);

        scheduler.configure(true, 2);
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 10_000L);
        ScheduledTask staleTask = timer.last();

        // Cancel via state transition, then re-arm a brand new timer for the same call.
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_ACTIVE, 11_000L);
        timer.nowMs = 12_000L;
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 12_000L);
        ScheduledTask freshTask = timer.last();
        assertNotNull(freshTask);
        assertFalse(staleTask == freshTask);

        // The old runnable firing late must be ignored due to its stale token.
        staleTask.fire();
        assertTrue(trigger.triggeredCallIds.isEmpty());
        assertEquals("call-1", scheduler.snapshot().pendingCallId());

        timer.nowMs = 19_000L;
        freshTask.fire();
        assertEquals(List.of("call-1"), trigger.triggeredCallIds);
    }

    @Test
    public void autoAnswerDoesNotArmWhenDisabled() {
        FakeTimerScheduler timer = new FakeTimerScheduler(10_000L);
        RecordingTrigger trigger = new RecordingTrigger();
        RecordingListener listener = new RecordingListener();
        PhoneLineAutoAnswerScheduler scheduler = buildScheduler(timer, trigger, listener);

        PhoneLineAutoAnswerScheduler.Snapshot snap = scheduler.configure(false, 2);
        assertFalse(snap.enabled());
        assertEquals(7_000L, snap.delayMs());

        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 10_000L);

        assertTrue(timer.scheduled.isEmpty());
        assertNull(scheduler.snapshot().pendingCallId());
        assertNull(scheduler.snapshot().scheduledForEpochMs());
        assertTrue(trigger.triggeredCallIds.isEmpty());
        assertFalse(listener.hasEvent("auto_answer_scheduled"));
    }

    @Test
    public void enablingWhileRingAlreadyActiveSchedulesForExistingRingingCall() {
        FakeTimerScheduler timer = new FakeTimerScheduler(10_000L);
        RecordingTrigger trigger = new RecordingTrigger();
        RecordingListener listener = new RecordingListener();
        PhoneLineAutoAnswerScheduler scheduler = buildScheduler(timer, trigger, listener);

        scheduler.configure(false, 2);
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 8_000L);
        assertTrue(timer.scheduled.isEmpty());

        timer.nowMs = 10_000L;
        scheduler.configure(true, 2);

        assertEquals(1, timer.scheduled.size());
        assertEquals(5_000L, timer.last().delayMs);
        assertEquals(Long.valueOf(15_000L), scheduler.snapshot().scheduledForEpochMs());
        assertEquals("auto_answer_scheduled", listener.lastOfType("auto_answer_scheduled").eventType());

        timer.nowMs = 15_000L;
        timer.last().fire();
        assertEquals(List.of("call-1"), trigger.triggeredCallIds);
    }

    // ---------------------------------------------------------------------
    // PhoneLineNumberNormalizer tests
    // ---------------------------------------------------------------------

    @Test
    public void normalizeE164AcceptsStrictAndCommonFormats() {
        assertEquals("+34669910242", PhoneLineNumberNormalizer.normalizeE164("+34 669-910-242"));
        assertEquals("+15551234567", PhoneLineNumberNormalizer.normalizeE164("tel:+1 (555) 123-4567"));
        assertEquals("+34669910242", PhoneLineNumberNormalizer.normalizeE164("0034669910242"));
        assertEquals("+34669910242", PhoneLineNumberNormalizer.normalizeE164("  +34 669 910 242  "));
        assertEquals("+34669910242", PhoneLineNumberNormalizer.normalizeE164("+34.669.910.242"));
        // Boundary lengths: 7 digits minimum, 15 digits maximum in E.164.
        assertEquals("+1234567", PhoneLineNumberNormalizer.normalizeE164("+1234567"));
        assertEquals("+123456789012345", PhoneLineNumberNormalizer.normalizeE164("+123456789012345"));
    }

    @Test
    public void normalizeE164RejectsWithheldPrivateMalformedAndOutOfRangeValues() {
        List<String> rejected = List.of(
            "private",
            "PRIVATE",
            "anonymous",
            "Anonymous",
            "restricted",
            "unknown",
            "payphone",
            "unavailable",
            "sip:foo@bar",
            "*31#+34669910242",
            "+01234567",
            "",
            "   ",
            "+123456",
            "+1234567890123456"
        );
        for (String raw : rejected) {
            assertNull("Expected rejection for: " + raw, PhoneLineNumberNormalizer.normalizeE164(raw));
        }
        assertNull(PhoneLineNumberNormalizer.normalizeE164(null));
        assertNull(PhoneLineNumberNormalizer.normalizeE164("tel:"));
        assertNull(PhoneLineNumberNormalizer.normalizeE164("tel:private"));
        assertNull(PhoneLineNumberNormalizer.normalizeE164("user@example.com"));
        assertNull(PhoneLineNumberNormalizer.normalizeE164("+34 669-910-24a"));
    }

    @Test
    public void normalizeDialableTargetStrictlyAcceptsOnlyE164() {
        assertEquals("+34669910242", PhoneLineNumberNormalizer.normalizeDialableTarget("+34 669-910-242"));
        assertEquals("+15551234567", PhoneLineNumberNormalizer.normalizeDialableTarget("  +1 (555) 123-4567  "));

        List<String> rejected = List.of(
            "tel:+34669910242",
            "TEL:+34669910242",
            "0034669910242",
            "00 34 669 910 242",
            "*31#+34669910242",
            "*#06#",
            "#31#+34669910242",
            "+34 669 ABC 242",
            "abc1234567",
            "sip:foo@bar",
            "private",
            "",
            "   "
        );
        for (String raw : rejected) {
            assertNull("Expected dialable rejection for: " + raw, PhoneLineNumberNormalizer.normalizeDialableTarget(raw));
        }
        assertNull(PhoneLineNumberNormalizer.normalizeDialableTarget(null));
    }

    @Test
    public void isValidDtmfSequenceValidatesAllowedCharactersAndLength() {
        assertTrue(PhoneLineNumberNormalizer.isValidDtmfSequence("0"));
        assertTrue(PhoneLineNumberNormalizer.isValidDtmfSequence("12345"));
        assertTrue(PhoneLineNumberNormalizer.isValidDtmfSequence("*#"));
        assertTrue(PhoneLineNumberNormalizer.isValidDtmfSequence("0123456789*#,wW"));
        String thirtyTwo = "12345678901234567890123456789012";
        assertEquals(32, thirtyTwo.length());
        assertTrue(PhoneLineNumberNormalizer.isValidDtmfSequence(thirtyTwo));

        assertFalse(PhoneLineNumberNormalizer.isValidDtmfSequence(null));
        assertFalse(PhoneLineNumberNormalizer.isValidDtmfSequence(""));
        assertFalse(PhoneLineNumberNormalizer.isValidDtmfSequence(thirtyTwo + "3"));
        assertFalse(PhoneLineNumberNormalizer.isValidDtmfSequence("12 34"));
        assertFalse(PhoneLineNumberNormalizer.isValidDtmfSequence(" 123"));
        assertFalse(PhoneLineNumberNormalizer.isValidDtmfSequence("12a4"));
        assertFalse(PhoneLineNumberNormalizer.isValidDtmfSequence("12-34"));
        assertFalse(PhoneLineNumberNormalizer.isValidDtmfSequence("12+34"));
    }

    // ---------------------------------------------------------------------
    // PhoneLineDtmfPlayer tests
    // ---------------------------------------------------------------------

    private static final class FakeToneSink implements PhoneLineDtmfPlayer.ToneSink {
        final List<String> events;
        final List<Character> played = new ArrayList<>();
        int stopCount;

        FakeToneSink(List<String> events) {
            this.events = events;
        }

        @Override
        public void playTone(char digit) {
            played.add(digit);
            events.add("play:" + digit);
        }

        @Override
        public void stopTone() {
            stopCount++;
            events.add("stop");
        }
    }

    private static final class FakeSleeper implements PhoneLineDtmfPlayer.Sleeper {
        final List<String> events;
        final List<Long> sleeps = new ArrayList<>();
        int throwOnCallNumber = -1;

        FakeSleeper(List<String> events) {
            this.events = events;
        }

        @Override
        public void sleep(long millis) throws InterruptedException {
            sleeps.add(millis);
            events.add("sleep:" + millis);
            if (throwOnCallNumber > 0 && sleeps.size() == throwOnCallNumber) {
                throw new InterruptedException("test interruption");
            }
        }
    }

    @Test
    public void dtmfPlayerPlaysSequentialTonesWithDefaultGapPause() {
        List<String> events = new ArrayList<>();
        FakeToneSink sink = new FakeToneSink(events);
        FakeSleeper sleeper = new FakeSleeper(events);

        PhoneLineDtmfPlayer.Result result = PhoneLineDtmfPlayer.playSequence(
            "123",
            PhoneLineDtmfPlayer.DEFAULT_TONE_DURATION_MS,
            PhoneLineDtmfPlayer.DEFAULT_PAUSE_MS,
            () -> true,
            sink,
            sleeper
        );

        assertTrue(result.ok());
        assertEquals("123", result.digitsSent());
        assertNull(result.error());
        assertEquals(List.of('1', '2', '3'), sink.played);
        assertEquals(3, sink.stopCount);
        assertEquals(List.of(150L, 250L, 150L, 250L, 150L), sleeper.sleeps);
        assertEquals(
            List.of(
                "play:1", "sleep:150", "stop", "sleep:250",
                "play:2", "sleep:150", "stop", "sleep:250",
                "play:3", "sleep:150", "stop"
            ),
            events
        );
    }

    @Test
    public void dtmfPlayerUsesCustomToneDurationAndPauseMs() {
        List<String> events = new ArrayList<>();
        FakeToneSink sink = new FakeToneSink(events);
        FakeSleeper sleeper = new FakeSleeper(events);

        PhoneLineDtmfPlayer.Result result = PhoneLineDtmfPlayer.playSequence(
            "12",
            120L,
            400,
            () -> true,
            sink,
            sleeper
        );

        assertTrue(result.ok());
        assertEquals("12", result.digitsSent());
        assertEquals(List.of(120L, 400L, 120L), sleeper.sleeps);
        assertEquals(
            List.of("play:1", "sleep:120", "stop", "sleep:400", "play:2", "sleep:120", "stop"),
            events
        );
        assertEquals(50, PhoneLineDtmfPlayer.clampPauseMs(10));
        assertEquals(2_000, PhoneLineDtmfPlayer.clampPauseMs(10_000));
        assertEquals(50L, PhoneLineDtmfPlayer.clampToneDurationMs(10L));
        assertEquals(500L, PhoneLineDtmfPlayer.clampToneDurationMs(10_000L));
    }

    @Test
    public void dtmfWaitSymbolsSleepWithoutPlayingTones() {
        List<String> events = new ArrayList<>();
        FakeToneSink sink = new FakeToneSink(events);
        FakeSleeper sleeper = new FakeSleeper(events);

        PhoneLineDtmfPlayer.Result result = PhoneLineDtmfPlayer.playSequence(
            "1,2w3W4",
            150L,
            250,
            () -> true,
            sink,
            sleeper
        );

        assertTrue(result.ok());
        assertEquals("1,2w3W4", result.digitsSent());
        assertNull(result.error());
        // Only real digits are played; ',' / 'w' / 'W' never hit playTone.
        assertEquals(List.of('1', '2', '3', '4'), sink.played);
        assertEquals(4, sink.stopCount);
        assertEquals(
            List.of(
                150L, 500L,
                150L, 500L,
                150L, 1_000L,
                150L
            ),
            sleeper.sleeps
        );
        assertTrue(sleeper.sleeps.stream().filter(ms -> ms == 500L).count() == 2);
        assertTrue(sleeper.sleeps.stream().filter(ms -> ms == 1_000L).count() == 1);
        assertEquals(
            List.of(
                "play:1", "sleep:150", "stop", "sleep:500",
                "play:2", "sleep:150", "stop", "sleep:500",
                "play:3", "sleep:150", "stop", "sleep:1000",
                "play:4", "sleep:150", "stop"
            ),
            events
        );
    }

    @Test
    public void dtmfWaitSymbolsRespectLongerCustomPause() {
        List<String> events = new ArrayList<>();
        FakeToneSink sink = new FakeToneSink(events);
        FakeSleeper sleeper = new FakeSleeper(events);

        PhoneLineDtmfPlayer.Result result = PhoneLineDtmfPlayer.playSequence(
            ",wW",
            150L,
            1_200,
            () -> true,
            sink,
            sleeper
        );

        assertTrue(result.ok());
        assertEquals(",wW", result.digitsSent());
        assertTrue(sink.played.isEmpty());
        assertEquals(0, sink.stopCount);
        assertEquals(List.of(1_200L, 1_200L, 1_200L), sleeper.sleeps);
    }

    @Test
    public void dtmfPlayerStopsImmediatelyWhenCallBecomesInactiveMidSequence() {
        List<String> events = new ArrayList<>();
        FakeToneSink sink = new FakeToneSink(events);
        FakeSleeper sleeper = new FakeSleeper(events);
        int[] activeChecks = {0};
        PhoneLineDtmfPlayer.ActiveCheck activeCheck = () -> activeChecks[0]++ == 0;

        PhoneLineDtmfPlayer.Result result = PhoneLineDtmfPlayer.playSequence(
            "123",
            150L,
            250,
            activeCheck,
            sink,
            sleeper
        );

        assertFalse(result.ok());
        assertEquals("1", result.digitsSent());
        assertEquals("Call is no longer active while sending DTMF at index 1", result.error());
        assertEquals(List.of('1'), sink.played);
        assertEquals(1, sink.stopCount);
        assertEquals(2, activeChecks[0]);
        assertEquals(List.of(150L, 250L), sleeper.sleeps);
    }

    @Test
    public void dtmfPlayerAlwaysStopsToneOnInterruptedToneSleep() {
        List<String> events = new ArrayList<>();
        FakeToneSink sink = new FakeToneSink(events);
        FakeSleeper sleeper = new FakeSleeper(events);
        sleeper.throwOnCallNumber = 1;

        PhoneLineDtmfPlayer.Result result;
        boolean interruptFlagSet;
        try {
            result = PhoneLineDtmfPlayer.playSequence(
                "123",
                150L,
                250,
                () -> true,
                sink,
                sleeper
            );
            interruptFlagSet = Thread.currentThread().isInterrupted();
        } finally {
            Thread.interrupted();
        }

        assertTrue(interruptFlagSet);
        assertFalse(Thread.currentThread().isInterrupted());
        assertFalse(result.ok());
        assertEquals("", result.digitsSent());
        assertEquals("Interrupted during DTMF tone", result.error());
        assertEquals(List.of('1'), sink.played);
        assertEquals(1, sink.stopCount);
        assertEquals(List.of("play:1", "sleep:150", "stop"), events);
    }

    @Test
    public void dtmfPlayerReportsInterruptionDuringGapAfterStoppingTone() {
        List<String> events = new ArrayList<>();
        FakeToneSink sink = new FakeToneSink(events);
        FakeSleeper sleeper = new FakeSleeper(events);
        sleeper.throwOnCallNumber = 2;

        PhoneLineDtmfPlayer.Result result;
        boolean interruptFlagSet;
        try {
            result = PhoneLineDtmfPlayer.playSequence(
                "12",
                150L,
                250,
                () -> true,
                sink,
                sleeper
            );
            interruptFlagSet = Thread.currentThread().isInterrupted();
        } finally {
            Thread.interrupted();
        }

        assertTrue(interruptFlagSet);
        assertFalse(Thread.currentThread().isInterrupted());
        assertFalse(result.ok());
        assertEquals("1", result.digitsSent());
        assertEquals("Interrupted during DTMF gap", result.error());
        assertEquals(1, sink.stopCount);
        assertEquals(List.of(150L, 250L), sleeper.sleeps);
    }

    @Test
    public void dtmfPlayerReportsInterruptionDuringWaitPause() {
        List<String> events = new ArrayList<>();
        FakeToneSink sink = new FakeToneSink(events);
        FakeSleeper sleeper = new FakeSleeper(events);
        sleeper.throwOnCallNumber = 1;

        PhoneLineDtmfPlayer.Result result;
        boolean interruptFlagSet;
        try {
            result = PhoneLineDtmfPlayer.playSequence(
                ",1",
                150L,
                250,
                () -> true,
                sink,
                sleeper
            );
            interruptFlagSet = Thread.currentThread().isInterrupted();
        } finally {
            Thread.interrupted();
        }

        assertTrue(interruptFlagSet);
        assertFalse(Thread.currentThread().isInterrupted());
        assertFalse(result.ok());
        assertEquals("", result.digitsSent());
        assertEquals("Interrupted during DTMF pause", result.error());
        assertTrue(sink.played.isEmpty());
        assertEquals(0, sink.stopCount);
    }

    @Test
    public void dtmfPlayerRejectsInvalidSequencesWithoutPlayingTones() {
        String expectedError = "Invalid DTMF digits: expected 1..32 characters from 0-9*#,wW";
        String tooLong = "123456789012345678901234567890123";
        for (String digits : new String[] {null, "", "12 34", "12a4", "12-34", tooLong}) {
            List<String> events = new ArrayList<>();
            FakeToneSink sink = new FakeToneSink(events);
            FakeSleeper sleeper = new FakeSleeper(events);

            PhoneLineDtmfPlayer.Result result = PhoneLineDtmfPlayer.playSequence(
                digits,
                150L,
                250,
                () -> true,
                sink,
                sleeper
            );

            assertFalse("Expected failure for: " + digits, result.ok());
            assertEquals("", result.digitsSent());
            assertEquals(expectedError, result.error());
            assertTrue(sink.played.isEmpty());
            assertEquals(0, sink.stopCount);
            assertTrue(sleeper.sleeps.isEmpty());
            assertTrue(events.isEmpty());
        }
    }

    // ---------------------------------------------------------------------
    // PhoneLineAudioRouteSelector tests
    // ---------------------------------------------------------------------

    private static PhoneLineAudioRouteSelector.EndpointInfo endpoint(String id, String name, String type) {
        return new PhoneLineAudioRouteSelector.EndpointInfo(id, name, type);
    }

    @Test
    public void preferredUsbHeadsetPrefersVocalisOverGenericUsbOverWired() {
        var vocalis = endpoint("ep-vocalis", "VocalisHeadset", PhoneLineAudioRouteSelector.ROUTE_WIRED_HEADSET);
        var usb = endpoint("ep-usb", "USB Audio DAC", PhoneLineAudioRouteSelector.ROUTE_WIRED_HEADSET);
        var wired = endpoint("ep-wired", "Wired Handset", PhoneLineAudioRouteSelector.ROUTE_WIRED_HEADSET);

        assertEquals(
            vocalis,
            PhoneLineAudioRouteSelector.selectPreferredUsbHeadset(List.of(wired, usb, vocalis))
        );
        assertEquals(
            usb,
            PhoneLineAudioRouteSelector.selectPreferredUsbHeadset(List.of(wired, usb))
        );
        assertEquals(
            wired,
            PhoneLineAudioRouteSelector.selectPreferredUsbHeadset(List.of(wired))
        );
        // Non-wired endpoints are ignored entirely.
        assertNull(PhoneLineAudioRouteSelector.selectPreferredUsbHeadset(List.of(
            endpoint("ep-ear", "Earpiece", PhoneLineAudioRouteSelector.ROUTE_EARPIECE),
            endpoint("ep-spk", "Speaker", PhoneLineAudioRouteSelector.ROUTE_SPEAKER)
        )));
        assertNull(PhoneLineAudioRouteSelector.selectPreferredUsbHeadset(List.of()));
        assertNull(PhoneLineAudioRouteSelector.selectPreferredUsbHeadset(null));
    }

    @Test
    public void preferredUsbHeadsetAlsoAcceptsUsbHeadsetTypeAndVocalisInUsbType() {
        var vocalisUsb = endpoint("ep-vocalis-usb", "VocalisHeadset", PhoneLineAudioRouteSelector.ROUTE_USB_HEADSET);
        var genericUsb = endpoint("ep-usb", "USB Headset", PhoneLineAudioRouteSelector.ROUTE_USB_HEADSET);

        assertEquals(
            vocalisUsb,
            PhoneLineAudioRouteSelector.selectPreferredUsbHeadset(List.of(genericUsb, vocalisUsb))
        );
        assertEquals(
            genericUsb,
            PhoneLineAudioRouteSelector.selectPreferredUsbHeadset(List.of(genericUsb))
        );
    }

    @Test
    public void selectForTargetRouteSelectsEachExplicitRoute() {
        var vocalis = endpoint("ep-vocalis", "VocalisHeadset", PhoneLineAudioRouteSelector.ROUTE_WIRED_HEADSET);
        var speaker = endpoint("ep-speaker", "Speaker", PhoneLineAudioRouteSelector.ROUTE_SPEAKER);
        var earpiece = endpoint("ep-earpiece", "Earpiece", PhoneLineAudioRouteSelector.ROUTE_EARPIECE);
        var bluetooth = endpoint("ep-bt", "Bluetooth Headset", PhoneLineAudioRouteSelector.ROUTE_BLUETOOTH);
        List<PhoneLineAudioRouteSelector.EndpointInfo> endpoints = List.of(earpiece, speaker, bluetooth, vocalis);

        assertEquals(speaker, PhoneLineAudioRouteSelector.selectForTargetRoute("speaker", endpoints));
        assertEquals(earpiece, PhoneLineAudioRouteSelector.selectForTargetRoute("earpiece", endpoints));
        assertEquals(bluetooth, PhoneLineAudioRouteSelector.selectForTargetRoute("bluetooth", endpoints));
        assertEquals(vocalis, PhoneLineAudioRouteSelector.selectForTargetRoute("usb_headset", endpoints));
        assertEquals(vocalis, PhoneLineAudioRouteSelector.selectForTargetRoute("wired_headset", endpoints));
        assertEquals(speaker, PhoneLineAudioRouteSelector.selectForTargetRoute(" SPEAKER ", endpoints));
        assertEquals(vocalis, PhoneLineAudioRouteSelector.selectForTargetRoute(null, endpoints));
        assertEquals(vocalis, PhoneLineAudioRouteSelector.selectForTargetRoute("  ", endpoints));
        assertNull(PhoneLineAudioRouteSelector.selectForTargetRoute("unknown_route", endpoints));
        assertNull(PhoneLineAudioRouteSelector.selectForTargetRoute("bluetooth", List.of(earpiece, speaker)));
        assertNull(PhoneLineAudioRouteSelector.selectForTargetRoute("speaker", null));
        assertNull(PhoneLineAudioRouteSelector.selectForTargetRoute("speaker", List.of()));
    }

    @Test
    public void isUsbHeadsetConnectedChecksAudioManagerFlagAndEndpoints() {
        var wired = endpoint("ep-wired", "Wired Handset", PhoneLineAudioRouteSelector.ROUTE_WIRED_HEADSET);
        var speakerOnly = List.of(
            endpoint("ep-speaker", "Speaker", PhoneLineAudioRouteSelector.ROUTE_SPEAKER),
            endpoint("ep-earpiece", "Earpiece", PhoneLineAudioRouteSelector.ROUTE_EARPIECE)
        );

        // Ordinary 3.5mm wired headsets must not be classified as USB headsets.
        assertFalse(PhoneLineAudioRouteSelector.isUsbHeadsetConnected(List.of(wired), false));
        assertFalse(PhoneLineAudioRouteSelector.isUsbHeadsetConnected(speakerOnly, false));
        assertFalse(PhoneLineAudioRouteSelector.isUsbHeadsetConnected(List.of(), false));
        assertTrue(PhoneLineAudioRouteSelector.isUsbHeadsetConnected(speakerOnly, true));
        assertTrue(PhoneLineAudioRouteSelector.isUsbHeadsetConnected(List.of(), true));
        assertTrue(PhoneLineAudioRouteSelector.isUsbHeadsetConnected(null, true));
        assertFalse(PhoneLineAudioRouteSelector.isUsbHeadsetConnected(null, false));
    }

    @Test
    public void canonicalRouteNameNormalizesUsbNamedWiredHeadsets() {
        assertNull(PhoneLineAudioRouteSelector.canonicalRouteName(null));
        assertEquals(
            PhoneLineAudioRouteSelector.ROUTE_USB_HEADSET,
            PhoneLineAudioRouteSelector.canonicalRouteName(
                endpoint("1", "VocalisHeadset", PhoneLineAudioRouteSelector.ROUTE_WIRED_HEADSET)
            )
        );
        assertEquals(
            PhoneLineAudioRouteSelector.ROUTE_USB_HEADSET,
            PhoneLineAudioRouteSelector.canonicalRouteName(
                endpoint("2", "USB Audio Device", PhoneLineAudioRouteSelector.ROUTE_WIRED_HEADSET)
            )
        );
        assertEquals(
            PhoneLineAudioRouteSelector.ROUTE_USB_HEADSET,
            PhoneLineAudioRouteSelector.canonicalRouteName(
                endpoint("3", "UAC2 Headset", PhoneLineAudioRouteSelector.ROUTE_WIRED_HEADSET)
            )
        );
        assertEquals(
            PhoneLineAudioRouteSelector.ROUTE_WIRED_HEADSET,
            PhoneLineAudioRouteSelector.canonicalRouteName(
                endpoint("4", "Wired Handset", PhoneLineAudioRouteSelector.ROUTE_WIRED_HEADSET)
            )
        );
        assertEquals(
            PhoneLineAudioRouteSelector.ROUTE_WIRED_HEADSET,
            PhoneLineAudioRouteSelector.canonicalRouteName(
                endpoint("5", null, PhoneLineAudioRouteSelector.ROUTE_WIRED_HEADSET)
            )
        );
        assertEquals(
            PhoneLineAudioRouteSelector.ROUTE_USB_HEADSET,
            PhoneLineAudioRouteSelector.canonicalRouteName(
                endpoint("6", "USB Headset", PhoneLineAudioRouteSelector.ROUTE_USB_HEADSET)
            )
        );
        assertEquals(
            PhoneLineAudioRouteSelector.ROUTE_EARPIECE,
            PhoneLineAudioRouteSelector.canonicalRouteName(
                endpoint("7", "USB Earpiece", PhoneLineAudioRouteSelector.ROUTE_EARPIECE)
            )
        );
        assertEquals(
            PhoneLineAudioRouteSelector.ROUTE_SPEAKER,
            PhoneLineAudioRouteSelector.canonicalRouteName(
                endpoint("8", "Speaker", PhoneLineAudioRouteSelector.ROUTE_SPEAKER)
            )
        );
    }

    // ---------------------------------------------------------------------
    // PhoneLineCallState tests
    // ---------------------------------------------------------------------

    @Test
    public void callStateMapsTelecomStates() {
        assertEquals(PhoneLineCallState.STATE_RINGING,
            PhoneLineCallState.mapInCallState(PhoneLineCallState.TELECOM_STATE_RINGING));
        assertEquals(PhoneLineCallState.STATE_DIALING,
            PhoneLineCallState.mapInCallState(PhoneLineCallState.TELECOM_STATE_DIALING));
        assertEquals(PhoneLineCallState.STATE_ACTIVE,
            PhoneLineCallState.mapInCallState(PhoneLineCallState.TELECOM_STATE_ACTIVE));
        assertEquals(PhoneLineCallState.STATE_ENDED,
            PhoneLineCallState.mapInCallState(PhoneLineCallState.TELECOM_STATE_DISCONNECTED));

        assertEquals(PhoneLineCallState.STATE_RINGING,
            PhoneLineCallState.mapInCallState(PhoneLineCallState.TELECOM_STATE_SIMULATED_RINGING));
        assertEquals(PhoneLineCallState.STATE_IDLE,
            PhoneLineCallState.mapInCallState(PhoneLineCallState.TELECOM_STATE_NEW));
        assertEquals(PhoneLineCallState.STATE_DIALING,
            PhoneLineCallState.mapInCallState(PhoneLineCallState.TELECOM_STATE_CONNECTING));
        assertEquals(PhoneLineCallState.STATE_ACTIVE,
            PhoneLineCallState.mapInCallState(PhoneLineCallState.TELECOM_STATE_HOLDING));
        assertEquals(PhoneLineCallState.STATE_ACTIVE,
            PhoneLineCallState.mapInCallState(PhoneLineCallState.TELECOM_STATE_AUDIO_PROCESSING));
        assertEquals(PhoneLineCallState.STATE_ENDED,
            PhoneLineCallState.mapInCallState(PhoneLineCallState.TELECOM_STATE_DISCONNECTING));
        assertEquals(PhoneLineCallState.STATE_IDLE,
            PhoneLineCallState.mapInCallState(999));
    }

    @Test
    public void callStateMapsTelephonyFallbackStates() {
        assertEquals(PhoneLineCallState.STATE_RINGING,
            PhoneLineCallState.mapTelephonyState(PhoneLineCallState.TELEPHONY_CALL_STATE_RINGING));
        assertEquals(PhoneLineCallState.STATE_ACTIVE,
            PhoneLineCallState.mapTelephonyState(PhoneLineCallState.TELEPHONY_CALL_STATE_OFFHOOK));
        assertEquals(PhoneLineCallState.STATE_IDLE,
            PhoneLineCallState.mapTelephonyState(PhoneLineCallState.TELEPHONY_CALL_STATE_IDLE));
        assertEquals(PhoneLineCallState.STATE_IDLE,
            PhoneLineCallState.mapTelephonyState(999));
    }

    @Test
    public void trackerUpdatesFromInCallLifecycleAndClearToIdle() {
        PhoneLineCallState.Tracker tracker = new PhoneLineCallState.Tracker(1_000L);

        PhoneLineCallState.Snapshot idle = tracker.snapshot();
        assertEquals(PhoneLineCallState.STATE_IDLE, idle.state());
        assertNull(idle.callId());
        assertNull(idle.direction());
        assertNull(idle.callerNumber());
        assertEquals(1_000L, idle.timestampMs());

        PhoneLineCallState.Snapshot ringing = tracker.updateFromInCall(
            "call-1",
            PhoneLineCallState.TELECOM_STATE_RINGING,
            PhoneLineCallState.DIRECTION_INBOUND,
            "tel:+34 669-910-242",
            "  Alice  ",
            0L,
            null,
            2_000L
        );
        assertEquals("call-1", ringing.callId());
        assertEquals(PhoneLineCallState.STATE_RINGING, ringing.state());
        assertEquals(PhoneLineCallState.DIRECTION_INBOUND, ringing.direction());
        assertEquals("+34669910242", ringing.callerNumber());
        assertEquals("Alice", ringing.callerDisplayName());
        assertEquals(0L, ringing.connectTimeMillis());
        assertNull(ringing.disconnectCauseLabel());
        assertEquals(2_000L, ringing.timestampMs());

        PhoneLineCallState.Snapshot active = tracker.updateFromInCall(
            "call-1",
            PhoneLineCallState.TELECOM_STATE_ACTIVE,
            PhoneLineCallState.DIRECTION_INBOUND,
            "+34 669-910-242",
            "   ",
            2_500L,
            null,
            3_000L
        );
        assertEquals(PhoneLineCallState.STATE_ACTIVE, active.state());
        assertEquals(2_500L, active.connectTimeMillis());
        assertNull(active.callerDisplayName());
        assertEquals(3_000L, active.timestampMs());

        PhoneLineCallState.Snapshot ended = tracker.updateFromInCall(
            "call-1",
            PhoneLineCallState.TELECOM_STATE_DISCONNECTED,
            PhoneLineCallState.DIRECTION_INBOUND,
            "+34669910242",
            "Alice",
            2_500L,
            "remote_hangup",
            4_000L
        );
        assertEquals(PhoneLineCallState.STATE_ENDED, ended.state());
        assertEquals("remote_hangup", ended.disconnectCauseLabel());
        assertEquals(4_000L, ended.timestampMs());

        PhoneLineCallState.Snapshot cleared = tracker.clearToIdle(5_000L);
        assertEquals(PhoneLineCallState.STATE_IDLE, cleared.state());
        assertNull(cleared.callId());
        assertNull(cleared.direction());
        assertNull(cleared.callerNumber());
        assertNull(cleared.callerDisplayName());
        assertEquals(0L, cleared.connectTimeMillis());
        assertNull(cleared.disconnectCauseLabel());
        assertEquals(5_000L, cleared.timestampMs());
    }

    @Test
    public void trackerTelephonyFallbackTransitionsIdleToRingingToActiveToEndedToIdle() {
        PhoneLineCallState.Tracker tracker = new PhoneLineCallState.Tracker(0L);

        PhoneLineCallState.Snapshot ringing = tracker.updateFromTelephonyFallback(
            PhoneLineCallState.TELEPHONY_CALL_STATE_RINGING,
            "fallback-1",
            "+34 669-910-242",
            5_000L
        );
        assertEquals(PhoneLineCallState.STATE_RINGING, ringing.state());
        assertEquals("fallback-1", ringing.callId());
        assertEquals(PhoneLineCallState.DIRECTION_INBOUND, ringing.direction());
        assertEquals("+34669910242", ringing.callerNumber());
        assertEquals(0L, ringing.connectTimeMillis());
        assertEquals(5_000L, ringing.timestampMs());

        // Offhook moves ringing -> active, preserving direction/caller when raw handle is withheld.
        PhoneLineCallState.Snapshot active = tracker.updateFromTelephonyFallback(
            PhoneLineCallState.TELEPHONY_CALL_STATE_OFFHOOK,
            "fallback-1",
            "private",
            6_000L
        );
        assertEquals(PhoneLineCallState.STATE_ACTIVE, active.state());
        assertEquals("fallback-1", active.callId());
        assertEquals(PhoneLineCallState.DIRECTION_INBOUND, active.direction());
        assertEquals("+34669910242", active.callerNumber());
        assertEquals(6_000L, active.connectTimeMillis());
        assertEquals(6_000L, active.timestampMs());

        // Idle from an active call records ended first, keeping the call identity.
        PhoneLineCallState.Snapshot ended = tracker.updateFromTelephonyFallback(
            PhoneLineCallState.TELEPHONY_CALL_STATE_IDLE,
            "fallback-1",
            null,
            7_000L
        );
        assertEquals(PhoneLineCallState.STATE_ENDED, ended.state());
        assertEquals("fallback-1", ended.callId());
        assertEquals(7_000L, ended.timestampMs());

        // A subsequent idle clears the tracker to idle.
        PhoneLineCallState.Snapshot idle = tracker.updateFromTelephonyFallback(
            PhoneLineCallState.TELEPHONY_CALL_STATE_IDLE,
            "fallback-1",
            null,
            8_000L
        );
        assertEquals(PhoneLineCallState.STATE_IDLE, idle.state());
        assertNull(idle.callId());
        assertNull(idle.direction());
        assertNull(idle.callerNumber());
        assertEquals(0L, idle.connectTimeMillis());
        assertEquals(8_000L, idle.timestampMs());
    }

    @Test
    public void trackerTelephonyFallbackOffhookFromIdleIsOutbound() {
        PhoneLineCallState.Tracker tracker = new PhoneLineCallState.Tracker(0L);

        PhoneLineCallState.Snapshot active = tracker.updateFromTelephonyFallback(
            PhoneLineCallState.TELEPHONY_CALL_STATE_OFFHOOK,
            "fallback-out",
            "+1 (555) 123-4567",
            4_000L
        );
        assertEquals(PhoneLineCallState.STATE_ACTIVE, active.state());
        assertEquals("fallback-out", active.callId());
        assertEquals(PhoneLineCallState.DIRECTION_OUTBOUND, active.direction());
        assertEquals("+15551234567", active.callerNumber());
        assertEquals(4_000L, active.connectTimeMillis());
        assertEquals(4_000L, active.timestampMs());

        PhoneLineCallState.Snapshot stillIdle = new PhoneLineCallState.Tracker(100L)
            .updateFromTelephonyFallback(
                PhoneLineCallState.TELEPHONY_CALL_STATE_IDLE,
                "ignored",
                "+34669910242",
                200L
            );
        assertEquals(PhoneLineCallState.STATE_IDLE, stillIdle.state());
        assertNull(stillIdle.callId());
        assertEquals(200L, stillIdle.timestampMs());
    }

    @Test
    public void criticalGateAudioMetadataWhileIdleNeverTransitionsCallState() {
        PhoneLineCallState.Tracker tracker = new PhoneLineCallState.Tracker(1_000L);
        assertEquals(PhoneLineCallState.STATE_IDLE, tracker.snapshot().state());

        boolean changed = tracker.updateAudioAndRoleMetadata("usb_headset", true, true, 4_000L);
        assertTrue(changed);

        PhoneLineCallState.Snapshot after = tracker.snapshot();
        assertEquals(PhoneLineCallState.STATE_IDLE, after.state());
        assertNull(after.callId());
        assertNull(after.direction());
        assertNull(after.callerNumber());
        assertNull(after.callerDisplayName());
        assertEquals(0L, after.connectTimeMillis());
        assertEquals("usb_headset", after.audioRoute());
        assertTrue(after.usbHeadsetConnected());
        assertTrue(after.hasDialerRole());
        assertEquals(4_000L, after.timestampMs());

        // Repeating identical metadata is a no-op and keeps the previous timestamp.
        boolean changedAgain = tracker.updateAudioAndRoleMetadata("usb_headset", true, true, 9_000L);
        assertFalse(changedAgain);
        assertEquals(4_000L, tracker.snapshot().timestampMs());
        assertEquals(PhoneLineCallState.STATE_IDLE, tracker.snapshot().state());
    }

    @Test
    public void criticalGateAudioMetadataWhileActiveNeverChangesCallIdentityOrState() {
        PhoneLineCallState.Tracker tracker = new PhoneLineCallState.Tracker(1_000L);
        tracker.updateFromInCall(
            "call-9",
            PhoneLineCallState.TELECOM_STATE_ACTIVE,
            PhoneLineCallState.DIRECTION_INBOUND,
            "+1 (555) 123-4567",
            "Bob",
            1_234L,
            null,
            2_000L
        );

        boolean changed = tracker.updateAudioAndRoleMetadata("usb_headset", true, true, 3_000L);
        assertTrue(changed);

        PhoneLineCallState.Snapshot after = tracker.snapshot();
        assertEquals(PhoneLineCallState.STATE_ACTIVE, after.state());
        assertEquals("call-9", after.callId());
        assertEquals(PhoneLineCallState.DIRECTION_INBOUND, after.direction());
        assertEquals("+15551234567", after.callerNumber());
        assertEquals("Bob", after.callerDisplayName());
        assertEquals(1_234L, after.connectTimeMillis());
        assertEquals("usb_headset", after.audioRoute());
        assertTrue(after.usbHeadsetConnected());
        assertTrue(after.hasDialerRole());
        assertEquals(3_000L, after.timestampMs());

        boolean changedToBluetooth = tracker.updateAudioAndRoleMetadata("bluetooth", false, true, 4_000L);
        assertTrue(changedToBluetooth);
        PhoneLineCallState.Snapshot afterBluetooth = tracker.snapshot();
        assertEquals(PhoneLineCallState.STATE_ACTIVE, afterBluetooth.state());
        assertEquals("call-9", afterBluetooth.callId());
        assertEquals(PhoneLineCallState.DIRECTION_INBOUND, afterBluetooth.direction());
        assertEquals("+15551234567", afterBluetooth.callerNumber());
        assertEquals("bluetooth", afterBluetooth.audioRoute());
        assertFalse(afterBluetooth.usbHeadsetConnected());
        assertEquals(4_000L, afterBluetooth.timestampMs());
    }

    @Test
    public void toProtocolJsonProducesExactSchemaKeysAndValues() throws Exception {
        PhoneLineCallState.Tracker tracker = new PhoneLineCallState.Tracker(1_000L);
        tracker.updateFromInCall(
            "call-1",
            PhoneLineCallState.TELECOM_STATE_ACTIVE,
            PhoneLineCallState.DIRECTION_INBOUND,
            "+34 669-910-242",
            "Alice",
            1_000L,
            null,
            2_000L
        );
        tracker.updateAudioAndRoleMetadata("usb_headset", true, true, 3_000L);

        JSONObject json = tracker.snapshot().toProtocolJson();
        Set<String> keys = new HashSet<>();
        for (var it = json.keys(); it.hasNext(); ) {
            keys.add(it.next());
        }
        Set<String> expectedKeys = Set.of(
            "callId",
            "state",
            "direction",
            "callerNumber",
            "audioRoute",
            "hasDialerRole",
            "usbHeadsetConnected",
            "sequence",
            "timestamp"
        );
        assertEquals(expectedKeys, keys);
        assertEquals(expectedKeys.size(), keys.size());
        assertEquals("call-1", json.getString("callId"));
        assertEquals(PhoneLineCallState.STATE_ACTIVE, json.getString("state"));
        assertEquals(PhoneLineCallState.DIRECTION_INBOUND, json.getString("direction"));
        assertEquals("+34669910242", json.getString("callerNumber"));
        assertEquals("usb_headset", json.getString("audioRoute"));
        assertTrue(json.getBoolean("hasDialerRole"));
        assertTrue(json.getBoolean("usbHeadsetConnected"));
        assertEquals(2L, json.getLong("sequence"));
        assertEquals("1970-01-01T00:00:03Z", json.getString("timestamp"));
        assertEquals(3_000L, Instant.parse(json.getString("timestamp")).toEpochMilli());
        assertFalse(json.has("callerDisplayName"));
        assertFalse(json.has("connectTimeMillis"));
        assertFalse(json.has("disconnectCauseLabel"));
    }

    @Test
    public void toProtocolJsonSerializesIdleNullsAndOmitsNullAudioRoute() throws Exception {
        PhoneLineCallState.Tracker tracker = new PhoneLineCallState.Tracker(1_234L);
        JSONObject json = tracker.snapshot().toProtocolJson();

        Set<String> keys = new HashSet<>();
        for (var it = json.keys(); it.hasNext(); ) {
            keys.add(it.next());
        }
        assertEquals(
            Set.of(
                "callId",
                "state",
                "direction",
                "callerNumber",
                "hasDialerRole",
                "usbHeadsetConnected",
                "sequence",
                "timestamp"
            ),
            keys
        );
        assertTrue(json.isNull("callId"));
        assertEquals(PhoneLineCallState.STATE_IDLE, json.getString("state"));
        assertTrue(json.isNull("direction"));
        assertTrue(json.isNull("callerNumber"));
        assertFalse(json.has("audioRoute"));
        assertFalse(json.getBoolean("hasDialerRole"));
        assertFalse(json.getBoolean("usbHeadsetConnected"));
        assertEquals(0L, json.getLong("sequence"));
        assertEquals("1970-01-01T00:00:01.234Z", json.getString("timestamp"));
        assertEquals(1_234L, Instant.parse(json.getString("timestamp")).toEpochMilli());
    }

    @Test
    public void toProtocolJsonOmitsBlankAudioRoute() throws Exception {
        PhoneLineCallState.Tracker tracker = new PhoneLineCallState.Tracker(500L);
        tracker.updateAudioAndRoleMetadata("   ", true, false, 600L);
        JSONObject json = tracker.snapshot().toProtocolJson();

        assertFalse(json.has("audioRoute"));
        assertTrue(json.getBoolean("usbHeadsetConnected"));
        assertFalse(json.getBoolean("hasDialerRole"));
        assertEquals("1970-01-01T00:00:00.600Z", json.getString("timestamp"));
    }

    @Test
    public void autoAnswerDoesNotRearmAfterManualCancelOrTriggerDuringSameRingingEpisode() {
        FakeTimerScheduler timer = new FakeTimerScheduler(1_000_000L);
        List<String> triggered = new ArrayList<>();
        PhoneLineAutoAnswerScheduler scheduler = new PhoneLineAutoAnswerScheduler(
            timer,
            callId -> {
                triggered.add(callId);
                return true;
            },
            null
        );
        scheduler.configure(true, 2);
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 1_000_000L);
        assertEquals("call-1", scheduler.snapshot().pendingCallId());

        // User cancels auto-answer manually; subsequent onDetailsChanged ringing updates must not re-arm.
        scheduler.cancelForCall("call-1", "manual_cancel");
        assertNull(scheduler.snapshot().pendingCallId());
        timer.nowMs += 8_000L;
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_RINGING, 1_000_000L);
        assertNull(scheduler.snapshot().pendingCallId());
        assertTrue(triggered.isEmpty());

        // Similarly, after a normal fireAnswer, repeated ringing callbacks before Telecom shifts to ACTIVE must not re-arm.
        scheduler.onCallStateChanged("call-2", PhoneLineCallState.STATE_RINGING, timer.nowMs());
        timer.nowMs += 7_000L;
        timer.last().fire();
        assertEquals(List.of("call-2"), triggered);
        scheduler.onCallStateChanged("call-2", PhoneLineCallState.STATE_RINGING, timer.nowMs() - 7_000L);
        assertNull(scheduler.snapshot().pendingCallId());
        assertEquals(1, triggered.size());
    }

    @Test
    public void autoAnswerRefusesToArmForCallWaitingWhileAnotherCallIsActive() {
        FakeTimerScheduler timer = new FakeTimerScheduler(2_000_000L);
        List<String> triggered = new ArrayList<>();
        PhoneLineAutoAnswerScheduler scheduler = new PhoneLineAutoAnswerScheduler(
            timer,
            callId -> {
                triggered.add(callId);
                return true;
            },
            null
        );
        scheduler.configure(true, 2);
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_ACTIVE, 2_000_000L);
        scheduler.onCallStateChanged("call-2", PhoneLineCallState.STATE_RINGING, 2_001_000L);
        assertNull(scheduler.snapshot().pendingCallId());
        assertTrue(timer.scheduled.isEmpty());
        assertTrue(triggered.isEmpty());
    }

    @Test
    public void numberNormalizerHandlesRfc3966ParamsAndBlocks00SeparatorBypass() {
        assertEquals("+34669910242", PhoneLineNumberNormalizer.normalizeE164("tel:+34669910242;cpc=ordinary"));
        assertNull(PhoneLineNumberNormalizer.normalizeDialableTarget("(00) 34 669 910 242"));
        assertNull(PhoneLineNumberNormalizer.normalizeDialableTarget("-0034669910242"));
        assertNull(PhoneLineNumberNormalizer.normalizeDialableTarget("+34669910242;cpc=ordinary"));
        assertEquals("+34669910242", PhoneLineNumberNormalizer.normalizeDialableTarget("+34 669 910 242"));
    }

    @Test
    public void telephonyFallbackNewCallClearsStaleCallerNumber() {
        PhoneLineCallState.Tracker tracker = new PhoneLineCallState.Tracker(100L);
        tracker.updateFromTelephonyFallback(
            PhoneLineCallState.TELEPHONY_CALL_STATE_RINGING,
            "telephony-1",
            "+34669910242",
            200L
        );
        assertEquals("+34669910242", tracker.snapshot().callerNumber());
        tracker.updateFromTelephonyFallback(
            PhoneLineCallState.TELEPHONY_CALL_STATE_IDLE,
            "telephony-1",
            null,
            300L
        );
        assertEquals(PhoneLineCallState.STATE_ENDED, tracker.snapshot().state());

        // New call arriving while prior call is still in ENDED must not inherit stale callerNumber.
        tracker.updateFromTelephonyFallback(
            PhoneLineCallState.TELEPHONY_CALL_STATE_RINGING,
            "telephony-2",
            null,
            350L
        );
        assertEquals("telephony-2", tracker.snapshot().callId());
        assertNull(tracker.snapshot().callerNumber());
    }

    // ---------------------------------------------------------------------
    // Call-waiting auto-answer re-arm regressions (Finding 4)
    // ---------------------------------------------------------------------

    @Test
    public void callWaitingRingIsRearmedWhenActiveCallTransitionsToEnded() {
        FakeTimerScheduler timer = new FakeTimerScheduler(1_000_000L);
        List<String> triggered = new ArrayList<>();
        PhoneLineAutoAnswerScheduler scheduler = new PhoneLineAutoAnswerScheduler(
            timer,
            callId -> {
                triggered.add(callId);
                return true;
            },
            null
        );
        scheduler.configure(true, 2);
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_ACTIVE, 1_000_000L);
        scheduler.onCallStateChanged("call-2", PhoneLineCallState.STATE_RINGING, 1_001_000L);

        // Call-waiting ringing call is not armed while Call 1 is active.
        assertNull(scheduler.snapshot().pendingCallId());
        assertTrue(timer.scheduled.isEmpty());
        assertTrue(triggered.isEmpty());

        timer.nowMs = 1_002_000L;
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_ENDED, 1_002_000L);

        // Call 2 is automatically re-armed from its original ringing entry time.
        assertEquals("call-2", scheduler.snapshot().pendingCallId());
        assertEquals(Long.valueOf(1_008_000L), scheduler.snapshot().scheduledForEpochMs());
        assertEquals(1, timer.scheduled.size());
        assertEquals(6_000L, timer.last().delayMs);

        timer.nowMs = 1_008_000L;
        timer.last().fire();
        assertEquals(List.of("call-2"), triggered);
        assertNull(scheduler.snapshot().pendingCallId());
    }

    @Test
    public void callWaitingRingIsRearmedWhenActiveCallIsRemoved() {
        FakeTimerScheduler timer = new FakeTimerScheduler(2_000_000L);
        List<String> triggered = new ArrayList<>();
        PhoneLineAutoAnswerScheduler scheduler = new PhoneLineAutoAnswerScheduler(
            timer,
            callId -> {
                triggered.add(callId);
                return true;
            },
            null
        );
        scheduler.configure(true, 2);
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_ACTIVE, 2_000_000L);
        scheduler.onCallStateChanged("call-2", PhoneLineCallState.STATE_RINGING, 2_001_000L);
        assertNull(scheduler.snapshot().pendingCallId());
        assertTrue(timer.scheduled.isEmpty());

        timer.nowMs = 2_002_000L;
        scheduler.onCallRemoved("call-1");

        assertEquals("call-2", scheduler.snapshot().pendingCallId());
        assertEquals(Long.valueOf(2_008_000L), scheduler.snapshot().scheduledForEpochMs());
        assertEquals(1, timer.scheduled.size());
        assertEquals(6_000L, timer.last().delayMs);

        timer.nowMs = 2_008_000L;
        timer.last().fire();
        assertEquals(List.of("call-2"), triggered);
    }

    @Test
    public void manuallyCancelledCallWaitingRingStaysSuppressedWhenActiveCallEndsOrIsRemoved() {
        FakeTimerScheduler timer = new FakeTimerScheduler(3_000_000L);
        List<String> triggered = new ArrayList<>();
        PhoneLineAutoAnswerScheduler scheduler = new PhoneLineAutoAnswerScheduler(
            timer,
            callId -> {
                triggered.add(callId);
                return true;
            },
            null
        );
        scheduler.configure(true, 2);
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_ACTIVE, 3_000_000L);
        scheduler.onCallStateChanged("call-2", PhoneLineCallState.STATE_RINGING, 3_001_000L);
        assertNull(scheduler.snapshot().pendingCallId());

        scheduler.cancelForCall("call-2", "manual_cancel");
        assertNull(scheduler.snapshot().pendingCallId());
        assertTrue(timer.scheduled.isEmpty());

        // Even when Call 1 ends, the manually cancelled Call 2 must not be re-armed.
        timer.nowMs = 3_002_000L;
        scheduler.onCallStateChanged("call-1", PhoneLineCallState.STATE_ENDED, 3_002_000L);
        assertNull(scheduler.snapshot().pendingCallId());
        assertTrue(timer.scheduled.isEmpty());

        // Nor when Call 1 is removed entirely.
        scheduler.onCallRemoved("call-1");
        assertNull(scheduler.snapshot().pendingCallId());
        assertTrue(timer.scheduled.isEmpty());
        assertTrue(triggered.isEmpty());
    }

    // ---------------------------------------------------------------------
    // Monotonic sequence regressions (Finding 6)
    // ---------------------------------------------------------------------

    @Test
    public void retryKeepsTheNewestReportWhenUploadsOverlap() {
        PhoneLineCallState.Tracker tracker = new PhoneLineCallState.Tracker(1_000L);
        PhoneLineCallState.Snapshot idle = tracker.snapshot();
        PhoneLineCallState.Snapshot active = tracker.updateFromCompanionOutbound(
            "companion-1", PhoneLineCallState.STATE_ACTIVE, "+34960000002", 1_001L
        );
        assertEquals(active, PhoneLineDaemonTransport.snapshotForRetry(active, null));
        assertEquals(active, PhoneLineDaemonTransport.snapshotForRetry(active, idle));
        PhoneLineCallState.Snapshot ended = tracker.clearToIdle(1_002L);
        assertEquals(ended, PhoneLineDaemonTransport.snapshotForRetry(active, ended));
    }

    @Test
    public void lostGenerationRecoversLatestStateWithoutReplayingStaleIdle() throws Exception {
        for (long generation : new long[]{1L, 4L}) {
            PhoneLineCallState.Tracker previous = new PhoneLineCallState.Tracker(1_000L, generation);
            for (int n = 0; n < 19; n++) previous.clearToIdle(1_000L);
            JSONObject response = new JSONObject().put("callState", previous.snapshot().toProtocolJson());
            PhoneLineCallState.Tracker restarted = new PhoneLineCallState.Tracker(2_000L, 1);
            long submitted = restarted.snapshot().sequence();
            restarted.updateFromInCall(
                "call-1", PhoneLineCallState.TELECOM_STATE_RINGING, PhoneLineCallState.DIRECTION_INBOUND,
                "+34960000001", null, 0L, null, 2_001L
            );
            PhoneLineCallState.Snapshot retry = restarted.recoverRejectedUpload(submitted, response);
            assertEquals("ringing", retry.state());
            assertEquals(previous.snapshot().sequence() + 1, retry.sequence());
            assertNull(restarted.recoverRejectedUpload(submitted, response));
            assertNull(restarted.recoverRejectedUpload(retry.sequence(),
                new JSONObject().put("callState", retry.toProtocolJson())));
            assertEquals(retry.sequence() + 1, restarted.clearToIdle(2_002L).sequence());
        }
    }

    @Test
    public void restartedTrackerReportsRingingAboveThePreviousIdleEvenAfterClockRollback() throws Exception {
        PhoneLineCallState.Tracker previous = new PhoneLineCallState.Tracker(2_000L, 1);
        for (int i = 0; i < 19; i++) previous.clearToIdle(2_000L);
        long oldIdle = previous.snapshot().toProtocolJson().getLong("sequence");

        PhoneLineCallState.Tracker restarted = new PhoneLineCallState.Tracker(1_000L, 2);
        long freshIdle = restarted.snapshot().toProtocolJson().getLong("sequence");
        assertTrue(freshIdle > oldIdle);
        PhoneLineCallState.Snapshot ring = restarted.updateFromInCall(
            "call-1", PhoneLineCallState.TELECOM_STATE_RINGING, PhoneLineCallState.DIRECTION_INBOUND,
            "+34960000001", null, 0L, null, 1_001L
        );
        assertEquals(freshIdle + 1, ring.toProtocolJson().getLong("sequence"));
    }

    @Test
    public void trackerIncrementsSequenceMonotonicallyAcrossStateAndMetadataUpdates() throws Exception {
        PhoneLineCallState.Tracker tracker = new PhoneLineCallState.Tracker(1_000L);
        assertEquals(0L, tracker.snapshot().sequence());

        PhoneLineCallState.Snapshot ringing = tracker.updateFromInCall(
            "call-1",
            PhoneLineCallState.TELECOM_STATE_RINGING,
            PhoneLineCallState.DIRECTION_INBOUND,
            "+34 669-910-242",
            "Alice",
            0L,
            null,
            2_000L
        );
        assertEquals(1L, ringing.sequence());

        PhoneLineCallState.Snapshot active = tracker.updateFromInCall(
            "call-1",
            PhoneLineCallState.TELECOM_STATE_ACTIVE,
            PhoneLineCallState.DIRECTION_INBOUND,
            "+34 669-910-242",
            "Alice",
            2_500L,
            null,
            3_000L
        );
        assertEquals(2L, active.sequence());
        assertEquals(2L, active.toProtocolJson().getLong("sequence"));

        PhoneLineCallState.Snapshot fallback = tracker.updateFromTelephonyFallback(
            PhoneLineCallState.TELEPHONY_CALL_STATE_RINGING,
            "call-1",
            "+34 669-910-242",
            3_500L
        );
        assertEquals(3L, fallback.sequence());

        assertTrue(tracker.updateAudioAndRoleMetadata("usb_headset", true, true, 4_000L));
        PhoneLineCallState.Snapshot withMetadata = tracker.snapshot();
        assertEquals(4L, withMetadata.sequence());
        assertEquals(4L, withMetadata.toProtocolJson().getLong("sequence"));

        // Identical metadata is a no-op and must not advance the sequence.
        assertFalse(tracker.updateAudioAndRoleMetadata("usb_headset", true, true, 5_000L));
        assertEquals(4L, tracker.snapshot().sequence());

        PhoneLineCallState.Snapshot cleared = tracker.clearToIdle(6_000L);
        assertEquals(5L, cleared.sequence());
        assertEquals(5L, cleared.toProtocolJson().getLong("sequence"));
    }

    // ---------------------------------------------------------------------
    // Overlapping DTMF cancellation regressions (Finding 8)
    // ---------------------------------------------------------------------

    private static final class FakeFuture implements Future<Object> {
        boolean cancelled;
        boolean mayInterrupt;
        int cancelCount;

        @Override
        public boolean cancel(boolean mayInterruptIfRunning) {
            cancelled = true;
            mayInterrupt = mayInterruptIfRunning;
            cancelCount++;
            return true;
        }

        @Override
        public boolean isCancelled() {
            return cancelled;
        }

        @Override
        public boolean isDone() {
            return cancelled;
        }

        @Override
        public Object get() {
            return null;
        }

        @Override
        public Object get(long timeout, TimeUnit unit) {
            return null;
        }
    }

    @Test
    public void queuedDtmfCannotStartAfterPairingChanges() {
        var pairing = new AtomicReference<>("first");
        var task = new PhoneLineCallController.CancellableDtmfTask(
            () -> SecureCredentialPlugin.samePairing("first", pairing.get()), null);
        assertFalse(task.isCancelled());
        pairing.set("second");
        assertTrue(task.isCancelled());
    }

    @Test
    public void pairingChangeStopsDtmfDuringPlayback() {
        var pairing = new AtomicReference<>("first");
        var task = new PhoneLineCallController.CancellableDtmfTask(
            () -> SecureCredentialPlugin.samePairing("first", pairing.get()), null);
        var sink = new FakeToneSink(new ArrayList<>());
        var result = PhoneLineDtmfPlayer.playSequence("12", 150, 100,
            () -> !task.isCancelled(), sink, ms -> pairing.set(null));
        assertFalse(result.ok());
        assertEquals(List.of('1'), sink.played);
        assertEquals(1, sink.stopCount);
    }

    @Test
    public void pairingChangeStopsInBandDtmfBeforeTheNextAudioFrame() {
        var pairing = new AtomicReference<>("first");
        var task = new PhoneLineCallController.CancellableDtmfTask(
            () -> SecureCredentialPlugin.samePairing("first", pairing.get()), null);
        var frames = new ArrayList<byte[]>();
        var result = PhoneLineInBandDtmfSynthesizer.streamSequence(
            "12", 48000, 140, 100, task::isCancelled, frame -> {
                frames.add(frame);
                pairing.set("second");
                return true;
            });
        assertFalse(result.ok());
        assertEquals(1, frames.size());
        assertEquals("", result.digitsSent());
    }

    @Test
    public void cancellableDtmfTaskCancelBeforeAttachDeliversFailureOnceAndCancelsFuture() {
        List<PhoneLineDtmfPlayer.Result> results = new ArrayList<>();
        PhoneLineCallController.CancellableDtmfTask task =
            new PhoneLineCallController.CancellableDtmfTask(() -> true, results::add);

        task.cancel("Cancelled because cellular call ended");

        assertTrue(task.isCancelled());
        assertEquals(1, results.size());
        assertFalse(results.get(0).ok());
        assertEquals("", results.get(0).digitsSent());
        assertEquals("Cancelled because cellular call ended", results.get(0).error());

        FakeFuture future = new FakeFuture();
        task.attachFuture(future);
        assertTrue(future.cancelled);
        assertTrue(future.mayInterrupt);
        assertEquals(1, future.cancelCount);

        // Later deliveries and a duplicate cancel must not invoke the callback again.
        task.deliverOnce(PhoneLineDtmfPlayer.Result.success("123"));
        task.deliverOnce(PhoneLineDtmfPlayer.Result.failure("123", "late_failure"));
        task.cancel("second_cancel");
        assertEquals(1, results.size());
        assertEquals("Cancelled because cellular call ended", results.get(0).error());
    }

    @Test
    public void cancellableDtmfTaskCancelAfterAttachDeliversFailureOnceAndIgnoresLaterDeliveries() {
        List<PhoneLineDtmfPlayer.Result> results = new ArrayList<>();
        PhoneLineCallController.CancellableDtmfTask task =
            new PhoneLineCallController.CancellableDtmfTask(() -> true, results::add);
        FakeFuture future = new FakeFuture();
        task.attachFuture(future);

        assertFalse(task.isCancelled());
        assertFalse(future.cancelled);

        task.cancel("hangup");

        assertTrue(task.isCancelled());
        assertTrue(future.cancelled);
        assertTrue(future.mayInterrupt);
        assertEquals(1, future.cancelCount);
        assertEquals(1, results.size());
        assertFalse(results.get(0).ok());
        assertEquals("hangup", results.get(0).error());

        task.deliverOnce(PhoneLineDtmfPlayer.Result.success("5"));
        task.deliverOnce(PhoneLineDtmfPlayer.Result.failure("5", "duplicate"));
        assertEquals(1, results.size());
        assertEquals("hangup", results.get(0).error());
    }

    @Test
    public void cancellableDtmfTaskCancelAfterResultDeliveredDoesNotDeliverAgain() {
        List<PhoneLineDtmfPlayer.Result> results = new ArrayList<>();
        PhoneLineCallController.CancellableDtmfTask task =
            new PhoneLineCallController.CancellableDtmfTask(() -> true, results::add);

        task.deliverOnce(PhoneLineDtmfPlayer.Result.success("123"));
        task.cancel("Cancelled because cellular call ended");

        assertEquals(1, results.size());
        assertTrue(results.get(0).ok());
        assertEquals("123", results.get(0).digitsSent());
        assertNull(results.get(0).error());
    }

    // ---------------------------------------------------------------------
    // Shared primary-call selector regressions (Finding 9)
    // ---------------------------------------------------------------------

    @Test
    public void selectPrimaryCallIdHandlesCallWaitingAndExcludesDisconnectedCalls() {
        var call1Holding = new PhoneLineCallState.CallEntry(
            "call-1", PhoneLineCallState.TELECOM_STATE_HOLDING);
        var call1Ringing = new PhoneLineCallState.CallEntry(
            "call-1", PhoneLineCallState.TELECOM_STATE_RINGING);
        var call1Disconnected = new PhoneLineCallState.CallEntry(
            "call-1", PhoneLineCallState.TELECOM_STATE_DISCONNECTED);
        var call2Active = new PhoneLineCallState.CallEntry(
            "call-2", PhoneLineCallState.TELECOM_STATE_ACTIVE);
        var call2Ringing = new PhoneLineCallState.CallEntry(
            "call-2", PhoneLineCallState.TELECOM_STATE_RINGING);

        assertEquals(
            "call-2",
            PhoneLineCallState.selectPrimaryCallId(List.of(call1Holding, call2Active), false)
        );
        assertEquals(
            "call-2",
            PhoneLineCallState.selectPrimaryCallId(List.of(call1Ringing, call2Active), false)
        );
        assertEquals(
            "call-2",
            PhoneLineCallState.selectPrimaryCallId(List.of(call1Disconnected, call2Ringing), true)
        );
        assertNull(PhoneLineCallState.selectPrimaryCallId(List.of(call1Disconnected), true));
        assertEquals(
            "call-1",
            PhoneLineCallState.selectPrimaryCallId(List.of(call1Disconnected), false)
        );
        assertNull(PhoneLineCallState.selectPrimaryCallId(List.of(), true));
        assertNull(PhoneLineCallState.selectPrimaryCallId(null, false));
    }

    // ---------------------------------------------------------------------
    // Strict USB headset classification regressions (Finding 11)
    // ---------------------------------------------------------------------

    @Test
    public void isUsbAudioHeadsetDeviceClassifiesOnlyRealUsbHeadsets() {
        assertTrue(PhoneLineAudioRouteSelector.isUsbAudioHeadsetDevice(
            PhoneLineAudioRouteSelector.AUDIO_DEVICE_TYPE_USB_HEADSET,
            "USB Headset",
            true,
            true
        ));
        assertTrue(PhoneLineAudioRouteSelector.isUsbAudioHeadsetDevice(
            PhoneLineAudioRouteSelector.AUDIO_DEVICE_TYPE_USB_DEVICE,
            "VocalisHeadset",
            true,
            true
        ));
        assertFalse(PhoneLineAudioRouteSelector.isUsbAudioHeadsetDevice(
            PhoneLineAudioRouteSelector.AUDIO_DEVICE_TYPE_USB_DEVICE,
            "VocalisHeadset",
            true,
            false
        ));
        assertFalse(PhoneLineAudioRouteSelector.isUsbAudioHeadsetDevice(
            PhoneLineAudioRouteSelector.AUDIO_DEVICE_TYPE_USB_DEVICE,
            "USB Keyboard",
            true,
            true
        ));
        assertFalse(PhoneLineAudioRouteSelector.isUsbAudioHeadsetDevice(
            PhoneLineAudioRouteSelector.AUDIO_DEVICE_TYPE_WIRED_HEADSET,
            "VocalisHeadset",
            true,
            true
        ));
        assertFalse(PhoneLineAudioRouteSelector.isUsbAudioHeadsetDevice(
            PhoneLineAudioRouteSelector.AUDIO_DEVICE_TYPE_WIRED_HEADSET,
            "Wired Headset",
            true,
            true
        ));
    }

    @Test
    public void isUsbHeadsetConnectedRejectsGenericWiredHeadsetAndAcceptsVocalis() {
        var genericWired = endpoint(
            "ep-wired-generic",
            "Wired Headset",
            PhoneLineAudioRouteSelector.ROUTE_WIRED_HEADSET
        );
        var vocalisWired = endpoint(
            "ep-wired-vocalis",
            "VocalisHeadset",
            PhoneLineAudioRouteSelector.ROUTE_WIRED_HEADSET
        );
        var usbHeadset = endpoint(
            "ep-usb-headset",
            "Headset",
            PhoneLineAudioRouteSelector.ROUTE_USB_HEADSET
        );

        assertFalse(PhoneLineAudioRouteSelector.isUsbHeadsetConnected(List.of(genericWired), false));
        assertTrue(PhoneLineAudioRouteSelector.isUsbHeadsetConnected(List.of(vocalisWired), false));
        assertTrue(PhoneLineAudioRouteSelector.isUsbHeadsetConnected(List.of(usbHeadset), false));
    }

    // ---------------------------------------------------------------------
    // Domestic carrier Caller ID E.164 normalization & CallStyle lifecycle
    // ---------------------------------------------------------------------

    @Test
    public void normalizeCountryIsoParsesSingleAndDualSimValues() {
        assertEquals("ES", PhoneLineNumberNormalizer.normalizeCountryIso("es"));
        assertEquals("ES", PhoneLineNumberNormalizer.normalizeCountryIso(" ES "));
        assertEquals("ES", PhoneLineNumberNormalizer.normalizeCountryIso("es,"));
        assertEquals("GB", PhoneLineNumberNormalizer.normalizeCountryIso(",gb"));
        assertEquals("ES", PhoneLineNumberNormalizer.normalizeCountryIso("es,us"));
        assertNull(PhoneLineNumberNormalizer.normalizeCountryIso(""));
        assertNull(PhoneLineNumberNormalizer.normalizeCountryIso(","));
        assertNull(PhoneLineNumberNormalizer.normalizeCountryIso("esp"));
        assertNull(PhoneLineNumberNormalizer.normalizeCountryIso("12"));
        assertNull(PhoneLineNumberNormalizer.normalizeCountryIso(null));
    }

    @Test
    public void normalizeE164ResolvesDomesticCarrierNumbersAndKeepsStrictGuards() {
        List<String> formatterCalls = new ArrayList<>();
        PhoneLineNumberNormalizer.DomesticE164Formatter spainAndUkFormatter = (digits, iso) -> {
            formatterCalls.add(iso + ":" + digits);
            if ("ES".equals(iso) && digits.length() == 9) {
                return "+34" + digits;
            }
            if ("GB".equals(iso) && digits.startsWith("0") && digits.length() == 11) {
                return "+44" + digits.substring(1);
            }
            return null;
        };

        // Spanish 9-digit domestic mobile (with tel: and RFC 3966 params + visual spacing)
        assertEquals(
            "+34612345678",
            PhoneLineNumberNormalizer.normalizeE164("612345678", "es,", spainAndUkFormatter)
        );
        assertEquals(
            "+34612345678",
            PhoneLineNumberNormalizer.normalizeE164("tel:612 345 678;cpc=ordinary", "ES", spainAndUkFormatter)
        );
        // UK domestic trunk-prefix mobile
        assertEquals(
            "+447700900123",
            PhoneLineNumberNormalizer.normalizeE164("07700 900123", "gb", spainAndUkFormatter)
        );
        assertEquals(3, formatterCalls.size());

        // Already-international handles must bypass the domestic formatter completely.
        assertEquals(
            "+447700900123",
            PhoneLineNumberNormalizer.normalizeE164("+44 7700 900123", "ES", spainAndUkFormatter)
        );
        assertEquals(
            "+447700900123",
            PhoneLineNumberNormalizer.normalizeE164("00447700900123", "ES", spainAndUkFormatter)
        );
        assertEquals(3, formatterCalls.size());

        // Withheld, MMI/USSD, SIP, and short emergency codes must fail closed without invoking formatter.
        assertNull(PhoneLineNumberNormalizer.normalizeE164("Private", "ES", spainAndUkFormatter));
        assertNull(PhoneLineNumberNormalizer.normalizeE164("Restricted", "ES", spainAndUkFormatter));
        assertNull(PhoneLineNumberNormalizer.normalizeE164("*#06#", "ES", spainAndUkFormatter));
        assertNull(PhoneLineNumberNormalizer.normalizeE164("sip:alice@example.com", "ES", spainAndUkFormatter));
        assertNull(PhoneLineNumberNormalizer.normalizeE164("112", "ES", spainAndUkFormatter));
        assertEquals(3, formatterCalls.size());

        // Shortcodes rejected by formatter stay null; invalid formatter output fails closed.
        assertNull(PhoneLineNumberNormalizer.normalizeE164("1004", "ES", spainAndUkFormatter));
        assertNull(PhoneLineNumberNormalizer.normalizeE164("612345678", "ES", (d, iso) -> "not-e164"));
        assertNull(PhoneLineNumberNormalizer.normalizeE164("612345678", "ES", (d, iso) -> "34612345678"));

        // Outbound dial target validation must NEVER accept domestic non-+ numbers.
        assertNull(PhoneLineNumberNormalizer.normalizeDialableTarget("612345678"));
        assertEquals("+34612345678", PhoneLineNumberNormalizer.normalizeDialableTarget("+34 612 345 678"));
    }

    @Test
    public void stateTrackerNormalizesDomesticCallerIdUsingCountryIso() {
        PhoneLineCallState.Tracker tracker = new PhoneLineCallState.Tracker(1_000L);
        PhoneLineNumberNormalizer.DomesticE164Formatter esFormatter = (digits, iso) ->
            "ES".equals(iso) && digits.length() == 9 ? "+34" + digits : null;

        PhoneLineCallState.Snapshot snap = tracker.updateFromInCall(
            "call-1",
            PhoneLineCallState.TELECOM_STATE_RINGING,
            PhoneLineCallState.DIRECTION_INBOUND,
            "612345678",
            null,
            0L,
            null,
            2_000L,
            "es,",
            esFormatter
        );
        assertEquals("+34612345678", snap.callerNumber());
        assertEquals(PhoneLineCallState.STATE_RINGING, snap.state());
    }

    @Test
    public void callNotificationPlanCancelsIncomingBannerWhenCallBecomesActiveOrEnds() {
        PhoneLineInCallService.CallNotificationPlan ringing =
            PhoneLineInCallService.planCallNotification(PhoneLineCallState.TELECOM_STATE_RINGING);
        assertFalse(ringing.cancelIncoming());
        assertTrue(ringing.cancelOngoing());
        assertTrue(ringing.postIncoming());
        assertFalse(ringing.postOngoing());

        PhoneLineInCallService.CallNotificationPlan simulated =
            PhoneLineInCallService.planCallNotification(PhoneLineCallState.TELECOM_STATE_SIMULATED_RINGING);
        assertFalse(simulated.cancelIncoming());
        assertTrue(simulated.cancelOngoing());
        assertTrue(simulated.postIncoming());
        assertFalse(simulated.postOngoing());

        for (int ongoingState : new int[] {
            PhoneLineCallState.TELECOM_STATE_ACTIVE,
            PhoneLineCallState.TELECOM_STATE_DIALING,
            PhoneLineCallState.TELECOM_STATE_HOLDING,
            PhoneLineCallState.TELECOM_STATE_CONNECTING,
        }) {
            PhoneLineInCallService.CallNotificationPlan active =
                PhoneLineInCallService.planCallNotification(ongoingState);
            assertTrue("state=" + ongoingState + " must cancel incoming heads-up", active.cancelIncoming());
            assertFalse(active.cancelOngoing());
            assertFalse(active.postIncoming());
            assertTrue(active.postOngoing());
        }

        for (int endedState : new int[] {
            PhoneLineCallState.TELECOM_STATE_DISCONNECTED,
            PhoneLineCallState.TELECOM_STATE_DISCONNECTING,
        }) {
            PhoneLineInCallService.CallNotificationPlan ended =
                PhoneLineInCallService.planCallNotification(endedState);
            assertTrue(ended.cancelIncoming());
            assertTrue(ended.cancelOngoing());
            assertFalse(ended.postIncoming());
            assertFalse(ended.postOngoing());
        }
    }
}
