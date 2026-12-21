package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;
import org.junit.Test;

public class SecureCredentialPluginTest {
    @Test
    public void historyCursorAcceptsBothJsonIntegerWidths() throws Exception {
        var data = new JSObject();
        var call = new PluginCall(null, "test", "1", "getSessionMessages", data);
        assertNull(SecureCredentialPlugin.historyCursor(call));
        data.put("beforeSequence", 42);
        assertEquals(Long.valueOf(42), SecureCredentialPlugin.historyCursor(call));
        data.put("beforeSequence", 3000000000L);
        assertEquals(Long.valueOf(3000000000L), SecureCredentialPlugin.historyCursor(call));
    }

    @Test
    public void pendingInboxEligibilityDoesNotBlockWarmActivation() throws Exception {
        try (var signaling = Executors.newSingleThreadExecutor();
             var settings = Executors.newSingleThreadExecutor()) {
            var pending = new CountDownLatch(1);
            var release = new CountDownLatch(1);
            var activated = new CountDownLatch(1);
            var executor = SecureCredentialPlugin.requestExecutor("/v1/settings/phone-line", signaling, settings);
            try {
                executor.execute(() -> {
                    pending.countDown();
                    try {
                        release.await();
                    } catch (InterruptedException error) {
                        Thread.currentThread().interrupt();
                    }
                });
                assertTrue(pending.await(2, TimeUnit.SECONDS));
                signaling.execute(activated::countDown);
                assertTrue(activated.await(2, TimeUnit.SECONDS));
            } finally {
                release.countDown();
            }
        }
    }

    @Test
    public void enforcesOpenAiSdpCharacterCeilingBeforeRequestConstruction() {
        assertTrue(SecureCredentialPlugin.isValidOpenAiSdp("v=0" + "x".repeat(999_997)));
        assertFalse(SecureCredentialPlugin.isValidOpenAiSdp("v=0" + "x".repeat(999_998)));
        assertFalse(SecureCredentialPlugin.isValidOpenAiSdp("not-sdp"));
    }

    @Test
    public void encodesSessionPathAndCursorComponents() {
        assertEquals("session%2Fid%20with%20space", SecureCredentialPlugin.encodePathComponent("session/id with space"));
    }

    @Test
    public void acknowledgesOnlyUuidReminderItems() {
        assertEquals(
            "/v1/reminder-items/0b6c3c56-2f7f-4d3c-9d0f-1f1c2a3b4c5d/ack",
            SecureCredentialPlugin.reminderAckPath("0B6C3C56-2F7F-4D3C-9D0F-1F1C2A3B4C5D")
        );
        assertNull(SecureCredentialPlugin.reminderAckPath("../v1/reminders"));
        assertNull(SecureCredentialPlugin.reminderAckPath(null));
    }

    @Test
    public void resumesOnlyUuidRemindersAtAWholePositiveRevision() throws Exception {
        assertEquals(
            "/v1/reminders/0b6c3c56-2f7f-4d3c-9d0f-1f1c2a3b4c5d",
            SecureCredentialPlugin.reminderResumePath("0B6C3C56-2F7F-4D3C-9D0F-1F1C2A3B4C5D")
        );
        assertNull(SecureCredentialPlugin.reminderResumePath("../v1/settings"));
        assertNull(SecureCredentialPlugin.reminderResumePath("0b6c3c56-2f7f-4d3c-9d0f-1f1c2a3b4c5d/run"));
        assertNull(SecureCredentialPlugin.reminderResumePath(null));

        assertEquals(7, SecureCredentialPlugin.reminderResumeBody(7).getInt("revision"));
        assertEquals(7L, SecureCredentialPlugin.reminderResumeBody(7L).getLong("revision"));
        JSONObject body = SecureCredentialPlugin.reminderResumeBody(3);
        assertTrue(body.getBoolean("enabled"));
        assertEquals(2, body.length());
        assertNull(SecureCredentialPlugin.reminderResumeBody(0));
        assertNull(SecureCredentialPlugin.reminderResumeBody(-1));
        assertNull(SecureCredentialPlugin.reminderResumeBody(1.5));
        assertNull(SecureCredentialPlugin.reminderResumeBody(2.0));
        assertNull(SecureCredentialPlugin.reminderResumeBody("2"));
        assertNull(SecureCredentialPlugin.reminderResumeBody(true));
        assertNull(SecureCredentialPlugin.reminderResumeBody(9_007_199_254_740_992L));
        assertNull(SecureCredentialPlugin.reminderResumeBody(null));
    }

    @Test
    public void resumeTakesOnlyItsTwoOptions() throws Exception {
        assertTrue(SecureCredentialPlugin.onlyResumeOptions(
            new JSONObject().put("reminderId", "x").put("revision", 1)
        ));
        assertFalse(SecureCredentialPlugin.onlyResumeOptions(
            new JSONObject().put("reminderId", "x").put("revision", 1).put("title", "edited")
        ));
    }

    @Test
    public void passesOnlyTheExpiredOneOffReasonThrough() throws Exception {
        assertEquals(
            "REMINDER_EXPIRED",
            SecureCredentialPlugin.resumeFailureCode(
                400,
                "{\"error\":{\"code\":\"invalid_request\",\"message\":\"dueAt has passed; create a new reminder instead\"}}"
            )
        );
        assertEquals(
            "HTTP_400",
            SecureCredentialPlugin.resumeFailureCode(
                400,
                "{\"error\":{\"code\":\"invalid_request\",\"message\":\"cron never fires\"}}"
            )
        );
        assertEquals(
            "HTTP_409",
            SecureCredentialPlugin.resumeFailureCode(
                409,
                "{\"error\":{\"code\":\"conflict\",\"message\":\"dueAt has passed\"}}"
            )
        );
        assertEquals("HTTP_400", SecureCredentialPlugin.resumeFailureCode(400, ""));
        assertEquals("HTTP_400", SecureCredentialPlugin.resumeFailureCode(400, null));
    }

    @Test
    public void boundsDeclaredOpenAiResponseBeforeReading() {
        assertThrows(
            IOException.class,
            () -> SecureCredentialPlugin.readBoundedResponse(
                new ByteArrayInputStream("ignored".getBytes(StandardCharsets.UTF_8)),
                1_000_001,
                1_000_000
            )
        );
    }

    @Test
    public void acceptsResponseAtTheByteCeiling() throws Exception {
        assertEquals(
            "ok",
            SecureCredentialPlugin.readBoundedResponse(
                new ByteArrayInputStream("ok".getBytes(StandardCharsets.UTF_8)),
                2,
                2
            )
        );
    }

    @Test
    public void boundsChunkedOpenAiResponseAsItIsRead() {
        byte[] oversized = new byte[1_000_001];
        assertThrows(
            IOException.class,
            () -> SecureCredentialPlugin.readBoundedResponse(
                new ByteArrayInputStream(oversized),
                -1,
                1_000_000
            )
        );
    }

    @Test
    public void acceptsOnlySafeExternalHttpsUrls() {
        assertTrue(SecureCredentialPlugin.isSafeExternalHttpsUrl(
            "https://auth.heliasar.com/authorize?client_id=abc&redirect_uri=https%3A%2F%2Fsvartal.example.ts.net%2Fv1%2Fplugins%2Foauth%2Fcallback&state=xyz"
        ));
        assertEquals(
            "https://auth.heliasar.com/authorize?a=1",
            SecureCredentialPlugin.parseSafeExternalHttpsUrl("HTTPS://AUTH.HELIASAR.COM/authorize?a=1")
        );
        assertNull(SecureCredentialPlugin.parseSafeExternalHttpsUrl("http://auth.heliasar.com/authorize"));
        assertFalse(SecureCredentialPlugin.isSafeExternalHttpsUrl(null));
        assertFalse(SecureCredentialPlugin.isSafeExternalHttpsUrl(""));
        assertFalse(SecureCredentialPlugin.isSafeExternalHttpsUrl("http://auth.heliasar.com/authorize"));
        assertFalse(SecureCredentialPlugin.isSafeExternalHttpsUrl("intent://auth.heliasar.com/#Intent;end"));
        assertFalse(SecureCredentialPlugin.isSafeExternalHttpsUrl("javascript:alert(1)"));
        assertFalse(SecureCredentialPlugin.isSafeExternalHttpsUrl("https://user:pass@auth.heliasar.com/authorize"));
        assertFalse(SecureCredentialPlugin.isSafeExternalHttpsUrl("https://@auth.heliasar.com/authorize"));
        assertFalse(SecureCredentialPlugin.isSafeExternalHttpsUrl("https://evil.com\\@auth.heliasar.com/authorize"));
        assertFalse(SecureCredentialPlugin.isSafeExternalHttpsUrl("https://auth.heliasar.com/authorize?a=1 b=2"));
        assertFalse(SecureCredentialPlugin.isSafeExternalHttpsUrl("https://auth.heliasar.com/" + "a".repeat(4096)));
    }

    @Test
    public void validatesConnectorEventSubscriptionPaths() {
        assertEquals(
            "/v1/plugins/events/subscriptions/sub_123e4567-e89b.01",
            SecureCredentialPlugin.subscriptionPath("sub_123e4567-e89b.01", "")
        );
        assertNull(SecureCredentialPlugin.subscriptionPath((String) null, ""));
        assertNull(SecureCredentialPlugin.subscriptionPath("", ""));
        assertNull(SecureCredentialPlugin.subscriptionPath(" ", ""));
        assertNull(SecureCredentialPlugin.subscriptionPath(".", ""));
        assertNull(SecureCredentialPlugin.subscriptionPath("..", ""));
        assertNull(SecureCredentialPlugin.subscriptionPath("sub/other", ""));
        assertNull(SecureCredentialPlugin.subscriptionPath("sub?x=1", ""));
        assertNull(SecureCredentialPlugin.subscriptionPath("sub#frag", ""));
        assertNull(SecureCredentialPlugin.subscriptionPath("sub with space", ""));
        assertNull(SecureCredentialPlugin.subscriptionPath("a".repeat(129), ""));
    }

    @Test
    public void validatesInstantConnectIdsAndRevokePaths() {
        assertTrue(SecureCredentialPlugin.isValidInstantConnectId("tkt_abc-123_XYZ"));
        assertFalse(SecureCredentialPlugin.isValidInstantConnectId(""));
        assertFalse(SecureCredentialPlugin.isValidInstantConnectId(null));
        assertFalse(SecureCredentialPlugin.isValidInstantConnectId("../escape"));
        assertFalse(SecureCredentialPlugin.isValidInstantConnectId("tkt/sub"));
        assertFalse(SecureCredentialPlugin.isValidInstantConnectId("a".repeat(257)));

        assertEquals(
            "/v1/openai/connections/tkt_123",
            SecureCredentialPlugin.instantConnectRevokePath(" tkt_123 ")
        );
        assertNull(SecureCredentialPlugin.instantConnectRevokePath("../secret"));
        assertNull(SecureCredentialPlugin.instantConnectRevokePath(""));
    }
}
