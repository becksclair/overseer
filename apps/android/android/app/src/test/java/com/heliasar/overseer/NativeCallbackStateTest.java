package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class NativeCallbackStateTest {
    @Test
    public void replacementNeedsAConfirmedTeardownAndKeepsALogicalHangupFence() {
        NativeCallbackState<String> state = new NativeCallbackState<>();
        NativeCallbackState.Owner owner = state.claimActiveCall("thread", 1, "service");
        assertNotNull(owner);
        assertNull(state.claimReplacement("thread", 1, "service"));
        state.authorizeReplacement(owner);
        assertNull(state.claimReplacement("thread", 1, "different-service"));
        state.advanceActiveCallEpoch("thread", 2);
        assertNull(state.claimReplacement("thread", 1, "service"));
        assertSame(owner, state.claimReplacement("thread", 2, "service"));
        assertNull(state.claimReplacement("thread", 2, "service"));

        // A lost POST response allows another confirmed DELETE, never a blind second POST.
        state.authorizeReplacement(owner);
        state.authorizeReplacement(owner);
        assertNull(state.claimActiveCall("thread", 2, "service"));
        assertEquals(new NativeCallbackState.ActiveCall("thread", 2, "service"), state.detachActiveCall());
        assertNotNull(state.claimActiveCall("thread", 2, "new"));
        assertNull(state.claimReplacement("thread", 2, "service"));
    }

    @Test
    public void finalHangupBeforeReplacementPostFreesRecoveredClaim() {
        NativeCallbackState<String> state = new NativeCallbackState<>();
        NativeCallbackState.Owner owner = state.claimActiveCall("thread", 5, "voice0");
        state.authorizeReplacement(owner);
        assertNull(state.claimActiveCall("thread", 5, "voice1"));
        state.releaseActiveCall(state.ownedCall("thread", 5, "voice0"));
        assertNotNull(state.claimActiveCall("thread", 5, "voice1"));
        assertNull(state.claimReplacement("thread", 5, "voice0"));
    }

    @Test
    public void postingCallCanReleaseItsOwnRebasedClaim() {
        NativeCallbackState<String> state = new NativeCallbackState<>();
        NativeCallbackState.Owner posting = state.claimActiveCall("thread", 7, "service");
        state.advanceActiveCallEpoch("thread", 8);
        assertSame(posting, state.ownedCall("thread", 7, "service"));
        assertEquals(new NativeCallbackState.ActiveCall("thread", 8, "service"), state.current(posting));
        state.releaseActiveCall(posting);
        NativeCallbackState.Owner next = state.claimActiveCall("thread", 8, "next-service");
        assertNotNull("failed signaling must release its rebased claim", next);
        state.releaseActiveCall(posting);
        assertNull(state.current(posting));
        assertNull(state.ownedCall("thread", 8, "service"));
        assertNull(state.ownedCall("thread", 8, null));
        assertSame(next, state.ownedCall("thread", 8, "next-service"));
    }

    @Test
    public void legacyTeardownRequiresTheCurrentEpoch() {
        NativeCallbackState<String> state = new NativeCallbackState<>();
        NativeCallbackState.Owner owner = state.claimActiveCall("session-a", 3, null);
        state.advanceActiveCallEpoch("other-session", 9);
        assertNull(state.ownedCall("session-a", 2, null));
        assertSame(owner, state.ownedCall("session-a", 3, null));
        state.advanceActiveCallEpoch("session-a", 4);
        assertNull(state.ownedCall("session-a", 3, null));
        assertSame(owner, state.ownedCall("session-a", 4, null));
        state.releaseActiveCall(owner);
        assertNotNull(state.claimActiveCall("session-b", 1, null));
    }

    @Test
    public void failedOrCancelledHandshakeSettlesExactlyOnceAndFencesLateCallbacks() {
        NativeCallbackState<String> state = new NativeCallbackState<>();
        long failedGeneration = state.beginControl("failed");
        assertTrue(state.finishControl(failedGeneration));
        assertFalse(state.isCurrentControl(failedGeneration));
        assertEquals("failed", state.takePendingControl(failedGeneration));
        assertNull(state.takePendingControl(failedGeneration));
        assertFalse(state.finishControl(failedGeneration));

        long cancelledGeneration = state.beginControl("cancelled");
        assertEquals("cancelled", state.cancelControl());
        assertFalse(state.isCurrentControl(cancelledGeneration));
        assertNull(state.takePendingControl(cancelledGeneration));
    }

    @Test
    public void foregroundCleanupDetachesTheReconnectEpochBeforeTransportFailure() {
        NativeCallbackState<String> state = new NativeCallbackState<>();
        assertNotNull(state.claimActiveCall("session-a", 1, null));
        state.advanceActiveCallEpoch("session-a", 4);
        assertEquals(
            new NativeCallbackState.ActiveCall("session-a", 4, null),
            state.detachActiveCall()
        );
        assertNull(state.detachActiveCall());
        assertNotNull(state.claimActiveCall("session-b", 1, null));
    }

    @Test
    public void analysisSwapAuthorizesActiveOwnedCallOnCurrentEpochOnly() {
        NativeCallbackState<String> state = new NativeCallbackState<>();
        NativeCallbackState.Owner owner = state.claimActiveCall("thread", 3, "service-1");
        assertNotNull(owner);
        // Analysis hot-swap succeeds directly on the active owned call without a prior DELETE.
        assertSame(owner, state.claimAnalysisSwap("thread", 3, "service-1"));
        assertSame(owner, state.claimAnalysisSwap("thread", 3, "service-1"));
        // Rejects wrong epoch, wrong service id, null service id, or released call.
        assertNull(state.claimAnalysisSwap("thread", 2, "service-1"));
        assertNull(state.claimAnalysisSwap("thread", 3, "other-service"));
        assertNull(state.claimAnalysisSwap("thread", 3, null));
        state.advanceActiveCallEpoch("thread", 4);
        assertNull(state.claimAnalysisSwap("thread", 3, "service-1"));
        assertSame(owner, state.claimAnalysisSwap("thread", 4, "service-1"));
        state.releaseActiveCall(owner);
        assertNull(state.claimAnalysisSwap("thread", 4, "service-1"));
    }
}
