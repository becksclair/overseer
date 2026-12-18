package com.heliasar.overseer.wear

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WearAssistantLaunchTest {
    private fun ready(authorized: Boolean = true, micGranted: Boolean = true) =
        WearAssistantLaunchState.Preconditions(
            resumed = true,
            unlocked = true,
            interactive = true,
            microphoneGranted = micGranted,
            assistantAuthorized = authorized,
        )

    @Test
    fun acceptsAssistActionsAndVerifiedHandoffAndConsumesOnce() {
        val state = WearAssistantLaunchState()
        assertFalse(state.recordIntent("android.intent.action.MAIN", false, false, false, true, 1_000L))
        assertFalse(state.recordIntent(null, false, false, false, true, 1_000L))
        assertFalse(state.recordIntent("com.example.OTHER", false, false, false, true, 1_000L))

        for (action in listOf(
            WearAssistantLaunchState.ACTION_ASSIST,
            WearAssistantLaunchState.ACTION_VOICE_COMMAND,
            WearAssistantLaunchState.ACTION_VOICE_ASSIST,
        )) {
            assertTrue(state.recordIntent(action, false, false, false, true, 2_000L))
            assertEquals(
                WearAssistantLaunchState.Decision.START_CALL,
                state.evaluate(hasTarget = true, loadingTarget = false, callActive = false, preconditions = ::ready, nowMs = 2_200L),
            )
            assertEquals(
                WearAssistantLaunchState.Decision.NONE,
                state.evaluate(hasTarget = true, loadingTarget = false, callActive = false, preconditions = ::ready, nowMs = 2_300L),
            )
        }

        assertTrue(state.recordIntent(WearAssistantHandoff.ACTION_HANDOFF, false, false, true, true, 3_000L))
        assertEquals(
            WearAssistantLaunchState.Decision.START_CALL,
            state.evaluate(
                hasTarget = true,
                loadingTarget = false,
                callActive = false,
                preconditions = { ready(authorized = false) },
                nowMs = 3_100L,
            ),
        )
    }

    @Test
    fun waitsWhileThreadsLoadThenStartsCallWhenTargetResolves() {
        val state = WearAssistantLaunchState()
        assertTrue(state.recordIntent(WearAssistantLaunchState.ACTION_ASSIST, false, false, false, true, 1_000L))

        assertEquals(
            WearAssistantLaunchState.Decision.WAIT_FOR_TARGET,
            state.evaluate(hasTarget = false, loadingTarget = true, callActive = false, preconditions = ::ready, nowMs = 1_500L),
        )
        assertTrue(state.isPending())

        assertEquals(
            WearAssistantLaunchState.Decision.START_CALL,
            state.evaluate(hasTarget = true, loadingTarget = false, callActive = false, preconditions = ::ready, nowMs = 2_500L),
        )
        assertFalse(state.isPending())
    }

    @Test
    fun clearsPendingLaunchWhenThreadLoadFailsOrReturnsNoTarget() {
        val state = WearAssistantLaunchState()
        assertTrue(state.recordIntent(WearAssistantLaunchState.ACTION_ASSIST, false, false, false, true, 1_000L))
        assertEquals(
            WearAssistantLaunchState.Decision.WAIT_FOR_TARGET,
            state.evaluate(hasTarget = false, loadingTarget = true, callActive = false, preconditions = ::ready, nowMs = 1_200L),
        )
        assertEquals(
            WearAssistantLaunchState.Decision.BLOCKED,
            state.evaluate(hasTarget = false, loadingTarget = false, callActive = false, preconditions = ::ready, nowMs = 1_800L),
        )
        assertFalse(state.isPending())
    }

    @Test
    fun rejectsLockedScreenRecentsReplaySavedStateAndNormalReentry() {
        val state = WearAssistantLaunchState()
        assertTrue(state.recordIntent(WearAssistantLaunchState.ACTION_ASSIST, false, false, false, true, 1_000L))
        assertFalse(state.recordIntent(WearAssistantLaunchState.ACTION_ASSIST, true, false, false, true, 1_100L))
        assertFalse(state.isPending())

        assertFalse(state.recordIntent(WearAssistantLaunchState.ACTION_ASSIST, false, true, true, true, 1_200L))
        assertFalse(state.isPending())

        assertFalse(state.recordIntent(WearAssistantHandoff.ACTION_HANDOFF, false, false, true, false, 1_250L))
        assertFalse(state.isPending())
        assertEquals(
            WearAssistantLaunchState.Decision.NONE,
            state.evaluate(hasTarget = true, loadingTarget = false, callActive = false, preconditions = ::ready, nowMs = 1_500L),
        )

        assertTrue(state.recordIntent(WearAssistantLaunchState.ACTION_ASSIST, false, false, false, true, 1_300L))
        assertFalse(state.recordIntent("android.intent.action.MAIN", false, false, false, true, 1_400L))
        assertFalse(state.isPending())
    }

    @Test
    fun failsClosedOnPreconditionsMissingMicActiveCallAndExpiry() {
        val blockedCases = listOf(
            WearAssistantLaunchState.Preconditions(false, true, true, true, true),
            WearAssistantLaunchState.Preconditions(true, false, true, true, true),
            WearAssistantLaunchState.Preconditions(true, true, false, true, true),
            WearAssistantLaunchState.Preconditions(true, true, true, true, false),
        )
        for (preconditions in blockedCases) {
            val state = WearAssistantLaunchState()
            assertTrue(state.recordIntent(WearAssistantLaunchState.ACTION_ASSIST, false, false, false, true, 1_000L))
            assertEquals(
                WearAssistantLaunchState.Decision.BLOCKED,
                state.evaluate(hasTarget = true, loadingTarget = false, callActive = false, preconditions = { preconditions }, nowMs = 1_100L),
            )
            assertFalse(state.isPending())
        }

        val micState = WearAssistantLaunchState()
        assertTrue(micState.recordIntent(WearAssistantLaunchState.ACTION_ASSIST, false, false, false, true, 1_000L))
        assertEquals(
            WearAssistantLaunchState.Decision.MISSING_MICROPHONE,
            micState.evaluate(
                hasTarget = false,
                loadingTarget = true,
                callActive = false,
                preconditions = { ready(micGranted = false) },
                nowMs = 1_100L,
            ),
        )
        assertFalse(micState.isPending())

        val activeState = WearAssistantLaunchState()
        assertTrue(activeState.recordIntent(WearAssistantLaunchState.ACTION_ASSIST, false, false, false, true, 1_000L))
        assertEquals(
            WearAssistantLaunchState.Decision.NONE,
            activeState.evaluate(hasTarget = true, loadingTarget = false, callActive = true, preconditions = ::ready, nowMs = 1_100L),
        )
        assertFalse(activeState.isPending())

        val expiredState = WearAssistantLaunchState()
        assertTrue(expiredState.recordIntent(WearAssistantLaunchState.ACTION_ASSIST, false, false, false, true, 10_000L))
        assertEquals(
            WearAssistantLaunchState.Decision.BLOCKED,
            expiredState.evaluate(
                hasTarget = true,
                loadingTarget = false,
                callActive = false,
                preconditions = ::ready,
                nowMs = 10_000L + WearAssistantLaunchState.TTL_MILLIS + 1L,
            ),
        )
        assertFalse(expiredState.isPending())

        assertTrue(expiredState.recordIntent(WearAssistantLaunchState.ACTION_ASSIST, false, false, false, true, 20_000L))
        assertEquals(
            WearAssistantLaunchState.Decision.BLOCKED,
            expiredState.evaluate(
                hasTarget = true,
                loadingTarget = false,
                callActive = false,
                preconditions = ::ready,
                nowMs = 19_999L,
            ),
        )
        assertFalse(expiredState.isPending())
    }

    @Test
    fun handoffStoreIsSingleUseTtlBoundedAndRejectsSpoofedTokens() {
        val store = WearAssistantHandoffStore(ttlMillis = 5_000L)
        assertFalse(store.claim("forged", 1_000L))

        val first = store.issue(1_000L, "tok-1")
        assertFalse(store.claim("wrong", 1_500L))
        assertTrue(store.claim(first, 1_500L))
        assertFalse(store.claim(first, 1_600L))

        val second = store.issue(2_000L, "tok-2")
        val third = store.issue(2_500L, "tok-3")
        assertTrue(store.claim(second, 2_600L))
        assertFalse(store.claim(second, 2_650L))
        assertTrue(store.claim(third, 7_500L))
        assertFalse(store.claim(third, 7_500L))

        val expired = store.issue(10_000L, "tok-4")
        assertFalse(store.claim(expired, 15_001L))

        val cleared = store.issue(20_000L, "tok-5")
        store.clear(cleared)
        assertFalse(store.claim(cleared, 20_100L))
    }
}
