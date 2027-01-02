package com.heliasar.overseer;

import org.junit.Test;
import static org.junit.Assert.*;

public class AssistantScreenStateTest {
    @Test public void followUpAfterTenMinutesReadsSameBookingUntilClear() {
        var state = new AssistantScreenState();
        String id = state.begin(true, 1000);
        state.stage(id, "Booking", new AssistantScreenState.Snapshot("Free until Friday", null, false), 123456);
        assertNull(state.metadata());
        assertNull(state.read(id));
        assertFalse(state.accept(id, "call"));
        assertFalse(state.claimLaunch("other", 1001));
        assertTrue(state.claimLaunch(id, 1002));
        assertFalse(state.claimLaunch(id, 1003));
        assertTrue(state.accept(id, "call"));
        assertEquals("Free until Friday", state.read(id).text());
        state.stage(id, "Other", new AssistantScreenState.Snapshot("duplicate callback", null, false), 123457);
        String unlock = state.begin(false, 601000);
        assertTrue(state.claimLaunch(unlock, 601001));
        assertFalse(state.accept(unlock, "call"));
        assertEquals(123456, state.metadata().capturedAt());
        assertEquals("Free until Friday", state.read(state.forCall("call")).text());
        assertNull(state.forCall("other"));
        assertTrue(state.clear(id));
        assertNull(state.read(id));
        assertNull(state.metadata());
    }

    @Test public void replacementAndClearFenceLateCallbacksWithoutCancellingVoice() {
        var state = new AssistantScreenState();
        String old = state.begin(true, 1000);
        String id = state.begin(true, 1001);
        state.stage(old, "Old", new AssistantScreenState.Snapshot("old phrase", null, false), 1001);
        assertFalse(state.claimLaunch(old, 1002));
        assertFalse(state.clear(old));
        assertTrue(state.claimLaunch(id, 1002));
        assertTrue(state.accept(id, "call"));
        assertNull(state.metadata());
        state.stage(id, "Reader", new AssistantScreenState.Snapshot("new phrase", null, false), 1004);
        assertEquals(id, state.metadata().id());
        assertEquals("new phrase", state.read(id).text());

        id = state.begin(true, 50000);
        assertTrue(state.clear(id));
        assertTrue(state.claimLaunch(id, 50001));
        assertFalse(state.accept(id, "call"));
        state.stage(id, "Reader", new AssistantScreenState.Snapshot("late", null, false), 50003);
        assertNull(state.metadata());
    }

    @Test public void launchTicketStillExpires() {
        var state = new AssistantScreenState();
        String id = state.begin(true, 0);
        assertFalse(state.claimLaunch(id, AssistantLaunchState.TTL_MILLIS + 1));
        assertFalse(state.accept(id, "call"));
    }
}
