package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertNotSame;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.InterruptedIOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.SocketException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONObject;
import org.junit.Test;

public class SecureCredentialPluginTest {
    @Test
    public void objectivesOnlyAddressOneObjectiveOrItsNamedAction() {
        assertEquals("/v1/objectives", SecureCredentialPlugin.objectivePath("list", null));
        assertEquals("/v1/objectives", SecureCredentialPlugin.objectiveListPath(new org.json.JSONObject()));
        assertEquals("/v1/objectives?watch=a%26b&read=3", SecureCredentialPlugin.objectiveListPath(
            new org.json.JSONObject(java.util.Map.of("watch", "a&b", "read", 3))));
        for (String action : List.of("read", "update", "pause", "end")) {
            String suffix = action.equals("pause") || action.equals("end") ? "/" + action : "";
            assertEquals("/v1/objectives/one-2_a" + suffix, SecureCredentialPlugin.objectivePath(action, "one-2_a"));
            assertNull(SecureCredentialPlugin.objectivePath(action, null));
            assertNull(SecureCredentialPlugin.objectivePath(action, "../devices"));
            assertNull(SecureCredentialPlugin.objectivePath(action, "one/pause"));
        }
        assertNull(SecureCredentialPlugin.objectivePath("delete", "one"));
    }

    @Test
    public void slowDripCannotBlockRemovalOrPairingIndefinitely() {
        var device = new SecureCredentialPlugin.DeviceConfig("https://example.invalid/", "test", "Phone", "test");
        var client = new OkHttpClient.Builder().addInterceptor(chain -> {
            assertEquals(TimeUnit.SECONDS.toNanos(30), chain.call().timeout().timeoutNanos());
            throw new InterruptedIOException("timeout");
        }).build();
        assertThrows(SecureCredentialPlugin.ComputerUnreachable.class,
            () -> SecureCredentialPlugin.requestRevocation(client, device));
        assertThrows(InterruptedIOException.class,
            () -> SecureCredentialPlugin.requestEnrollment(client, device, new JSONObject()));
    }

    @Test
    public void lostEnrollmentReplyCanOnlyBeRecoveredForThisActiveDevice() throws Exception {
        var device = new SecureCredentialPlugin.DeviceConfig("https://example.invalid/", "test", "Phone", "test");
        record Device(String id, String status) {}
        for (var answer : List.of(new Device("test", "active"), new Device("another", "active"),
                new Device("test", "revoked"))) {
            var client = new OkHttpClient.Builder().addInterceptor(chain -> {
                assertEquals(TimeUnit.SECONDS.toNanos(30), chain.call().timeout().timeoutNanos());
                assertEquals("GET", chain.request().method());
                assertEquals("/v1/android/devices/self", chain.request().url().encodedPath());
                assertEquals("Bearer test", chain.request().header("Authorization"));
                String body = new JSObject().put("deviceId", answer.id()).put("status", answer.status()).toString();
                return new Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                    .code(200).message("Fixture").body(ResponseBody.create(body, null)).build();
            }).build();
            if (answer.equals(new Device("test", "active"))) SecureCredentialPlugin.confirmEnrollment(client, device);
            else assertThrows(IOException.class, () -> SecureCredentialPlugin.confirmEnrollment(client, device));
        }
    }

    @Test
    public void anUnconfirmedExchangeWarnsThatTheCodeMayBeUsed() {
        String message = SecureCredentialPlugin.pairingError(new InterruptedIOException("timeout"), true);
        assertEquals("Couldn't confirm the connection. Check the computer, then get a new code in case this one was used.",
            message);
    }

    @Test
    public void onlyAnUnansweredDeleteOffersLocalRemoval() throws Exception {
        var device = new SecureCredentialPlugin.DeviceConfig("https://example.invalid/", "test", "Phone", "test");
        record Reply(int status, String body, String error) {}
        String unreachable = "COMPUTER_UNREACHABLE";
        for (var reply : List.of(
                new Reply(200, "{\"deviceId\":\"test\",\"status\":\"revoked\"}", null),
                new Reply(401, "", null),
                new Reply(403, "", "HTTP_403"),
                new Reply(409, "", "HTTP_409"),
                new Reply(503, "", "HTTP_503"),
                new Reply(502, "", unreachable),
                new Reply(504, "", unreachable),
                new Reply(530, "error code: 1033", unreachable),
                new Reply(404, "", unreachable),
                new Reply(405, "", unreachable),
                new Reply(204, "", unreachable),
                new Reply(200, "<html>Sign in</html>", unreachable),
                new Reply(200, "{\"deviceId\":\"other\",\"status\":\"revoked\"}", unreachable),
                new Reply(200, "{\"deviceId\":\"test\",\"status\":\"active\"}", unreachable))) {
            var client = new OkHttpClient.Builder().addInterceptor(chain -> {
                assertEquals("DELETE", chain.request().method());
                assertEquals("/v1/android/devices/self", chain.request().url().encodedPath());
                assertEquals("Bearer test", chain.request().header("Authorization"));
                return new Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                    .code(reply.status()).message("Fixture").body(ResponseBody.create(reply.body(), null)).build();
            }).build();
            if (reply.error() == null) SecureCredentialPlugin.requestRevocation(client, device);
            else {
                var failure = assertThrows(IOException.class,
                    () -> SecureCredentialPlugin.requestRevocation(client, device));
                assertEquals(reply.error(), SecureCredentialPlugin.safeCode(failure));
            }
        }
        var offline = new OkHttpClient.Builder().addInterceptor(chain -> {
            throw new java.net.ConnectException();
        }).build();
        var failed = assertThrows(IOException.class, () -> SecureCredentialPlugin.requestRevocation(offline, device));
        assertEquals("COMPUTER_UNREACHABLE", SecureCredentialPlugin.safeCode(failed));
        assertEquals("TRANSPORT_ERROR", SecureCredentialPlugin.safeCode(new IOException("Credential removal failed")));
    }

    @Test
    public void revokeNeverFollowsARedirectEvenToASuccessfulResponse() throws Exception {
        var executor = Executors.newSingleThreadExecutor();
        try (var server = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            var requests = new AtomicInteger();
            var serving = executor.submit(() -> {
                while (!server.isClosed()) {
                    try (var socket = server.accept()) {
                        var input = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.US_ASCII));
                        String line;
                        while ((line = input.readLine()) != null && !line.isEmpty()) { }
                        String status = requests.incrementAndGet() == 1
                            ? "302 Found\r\nLocation: /login" : "200 OK";
                        socket.getOutputStream().write(("HTTP/1.1 " + status
                            + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
                    } catch (SocketException closed) {
                        if (!server.isClosed()) throw closed;
                    }
                }
                return null;
            });
            var device = new SecureCredentialPlugin.DeviceConfig(
                "http://127.0.0.1:" + server.getLocalPort(), "test", "Phone", "test");
            assertThrows(SecureCredentialPlugin.ComputerUnreachable.class,
                () -> SecureCredentialPlugin.requestRevocation(new OkHttpClient(), device));
            server.close();
            serving.get();
            assertEquals(1, requests.get());
        } finally {
            executor.shutdownNow();
        }
    }

    @Test
    public void pairingErrorsNeverRepeatTheInput() {
        var malformed = assertThrows(Exception.class, () -> EnrollmentPayload.parse("private input", 0));
        assertEquals("Invalid pairing code. Copy the whole code and try again.",
            SecureCredentialPlugin.pairingError(malformed, false));
        assertEquals("This code has expired. Get a new one.",
            SecureCredentialPlugin.pairingError(new EnrollmentPayload.Expired(), false));
        assertEquals("This code is no longer valid. Get a new one.",
            SecureCredentialPlugin.pairingError(new IOException("HTTP_400"), true));
    }

    @Test
    public void queuedWorkCannotBorrowTheNextCredential() {
        assertTrue(SecureCredentialPlugin.samePairing("first", "first"));
        assertTrue(SecureCredentialPlugin.samePairing("", ""));
        assertFalse(SecureCredentialPlugin.samePairing("", "next"));
        assertFalse(SecureCredentialPlugin.samePairing("first", "next"));
        assertFalse(SecureCredentialPlugin.samePairing("first", null));
        assertFalse(SecureCredentialPlugin.samePairing(null, null));
    }

    @Test
    public void pairingUsesOnlyVoicePhonesOutsideVirtualDevices() {
        assertTrue(SecureCredentialPlugin.canCall(true, false, "chip", "phone", "release"));
        assertFalse(SecureCredentialPlugin.canCall(false, false, "chip", "phone", "release"));
        assertFalse(SecureCredentialPlugin.canCall(true, true, "chip", "watch", "release"));
        assertFalse(SecureCredentialPlugin.canCall(true, false, "ranchu", "phone", "release"));
        assertFalse(SecureCredentialPlugin.canCall(true, false, "chip", "sdk_gphone64", "release"));
        assertFalse(SecureCredentialPlugin.canCall(true, false, "chip", "phone", "generic/test"));
    }

    @Test
    public void phoneKeyIsScopedStableAndOptional() throws Exception {
        assertNull(SecureCredentialPlugin.phoneKey(null));
        assertNull(SecureCredentialPlugin.phoneKey(" "));
        String key = SecureCredentialPlugin.phoneKey("fixture-one");
        assertTrue(key.matches("[a-f0-9]{64}"));
        assertEquals(key, SecureCredentialPlugin.phoneKey("fixture-one"));
        assertFalse(key.equals(SecureCredentialPlugin.phoneKey("fixture-two")));
    }

    @Test
    public void conversationPathsKeepPositionsApartFromTheRestOfTheQuery() {
        var data = new JSObject();
        var call = new PluginCall(null, "test", "1", "getConversationPage", data);
        assertNull(SecureCredentialPlugin.conversationPagePath(call));
        data.put("limit", 40);
        assertEquals("/v1/conversation?limit=40", SecureCredentialPlugin.conversationPagePath(call));
        data.put("before", "a+b/1&view=all");
        assertEquals("/v1/conversation?limit=40&before=a%2Bb%2F1%26view%3Dall",
            SecureCredentialPlugin.conversationPagePath(call));
        data.put("before", "");
        assertNull(SecureCredentialPlugin.conversationPagePath(call));
        data.remove("before");
        data.put("limit", 101);
        assertNull(SecureCredentialPlugin.conversationPagePath(call));

        assertNull(SecureCredentialPlugin.conversationUpdatesPath(call));
        data.put("after", "7:42 ");
        assertEquals("/v1/conversation/updates?after=7%3A42%20", SecureCredentialPlugin.conversationUpdatesPath(call));
    }

    @Test
    public void attachmentUploadsUseTheirOwnSendBufferBeforeConnecting() throws IOException {
        var factory = SecureCredentialPlugin.Clients.UPLOAD.socketFactory();
        assertNotSame(SecureCredentialPlugin.Clients.REQUEST.socketFactory(), factory);
        try (var socket = factory.createSocket()) {
            assertFalse(socket.isConnected());
            assertEquals(128 * 1024, socket.getSendBufferSize());
        }
    }

    @Test
    public void anUploadAllowsTimeForTheQueuedBodyToReachTheComputerBeforeItAnswers() {
        var client = SecureCredentialPlugin.Clients.UPLOAD;
        long wireTimeMs = (long) ChatPhoto.MAX_BYTES * 8 * 1000 / 1_000_000;
        assertTrue(client.readTimeoutMillis() > wireTimeMs);
        assertTrue(client.writeTimeoutMillis() > wireTimeMs);
        assertFalse(client.retryOnConnectionFailure());
        assertEquals("UPLOAD_TIMEOUT", SecureCredentialPlugin.safeCode(new IOException("UPLOAD_TIMEOUT")));
    }

    @Test
    public void aRefusedPageKeepsTheStatusThatTheChatDecidesBy() {
        var config = new SecureCredentialPlugin.DeviceConfig("https://overseer.invalid", "device", "Phone", "credential");
        for (int status : new int[] {401, 404, 409}) {
            var client = new OkHttpClient.Builder().addInterceptor(chain -> new Response.Builder()
                .request(chain.request()).protocol(Protocol.HTTP_1_1).code(status).message("Refused")
                .body(ResponseBody.create("{\"error\":{\"code\":\"reload\"}}", null)).build()).build();
            var refusal = assertThrows(IOException.class, () -> SecureCredentialPlugin.executeRequest(
                client, config, "/v1/conversation?limit=40&before=gone", "GET", null, null));
            assertEquals("HTTP_" + status, SecureCredentialPlugin.safeCode(refusal));
        }
    }

    @Test
    public void anEnrollmentIsForgottenToTheEndAlsoIfAStepFails() {
        var done = new ArrayList<String>();
        var failure = assertThrows(IllegalStateException.class, () -> SecureCredentialPlugin.runAll(
            () -> { throw new IllegalStateException("Notifications"); },
            () -> done.add("credential"),
            () -> { throw new IOException("Watch"); },
            () -> done.add("key")
        ));
        assertEquals(List.of("credential", "key"), done);
        assertEquals("Notifications", failure.getMessage());
        assertEquals(1, failure.getSuppressed().length);
    }

    @Test
    public void blockedCatalogReadDoesNotDelayHangup() throws Exception {
        try (var general = Executors.newSingleThreadExecutor();
             var calls = Executors.newSingleThreadExecutor()) {
            var catalog = SecureCredentialPlugin.requestExecutor("/v1/sessions/status", general, general, calls);
            var signaling = SecureCredentialPlugin.requestExecutor("/v1/openai/calls", general, general, calls);
            var reading = new CountDownLatch(1);
            var release = new CountDownLatch(1);
            var ended = new CountDownLatch(1);
            try {
                catalog.execute(() -> {
                    reading.countDown();
                    try {
                        release.await();
                    } catch (InterruptedException error) {
                        Thread.currentThread().interrupt();
                    }
                });
                assertTrue(reading.await(2, TimeUnit.MINUTES));
                signaling.execute(ended::countDown);
                assertNotSame(catalog, signaling);
                assertTrue(ended.await(2, TimeUnit.MINUTES));
            } finally {
                release.countDown();
            }
        }
    }

    @Test
    public void pendingInboxEligibilityDoesNotBlockWarmActivation() throws Exception {
        try (var signaling = Executors.newSingleThreadExecutor();
             var settings = Executors.newSingleThreadExecutor()) {
            var pending = new CountDownLatch(1);
            var release = new CountDownLatch(1);
            var activated = new CountDownLatch(1);
            var executor = SecureCredentialPlugin.requestExecutor("/v1/settings/phone-line", signaling, settings, signaling);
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
}
