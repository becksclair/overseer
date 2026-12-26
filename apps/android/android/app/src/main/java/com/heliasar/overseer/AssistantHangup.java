package com.heliasar.overseer;

import java.util.concurrent.Callable;
import java.util.concurrent.Executor;
import java.util.function.Consumer;
import org.json.JSONObject;

final class AssistantHangup {
    enum Result { DONE, RETRY, UNACKNOWLEDGED }

    private static long generation;

    static void callStarted() {
        generation++;
    }

    static Consumer<String> currentReceipt(Executor main, Consumer<String> show) {
        long ended = generation;
        return text -> main.execute(() -> {
            if (generation == ended) show.accept(text);
        });
    }

    private final AssistantVoice.Binding call;
    private final Callable<JSONObject> delete;
    private final Consumer<String> notice;
    private boolean finished;

    AssistantHangup(AssistantVoice.Binding call, Callable<JSONObject> delete, Consumer<String> notice) {
        this.call = call;
        this.delete = delete;
        this.notice = notice;
    }

    Result tryEnd(boolean lastAttempt) {
        if (finished) return Result.DONE;
        Result result = Result.DONE;
        JSONObject response = null;
        try {
            response = delete.call();
        } catch (Exception unavailable) {
            boolean terminal = unavailable instanceof SecureCredentialPlugin.HttpStatusException status &&
                (status.code == 401 || status.code == 403 || status.code == 404);
            if (!terminal) {
                if (!lastAttempt) return Result.RETRY;
                result = Result.UNACKNOWLEDGED;
            }
        }
        finished = true;
        if (notice != null) notice.accept(receipt(response));
        return result;
    }

    private String receipt(JSONObject response) {
        JSONObject rollup = response == null ? null : response.optJSONObject("rollup");
        if (rollup != null && call.sessionId().equals(rollup.optString("voiceSessionId")) &&
            call.callId().equals(rollup.optString("logicalCallId")) &&
            response.opt("callCostText") instanceof String text && !text.isBlank()) return text;
        return "Call cost · Unavailable";
    }
}
