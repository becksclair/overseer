package com.heliasar.overseer;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;
import java.util.function.Predicate;
import okhttp3.HttpUrl;
import okhttp3.Interceptor;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

/**
 * Finds a service that has more than one address. A request is written for the address that the app
 * was given first, and goes to whichever answers.
 *
 * The choice is made for each new request or connection, so one that runs is never moved.
 */
final class Addresses implements Interceptor {
    /** An address that does not even connect must leave time for the next one. */
    private static final int CONNECT_MILLIS = 4_000;
    /** After this long the preferred address gets another chance, with the next request. */
    static final long STAY_MILLIS = 10 * 60_000L;

    interface Service {
        /** The address a request was written for. */
        HttpUrl home(HttpUrl url);
        /** All of them, the preferred one first. */
        List<HttpUrl> known(HttpUrl home);
        default void heard(HttpUrl home, Response response) {}
    }

    /** Set once a connection stands, right before the request is written to it. */
    private static final class Attempt {
        volatile boolean sent;
    }

    /** Something in front of the service answered in its place. */
    static final class NotTheService extends IOException {
        /** The service cannot have seen the request. */
        private final boolean unseen;

        NotTheService(int code) {
            super("HTTP_" + code);
            // 530 is Cloudflare without a tunnel. A proxy refuses with 4xx before it passes anything on.
            unseen = code == 530 || (code >= 400 && code < 500);
        }
    }

    private final Service service;
    private final Predicate<Response> isOwn;
    private final LongSupplier now;
    private HttpUrl chosen;
    private long chosenAt;

    Addresses(Service service, Predicate<Response> isOwn, LongSupplier now) {
        this.service = service;
        this.isOwn = isOwn;
        this.now = now;
    }

    OkHttpClient.Builder client() {
        return new OkHttpClient.Builder().addInterceptor(this).addNetworkInterceptor(chain -> {
            Attempt attempt = chain.request().tag(Attempt.class);
            if (attempt != null) attempt.sent = true;
            return chain.proceed(chain.request());
        });
    }

    /** What did not work on another network can work on this one. */
    synchronized void startOver() {
        chosen = null;
    }

    private synchronized void choose(HttpUrl address) {
        if (address.equals(chosen)) return;
        chosen = address;
        chosenAt = now.getAsLong();
    }

    /** The one in use first. */
    private synchronized List<HttpUrl> inOrder(List<HttpUrl> known) {
        if (chosen != null && now.getAsLong() - chosenAt >= STAY_MILLIS) chosen = null;
        if (chosen == null || !known.contains(chosen)) return known;
        List<HttpUrl> order = new ArrayList<>(known);
        order.remove(chosen);
        order.add(0, chosen);
        return order;
    }

    static HttpUrl moved(HttpUrl url, HttpUrl from, HttpUrl to) {
        return to.newBuilder()
            .encodedPath(to.encodedPath() + url.encodedPath().substring(from.encodedPath().length()))
            .encodedQuery(url.encodedQuery()).build();
    }

    @Override public Response intercept(Chain chain) throws IOException {
        Request request = chain.request();
        HttpUrl home = service.home(request.url());
        List<HttpUrl> order = inOrder(service.known(home));
        if (order.size() < 2) {
            Response only = chain.proceed(request);
            service.heard(home, only);
            return only;
        }

        boolean readsOnly = "GET".equals(request.method()) || "HEAD".equals(request.method());
        IOException failure = null;
        for (int i = 0; i < order.size(); i++) {
            HttpUrl address = order.get(i);
            boolean isLast = i == order.size() - 1;
            Attempt attempt = new Attempt();
            Request there = request.newBuilder().url(moved(request.url(), home, address))
                .tag(Attempt.class, attempt).build();
            Chain route = isLast ? chain : chain.withConnectTimeout(
                chain.connectTimeoutMillis() == 0 ? CONNECT_MILLIS
                    : Math.min(CONNECT_MILLIS, chain.connectTimeoutMillis()), TimeUnit.MILLISECONDS);
            boolean mayRepeat;
            try {
                Response response = route.proceed(there);
                if (isOwn.test(response)) {
                    choose(address);
                    service.heard(home, response);
                    return response;
                }
                response.close();
                NotTheService answer = new NotTheService(response.code());
                mayRepeat = readsOnly || (answer.unseen && (request.body() == null || !request.body().isOneShot()));
                failure = answer;
            } catch (IOException error) {
                if (chain.call().isCanceled()) throw error;
                mayRepeat = readsOnly || !attempt.sent;
                failure = error;
            }
            if (!mayRepeat) {
                // It may have arrived, so only the next request tries elsewhere.
                choose(order.get((i + 1) % order.size()));
                break;
            }
        }
        throw failure;
    }
}
