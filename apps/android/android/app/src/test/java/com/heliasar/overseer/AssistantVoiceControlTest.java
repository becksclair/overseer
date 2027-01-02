package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public final class AssistantVoiceControlTest {
    @Test public void onlyCreditNoticesReachTheAssistantPanel() throws Exception {
        JSONObject frame = new JSONObject().put("type", "voice_call_ended");
        assertEquals("Voice call ended.", AssistantVoiceControl.controlEndReason(frame));
        frame.put("reason", "The caller said goodbye.");
        assertEquals("Voice call ended.", AssistantVoiceControl.controlEndReason(frame));
        frame.put("reason", AssistantVoiceControl.OUT_OF_CREDITS);
        assertEquals(AssistantVoiceControl.OUT_OF_CREDITS, AssistantVoiceControl.controlEndReason(frame));
    }

    @Test public void creditsStopTheAssistantAtStartupOrOnEitherMediaEvent() throws Exception {
        String message = AssistantVoiceControl.startupFailure(new SecureCredentialPlugin.HttpStatusException(402));
        assertTrue(message.contains("out of credits"));
        assertTrue(message.contains("still type"));
        assertFalse(message.equals(AssistantVoiceControl.startupFailure(new SecureCredentialPlugin.HttpStatusException(429))));
        JSONObject error = new JSONObject().put("type", "insufficient_quota").put("code", "rate_limit_exceeded");
        JSONObject event = new JSONObject().put("type", "error").put("error", error);
        assertEquals(null, AssistantVoiceControl.mediaEndReason(event));
        error.put("code", "credit_balance_exhausted");
        assertEquals(message, AssistantVoiceControl.mediaEndReason(event));
        event.put("type", "session.closed");
        error.put("code", "unrecognized");
        assertEquals(message, AssistantVoiceControl.mediaEndReason(event));
        event.remove("error");
        assertEquals("Voice call ended.", AssistantVoiceControl.mediaEndReason(event));
    }

    @Test public void coldStartUsesItsOwnPhoneVoiceFenceAndOnlyAdvertisesSupportedActions() throws Exception {
        JSONObject start = AssistantVoiceControl.bootstrap(new ControlResume("thread", "openai", "call", 0), "Pixel");
        assertEquals("start", start.getString("type"));
        assertEquals("thread", start.getString("sessionId"));
        assertEquals("call", start.getString("voiceCallId"));
        assertEquals("openai", start.getString("provider"));
        assertEquals("android", start.getString("owner"));
        assertEquals("phone", start.getJSONObject("callDevice").getString("kind"));
        assertEquals("Pixel", start.getJSONObject("callDevice").getString("name"));
        assertEquals(1, start.getInt("callLocality"));
        assertEquals(1, start.getInt("phoneActions"));
        assertEquals(1, start.getInt("intentActions"));
        assertEquals(1, start.getInt("photoActions"));
    }

    @Test public void aCallGivenBackByThePageResumesWhereThePageStopped() throws Exception {
        var given = new ControlResume("thread", "openai", "call", 42);
        given.established = true;
        given.epoch = 2;
        JSONObject resume = AssistantVoiceControl.bootstrap(given, "Pixel");
        assertEquals("resume", resume.getString("type"));
        assertEquals("call", resume.getString("voiceCallId"));
        assertEquals(42, resume.getInt("afterSequence"));
        assertFalse(given.session("thread", "android", "openai", 2));
        assertTrue(given.session("thread", "android", "openai", 3));
    }

    @Test public void onlyTheEndOfTheMediaEndsACallThatThePageDoesNotHearYet() throws Exception {
        assertTrue(AssistantVoiceControl.endsCall("state", new JSONObject().put("state", "closed")));
        assertTrue(AssistantVoiceControl.endsCall("state", new JSONObject().put("state", "failed")));
        assertFalse(AssistantVoiceControl.endsCall("state", new JSONObject().put("state", "open")));
        assertTrue(AssistantVoiceControl.endsCall("event",
            new JSONObject().put("message", "{\"type\":\"session.closed\"}")));
        assertFalse(AssistantVoiceControl.endsCall("event",
            new JSONObject().put("message", "{\"type\":\"session.input_transcript.delta\"}")));
        assertFalse(AssistantVoiceControl.endsCall("event", new JSONObject().put("message", "not JSON")));
        assertFalse(AssistantVoiceControl.endsCall("connection", new JSONObject().put("state", "closed")));
    }

    @Test public void bootstrapRequiresPairedRecipientAndNegotiatedMediaChannel() throws Exception {
        JSONObject session = new JSONObject().put("recipientId", "android:phone")
            .put("openaiDataChannelId", 4);
        assertTrue(AssistantVoiceControl.acceptsSession(session, "phone"));
        assertFalse(AssistantVoiceControl.acceptsSession(session, "other-phone"));
        assertFalse(AssistantVoiceControl.acceptsSession(session.put("openaiDataChannelId", 3), "phone"));
    }

    @Test public void bothSignalingAndHangupCarryTheCallFenceAndEventsMatchTheEpoch() throws Exception {
        var binding = new AssistantVoice.Binding("thread", 3, "call");
        JSONObject fence = AssistantVoiceControl.fence(binding);
        assertEquals("call", fence.getString("voiceCallId"));
        assertTrue(AssistantVoiceControl.matches(fence, binding));
        assertFalse(AssistantVoiceControl.matches(fence.put("connectionEpoch", 2), binding));
        assertFalse(AssistantVoiceControl.matches(fence.put("connectionEpoch", 3)
            .put("sessionId", "other"), binding));
    }
}
