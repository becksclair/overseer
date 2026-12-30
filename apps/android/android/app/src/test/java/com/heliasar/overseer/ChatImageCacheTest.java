package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.junit.Test;

public class ChatImageCacheTest {
    private static final String ID = "a".repeat(64);
    private static final String TAG = "\"" + ID + "\"";
    private static final Request REQUEST = new Request.Builder()
        .url("https://lab.invalid/v1/sessions/desk/assets/" + ID)
        .header("X-Client-Id", "android:phone").build();
    private final ChatImageCache cache = new ChatImageCache();
    private final List<Request> requests = new ArrayList<>();
    private int status = 200;
    private boolean legacy;
    private boolean webp;
    private final OkHttpClient client = new OkHttpClient.Builder().addInterceptor(cache)
        .addInterceptor(chain -> {
            requests.add(chain.request());
            if (status == 0) throw new IOException("offline");
            var reply = new Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                .code(status).message("fixture").body(ResponseBody.create(
                    status == 200 ? (webp ? "webp" : "picture") : "", MediaType.get(webp ? "image/webp" : "image/png")));
            if (legacy) return reply.header("Cache-Control", "private, no-store").build();
            return reply.header("Cache-Control", "private, no-cache, must-revalidate")
                .header("ETag", webp ? "W/\"" + ID + ".webp\"" : TAG).build();
        }).build();

    private String read(Request request) throws IOException {
        try (Response response = client.newCall(request).execute()) {
            assertEquals(200, response.code());
            return response.body().string();
        }
    }

    @Test public void displayCopiesNeverReplaceOriginalDownloads() throws Exception {
        Request view = REQUEST.newBuilder().header("X-Overseer-Display", "webp").build();
        webp = true;
        assertEquals("webp", read(view));
        status = 304;
        assertEquals("webp", read(view));
        assertEquals("W/\"" + ID + ".webp\"", requests.get(1).header("If-None-Match"));

        status = 200;
        webp = false;
        assertEquals("picture", read(REQUEST));
        assertNull(requests.get(2).header("If-None-Match"));
        status = 304;
        assertEquals("picture", read(REQUEST));
        assertEquals(TAG, requests.get(3).header("If-None-Match"));
        webp = true;
        assertEquals("webp", read(view));

        cache.clear();
        status = 200;
        webp = false;
        assertEquals("picture", read(view));
        status = 304;
        assertEquals("picture", read(REQUEST));
        assertEquals(TAG, requests.get(6).header("If-None-Match"));
    }

    @Test public void onlyAnAuthorizedRepeatCanUseTheBytes() throws Exception {
        assertEquals("picture", read(REQUEST));
        status = 304;
        assertEquals("picture", read(REQUEST));
        assertEquals(2, requests.size());
        assertNull(requests.get(0).header("If-None-Match"));
        assertEquals(TAG, requests.get(1).header("If-None-Match"));
        status = 0;
        assertThrows(IOException.class, () -> read(REQUEST));
        for (int failure : new int[]{401, 403, 404, 503}) {
            status = failure;
            try (var denied = client.newCall(REQUEST).execute()) {
                assertEquals(failure, denied.code());
                assertEquals(0, denied.body().bytes().length);
            }
        }
        assertNull(requests.get(requests.size() - 1).header("If-None-Match"));
        status = 200;
        assertEquals("picture", read(REQUEST));
        assertEquals("picture", read(REQUEST.newBuilder().header("X-Client-Id", "android:other").build()));
        assertEquals("picture", read(REQUEST.newBuilder().header("Range", "bytes=0-").build()));
        cache.clear();
        assertEquals("picture", read(REQUEST));
        for (var request : requests.subList(requests.size() - 3, requests.size()))
            assertNull(request.header("If-None-Match"));
    }

    @Test public void oldServicesAndAbandonedOrSignedOutReadsLeaveNothingToReuse() throws Exception {
        legacy = true;
        assertEquals("picture", read(REQUEST));
        legacy = false;
        try (var abandoned = client.newCall(REQUEST).execute()) {
            assertEquals(200, abandoned.code());
        }
        try (var pending = client.newCall(REQUEST).execute()) {
            cache.clear();
            assertEquals("picture", pending.body().string());
        }
        assertEquals("picture", read(REQUEST));
        for (var request : requests) assertNull(request.header("If-None-Match"));
    }
}
