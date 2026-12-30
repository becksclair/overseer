package com.heliasar.overseer;

import java.io.IOException;
import java.util.LinkedHashMap;
import okhttp3.Interceptor;
import okhttp3.MediaType;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okio.Buffer;
import okio.ForwardingSource;
import okio.Okio;

/** In-memory only. A matching, authenticated 304 is required for every reuse. */
final class ChatImageCache implements Interceptor {
    private static final long BUDGET = 8L * 1024 * 1024;
    private record Key(String url, String client, boolean webp) {}
    private record Image(String tag, MediaType type, byte[] bytes) {}
    private final LinkedHashMap<Key, Image> images = new LinkedHashMap<>(16, 0.75f, true);
    private long size;
    private long generation;

    synchronized void clear() {
        generation++;
        images.clear();
        size = 0;
    }

    private synchronized void put(long started, Key key, Image image) {
        if (started != generation) return;
        Image old = images.put(key, image);
        if (old != null) size -= old.bytes.length;
        size += image.bytes.length;
        var entries = images.values().iterator();
        while (size > BUDGET || images.size() > 128) {
            size -= entries.next().bytes.length;
            entries.remove();
        }
    }

    @Override public Response intercept(Chain chain) throws IOException {
        Request request = chain.request();
        String id = request.url().pathSegments().get(request.url().pathSize() - 1);
        if (request.header("Range") != null || !id.matches("[0-9a-f]{64}"))
            return chain.proceed(request);

        boolean display = "webp".equals(request.header("X-Overseer-Display"));
        Key original = new Key(request.url().toString(), request.header("X-Client-Id"), false);
        Key variant = new Key(original.url, original.client, true);
        Key key;
        Image cached;
        long started;
        synchronized (this) {
            key = display && images.containsKey(variant) ? variant : original;
            cached = images.get(key);
            started = generation;
        }
        var conditional = request.newBuilder().header("X-Overseer-Image-Cache", "memory");
        if (cached != null) conditional.header("If-None-Match", cached.tag);
        Response response = chain.proceed(conditional.build());
        String tag = response.header("ETag");
        if (response.code() == 304 && cached != null && cached.tag.equals(tag)) {
            response.close();
            return response.newBuilder().code(200).message("OK")
                .header("Content-Type", cached.type.toString())
                .header("Content-Length", Integer.toString(cached.bytes.length))
                .header("Accept-Ranges", "bytes").header("Content-Disposition", "inline")
                .body(ResponseBody.create(cached.bytes, cached.type)).build();
        }
        if (cached != null && (response.code() == 401 || response.code() == 403 || response.code() == 404)) {
            synchronized (this) {
                if (images.remove(key, cached)) size -= cached.bytes.length;
            }
        }
        ResponseBody body = response.body();
        long length = body.contentLength();
        MediaType type = body.contentType();
        boolean webp = display && ("W/\"" + id + ".webp\"").equals(tag)
            && type != null && type.subtype().equals("webp");
        if (response.code() != 200 || type == null || !type.type().equals("image")
                || length < 1 || length > BUDGET || (!webp && !("\"" + id + "\"").equals(tag))
                || response.cacheControl().noStore() || !response.cacheControl().mustRevalidate())
            return response;

        // Tee as WebView reads. Do not delay the first paint or keep partial downloads.
        var source = new ForwardingSource(body.source()) {
            private final Buffer copy = new Buffer();
            @Override public long read(Buffer sink, long count) throws IOException {
                long n = super.read(sink, count);
                if (n > 0) {
                    sink.copyTo(copy, sink.size() - n, n);
                    if (copy.size() == length)
                        put(started, webp ? variant : original, new Image(tag, type, copy.readByteArray()));
                }
                return n;
            }
        };
        return response.newBuilder().body(ResponseBody.create(Okio.buffer(source), type, length)).build();
    }
}
