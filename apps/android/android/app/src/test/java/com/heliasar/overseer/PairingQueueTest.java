package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;

import com.getcapacitor.PluginCall;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;

public class PairingQueueTest {
    @Test
    public void recreatedActivityQueuesPairingBehindUnfinishedRemovalAndDropsOldBridge() {
        var old = new PairingQueue();
        var key = new AtomicReference<>("old");
        var waitingForWatch = new CompletableFuture<Thread>();
        var watchFinished = new CompletableFuture<Void>();
        var removed = new CompletableFuture<PluginCall>();
        old.execute(new PluginCall(null, "test", "1", "revoke", null), reply -> {
            waitingForWatch.complete(Thread.currentThread());
            watchFinished.join();
            key.set(null);
            removed.complete(reply.take());
        });

        Thread removing = waitingForWatch.join();
        old.detach();
        var recreated = new PairingQueue();
        var call = new PluginCall(null, "test", "1", "enterPairingCode", null);
        var enrolled = new CompletableFuture<Thread>();
        var result = new CompletableFuture<PluginCall>();
        recreated.execute(call, reply -> {
            key.set("new");
            result.complete(reply.take());
            enrolled.complete(Thread.currentThread());
        });
        watchFinished.complete(null);

        assertNull(removed.join());
        assertSame(removing, enrolled.join());
        assertSame(call, result.join());
        assertEquals("new", key.get());
    }
}
