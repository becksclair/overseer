package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertSame;

import android.content.Context;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.getcapacitor.JSObject;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class IntentSelectionTest {
    private final Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();

    @Test
    public void runRequiresTheDiscoveringConversationAndAcceptsOnlyItsActionArguments() throws Exception {
        var run = new JSONObject().put("kind", "run_intent").put("candidateId", launcher("first"));
        assertEquals("Search this phone for the app action again.", call("other", run).getString("message"));
        run.put("query", "unexpected");
        assertEquals("Those arguments do not match the selected app action.",
            call("first", run).getString("message"));
    }

    /** The app needs no window of its own, as in a call from the assistant button. */
    @Test
    public void aRepeatedRequestIsAnsweredAsBeforeAndNotDoneAgain() throws Exception {
        String id = UUID.randomUUID().toString();
        var find = new JSONObject().put("kind", "find_intents").put("app", app.getPackageName());
        assertSame(call("first", id, find), call("first", id, find));
    }

    private String launcher(String session) throws Exception {
        String pkg = app.getPackageName();
        JSObject found = call(session, new JSONObject().put("kind", "find_intents").put("app", pkg));
        assertEquals("intents", found.getString("status"));
        JSONArray candidates = found.getJSONArray("candidates");
        for (int i = 0; i < candidates.length(); i++) {
            JSONObject item = candidates.getJSONObject(i);
            if (item.getString("app").equals(pkg) && item.getString("action").equals("launch"))
                return item.getString("id");
        }
        throw new AssertionError("Own installed launcher is discoverable");
    }

    private JSObject call(String session, JSONObject request) throws Exception {
        return call(session, UUID.randomUUID().toString(), request);
    }

    private JSObject call(String session, String id, JSONObject request) throws Exception {
        var reply = new CompletableFuture<JSObject>();
        var action = PhoneAction.parse(id, request);
        app.getMainExecutor().execute(() ->
            PhoneApps.of(app).run(session, null, action, () -> true, reply::complete));
        return reply.get(10, TimeUnit.SECONDS);
    }
}
