package com.heliasar.overseer;

import static org.junit.Assert.*;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;

public class AssistantLaunchStateTest {
    private static AssistantLaunchState.Preconditions ready() {
        return new AssistantLaunchState.Preconditions(true, true, true, true, true, true, false);
    }

    @Test public void acceptsOnlyAssistAndVoiceCommandAndClearsOnNormalLaunches() {
        var state = new AssistantLaunchState();
        assertFalse(state.recordIntent("android.intent.action.MAIN", false, false, 1_000L));
        assertFalse(state.recordIntent(null, false, false, 1_000L));
        assertFalse(state.recordIntent("com.example.CUSTOM", false, false, 1_000L));

        assertTrue(state.recordIntent(AssistantLaunchState.ACTION_ASSIST, false, false, 1_000L));
        // Returning via launcher or notification must discard any stale assistant trigger.
        assertFalse(state.recordIntent("android.intent.action.MAIN", false, false, 1_100L));
        assertEquals(AssistantLaunchState.Outcome.NONE, state.consume(AssistantLaunchStateTest::ready, 1_200L));

        assertTrue(state.recordIntent(AssistantLaunchState.ACTION_VOICE_COMMAND, false, false, 2_000L));
        var consumed = state.consume(AssistantLaunchStateTest::ready, 2_500L);
        assertTrue(consumed.invoked());
        assertTrue(consumed.autoStart());
        assertEquals(AssistantLaunchState.Outcome.NONE, state.consume(AssistantLaunchStateTest::ready, 2_600L));
    }

    @Test public void rejectsRecentsReplayAndSavedStateRecreation() {
        var state = new AssistantLaunchState();
        assertTrue(state.recordIntent(AssistantLaunchState.ACTION_ASSIST, false, false, 1_000L));
        assertFalse(state.recordIntent(AssistantLaunchState.ACTION_ASSIST, true, false, 1_100L));
        assertEquals(AssistantLaunchState.Outcome.NONE, state.consume(AssistantLaunchStateTest::ready, 1_200L));

        assertFalse(state.recordIntent(AssistantLaunchState.ACTION_ASSIST, false, true, 2_000L));
        assertEquals(AssistantLaunchState.Outcome.NONE, state.consume(AssistantLaunchStateTest::ready, 2_100L));

        // A later warm assistant intent after recreation still succeeds.
        assertTrue(state.recordIntent(AssistantLaunchState.ACTION_ASSIST, false, false, 3_000L));
        var consumed = state.consume(AssistantLaunchStateTest::ready, 3_100L);
        assertTrue(consumed.invoked());
        assertTrue(consumed.autoStart());
    }

    @Test public void validateKeepsTokenArmedOnceAndEmptyConsumePreservesUpdateGrace() {
        var state = new AssistantLaunchState();
        assertTrue(state.recordIntent(AssistantLaunchState.ACTION_ASSIST, false, false, 10_000L));
        assertTrue(state.isBusyForUpdates(10_050L));
        var validated = state.validateForResume(AssistantLaunchStateTest::ready, 10_050L);
        assertTrue(validated.invoked());
        assertTrue(validated.autoStart());

        var consumed = state.consume(validated.id(), AssistantLaunchStateTest::ready, 10_500L);
        assertEquals(validated, consumed);

        // An extra empty consume must not cancel the 5 s startup grace window.
        assertEquals(AssistantLaunchState.Outcome.NONE, state.consume(AssistantLaunchStateTest::ready, 10_600L));
        assertTrue(state.isBusyForUpdates(10_500L + AssistantLaunchState.STARTUP_GRACE_MILLIS));
        assertFalse(state.isBusyForUpdates(10_500L + AssistantLaunchState.STARTUP_GRACE_MILLIS + 1L));
        assertEquals(AssistantLaunchState.Outcome.NONE,
            state.validateForResume(AssistantLaunchStateTest::ready, 10_700L));
    }

    @Test public void staleExpectedIdCannotConsumeNewerInvocationToken() {
        var state = new AssistantLaunchState();
        assertTrue(state.recordIntent(AssistantLaunchState.ACTION_ASSIST, false, false, 1_000L));
        long firstId = state.validateForResume(AssistantLaunchStateTest::ready, 1_050L).id();

        assertTrue(state.recordIntent(AssistantLaunchState.ACTION_ASSIST, false, false, 2_000L));
        long secondId = state.validateForResume(AssistantLaunchStateTest::ready, 2_050L).id();
        assertNotEquals(firstId, secondId);

        assertEquals(AssistantLaunchState.Outcome.NONE,
            state.consume(firstId, AssistantLaunchStateTest::ready, 2_100L));
        var consumed = state.consume(secondId, AssistantLaunchStateTest::ready, 2_150L);
        assertTrue(consumed.invoked());
        assertTrue(consumed.autoStart());
        assertEquals(secondId, consumed.id());
    }

    @Test public void skipsEvaluatingPreconditionsWhenNothingIsPendingOrExpired() {
        var state = new AssistantLaunchState();
        var calls = new AtomicInteger();
        assertEquals(AssistantLaunchState.Outcome.NONE, state.validateForResume(() -> {
            calls.incrementAndGet();
            return ready();
        }, 1_000L));
        assertEquals(0, calls.get());

        assertTrue(state.recordIntent(AssistantLaunchState.ACTION_ASSIST, false, false, 1_000L));
        // Past auto-start TTL: not busy for updates, skips preconditions, disables autoStart, preserves quiet invoked.
        assertFalse(state.isBusyForUpdates(1_000L + AssistantLaunchState.TTL_MILLIS + 1L));
        var expired = state.consume(() -> {
            calls.incrementAndGet();
            return ready();
        }, 1_000L + AssistantLaunchState.TTL_MILLIS + 1L);
        assertTrue(expired.invoked());
        assertFalse(expired.autoStart());
        assertEquals(0, calls.get());
        assertFalse(state.isBusyForUpdates(1_000L + AssistantLaunchState.TTL_MILLIS + 2L));
    }

    @Test public void expiresAutoStartAfterTtlOrClockRegressionWhileKeepingQuietInvokedUntilConsume() {
        var state = new AssistantLaunchState();
        assertTrue(state.recordIntent(AssistantLaunchState.ACTION_ASSIST, false, false, 10_000L));
        var atEdge = state.validateForResume(AssistantLaunchStateTest::ready, 10_000L + AssistantLaunchState.TTL_MILLIS);
        assertTrue(atEdge.invoked());
        assertTrue(atEdge.autoStart());
        var pastEdge = state.consume(AssistantLaunchStateTest::ready, 10_000L + AssistantLaunchState.TTL_MILLIS + 1L);
        assertTrue(pastEdge.invoked());
        assertFalse(pastEdge.autoStart());
        assertEquals(AssistantLaunchState.Outcome.NONE,
            state.consume(AssistantLaunchStateTest::ready, 10_000L + AssistantLaunchState.TTL_MILLIS + 2L));

        assertTrue(state.recordIntent(AssistantLaunchState.ACTION_ASSIST, false, false, 50_000L));
        var regressed = state.consume(AssistantLaunchStateTest::ready, 49_999L);
        assertTrue(regressed.invoked());
        assertFalse(regressed.autoStart());
        assertEquals(AssistantLaunchState.Outcome.NONE, state.consume(AssistantLaunchStateTest::ready, 50_000L));
    }

    @Test public void anyFailedPreconditionLatchesAutoStartOffAndDoesNotBlockUpdates() {
        AssistantLaunchState.Preconditions[] blocked = new AssistantLaunchState.Preconditions[] {
            new AssistantLaunchState.Preconditions(false, true, true, true, true, true, false),
            new AssistantLaunchState.Preconditions(true, false, true, true, true, true, false),
            new AssistantLaunchState.Preconditions(true, true, false, true, true, true, false),
            new AssistantLaunchState.Preconditions(true, true, true, false, true, true, false),
            new AssistantLaunchState.Preconditions(true, true, true, true, false, true, false),
            new AssistantLaunchState.Preconditions(true, true, true, true, true, false, false),
            new AssistantLaunchState.Preconditions(true, true, true, true, true, true, true),
            null,
        };
        for (var preconditions : blocked) {
            var state = new AssistantLaunchState();
            assertTrue(state.recordIntent(AssistantLaunchState.ACTION_ASSIST, false, false, 1_000L));
            var rejected = state.validateForResume(() -> preconditions, 1_100L);
            assertTrue(rejected.invoked());
            assertFalse(rejected.autoStart());
            // A rejected warm invocation must not keep updates blocked for the rest of the session.
            assertFalse(state.isBusyForUpdates(1_100L));
            assertFalse(state.isBusyForUpdates(600_000L));
            // Must keep autoStart latched off even if preconditions later become true (e.g. user unlocks later),
            // while still reporting invoked=true once so cold startup suppresses first-run prompts.
            var consumed = state.consume(AssistantLaunchStateTest::ready, 1_200L);
            assertTrue(consumed.invoked());
            assertFalse(consumed.autoStart());
            assertFalse(state.isBusyForUpdates(1_200L));
            assertEquals(AssistantLaunchState.Outcome.NONE,
                state.consume(AssistantLaunchStateTest::ready, 1_250L));
        }
    }

    @Test public void clearDiscardsPendingLaunchAndUpdateGrace() {
        var state = new AssistantLaunchState();
        assertTrue(state.recordIntent(AssistantLaunchState.ACTION_ASSIST, false, false, 1_000L));
        var consumed = state.consume(AssistantLaunchStateTest::ready, 1_050L);
        assertTrue(consumed.autoStart());
        assertTrue(state.isBusyForUpdates(1_100L));
        state.clear();
        assertFalse(state.isBusyForUpdates(1_100L));
        assertEquals(AssistantLaunchState.Outcome.NONE, state.consume(AssistantLaunchStateTest::ready, 1_150L));
    }
}
