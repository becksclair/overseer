package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import android.telecom.DisconnectCause;
import org.junit.Test;

public class PhoneLineCompanionCallTest {
    private static final int DIALING = 1;
    private static final int HOLDING = 3;
    private static final int ACTIVE = 4;
    private static final int DISCONNECTED = 7;
    private static final long WINDOW = PhoneLineCompanionGuard.DEFAULT_ARM_WINDOW_MS;

    private final PhoneLineCompanionCall call = new PhoneLineCompanionCall();

    @Test
    public void onlyTheCallWithTheTokenIsOursAndOnlyOnce() {
        String token = call.arm("companion-1", 0);
        assertNull(call.claim(null, DIALING, null));
        assertNull(call.claim("another", DIALING, null));
        assertNull(call.status());

        assertEquals("companion-1", call.claim(token, DIALING, null));
        assertEquals(DIALING, call.status().telecomState());
        assertNull(call.claim(token, DIALING, null));
    }

    @Test
    public void telecomIsLetInOnlyForACallOfOurs() {
        assertFalse(call.isExpectedOrLive(0));
        String token = call.arm("companion-1", 0);
        assertTrue(call.isExpectedOrLive(WINDOW));

        call.claim(token, DIALING, null);
        assertTrue(call.isExpectedOrLive(WINDOW * 100));
        call.update("companion-1", ACTIVE, null);
        assertTrue(call.isExpectedOrLive(WINDOW * 100));
        call.update("companion-1", DISCONNECTED, null);
        assertFalse(call.isExpectedOrLive(WINDOW * 100));
        assertTrue(call.status().ended());
    }

    @Test
    public void aDialRequestThatNeverBecameACallLetsNoLaterCallIn() {
        String unused = call.arm("companion-1", 0);
        assertFalse(call.isExpectedOrLive(WINDOW + 1));

        String next = call.arm("companion-2", WINDOW * 2);
        assertNotEquals(unused, next);
        assertNull(call.claim(unused, DIALING, null));

        call.disarm();
        assertFalse(call.isExpectedOrLive(WINDOW * 2));
        assertNull(call.claim(next, DIALING, null));
    }

    @Test
    public void whatWasSaidLastStaysReadableAfterTelecomLetsGo() {
        call.claim(call.arm("companion-1", 0), ACTIVE, null);
        call.release();
        assertFalse(call.isExpectedOrLive(0));
        assertEquals(ACTIVE, call.status().telecomState());

        String next = call.arm("companion-2", 0);
        assertNull(call.status());
        call.claim(next, DIALING, null);
        assertNull(call.update("companion-1", DISCONNECTED, null));
        assertEquals(DIALING, call.status().telecomState());
    }

    @Test
    public void aCallThatEndedBeforeItWasHandedOverKeepsItsCause() {
        DisconnectCause cause = new DisconnectCause(DisconnectCause.ERROR);
        assertEquals("companion-1", call.claim(call.arm("companion-1", 0), DISCONNECTED, cause));
        assertTrue(call.status().ended());
        assertSame(cause, call.status().disconnectCause());
        assertFalse(call.isExpectedOrLive(0));
    }

    @Test
    public void whatTelecomSaysNowIsKnownOnlyWhileItSaysSomething() {
        assertNull(call.stateOf("companion-1"));
        call.claim(call.arm("companion-1", 0), DIALING, null);
        call.update("companion-1", HOLDING, null);
        assertEquals(Integer.valueOf(HOLDING), call.stateOf("companion-1"));
        assertNull(call.stateOf("companion-2"));

        call.release();
        assertNull(call.stateOf("companion-1"));

        call.claim(call.arm("companion-2", 0), ACTIVE, null);
        call.update("companion-2", DISCONNECTED, null);
        call.release();
        assertEquals(Integer.valueOf(DISCONNECTED), call.stateOf("companion-2"));
    }

    @Test
    public void aConferenceBelongsToTheCallThatWasMerged() {
        call.setInConference("companion-1", true);
        assertFalse(call.isInConference("companion-1"));

        call.claim(call.arm("companion-1", 0), ACTIVE, null);
        call.setInConference("companion-1", true);
        assertTrue(call.isInConference("companion-1"));
        assertFalse(call.isInConference("companion-2"));

        call.arm("companion-2", 0);
        assertFalse(call.isInConference("companion-1"));
    }
}
