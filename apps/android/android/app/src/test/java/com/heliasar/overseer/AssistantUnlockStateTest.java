package com.heliasar.overseer;

import static org.junit.Assert.*;
import org.junit.Test;

public class AssistantUnlockStateTest {
    private final AssistantUnlockState state = new AssistantUnlockState();
    private static final long PRESS = 100;
    private static final long TIMEOUT = PRESS + AssistantLaunchState.TTL_MILLIS;

    private String prompt(long now) {
        String id = state.begin(now);
        assertTrue(state.open(id, now));
        return id;
    }

    @Test public void lockedPressNeedsNoSetupAndOnlyStartsAfterUnlock() {
        String id = prompt(PRESS);
        assertFalse(state.claim(id, PRESS));
        assertTrue(state.unlocked(id, true, PRESS));
        assertTrue(state.claim(id, PRESS));
    }

    @Test public void fingerprintBeforeDismissalOrWithoutCallbackOpensOnePanel() {
        String id = prompt(PRESS);
        assertFalse(state.claim(id, PRESS));
        assertTrue(state.unlocked(id, true, PRESS + 1));
        assertFalse(state.unlocked(id, true, PRESS + 2));
        assertTrue(state.claim(id, PRESS + 3));
        assertFalse(state.claim(id, PRESS + 4));
    }

    @Test public void lockedWhileOpeningThenUserPresentDoesNotNeedADismissalCallback() {
        String id = prompt(PRESS);
        assertFalse(state.unlocked(id, false, PRESS + 1));
        assertFalse(state.claim(id, PRESS + 1));
        assertTrue(state.unlocked(id, true, PRESS + 2));
        assertTrue(state.claim(id, PRESS + 3));
    }

    @Test public void anActivityThatNeverOpenedCannotBlockTheNextPress() {
        String id = state.begin(PRESS);
        assertFalse(state.open(id, TIMEOUT));
        assertNotNull(prompt(TIMEOUT));
    }

    @Test public void cancelThenManualUnlockCannotOpenThePanel() {
        String id = prompt(PRESS);
        state.cancel(id);
        assertFalse(state.unlocked(id, true, PRESS + 1));
        assertFalse(state.claim(id, PRESS + 2));
    }

    @Test public void dismissalErrorDiscardsOnlyThatPress() {
        String failed = prompt(PRESS);
        assertFalse(state.unlocked(failed, false, PRESS));
        state.cancel(failed);
        String retry = prompt(PRESS + 1);
        assertNotNull(retry);
        state.cancel(failed);
        assertFalse(state.unlocked(failed, true, PRESS + 2));
        assertTrue(state.unlocked(retry, true, PRESS + 3));
        assertFalse(state.claim(failed, PRESS + 4));
        assertTrue(state.claim(retry, PRESS + 4));
    }

    @Test public void aSlowPinAndASecondPressKeepTheSameOpenPrompt() {
        String id = prompt(PRESS);
        assertNull(state.begin(PRESS + 15_000));
        assertTrue(state.unlocked(id, true, PRESS + 16_000));
        assertTrue(state.claim(id, PRESS + 16_001));
    }

    @Test public void panelDeadlineRunsFromUnlock() {
        String id = prompt(PRESS);
        assertTrue(state.unlocked(id, true, TIMEOUT - 1));
        assertFalse(state.claim(id, TIMEOUT + AssistantLaunchState.TTL_MILLIS));
    }
}
