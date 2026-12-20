package com.heliasar.overseer;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;

final class AssistantSceneRequests {
    private final ExecutorService queue = Executors.newSingleThreadExecutor();
    final OkHttpClient client = new OkHttpClient.Builder()
        .addInterceptor(chain -> {
            if (queue.isShutdown()) throw new java.io.IOException("Assistant closed");
            return chain.proceed(chain.request());
        })
        .retryOnConnectionFailure(false).followRedirects(false).callTimeout(8, TimeUnit.SECONDS).build();

    void execute(Runnable request) { queue.execute(request); }

    void stop() {
        queue.shutdownNow();
        client.dispatcher().cancelAll();
    }
}
