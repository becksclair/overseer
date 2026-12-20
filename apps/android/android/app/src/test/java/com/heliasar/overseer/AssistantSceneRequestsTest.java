package com.heliasar.overseer;

import static org.junit.Assert.*;
import java.io.IOException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import okhttp3.Request;
import org.junit.Test;

public class AssistantSceneRequestsTest {
    @Test public void replacementOpensBeforePreviousOfferReturnsAndCancelsQueuedWork() throws Exception {
        var old = new AssistantSceneRequests();
        var next = new AssistantSceneRequests();
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var opened = new CountDownLatch(1);
        var queued = new AtomicBoolean();
        var client = old.client.newBuilder().addInterceptor(chain -> {
            entered.countDown();
            for (;;) {
                try { release.await(3, TimeUnit.SECONDS); break; }
                catch (InterruptedException ignored) { /* Model an operation that outlives interruption. */ }
            }
            throw new IOException("closed");
        }).build();
        var call = client.newCall(new Request.Builder().url("http://127.0.0.1/").build());
        try {
            old.execute(() -> {
                try { call.execute().close(); } catch (IOException ignored) {}
            });
            assertTrue(entered.await(2, TimeUnit.SECONDS));
            old.execute(() -> queued.set(true));
            old.stop();
            next.execute(opened::countDown);
            assertTrue(opened.await(1, TimeUnit.SECONDS));
            assertTrue(call.isCanceled());
            assertFalse(queued.get());
        } finally {
            release.countDown();
            next.stop();
        }
    }
}
