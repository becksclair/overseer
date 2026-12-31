package com.heliasar.overseer;

import static org.junit.Assert.*;
import org.junit.Test;

public class ControlResumeTest {
    private final ControlResume call = new ControlResume("thread", "openai", "service", 11);

    @Test public void aBackgroundCallDefersOnlyTheWatchedReadUntilForegroundReturn() throws Exception {
        var hint = new org.json.JSONObject().put("type", "reminders.changed").put("watch", "socket").put("read", 4);
        assertNull(ControlResume.deferList(true, hint));
        var deferred = ControlResume.deferList(false, hint);
        assertEquals("reminders.hidden", deferred.getString("type"));
        assertEquals("socket", deferred.getString("watch"));
        assertEquals(4, deferred.getLong("read"));
        hint.put("type", "objectives.changed");
        assertNull(ControlResume.deferList(true, hint));
        assertEquals("objectives.hidden", ControlResume.deferList(false, hint).getString("type"));
        assertNull(ControlResume.deferList(false, hint.put("type", "event")));
    }

    @Test public void speechNeedsAnAcknowledgementOnEachConnection() throws Exception {
        var request = call.bootstrap("start", "phone", null);
        assertEquals(1, request.getInt("ownerSpeech"));
        assertEquals(1, request.getInt("sceneWatch"));
        assertEquals(1, request.getInt("phoneCallAlerts"));
        assertEquals(1, request.getInt("inboxAlerts"));
        assertEquals(1, request.getInt("reminderWatch"));
        assertEquals(1, request.getInt("objectiveWatch"));
        assertTrue(call.session(request.put("connectionEpoch", 1), null));
        assertTrue(call.ownerSpeech);
        call.beginAttempt();
        assertFalse(call.ownerSpeech);
        request.remove("ownerSpeech");
        assertTrue(call.session(request.put("connectionEpoch", 2), null));
        assertFalse(call.ownerSpeech);
    }

    @Test public void wristCoPresenceKeepsTheOriginalCallDeviceAndAdvertisesAvailablePhoneActions() throws Exception {
        WearCallBinding wrist = new WearCallBinding("watch", "thread", "wrist-call", 3);
        var coPresence = new ControlResume("thread", "openai", null, 8).bootstrap("resume", "My Galaxy", wrist);
        assertEquals("wrist-call", coPresence.getString("voiceCallId"));
        assertFalse(coPresence.has("callDevice"));
        assertEquals(1, coPresence.getInt("phoneActions"));
        assertEquals(1, coPresence.getInt("actionApprovalCards"));
        assertEquals(1, coPresence.getInt("pluginApprovalCards"));
        assertEquals(1, coPresence.getInt("messageApprovalCards"));
        assertEquals(1, coPresence.getInt("chatApprovalCards"));
        assertEquals(1, coPresence.getInt("chatRepeatWarnings"));
        assertEquals(1, coPresence.getInt("messageApprovalReasons"));
        assertEquals(1, coPresence.getInt("longApprovalCards"));
        assertEquals(1, coPresence.getInt("approvalCardLanguage"));
        assertEquals(2, coPresence.getInt("approvalFilePreviews"));
        assertEquals(1, coPresence.getInt("draftCards"));
        assertEquals(1, coPresence.getInt("conversationCards"));

        for (String provider : new String[]{"openai", "other"}) {
            var phone = new ControlResume("thread", provider, "new-call", 8).bootstrap("resume", "My Galaxy", wrist);
            assertEquals("new-call", phone.getString("voiceCallId"));
            assertEquals("phone", phone.getJSONObject("callDevice").getString("kind"));
            assertEquals("My Galaxy", phone.getJSONObject("callDevice").getString("name"));
        }
    }

    @Test public void aVisitSaysSoAlsoWhenItReconnects() throws Exception {
        var visit = new ControlResume("thread", "openai", null, 8, true);
        assertTrue(visit.bootstrap("resume", "My Galaxy", null).getBoolean("visit"));
        visit.beginAttempt();
        assertTrue(visit.bootstrap("resume", "My Galaxy", null).getBoolean("visit"));
        assertFalse(call.bootstrap("resume", "My Galaxy", null).has("visit"));
    }

    @Test public void onlyAFreshOwningSessionAndLiveReadyEnableLockedResume() {
        assertFalse(call.canResume(true, true));
        assertFalse(call.session("elsewhere", "android", "openai", 1));
        assertFalse(call.session("thread", "desktop", "openai", 1));
        assertFalse(call.session("thread", "android", "other", 1));
        assertTrue(call.session("thread", "android", "openai", 1));
        call.ready("thread", 1, true);
        assertFalse(call.canResume(false, true));
        call.ready("thread", 1, false);
        assertTrue(call.canResume(false, true));
        assertFalse(call.canResume(false, false));
        assertTrue(call.canResume(true, false));

        ControlResume silent = new ControlResume("thread", "openai", null, 0);
        silent.session("thread", "android", "openai", 1);
        silent.ready("thread", 1, false);
        assertFalse(silent.canResume(false, true));
        assertTrue(silent.canResume(true, false));
    }

    @Test public void resumeUsesOnlyTheAppliedCursorAndCurrentServiceForMedia() {
        call.session("thread", "android", "openai", 1);
        call.ready("thread", 1, false);
        call.acknowledge("elsewhere", 1, 30);
        call.acknowledge("thread", 2, 31);
        assertEquals(11, call.sequence);
        call.acknowledge("thread", 1, 14);
        call.acknowledge("thread", 1, 12);
        assertEquals(14, call.sequence);
        assertTrue(call.ownsMedia("thread", 1, "service", true));
        assertFalse(call.ownsMedia("thread", 1, "later", true));
        assertFalse(call.ownsMedia("elsewhere", 1, "service", true));
        assertFalse(call.ownsMedia("thread", 1, "service", false));
        call.beginAttempt();
        assertFalse(call.acceptsCommands());
        assertTrue(call.ownsEstablishedMedia("thread", "service", true));
        assertFalse(call.ownsEstablishedMedia("thread", "later-service", true));
        assertFalse(call.ownsEstablishedMedia("thread", "service", false));
        call.ready("thread", 1, false);
        assertFalse(call.ownsMedia("thread", 1, "service", true));
        assertFalse(call.session("thread", "android", "openai", 1));
        assertTrue(call.session("thread", "android", "openai", 2));
        assertTrue(call.acceptsCommands());
        call.ready("thread", 2, false);
        call.acknowledge("thread", 1, 20);
        assertEquals(14, call.sequence);
        assertFalse(call.ownsMedia("thread", 1, "service", true));
        assertTrue(call.ownsMedia("thread", 2, "service", true));
    }

    @Test public void failedHandshakesBackOffUntilReadyResetsTheDelay() {
        for (int i = 0; i < 20; i++) {
            long ceiling = Math.min(30_000, 500L << Math.min(i, 6));
            long delay = call.nextDelayMillis();
            assertTrue(delay >= ceiling / 2 && delay <= ceiling);
        }
        call.session("thread", "android", "openai", 2);
        call.ready("thread", 2, false);
        long delay = call.nextDelayMillis();
        assertTrue(delay >= 250 && delay <= 500);
    }
}
