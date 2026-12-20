package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import com.getcapacitor.JSObject;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;
import okhttp3.Request;
import org.junit.Test;

public final class AssistantCallLocationTest {
    private static final AssistantVoice.Binding BINDING = new AssistantVoice.Binding("thread", 3, "call");
    private static final String REQUEST = "4ea1b92f-1ee3-469e-99bf-f96755cb0acf";

    private static final class Sample {
        Consumer<JSObject> finish;
        int starts;
        boolean cancelled;

        Runnable start(Consumer<JSObject> complete) {
            starts++;
            finish = complete;
            return () -> cancelled = true;
        }

        void found() {
            finish.accept(new JSObject().put("status", "location").put("latitude", 40.4));
        }
    }

    @Test public void onlyLocationOnTheAttachedSessionEpochAndCallUsesTheAssistant() {
        var attachment = new AssistantCallLocation(BINDING);
        var action = new PhoneAction(REQUEST, "location", null, null, null);
        assertTrue(attachment.handles(new AssistantVoice.Binding("thread", 3, "call"), action));
        assertFalse(attachment.handles(new AssistantVoice.Binding("thread", 4, "call"), action));
        assertFalse(attachment.handles(new AssistantVoice.Binding("thread", 3, "another-call"), action));
        assertFalse(attachment.handles(new AssistantVoice.Binding("another-thread", 3, "call"), action));
        for (String kind : List.of("local_context", "open_link", "walk_to", "find_intents", "run_intent",
                                  "cancel_after_call_playback")) {
            assertFalse(attachment.handles(BINDING, new PhoneAction(REQUEST, kind, null, null, null)));
        }
    }

    @Test public void locationChecksAuthorizationBeforeStartingAndAgainBeforeDelivering() {
        var attachment = new AssistantCallLocation(BINDING);
        var sample = new Sample();
        var replies = new ArrayList<JSObject>();
        boolean[] allowed = {false};
        attachment.request(REQUEST, () -> allowed[0], sample::start, replies::add);
        assertEquals(0, sample.starts);
        assertEquals("unavailable", replies.get(0).optString("status"));

        allowed[0] = true;
        attachment.request(REQUEST, () -> allowed[0], sample::start, replies::add);
        allowed[0] = false;
        sample.found();
        assertEquals("unavailable", replies.get(1).optString("status"));
        assertFalse(replies.get(1).has("latitude"));

        allowed[0] = true;
        attachment.request(REQUEST, () -> allowed[0], sample::start, replies::add);
        sample.found();
        assertEquals("location", replies.get(2).optString("status"));
    }

    @Test public void duplicateDoesNotReplacePendingFixAndReleaseDropsLateCoordinates() {
        var attachment = new AssistantCallLocation(BINDING);
        var sample = new Sample();
        var replies = new ArrayList<JSObject>();
        attachment.request(REQUEST, () -> true, sample::start, replies::add);
        attachment.request(REQUEST, () -> true, sample::start, replies::add);
        assertEquals(1, sample.starts);
        assertTrue(replies.isEmpty());

        attachment.release();
        assertTrue(sample.cancelled);
        sample.found();
        assertTrue(replies.isEmpty());

        attachment.request(REQUEST, () -> true, sample::start, replies::add);
        assertEquals(1, sample.starts);
        assertEquals("unavailable", replies.get(0).optString("status"));
    }

    @Test public void screenOffDropsPendingFixButUnlockPermitsANewAuthorizedRequest() {
        var attachment = new AssistantCallLocation(BINDING);
        var old = new Sample();
        var next = new Sample();
        var replies = new ArrayList<JSObject>();
        attachment.request(REQUEST, () -> true, old::start, replies::add);
        attachment.screenOff();
        assertTrue(old.cancelled);
        attachment.request("locked", () -> false, next::start, replies::add);
        assertEquals(0, next.starts);
        attachment.request("unlocked", () -> true, next::start, replies::add);
        old.found();
        assertEquals(1, replies.size());
        assertEquals(1, next.starts);
        next.found();
        assertEquals("location", replies.get(1).optString("status"));
    }

    @Test public void warmSocketMustUseTheAttachedOriginDeviceAndCredential() {
        var device = new SecureCredentialPlugin.DeviceConfig("https://example.test", "device", "Phone", "synthetic");
        var request = new Request.Builder().url("wss://example.test/v1/control")
            .header("X-Client-Id", "android:device").header("Authorization", "Bearer synthetic").build();
        assertTrue(SecureCredentialPlugin.matchesAssistantControlEnrollment(request, device));
        assertFalse(SecureCredentialPlugin.matchesAssistantControlEnrollment(
            request.newBuilder().url("wss://other.test/v1/control").build(), device));
        assertFalse(SecureCredentialPlugin.matchesAssistantControlEnrollment(
            request.newBuilder().header("X-Client-Id", "android:other-device").build(), device));
        assertFalse(SecureCredentialPlugin.matchesAssistantControlEnrollment(
            request.newBuilder().header("Authorization", "Bearer stale").build(), device));
    }
}
