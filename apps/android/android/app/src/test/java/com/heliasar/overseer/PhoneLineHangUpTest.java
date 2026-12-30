package com.heliasar.overseer;

import static com.heliasar.overseer.PhoneLineCompanionGuard.PRECISE_ACTIVE;
import static com.heliasar.overseer.PhoneLineCompanionGuard.PRECISE_ALERTING;
import static com.heliasar.overseer.PhoneLineCompanionGuard.PRECISE_DIALING;
import static com.heliasar.overseer.PhoneLineCompanionGuard.PRECISE_HOLDING;
import static com.heliasar.overseer.PhoneLineCompanionGuard.PRECISE_IDLE;
import static com.heliasar.overseer.PhoneLineCompanionGuard.PRECISE_INCOMING;
import static com.heliasar.overseer.PhoneLineCompanionGuard.PRECISE_WAITING;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/** The assistant's call is hung up, and never one of the owner's. */
public class PhoneLineHangUpTest {
    private static final String CALL = "companion-1";
    private static final String NUMBER = "+15550100001";
    private static final long WINDOW = PhoneLineCompanionGuard.DEFAULT_ARM_WINDOW_MS;

    private final PhoneLineCompanionGuard guard = new PhoneLineCompanionGuard();

    private void dial() {
        assertTrue(guard.armOutboundCall(CALL, NUMBER, 0));
    }

    private PhoneLineCompanionGuard.Transition radio(int ringing, int foreground, int background) {
        return guard.onPreciseCallState(ringing, foreground, background, 1_000L);
    }

    private void pickedUp() {
        dial();
        radio(PRECISE_IDLE, PRECISE_DIALING, PRECISE_IDLE);
        radio(PRECISE_IDLE, PRECISE_ALERTING, PRECISE_IDLE);
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_IDLE);
    }

    @Test
    public void theExactCallIsHungUpWheneverTelecomHandedItOver() {
        for (boolean mayEndAnyCall : new boolean[] { true, false })
            for (boolean isRadioInSight : new boolean[] { true, false })
                for (boolean isOnlyOwnCallOpen : new boolean[] { true, false })
                    assertEquals(
                        PhoneLineCallController.HangUpWay.EXACT_CALL,
                        PhoneLineCallController.planHangUp(
                            true, mayEndAnyCall, isRadioInSight, isOnlyOwnCallOpen
                        )
                    );
    }

    @Test
    public void withoutItOnlyTheOwnersHandEndsACallThatMayNotBeHers() {
        assertEquals(
            PhoneLineCallController.HangUpWay.OPEN_CALL,
            PhoneLineCallController.planHangUp(false, true, false, false)
        );
        assertEquals(
            PhoneLineCallController.HangUpWay.OPEN_CALL,
            PhoneLineCallController.planHangUp(false, false, true, true)
        );
        assertEquals(
            PhoneLineCallController.HangUpWay.NONE,
            PhoneLineCallController.planHangUp(false, false, true, false)
        );
    }

    @Test
    public void whileTheRadioIsOutOfSightNoCallIsTakenForHers() {
        dial();
        radio(PRECISE_IDLE, PRECISE_ALERTING, PRECISE_IDLE);
        assertTrue(guard.isOnlyOwnCallOpen(1_000L));
        // The service that watches the radio has died, and this phone has not heard of that yet.
        assertEquals(
            PhoneLineCallController.HangUpWay.NONE,
            PhoneLineCallController.planHangUp(false, false, false, guard.isOnlyOwnCallOpen(1_000L))
        );

        // It is back, and the call that it shows now can be one that the owner began meanwhile.
        guard.noteRadioOutOfSight();
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_IDLE);
        assertEquals(
            PhoneLineCallController.HangUpWay.NONE,
            PhoneLineCallController.planHangUp(false, false, true, guard.isOnlyOwnCallOpen(1_000L))
        );
    }

    @Test
    public void theNextCallIsHersAloneAgainAfterTheRadioWasOutOfSight() {
        guard.noteRadioOutOfSight();
        dial();
        assertTrue(guard.isOnlyOwnCallOpen(0));
        guard.noteRadioOutOfSight();
        radio(PRECISE_IDLE, PRECISE_ALERTING, PRECISE_IDLE);
        radio(PRECISE_IDLE, PRECISE_IDLE, PRECISE_IDLE);
        assertTrue(guard.armOutboundCall("companion-2", NUMBER, 0));
        assertTrue(guard.isOnlyOwnCallOpen(0));
    }

    @Test
    public void herCallAloneIsKnownToBeHersFromTheDialToTheEnd() {
        assertFalse(guard.isOnlyOwnCallOpen(0));
        dial();
        assertTrue(guard.isOnlyOwnCallOpen(WINDOW));
        radio(PRECISE_IDLE, PRECISE_DIALING, PRECISE_IDLE);
        assertTrue(guard.isOnlyOwnCallOpen(WINDOW * 100));
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_IDLE);
        assertTrue(guard.isOnlyOwnCallOpen(WINDOW * 100));
        guard.markManualFallback("no_sound");
        assertTrue(guard.isOnlyOwnCallOpen(WINDOW * 100));
        radio(PRECISE_IDLE, PRECISE_IDLE, PRECISE_IDLE);
        assertFalse(guard.isOnlyOwnCallOpen(WINDOW * 100));
    }

    @Test
    public void aDialThatNeverWentOutIsNotTakenForTheNextCallOfTheOwner() {
        dial();
        assertTrue(guard.isFollowing(CALL, WINDOW));
        assertFalse(guard.isFollowing(CALL, WINDOW + 1));
        assertFalse(guard.isOnlyOwnCallOpen(WINDOW + 1));
    }

    @Test
    public void aCallWaitingBesideHersIsNotRejectedInItsPlace() {
        pickedUp();
        radio(PRECISE_WAITING, PRECISE_ACTIVE, PRECISE_IDLE);
        assertFalse(guard.isOnlyOwnCallOpen(1_000L));
    }

    @Test
    public void aCallThatComesInWhileHersRingsIsNotRejectedEither() {
        dial();
        radio(PRECISE_IDLE, PRECISE_ALERTING, PRECISE_IDLE);
        radio(PRECISE_INCOMING, PRECISE_ALERTING, PRECISE_IDLE);
        assertFalse(guard.isOnlyOwnCallOpen(1_000L));
    }

    @Test
    public void theOwnersCallInFrontOfHersIsNotHungUp() {
        pickedUp();
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_HOLDING);
        assertFalse(guard.isOnlyOwnCallOpen(1_000L));
        // Hers has ended on hold, and what goes on is the owner's.
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_IDLE);
        assertFalse(guard.isOnlyOwnCallOpen(1_000L));
    }

    @Test
    public void aSecondCallCountsBeforeItsStateHasHadItsTurn() {
        pickedUp();
        guard.noteOtherCall(PRECISE_WAITING, PRECISE_IDLE);
        assertFalse(guard.isOnlyOwnCallOpen(1_000L));
    }

    @Test
    public void theNextCallStartsWithoutTheOneThatCameBetween() {
        pickedUp();
        radio(PRECISE_WAITING, PRECISE_ACTIVE, PRECISE_IDLE);
        radio(PRECISE_IDLE, PRECISE_IDLE, PRECISE_IDLE);
        assertTrue(guard.armOutboundCall("companion-2", NUMBER, 0));
        assertTrue(guard.isOnlyOwnCallOpen(0));
    }

    @Test
    public void hersIsOverWhenTelecomSaysSoThoughTheOwnerSpeaksOn() {
        pickedUp();
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_HOLDING);
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onOwnCallEnded("companion-0").action()
        );

        PhoneLineCompanionGuard.Transition end = guard.onOwnCallEnded(CALL);
        assertEquals(PhoneLineCompanionGuard.ActionType.STOP_AND_END, end.action());
        assertEquals(CALL, end.callId());
        assertEquals(NUMBER, end.phoneNumber());
        assertNull(guard.openCallId());
        // The radio's own word for it comes later and says nothing new.
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            radio(PRECISE_IDLE, PRECISE_IDLE, PRECISE_IDLE).action()
        );
    }

    @Test
    public void aCallThatTheOwnerTookOverEndsWithoutAWordFromHer() {
        pickedUp();
        guard.markTakenOver();
        assertEquals(PhoneLineCompanionGuard.ActionType.IGNORE, guard.onOwnCallEnded(CALL).action());
        assertFalse(guard.hasActiveOrTakenOverCall());
    }

    @Test
    public void aCallHandedToTheOwnerStillHasItsNameWhenTheyHangUp() {
        pickedUp();
        guard.markManualFallback("no_sound");
        assertNull(guard.activeCallId());
        assertEquals(CALL, guard.openCallId());
    }
}
