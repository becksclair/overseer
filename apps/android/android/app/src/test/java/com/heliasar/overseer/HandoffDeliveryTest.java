package com.heliasar.overseer;

import static org.junit.Assert.*;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okio.Buffer;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;

public class HandoffDeliveryTest {
    private static final String ID = "e3257aec-32e4-4259-9df3-b0dfda667edf";
    private static final String PATH = "/v1/android/devices/self/handoffs/" + ID;
    private final List<String> events = new ArrayList<>();
    private final SecureCredentialPlugin.DeviceConfig device = new SecureCredentialPlugin.DeviceConfig(
        "https://paired.example", "phone", "Phone", "fixture");
    private String response;
    private static final HandoffWorker.CalendarWork UNASKED = asked -> {
        throw new AssertionError("No days were asked for");
    };
    private static final HandoffWorker.CalendarChange NO_CHANGE = asked -> {
        throw new AssertionError("No change was asked for");
    };
    private static final HandoffWorker.CalendarCopy UNCHANGED = () -> {
        throw new AssertionError("Nothing was changed");
    };
    private final OkHttpClient client = new OkHttpClient.Builder().addInterceptor(chain -> {
        Request request = chain.request();
        assertEquals("paired.example", request.url().host());
        assertEquals("Bearer fixture", request.header("Authorization"));
        assertEquals("android:phone", request.header("X-Client-Id"));
        boolean ack = request.url().encodedPath().endsWith("/ack");
        Buffer body = new Buffer();
        if (request.body() != null) request.body().writeTo(body);
        String sent = body.readUtf8();
        String query = request.url().encodedQuery();
        events.add(request.method() + " " + request.url().encodedPath()
            + (query == null ? "" : "?" + query)
            + (sent.isEmpty() || sent.equals("{}") ? "" : " " + sent));
        return new Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
            .code(ack ? 204 : 200).message("OK")
            .body(ResponseBody.create(ack ? "" : response, MediaType.get("application/json"))).build();
    }).build();

    @Before public void start() throws Exception {
        setResponse("walk_to", System.currentTimeMillis() + 60_000);
    }

    private void setResponse(String kind, long expiresAt) throws Exception {
        JSONObject action = new JSONObject().put("kind", kind).put("latitude", 40).put("longitude", -3)
            .put("label", "Station").put("url", "https://example.com/");
        response = new JSONObject().put("action", action).put("expiresAt", expiresAt).toString();
    }

    @Test public void onlyThePairedDeviceUploadsAReading() throws Exception {
        JSONObject reading = PhoneReading.update("calendar", 1, true, true,
            new JSONObject().put("events", new org.json.JSONArray()).put("timeZone", "UTC")
                .put("observedAt", "2026-03-01T10:00:00Z"));
        HandoffWorker.share(client, device, reading, UNCHANGED, () -> true, UNASKED, NO_CHANGE);
        assertEquals(List.of("PUT /v1/android/devices/self/reading?days=1&saves=any " + reading), events);
        events.clear();
        JSONObject location = PhoneReading.update("location", 2, true, true, null);
        HandoffWorker.share(client, device, location, UNCHANGED, () -> true, UNASKED, NO_CHANGE);
        assertEquals(List.of("PUT /v1/android/devices/self/reading " + location), events);
    }

    @Test public void anUploadOfTheCalendarAnswersEveryoneWhoAskedForDays() throws Exception {
        response = "{\"asked\":[{\"id\":\"one\",\"from\":\"2026-03-15\",\"to\":\"2026-03-15\"},"
            + "{\"id\":\"two\",\"from\":\"2026-04-20\",\"to\":\"2026-04-26\"}]}";
        HandoffWorker.share(client, device, PhoneReading.update("calendar", 1, true, true, null),
            UNCHANGED, () -> true, asked -> new JSONObject().put("id", asked.getString("id")), NO_CHANGE);
        assertEquals(List.of("POST /v1/android/devices/self/calendar-days {\"id\":\"one\"}",
            "POST /v1/android/devices/self/calendar-days {\"id\":\"two\"}"), events.subList(1, events.size()));
    }

    @Test public void theCalendarIsSentAgainBeforeItIsSaidToHaveChanged() throws Exception {
        response = "{\"asked\":[{\"id\":\"day\"}],\"appointments\":[{\"id\":\"one\"}]}";
        JSONObject changed = PhoneReading.update("calendar", 2, true, true, null);
        List<String> order = new ArrayList<>();
        HandoffWorker.share(client, device, PhoneReading.update("calendar", 1, true, true, null), () -> {
            order.add("read");
            return changed;
        }, () -> true, asked -> asked, new HandoffWorker.CalendarChange() {
            @Override public JSONObject answer(JSONObject asked) {
                order.add("save");
                return asked;
            }

            // Until the computer has the answer, the phone keeps it, so that it does nothing twice.
            @Override public void told(JSONObject answer) {
                order.add("told after " + events.get(events.size() - 1));
            }
        });
        assertEquals(List.of("save", "read", "told after POST /v1/android/devices/self/appointment {\"id\":\"one\"}"), order);
        assertEquals(List.of("PUT /v1/android/devices/self/reading?days=1&saves=later " + changed,
            "POST /v1/android/devices/self/appointment {\"id\":\"one\"}",
            "POST /v1/android/devices/self/calendar-days {\"id\":\"day\"}"), events.subList(1, events.size()));
    }

    @Test public void whatBecameOfAnAppointmentIsToldEvenIfSharingEndsMeanwhile() throws Exception {
        response = "{\"asked\":[{\"id\":\"day\"}],\"appointments\":[{\"id\":\"one\"},{\"id\":\"two\"}]}";
        AtomicBoolean shared = new AtomicBoolean(true);
        HandoffWorker.share(client, device, PhoneReading.update("calendar", 1, true, true, null), UNCHANGED, shared::get,
            UNASKED, asked -> {
                shared.set(false);
                return new JSONObject().put("id", asked.getString("id"));
            });
        assertEquals(List.of("POST /v1/android/devices/self/appointment {\"id\":\"one\"}"),
            events.subList(1, events.size()));
    }

    @Test public void daysReadWhileSharingEndsAreNotSent() throws Exception {
        response = "{\"asked\":[{\"id\":\"one\"},{\"id\":\"two\"},{\"id\":\"three\"}]}";
        AtomicBoolean shared = new AtomicBoolean(true);
        List<String> read = new ArrayList<>();
        assertEquals(HandoffWorker.Result.success(), HandoffWorker.share(client, device,
            PhoneReading.update("calendar", 1, true, true, null), UNCHANGED, shared::get, asked -> {
                read.add(asked.getString("id"));
                // The owner turns the switch off, or other work replaces this, while the calendar is read.
                if (read.size() == 2) shared.set(false);
                return new JSONObject().put("id", asked.getString("id"));
            }, NO_CHANGE));
        assertEquals(List.of("one", "two"), read);
        assertEquals(List.of("POST /v1/android/devices/self/calendar-days {\"id\":\"one\"}"),
            events.subList(1, events.size()));
    }

    @Test public void aWithdrawalKeepsRetryingUntilTheDaemonAcknowledgesIt() throws Exception {
        OkHttpClient offline = new OkHttpClient.Builder().addInterceptor(chain -> {
            throw new java.io.IOException("No connection");
        }).build();
        OkHttpClient unavailable = new OkHttpClient.Builder().addInterceptor(chain ->
            new Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                .code(503).message("Offline").body(ResponseBody.create("", MediaType.get("application/json")))
                .build()).build();
        for (String kind : List.of("calendar", "location")) {
            for (int attempt = 1; attempt <= 20; attempt++) {
                JSONObject withdrawal = PhoneReading.update(kind, attempt, false, false, null);
                assertEquals(HandoffWorker.Result.retry(), HandoffWorker.share(
                    attempt % 2 == 0 ? offline : unavailable, device, withdrawal, UNCHANGED, () -> true, UNASKED, NO_CHANGE));
            }
            assertEquals(HandoffWorker.Result.success(),
                HandoffWorker.share(client, device, PhoneReading.update(kind, 21, false, false, null),
                    UNCHANGED, () -> true, UNASKED, NO_CHANGE));
            // A missing fix or query is not a withdrawal and follows ordinary retry handling.
            assertThrows(java.io.IOException.class, () -> HandoffWorker.share(offline, device,
                PhoneReading.update(kind, 22, true, true, null), UNCHANGED, () -> true, UNASKED, NO_CHANGE));
        }
    }

    @Test public void permanentRefusalsStopRetriesEvenForWithdrawals() throws Exception {
        JSONObject withdrawal = PhoneReading.update("location", 7, false, false, null);
        for (int code : List.of(400, 401, 403, 404, 405, 408, 429, 500)) {
            OkHttpClient refusing = new OkHttpClient.Builder().addInterceptor(chain ->
                new Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                    .code(code).message("Refused").body(ResponseBody.create("", MediaType.get("application/json")))
                    .build()).build();
            assertEquals(code == 408 || code == 429 || code >= 500
                ? HandoffWorker.Result.retry() : HandoffWorker.Result.success(),
                HandoffWorker.share(refusing, device, withdrawal, UNCHANGED, () -> true, UNASKED, NO_CHANGE));
        }
    }

    @Test public void acknowledgesOnlyAfterPostingTheAuthenticatedWalkingDestination() throws Exception {
        HandoffWorker.deliver(client, device, ID, handoff -> {
            events.add("post " + handoff.action().label() + " " + handoff.action().mapsUri());
            return true;
        });
        assertEquals(List.of("GET " + PATH, "post Station google.navigation:q=40,-3&mode=w",
            "POST " + PATH + "/ack"), events);
    }

    /** Without a token, no push of any kind reaches a locked phone. */
    @Test public void keepsItsTokenWithoutMapsOrTheWalkingDirectionsChannel() throws Exception {
        response = "{}";
        HandoffWorker.register(client, device, "token", false);
        HandoffWorker.register(client, device, "token", true);
        HandoffWorker.register(client, device, null, true);
        String put = "PUT /v1/android/devices/self/handoff-token ";
        assertEquals(List.of(
            put + new JSONObject().put("token", "token").put("walkingDirections", false),
            put + new JSONObject().put("token", "token").put("walkingDirections", true),
            put + new JSONObject().put("token", JSONObject.NULL).put("walkingDirections", false)), events);
    }

    @Test public void deniedNotificationRemainsPending() throws Exception {
        HandoffWorker.deliver(client, device, ID, handoff -> false);
        assertEquals(List.of("GET " + PATH), events);
    }

    @Test public void rejectsExpiredAndNonWalkingActionsBeforePosting() throws Exception {
        setResponse("walk_to", System.currentTimeMillis() - 1);
        HandoffWorker.deliver(client, device, ID, handoff -> { throw new AssertionError("Posted expired handoff"); });
        setResponse("open_link", System.currentTimeMillis() + 60_000);
        assertThrows(IllegalArgumentException.class, () -> HandoffWorker.deliver(client, device, ID,
            handoff -> { throw new AssertionError("Posted link from handoff"); }));
        assertEquals(List.of("GET " + PATH, "GET " + PATH), events);
    }

    @Test public void reportsOnlyTheInboxNotificationsItPosted() throws Exception {
        String inbox = "/v1/android/devices/self/inbox-notifications";
        response = "{\"items\":[],\"pendingDecisions\":[]}";
        HandoffWorker.deliverInbox(client, device, () -> 3, (pending, read) -> {
            assertEquals(3, (int) read);
            assertTrue(pending.has("pendingDecisions"));
            events.add("show");
            return List.of("item:one");
        });
        assertEquals(List.of("GET " + inbox + "?cards=1", "show", "POST " + inbox + "/ack {\"keys\":[\"item:one\"]}"),
            events);

        events.clear();
        // Notifications are turned off, so nothing was shown and the daemon keeps it pending.
        HandoffWorker.deliverInbox(client, device, () -> 0, (pending, read) -> List.of());
        assertEquals(List.of("GET " + inbox + "?cards=1"), events);
    }

    @Test public void asksAgainForAnInboxThatChangedWhileTheResponseWasOnItsWay() throws Exception {
        String inbox = "/v1/android/devices/self/inbox-notifications";
        response = "{}";
        PhoneInboxNotifications.Tracker shown = new PhoneInboxNotifications.Tracker();
        List<String> late = new ArrayList<>(List.of("another worker"));
        assertTrue(HandoffWorker.deliverInbox(client, device, shown::beginRead, (pending, read) -> {
            if (!late.isEmpty()) {
                late.clear();
                assertTrue(shown.apply(shown.beginRead()));
            }
            return shown.apply(read) ? List.of("card:one:2") : null;
        }));
        assertEquals(List.of("GET " + inbox + "?cards=1", "GET " + inbox + "?cards=1",
            "POST " + inbox + "/ack {\"keys\":[\"card:one:2\"]}"), events);

        events.clear();
        assertFalse(HandoffWorker.deliverInbox(client, device, shown::beginRead, (pending, read) -> null));
        assertFalse(events.stream().anyMatch(event -> event.startsWith("POST")));
    }

    @Test public void refusesPathsAndOtherPushDataBeforeMakingRequests() {
        for (String invalid : List.of("1-2-3-4-5", ID + "/ack", "https://example.com", "list", "token")) {
            assertFalse(PhoneAction.validId(invalid));
            assertThrows(IllegalArgumentException.class, () -> HandoffWorker.deliver(client, device, invalid, h -> true));
        }
        assertTrue(events.isEmpty());
    }
}
