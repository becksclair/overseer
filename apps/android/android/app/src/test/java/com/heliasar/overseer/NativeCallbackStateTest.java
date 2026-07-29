package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class NativeCallbackStateTest {
    @Test
    public void reconnectAdvancesTeardownFenceAndPermitsTheNextCall() {
        NativeCallbackState<String> state = new NativeCallbackState<>();
        assertTrue(state.claimActiveCall("session-a", 1));
        state.advanceActiveCallEpoch("session-a", 2);
        assertTrue(state.isActiveCall("session-a", 2));
        assertFalse(state.isActiveCall("session-a", 1));

        state.releaseActiveCall("session-a", 2);
        assertTrue(state.claimActiveCall("session-b", 1));
    }

    @Test
    public void staleCallbackCannotAdvanceOrReleaseANewerCall() {
        NativeCallbackState<String> state = new NativeCallbackState<>();
        assertTrue(state.claimActiveCall("session-a", 3));
        state.advanceActiveCallEpoch("other-session", 9);
        state.releaseActiveCall("session-a", 2);
        assertTrue(state.isActiveCall("session-a", 3));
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
        assertTrue(state.claimActiveCall("session-a", 1));
        state.advanceActiveCallEpoch("session-a", 4);
        assertEquals(
            new NativeCallbackState.ActiveCall("session-a", 4),
            state.detachActiveCall()
        );
        assertNull(state.detachActiveCall());
        assertTrue(state.claimActiveCall("session-b", 1));
    }
}
