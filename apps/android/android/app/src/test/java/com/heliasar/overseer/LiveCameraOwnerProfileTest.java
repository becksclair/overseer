package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;

import java.io.IOException;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Test;

public final class LiveCameraOwnerProfileTest {
    private final LiveCameraSession session = new LiveCameraSession(
        null, null, null,
        new SecureCredentialPlugin.DeviceConfig("https://paired.example/", "phone", "Phone", "fixture"),
        "call /1", 42, "camera-1", "user", false, null, null
    );
    private int requests;
    private int status = 200;
    private String body = "{\"revision\":\"rev-1\",\"profile\":{\"version\":1,\"vector\":[0,1]}}";
    private boolean stopDuringRequest;
    private final OkHttpClient client = new OkHttpClient.Builder().addInterceptor(chain -> {
        Request request = chain.request();
        requests++;
        assertEquals("GET", request.method());
        assertEquals("https://paired.example/v1/sessions/call%20%2F1/camera/owner-profile", request.url().toString());
        assertEquals("Bearer fixture", request.header("Authorization"));
        assertEquals("42", request.header("X-Connection-Epoch"));
        assertEquals("camera-1", request.header("X-Camera-Id"));
        assertEquals("no-store", request.header("Cache-Control"));
        if (stopDuringRequest) session.stop(false);
        return new Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
            .code(status).message("Fixture")
            .body(ResponseBody.create(body, MediaType.get("application/json"))).build();
    }).build();

    @Test public void onlyDeliveredHintsStartTheCooldown() {
        OkHttpClient hints = new OkHttpClient.Builder().addInterceptor(chain -> {
            assertEquals("rev-1", chain.request().header("X-Owner-Revision"));
            return new Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                .code(status).message("Fixture")
                .body(ResponseBody.create(body, MediaType.get("application/json"))).build();
        }).build();
        byte[] payload = "{}".getBytes(java.nio.charset.StandardCharsets.UTF_8);
        body = "{\"delivered\":false}";
        assertEquals(LiveCameraSession.HintResult.UNDELIVERED, session.postIdentityHint(hints, payload, "rev-1"));
        body = "{\"delivered\":true}";
        assertEquals(LiveCameraSession.HintResult.ACCEPTED, session.postIdentityHint(hints, payload, "rev-1"));
        for (int denial : new int[]{401, 403}) {
            status = denial;
            assertEquals(LiveCameraSession.HintResult.DENIED, session.postIdentityHint(hints, payload, "rev-1"));
        }
        status = 503;
        assertEquals(LiveCameraSession.HintResult.UNDELIVERED, session.postIdentityHint(hints, payload, "rev-1"));
    }

    @After public void close() {
        session.stop(false);
    }

    @Test public void fetchesProfileOnlyForTheCurrentCameraWithoutCaching() throws Exception {
        assertNull(session.loadOwnerProfile(client, "other-camera"));
        assertEquals(0, requests);
        JSONObject profile = session.loadOwnerProfile(client, "camera-1");
        assertEquals(1, profile.getJSONObject("profile").getJSONArray("vector").getInt(1));
        assertEquals("rev-1", profile.getString("revision"));
        body = "{\"profile\":{\"vector\":[0,1]}}";
        assertNull(session.loadOwnerProfile(client, "camera-1"));
        body = "{\"profile\":null}";
        assertNull(session.loadOwnerProfile(client, "camera-1"));
        assertEquals(3, requests);
    }

    @Test public void stopDropsAnInflightResultAndBlocksNewRequests() throws Exception {
        stopDuringRequest = true;
        assertNull(session.loadOwnerProfile(client, "camera-1"));
        assertNull(session.loadOwnerProfile(client, "camera-1"));
        assertEquals(1, requests);
    }

    @Test public void transientConflictAndMalformedProfileAreNotTreatedAsUnenrolled() {
        status = 409;
        assertThrows(IOException.class, () -> session.loadOwnerProfile(client, "camera-1"));
        status = 200;
        body = "{\"profile\":[]}";
        assertThrows(IOException.class, () -> session.loadOwnerProfile(client, "camera-1"));
    }
}
