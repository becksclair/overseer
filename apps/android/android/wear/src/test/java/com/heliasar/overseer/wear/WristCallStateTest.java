package com.heliasar.overseer.wear;

import static org.junit.Assert.*;
import org.json.JSONObject;
import org.junit.Test;

public class WristCallStateTest {
    private final WearCallService.State connecting = new WearCallService.State(
        WearCallService.Phase.CONNECTING, new WearPhone.Persona("phone", "Kate", "en"), "call", false, false, false, "");

    @Test public void statusAndRemoteHangupRequireTheOriginatingPhoneAndCall() throws Exception {
        JSONObject identity = WearPhone.identity("call");
        assertTrue(connecting.matches("phone", identity));
        assertFalse(connecting.matches("other phone", identity));
        assertFalse(identity.has("sessionId"));
        assertFalse(connecting.matches("phone", WearPhone.identity("previous call")));
        assertFalse(WearCallService.State.idle("").matches("phone", identity));
        assertFalse(WearCallService.State.idle("").matches("", new JSONObject()));
    }

    @Test public void microphoneRequiresAReadyFocusedUnmutedCall() {
        assertFalse(connecting.microphoneEnabled());
        WearCallService.State active = connecting.update(WearCallService.Phase.ACTIVE, false, false);
        assertTrue(active.microphoneEnabled());
        assertFalse(active.update(active.phase, true, false).microphoneEnabled());
        assertFalse(active.update(active.phase, false, true).microphoneEnabled());
        assertFalse(active.update(active.phase, true, true).microphoneEnabled());
        assertEquals("Kate", active.persona.name());
        assertEquals("call", active.callId);
    }

    @Test public void analysisModePreservesAcrossAudioUpdatesAndClearsWhenIdle() {
        WearCallService.State active = connecting.update(WearCallService.Phase.ACTIVE, false, false);
        assertFalse(active.analysisMode);

        WearCallService.State analyzing = active.withAnalysisMode(true);
        assertTrue(analyzing.analysisMode);
        assertTrue(analyzing.update(WearCallService.Phase.ACTIVE, true, false).analysisMode);
        assertFalse(analyzing.withAnalysisMode(false).analysisMode);
        assertFalse(analyzing.update(WearCallService.Phase.IDLE, false, false).analysisMode);
        assertFalse(WearCallService.State.idle("").withAnalysisMode(true).analysisMode);
    }
}
