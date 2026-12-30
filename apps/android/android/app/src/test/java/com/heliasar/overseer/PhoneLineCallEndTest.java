package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public class PhoneLineCallEndTest {
    private static final String CALL = "companion-1";

    private final PhoneLineCallEnd.Recorder recorder = new PhoneLineCallEnd.Recorder();

    @Test
    public void aCallThatNeverRangSaysSo() {
        recorder.dialing(CALL, false);
        assertEquals(
            new PhoneLineCallEnd(false, "other", null),
            recorder.ended(CALL, 99)
        );
    }

    @Test
    public void aCallThatRangKeepsThatWhateverTheRadioSaysNext() {
        recorder.dialing(CALL, false);
        recorder.dialing(CALL, true);
        recorder.dialing(CALL, false);
        assertEquals(
            new PhoneLineCallEnd(true, "remote", null),
            recorder.ended(CALL, PhoneLineCallEnd.CAUSE_REMOTE)
        );
    }

    @Test
    public void aLocalEndIsTheOwnersUnlessWeAskedForIt() {
        assertEquals(
            PhoneLineCallEnd.BY_OWNER,
            recorder.ended(CALL, PhoneLineCallEnd.CAUSE_LOCAL).hungUpBy()
        );

        recorder.hangingUp("companion-2", PhoneLineCallEnd.BY_SERVICE);
        recorder.hangingUp("companion-2", PhoneLineCallEnd.BY_APP);
        assertEquals(
            PhoneLineCallEnd.BY_SERVICE,
            recorder.ended("companion-2", PhoneLineCallEnd.CAUSE_LOCAL).hungUpBy()
        );
    }

    @Test
    public void aCallThatIsDisconnectingWasHungUpHere() {
        Integer unknown = PhoneLineCallEnd.CAUSE_UNKNOWN;
        int disconnecting = PhoneLineCallState.TELECOM_STATE_DISCONNECTING;
        Integer cause = PhoneLineCallEnd.causeIn(disconnecting, unknown);
        assertEquals(PhoneLineCallEnd.BY_OWNER, recorder.ended(CALL, cause).hungUpBy());

        assertEquals(
            unknown,
            PhoneLineCallEnd.causeIn(PhoneLineCallState.TELECOM_STATE_DISCONNECTED, unknown)
        );
        assertNull(PhoneLineCallEnd.causeIn(PhoneLineCallState.TELECOM_STATE_ACTIVE, unknown));
    }

    @Test
    public void aHangUpThatFailedDidNotEndTheCall() {
        recorder.hangingUp(CALL, PhoneLineCallEnd.BY_SERVICE);
        recorder.notHungUp(CALL);
        assertNull(recorder.ended(CALL, PhoneLineCallEnd.CAUSE_REMOTE).hungUpBy());
    }

    @Test
    public void whoeverWasHangingUpHereDidNotEndACallThatEndedElsewhere() {
        for (int cause : new int[] {
            PhoneLineCallEnd.CAUSE_REMOTE,
            PhoneLineCallEnd.CAUSE_BUSY,
            PhoneLineCallEnd.CAUSE_REJECTED,
            PhoneLineCallEnd.CAUSE_ERROR,
            PhoneLineCallEnd.CAUSE_RESTRICTED,
        }) {
            recorder.hangingUp(CALL, PhoneLineCallEnd.BY_APP);
            assertNull(recorder.ended(CALL, cause).hungUpBy());
        }
        for (Integer cause : new Integer[] {
            null,
            PhoneLineCallEnd.CAUSE_LOCAL,
            PhoneLineCallEnd.CAUSE_CANCELED,
            PhoneLineCallEnd.CAUSE_UNKNOWN,
        }) {
            assertEquals(PhoneLineCallEnd.BY_APP, recorder.ended(CALL, cause).hungUpBy());
        }
    }

    @Test
    public void aSecondCallDoesNotWipeWhatIsKnownOfTheFirst() {
        recorder.dialing(CALL, true);
        recorder.hangingUp(CALL, PhoneLineCallEnd.BY_SERVICE);
        recorder.dialing("companion-2", false);

        assertEquals(
            new PhoneLineCallEnd(true, "local", PhoneLineCallEnd.BY_SERVICE),
            recorder.ended(CALL, PhoneLineCallEnd.CAUSE_LOCAL)
        );
        recorder.forget(CALL);
        assertNull(recorder.ended(CALL, null));
    }

    @Test
    public void nothingOfOneCallIsSaidOfTheNext() {
        recorder.dialing(CALL, true);
        recorder.hangingUp(CALL, PhoneLineCallEnd.BY_APP);
        assertNull(recorder.ended("companion-2", null));
    }

    @Test
    public void aCallNobodyFollowedStillHasTheCauseThatTelecomGives() {
        recorder.notHungUp(CALL);
        assertNull(recorder.ended(CALL, null));
        assertEquals(
            new PhoneLineCallEnd(null, "local", PhoneLineCallEnd.BY_OWNER),
            recorder.ended(CALL, PhoneLineCallEnd.CAUSE_LOCAL)
        );
    }

    @Test
    public void theEndGoesOutWithTheEndedAndTheIdleStateOnly() throws Exception {
        PhoneLineCallState.Tracker tracker = new PhoneLineCallState.Tracker(0L);
        assertFalse(state(tracker, PhoneLineCallState.STATE_DIALING).has("callEnd"));

        tracker.noteCallEnd(new PhoneLineCallEnd(true, "local", PhoneLineCallEnd.BY_OWNER));
        JSONObject end = state(tracker, PhoneLineCallState.STATE_ENDED).getJSONObject("callEnd");
        assertTrue(end.getBoolean("rang"));
        assertEquals("local", end.getString("cause"));
        assertEquals("owner", end.getString("hungUpBy"));
        assertTrue(tracker.clearToIdle(3L).toProtocolJson().has("callEnd"));

        state(tracker, PhoneLineCallState.STATE_DIALING);
        assertFalse(state(tracker, PhoneLineCallState.STATE_ENDED).has("callEnd"));
    }

    private static JSONObject state(PhoneLineCallState.Tracker tracker, String state) throws Exception {
        return tracker.updateFromCompanionOutbound(CALL, state, "+15550100001", 1L).toProtocolJson();
    }
}
