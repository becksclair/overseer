package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONObject;
import org.junit.Test;

public final class AssistantHangupTest {
    private final AssistantVoice.Binding call = new AssistantVoice.Binding("thread", 3, "call");
    private final List<String> notices = new ArrayList<>();

    private JSONObject response(String id, String text) throws Exception {
        return new JSONObject().put("callCostText", text).put("rollup",
            new JSONObject().put("voiceSessionId", "thread").put("logicalCallId", id));
    }

    @Test public void newCallSupersedesEvenAQueuedReceiptWithoutCancellingCleanup() {
        var main = new ArrayList<Runnable>();
        var attempts = new AtomicInteger();
        var end = new AssistantHangup(call, () -> {
            attempts.incrementAndGet();
            return response("call", "Call cost · $0.30");
        }, AssistantHangup.currentReceipt(main::add, notices::add));
        assertEquals(AssistantHangup.Result.DONE, end.tryEnd(false));
        AssistantHangup.callStarted();
        main.remove(0).run();
        assertTrue(notices.isEmpty());
        assertEquals(1, attempts.get());
        AssistantHangup.currentReceipt(main::add, notices::add).accept("Call cost · $0.12");
        main.remove(0).run();
        assertEquals(List.of("Call cost · $0.12"), notices);
    }

    @Test public void showsTheOriginatingReceiptOnceAfterRetry() throws Exception {
        String text = "Call cost · ~$0.21  Voice ~$0.20  Brain & tools $0.01";
        var attempts = new AtomicInteger();
        var end = new AssistantHangup(call, () -> {
            if (attempts.incrementAndGet() == 1) throw new IOException();
            return response("call", text);
        }, notices::add);
        assertEquals(AssistantHangup.Result.RETRY, end.tryEnd(false));
        assertTrue(notices.isEmpty());
        assertEquals(AssistantHangup.Result.DONE, end.tryEnd(false));
        assertEquals(AssistantHangup.Result.DONE, end.tryEnd(true));
        assertEquals(2, attempts.get());
        assertEquals(List.of(text), notices);
    }

    @Test public void missingAndUnrelatedReceiptsAreUnavailable() throws Exception {
        for (var reply : List.of(new JSONObject(), response("other", "Call cost · $1.00"))) {
            var end = new AssistantHangup(call, () -> reply, notices::add);
            assertEquals(AssistantHangup.Result.DONE, end.tryEnd(false));
        }
        assertEquals(List.of("Call cost · Unavailable", "Call cost · Unavailable"), notices);
    }

    @Test public void failedHangupGivesOneUnavailableNotice() {
        var end = new AssistantHangup(call, () -> { throw new IOException(); }, notices::add);
        assertEquals(AssistantHangup.Result.RETRY, end.tryEnd(false));
        assertTrue(notices.isEmpty());
        assertEquals(AssistantHangup.Result.UNACKNOWLEDGED, end.tryEnd(true));
        assertEquals(AssistantHangup.Result.DONE, end.tryEnd(true));
        assertEquals(List.of("Call cost · Unavailable"), notices);
    }

    @Test public void failedStartupCleansUpWithoutAReceipt() {
        var end = new AssistantHangup(call, () -> {
            throw new SecureCredentialPlugin.HttpStatusException(404);
        }, null);
        assertEquals(AssistantHangup.Result.DONE, end.tryEnd(false));
    }
}
