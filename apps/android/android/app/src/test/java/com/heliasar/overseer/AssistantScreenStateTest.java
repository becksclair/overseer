package com.heliasar.overseer;

import org.junit.Test;
import static org.junit.Assert.*;

public class AssistantScreenStateTest {
    @Test public void publishesOnlyAfterAcceptedLaunchAndKeepsRemovableChipAfterSingleRead() {
        var state = new AssistantScreenState();
        String id = state.begin(true, 1000);
        state.stage(id, "Reader", "phrase", 1001);
        assertNull(state.metadata(1001));
        assertNull(state.take(id, 1001));
        assertFalse(state.accept(id, 1001));
        assertFalse(state.claimLaunch("other", 1001));
        assertTrue(state.claimLaunch(id, 1002));
        assertFalse(state.claimLaunch(id, 1003));
        assertTrue(state.accept(id, 1004));
        assertEquals("Reader", state.metadata(1004).appName());
        assertEquals("phrase", state.take(id, 1004));
        state.stage(id, "Other", "duplicate callback", 1005);
        assertNull(state.take(id, 1005));
        assertEquals(id, state.metadata(1005).id());
        assertTrue(state.clear(id));
        assertNull(state.metadata(1006));
    }

    @Test public void clearReplacementAndExpiryFenceLateCallbacksWithoutCancellingVoice() {
        var state = new AssistantScreenState();
        String old = state.begin(true, 1000);
        String id = state.begin(true, 1001);
        state.stage(old, "Old", "old phrase", 1001);
        assertFalse(state.claimLaunch(old, 1002));
        assertFalse(state.clear(old));
        assertTrue(state.claimLaunch(id, 1002));
        assertTrue(state.accept(id, 1003));
        assertNull(state.metadata(1003));
        state.stage(id, "Reader", "new phrase", 1004);
        assertEquals(id, state.metadata(1004).id());
        assertNull(state.metadata(1001 + AssistantScreenState.TTL_MS));
        assertNull(state.take(id, 1001 + AssistantScreenState.TTL_MS));

        id = state.begin(true, 50_000);
        assertTrue(state.clear(id));
        assertTrue(state.claimLaunch(id, 50_001));
        assertFalse(state.accept(id, 50_002));
        state.stage(id, "Reader", "late", 50_003);
        assertNull(state.metadata(50_003));

        id = state.begin(false, 60_000);
        assertTrue(state.claimLaunch(id, 60_001));
        assertFalse(state.accept(id, 60_001));
        assertNull(state.take(id, 60_002));
    }

    @Test public void oneTurnTextDoesNotExtendOrRevokeCurrentPlacement() {
        var state = new AssistantScreenState();
        String id = state.begin(true, 1000);
        assertTrue(state.claimLaunch(id, 1001));
        assertTrue(state.accept(id, 1002));
        state.stage(id, "Reader", "text", 1003);
        assertTrue(state.consumeText(id));
        assertNull(state.take(id, 1004));
        assertNull(state.metadata(1004));
        assertTrue(state.mayPlace(id, 1004));
        assertFalse(state.mayPlace("old", 1004));
        assertFalse(state.mayPlace(id, 1000 + AssistantScreenState.TTL_MS));
        id = state.begin(true, 100000);
        assertTrue(state.consumeText(id));
        assertTrue(state.clear(id));
        assertFalse(state.mayPlace(id, 100001));
        id = state.begin(false, 100002);
        assertFalse(state.mayPlace(id, 100003));
    }

    @Test public void launchTicketExpiresBeforeWebViewCaptureDeadline() {
        var state = new AssistantScreenState();
        String id = state.begin(true, 0);
        assertFalse(state.claimLaunch(id, AssistantLaunchState.TTL_MILLIS + 1));
        assertFalse(state.accept(id, AssistantLaunchState.TTL_MILLIS + 2));
        assertNull(state.metadata(AssistantLaunchState.TTL_MILLIS + 3));
    }
}
