package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;

public class PairingQueueTest {
    private static class Status extends PluginCall {
        final CompletableFuture<JSObject> answer = new CompletableFuture<>();

        Status(boolean wait) {
            super(null, "test", "1", "status", new JSObject().put("wait", wait));
        }

        @Override public void resolve(JSObject result) { answer.complete(result); }
    }

    @Test
    public void aNewScreenReadsOnlyTheFinishedPairingAndGetsAnyMissedFailureOnce() {
        for (boolean succeeds : new boolean[]{true, false}) {
            var old = new PairingQueue();
            var finish = new CompletableFuture<Void>();
            var enrolled = new AtomicReference<>(!succeeds);
            old.execute(new PluginCall(null, "test", "1", "enterPairingCode", null), reply -> {
                finish.join();
                enrolled.set(succeeds);
                if (succeeds) reply.resolve(new JSObject());
                else reply.reject("Get a new code.", "TRANSPORT_ERROR");
            });
            old.detach();
            var reopened = new PairingQueue();
            var first = new Status(false);
            var settled = new Status(true);
            try {
                reopened.status(first, () -> new JSObject().put("enrolled", enrolled.get()));
                reopened.status(settled, () -> new JSObject().put("enrolled", enrolled.get()));
                assertTrue(first.answer.isDone());
                assertTrue(first.answer.join().optBoolean("pending"));
                assertFalse(settled.answer.isDone());
            } finally {
                finish.complete(null);
            }
            var result = settled.answer.join();
            assertEquals(succeeds, result.optBoolean("enrolled"));
            assertEquals(succeeds, result.optBoolean("pairingChanged"));
            assertEquals(succeeds ? "" : "Get a new code.", result.optString("pairingError"));
            var next = new Status(true);
            reopened.status(next, JSObject::new);
            assertFalse(next.answer.join().has("pairingError"));
            assertFalse(next.answer.join().has("pairingChanged"));
        }
    }

    @Test
    public void aSecondRecreationDoesNotConsumeTheOfflineRemovalPrompt() {
        var old = new PairingQueue();
        var finish = new CompletableFuture<Void>();
        old.execute(new PluginCall(null, "test", "1", "revoke", null), reply -> {
            finish.join();
            reply.reject("Couldn’t remove this phone.", "COMPUTER_UNREACHABLE");
        });
        old.detach();
        var intermediate = new PairingQueue();
        var abandoned = new Status(true);
        intermediate.status(abandoned, JSObject::new);
        intermediate.detach();
        var current = new Status(true);
        new PairingQueue().status(current, () -> new JSObject().put("enrolled", true));
        finish.complete(null);
        var result = current.answer.join();
        assertTrue(result.optBoolean("enrolled"));
        assertEquals("COMPUTER_UNREACHABLE", result.optString("pairingErrorCode"));
        assertFalse(abandoned.answer.isDone());
    }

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
