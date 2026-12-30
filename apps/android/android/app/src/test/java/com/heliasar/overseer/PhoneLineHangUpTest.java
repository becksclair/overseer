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

    private static final int TELECOM_HOLDING = PhoneLineCallState.TELECOM_STATE_HOLDING;
    private static final int TELECOM_ACTIVE = PhoneLineCallState.TELECOM_STATE_ACTIVE;

    private boolean hasLineOnceTelecomSays(int telecomState) {
        guard.onTelecomState(telecomState);
        return guard.hasLine(telecomState);
    }

    /** As the controller does it some time after a word that left her waiting. */
    private void nothingMoreComes(int telecomState) {
        assertTrue(guard.settleLine(guard.wordToSettle(telecomState)));
    }

    @Test
    public void whileTheOwnerIsOnAnotherCallHersIsOnHoldAndNotOver() {
        pickedUp();
        assertTrue(guard.hasLine(TELECOM_ACTIVE));

        // As the radio reports it when the owner dials, talks and hangs up in front of her call.
        int[][] states = {
            { PRECISE_DIALING, PRECISE_HOLDING },
            { PRECISE_ALERTING, PRECISE_HOLDING },
            { PRECISE_ACTIVE, PRECISE_HOLDING },
            { PRECISE_IDLE, PRECISE_HOLDING },
        };
        for (int[] state : states) {
            assertEquals(
                PhoneLineCompanionGuard.ActionType.IGNORE,
                radio(PRECISE_IDLE, state[0], state[1]).action()
            );
            assertEquals(CALL, guard.activeCallId());
            assertFalse(hasLineOnceTelecomSays(TELECOM_HOLDING));
            assertFalse("without Telecom's word", guard.hasLine(null));
        }

        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_IDLE);
        assertFalse("Telecom has not said yet whose call it is", guard.hasLine(TELECOM_HOLDING));
        assertTrue(hasLineOnceTelecomSays(TELECOM_ACTIVE));
        assertFalse("nobody can say whose call it is", guard.hasLine(null));

        assertEquals(
            PhoneLineCompanionGuard.ActionType.STOP_AND_END,
            radio(PRECISE_IDLE, PRECISE_IDLE, PRECISE_IDLE).action()
        );
    }

    @Test
    public void herCallThatEndsBehindTheOwnersIsOverAsSoonAsTelecomSaysSo() {
        pickedUp();
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_HOLDING);
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            radio(PRECISE_IDLE, PRECISE_ACTIVE, PhoneLineCompanionGuard.PRECISE_DISCONNECTED).action()
        );
        assertFalse(guard.hasLine(PhoneLineCallState.TELECOM_STATE_DISCONNECTED));
        assertEquals(
            PhoneLineCompanionGuard.ActionType.STOP_AND_END, guard.onOwnCallEnded(CALL).action()
        );
    }

    @Test
    public void aCallThatIsOverNeverGetsTheLineBack() {
        pickedUp();
        assertTrue("Telecom is a moment behind", guard.hasLine(PhoneLineCallState.TELECOM_STATE_DIALING));
        assertFalse(guard.hasLine(PhoneLineCallState.TELECOM_STATE_DISCONNECTING));
        assertFalse(guard.hasLine(PhoneLineCallState.TELECOM_STATE_DISCONNECTED));
    }

    @Test
    public void aHoldWithoutASecondCallComesBackAlsoWithoutTelecom() {
        pickedUp();
        assertTrue(guard.hasLine(null));
        radio(PRECISE_IDLE, PRECISE_IDLE, PRECISE_HOLDING);
        assertFalse(guard.hasLine(null));
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_IDLE);
        assertTrue(guard.hasLine(null));
    }

    @Test
    public void aCallThatOnlyRingsBesideHersTakesNothingFromHer() {
        pickedUp();
        radio(PRECISE_WAITING, PRECISE_ACTIVE, PRECISE_IDLE);
        assertTrue(guard.hasLine(TELECOM_ACTIVE));
        assertTrue(guard.hasLine(null));
    }

    @Test
    public void theNextCallHasTheLineAgain() {
        pickedUp();
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_HOLDING);
        radio(PRECISE_IDLE, PRECISE_IDLE, PRECISE_IDLE);
        pickedUp();
        assertTrue(guard.hasLine(null));
    }

    @Test
    public void aHoldBeginsWithWhicheverReportsItFirst() {
        int[][] fronts = {
            { PRECISE_DIALING, PRECISE_HOLDING },
            { PRECISE_IDLE, PRECISE_HOLDING },
            // The owner answered a waiting call.
            { PRECISE_ACTIVE, PRECISE_HOLDING },
        };
        for (int[] front : fronts) {
            pickedUp();
            assertTrue(hasLineOnceTelecomSays(TELECOM_ACTIVE));
            radio(PRECISE_IDLE, front[0], front[1]);
            assertFalse("the radio is first", guard.hasLine(TELECOM_ACTIVE));
            assertFalse(hasLineOnceTelecomSays(TELECOM_HOLDING));
            radio(PRECISE_IDLE, PRECISE_IDLE, PRECISE_IDLE);

            pickedUp();
            assertTrue(hasLineOnceTelecomSays(TELECOM_ACTIVE));
            assertFalse("Telecom is first", hasLineOnceTelecomSays(TELECOM_HOLDING));
            radio(PRECISE_IDLE, front[0], front[1]);
            assertFalse(guard.hasLine(TELECOM_HOLDING));
            radio(PRECISE_IDLE, PRECISE_IDLE, PRECISE_IDLE);
        }
    }

    private void ownerSpeaksInFront() {
        hasLineOnceTelecomSays(TELECOM_ACTIVE);
        radio(PRECISE_IDLE, PRECISE_DIALING, PRECISE_HOLDING);
        assertFalse(hasLineOnceTelecomSays(TELECOM_HOLDING));
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_HOLDING);
        assertFalse(guard.hasLine(TELECOM_HOLDING));
    }

    @Test
    public void aHoldEndsOnlyOnceBothHaveReportedIt() {
        int disconnecting = PhoneLineCompanionGuard.PRECISE_DISCONNECTING;
        pickedUp();
        for (int hold = 1; hold <= 2; hold++) {
            ownerSpeaksInFront();
            radio(PRECISE_IDLE, disconnecting, PRECISE_HOLDING);
            assertFalse("the owner's call is not gone yet", hasLineOnceTelecomSays(TELECOM_ACTIVE));
            radio(PRECISE_IDLE, PRECISE_IDLE, PRECISE_HOLDING);
            assertFalse(guard.hasLine(TELECOM_ACTIVE));
        }

        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_IDLE);
        nothingMoreComes(TELECOM_ACTIVE);
        assertTrue(guard.hasLine(TELECOM_ACTIVE));

        ownerSpeaksInFront();
        radio(PRECISE_IDLE, PRECISE_IDLE, PRECISE_HOLDING);
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_IDLE);
        assertFalse("the radio is first", guard.hasLine(TELECOM_HOLDING));
        assertTrue(hasLineOnceTelecomSays(TELECOM_ACTIVE));

        ownerSpeaksInFront();
        radio(PRECISE_IDLE, PRECISE_IDLE, PRECISE_HOLDING);
        assertFalse("Telecom is first", hasLineOnceTelecomSays(TELECOM_ACTIVE));
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_IDLE);
        assertTrue(guard.hasLine(TELECOM_ACTIVE));
    }

    @Test
    public void theOwnerCanSwapTheCallsBackAndForth() {
        pickedUp();
        ownerSpeaksInFront();
        for (int swap = 1; swap <= 2; swap++) {
            // The radio shows the same before and after.
            assertTrue(hasLineOnceTelecomSays(TELECOM_ACTIVE));
            assertFalse(hasLineOnceTelecomSays(TELECOM_HOLDING));
        }
        assertTrue(hasLineOnceTelecomSays(TELECOM_ACTIVE));
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_IDLE);
        assertTrue("the owner's call ended behind hers", guard.hasLine(TELECOM_ACTIVE));
    }

    @Test
    public void theOwnersCallThatFollowsTheEndOfHersIsNotTakenForHers() {
        pickedUp();
        ownerSpeaksInFront();
        assertTrue(hasLineOnceTelecomSays(TELECOM_ACTIVE));
        radio(PRECISE_IDLE, PRECISE_IDLE, PRECISE_HOLDING);
        assertFalse(guard.hasLine(TELECOM_ACTIVE));
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_IDLE);
        assertFalse(guard.hasLine(TELECOM_ACTIVE));
        assertFalse(hasLineOnceTelecomSays(PhoneLineCallState.TELECOM_STATE_DISCONNECTED));
    }

    @Test
    public void aRadioThatGoesQuietDoesNotKeepHerOnHold() {
        pickedUp();
        ownerSpeaksInFront();
        radio(PRECISE_IDLE, PRECISE_IDLE, PRECISE_HOLDING);
        assertFalse(hasLineOnceTelecomSays(TELECOM_ACTIVE));
        int word = guard.wordToSettle(TELECOM_ACTIVE);
        assertTrue(guard.settleLine(word));
        assertTrue(guard.hasLine(TELECOM_ACTIVE));
        assertNull(guard.wordToSettle(TELECOM_ACTIVE));

        radio(PRECISE_IDLE, PRECISE_IDLE, PRECISE_HOLDING);
        assertTrue("the same again is no news", guard.hasLine(TELECOM_ACTIVE));
        radio(PRECISE_IDLE, PRECISE_DIALING, PRECISE_HOLDING);
        assertFalse(guard.hasLine(TELECOM_ACTIVE));
        assertFalse("something came after that word", guard.settleLine(word));
        assertFalse(guard.hasLine(TELECOM_ACTIVE));
    }

    @Test
    public void withoutTheRadioTelecomAloneDecides() {
        pickedUp();
        ownerSpeaksInFront();
        radio(PRECISE_IDLE, PRECISE_IDLE, PRECISE_HOLDING);
        guard.noteRadioOutOfSight();
        assertFalse(guard.hasLine(TELECOM_HOLDING));
        assertTrue(hasLineOnceTelecomSays(TELECOM_ACTIVE));
        assertFalse("nobody can say whose call it is", guard.hasLine(null));

        // It is back and shows how it stands now.
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_IDLE);
        assertTrue(guard.hasLine(TELECOM_ACTIVE));
        assertFalse(guard.hasLine(null));
    }

    @Test
    public void withoutTelecomOnlyASecondCallPutsHerOnHoldAfterTheRadioWasOutOfSight() {
        pickedUp();
        guard.noteRadioOutOfSight();
        assertTrue("nobody looks", guard.hasLine(null));
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_IDLE);
        assertTrue("one call before and after", guard.hasLine(null));

        guard.noteRadioOutOfSight();
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_HOLDING);
        assertFalse("two calls after it", guard.hasLine(null));
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_IDLE);
        assertFalse(guard.hasLine(null));

        guard.noteRadioOutOfSight();
        assertFalse("two calls before it", guard.hasLine(null));
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_IDLE);
        assertFalse(guard.hasLine(null));
    }

    @Test
    public void aHoldThatTelecomNeverMentionsDoesNotLastForGood() {
        pickedUp();
        assertTrue(hasLineOnceTelecomSays(TELECOM_ACTIVE));
        radio(PRECISE_IDLE, PRECISE_ACTIVE, PRECISE_HOLDING);
        assertFalse(guard.hasLine(TELECOM_ACTIVE));
        nothingMoreComes(TELECOM_ACTIVE);
        assertTrue(guard.hasLine(TELECOM_ACTIVE));
    }
}
