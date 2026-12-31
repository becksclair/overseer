package com.heliasar.overseer;

import java.nio.charset.StandardCharsets;
import com.heliasar.overseer.wear.WearProtocol;
import java.io.ByteArrayInputStream;
import java.util.Base64;
import java.util.Random;
import java.util.zip.GZIPInputStream;
import org.json.JSONObject;
import org.junit.Test;

import static org.junit.Assert.*;

public class WearPhoneServiceTest {
    @Test public void omittedItalianLanguageMatchesThePhone() throws Exception {
        for (String id : new String[]{"renata", "renata-public"}) {
            JSONObject persona = new JSONObject().put("id", id).put("displayName", "Renata");
            assertEquals("it-IT", WearConversation.identity(persona).getString("language"));
        }
    }

    @Test public void oldWatchMustUpdateBeforeSelectingOrCalling() throws Exception {
        JSONObject old = new JSONObject().put("sessionId", "old");
        assertTrue(WearPhoneService.requiresUpdate(WearProtocol.OLD_THREADS, new JSONObject()));
        assertTrue(WearPhoneService.requiresUpdate(WearProtocol.OLD_MESSAGES, old));
        assertTrue(WearPhoneService.requiresUpdate(WearProtocol.OFFER, old));
        assertFalse(WearPhoneService.requiresUpdate(WearProtocol.END, old));
        assertFalse(WearPhoneService.requiresUpdate(WearProtocol.OFFER, new JSONObject()));
    }

    @Test public void bootstrapsTheLegChosenAtCallTime() throws Exception {
        for (String mode : new String[]{"start", "resume"}) {
            int after = mode.equals("start") ? 0 : 42;
            JSONObject leg = new JSONObject().put("mode", mode).put("sessionId", "chosen")
                .put("provider", "openai").put("afterSequence", after);
            JSONObject frame = WearPhoneService.bootstrap(leg, "call", "Galaxy Watch");
            assertEquals(mode, frame.getString("type"));
            assertEquals("chosen", frame.getString("sessionId"));
            assertEquals(after, frame.getInt("afterSequence"));
            assertEquals("call", frame.getString("voiceCallId"));
            assertEquals("watch", frame.getJSONObject("callDevice").getString("kind"));
        }
    }

    @Test public void theWatchSaysWhenTheOpenAiAccountIsOutOfCredits() throws Exception {
        var call = new WearCallBinding("node", "session", "id", 1);
        assertFalse(WearPhoneService.ended(call, "Goodbye").has("error"));
        assertEquals(AssistantVoiceControl.OUT_OF_CREDITS,
            WearPhoneService.ended(call, AssistantVoiceControl.OUT_OF_CREDITS).getString("error"));
        assertTrue(WearPhoneService.problem(new SecureCredentialPlugin.HttpStatusException(402)).contains("out of credits"));
        assertEquals("Phone could not reach this conversation. Try again.",
            WearPhoneService.problem(new SecureCredentialPlugin.HttpStatusException(429)));
    }

    @Test public void resetAndDeletionCannotReplaceTheThreadBeneathAnActiveWatchCall() throws Exception {
        WearCallBinding wrist = new WearCallBinding("w1", "s1", "a", 7);
        JSONObject command = new JSONObject().put("sessionId", "s1");
        assertTrue(wrist.blocksThreadChange("SessionReset", command));
        assertFalse(wrist.blocksThreadChange("SessionReset", command.put("sessionId", "s2")));
        command.put("payload", new JSONObject().put("targetSessionId", "s1"));
        assertTrue(wrist.blocksThreadChange("HistoryDeleteSession", command));
        command.getJSONObject("payload").put("targetSessionId", "s2");
        assertFalse(wrist.blocksThreadChange("HistoryDeleteSession", command));
        assertTrue(wrist.blocksThreadChange("HistoryDeleteAll", command));
        assertFalse(wrist.blocksThreadChange("TaskSteer", command));
    }

    @Test public void persistedHangupUsesTheBoundSessionAndEpochForTheExactNodeAndCall() throws Exception {
        WearCallBinding saved = WearCallBinding.decode(new WearCallBinding("w1", "s1", "a", 7).encode());
        assertTrue(saved.matches("w1", "a"));
        assertFalse(saved.matches("w2", "a"));
        assertFalse(saved.matches("w1", "b"));
        assertEquals("a", saved.daemonFence().getString("voiceCallId"));
        assertEquals("s1", saved.daemonFence().getString("sessionId"));
        assertEquals(7, saved.daemonFence().getInt("connectionEpoch"));
        assertFalse(saved.identity().has("connectionEpoch"));
        assertFalse(saved.identity().has("node"));
    }

    @Test public void keepsOpaqueCursorsSeparate() throws Exception {
        assertEquals("/v1/conversation?limit=20", WearConversation.path(new JSONObject()));
        assertEquals("/v1/conversation?limit=20&before=a%26b", WearConversation.path(new JSONObject().put("before", "a&b")));
        assertEquals("/v1/conversation/updates?after=x%2By", WearConversation.path(new JSONObject().put("after", "x+y")));
    }

    @Test public void oversizedTurnRoundTripsInFullAcrossWearRequests() throws Exception {
        byte[] random = new byte[150_000];
        new Random(7).nextBytes(random);
        String text = "Hola, ¿qué tal? " + Base64.getEncoder().encodeToString(random) + " fin.";
        var page = new WearConversation.Transfer("phone", new JSONObject().put("text", text));
        StringBuilder all = new StringBuilder();
        JSONObject part;
        int count = 0;
        do {
            part = page.take();
            assertTrue(part.toString().getBytes(StandardCharsets.UTF_8).length < 95_000);
            all.append(part.getString("data"));
            count++;
        } while (part.has("next"));
        assertTrue(count > 1);
        try (var gzip = new GZIPInputStream(new ByteArrayInputStream(Base64.getUrlDecoder().decode(all.toString())))) {
            assertEquals(text, new JSONObject(new String(gzip.readAllBytes(), StandardCharsets.UTF_8)).getString("text"));
        }
    }
}
