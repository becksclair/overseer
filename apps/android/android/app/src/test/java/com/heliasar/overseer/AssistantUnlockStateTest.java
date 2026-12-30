package com.heliasar.overseer;

import static org.junit.Assert.*;
import org.junit.Test;

public class AssistantUnlockStateTest {
    private final AssistantUnlockState state = new AssistantUnlockState();
    private static final long PRESS = 100;
    private static final long TIMEOUT = PRESS + AssistantLaunchState.TTL_MILLIS;

    @Test public void disabledDoesNotArmUnlock() {
        assertNull(state.begin(false, PRESS));
        assertFalse(state.succeeded(null, PRESS));
        assertFalse(state.claim(null, PRESS));
    }

    @Test public void onlySuccessfulDismissalCanOpenOnePanel() {
        String id = state.begin(true, PRESS);
        assertFalse(state.claim(id, PRESS));
        assertTrue(state.succeeded(id, PRESS + 1));
        assertFalse(state.succeeded(id, PRESS + 2));
        assertTrue(state.claim(id, PRESS + 3));
        assertFalse(state.claim(id, PRESS + 4));
    }

    @Test public void cancelThenManualUnlockCannotOpenThePanel() {
        String id = state.begin(true, PRESS);
        state.cancel(id);
        assertFalse(state.succeeded(id, PRESS + 1));
        assertFalse(state.claim(id, PRESS + 2));
    }

    @Test public void dismissalErrorDiscardsOnlyThatPress() {
        String failed = state.begin(true, PRESS);
        state.cancel(failed);
        String retry = state.begin(true, PRESS + 1);
        assertNotNull(retry);
        state.cancel(failed);
        assertFalse(state.succeeded(failed, PRESS + 2));
        assertTrue(state.succeeded(retry, PRESS + 3));
        assertFalse(state.claim(failed, PRESS + 4));
        assertTrue(state.claim(retry, PRESS + 4));
    }

    @Test public void secondPressDoesNotReplaceThePromptOrExtendItsDeadline() {
        String id = state.begin(true, PRESS);
        assertNull(state.begin(true, TIMEOUT - 1));
        assertEquals(1, state.remaining(id, TIMEOUT - 1));
        assertFalse(state.succeeded(id, TIMEOUT));
        assertFalse(state.claim(id, TIMEOUT + 1));
        assertNotNull(state.begin(true, TIMEOUT + 1));
    }

    @Test public void aLatePanelCannotStartVoiceEvenWhenUnlockWasInTime() {
        String id = state.begin(true, PRESS);
        assertTrue(state.succeeded(id, TIMEOUT - 1));
        assertFalse(state.claim(id, TIMEOUT));
    }
}
