package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;

import androidx.test.core.app.ActivityScenario;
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
    @Test
    public void runRequiresTheDiscoveringConversationAndAcceptsOnlyItsActionArguments() throws Exception {
        String app = InstrumentationRegistry.getInstrumentation().getTargetContext().getPackageName();
        try (ActivityScenario<MainActivity> screen = ActivityScenario.launch(MainActivity.class)) {
            JSObject found = call(screen, "first", new JSONObject().put("kind", "find_intents").put("app", app));
            assertEquals("intents", found.getString("status"));
            JSONArray candidates = found.getJSONArray("candidates");
            String launcher = null;
            for (int i = 0; i < candidates.length(); i++) {
                JSONObject item = candidates.getJSONObject(i);
                if (item.getString("app").equals(app) && item.getString("action").equals("launch"))
                    launcher = item.getString("id");
            }
            assertNotNull("Own installed launcher is discoverable", launcher);
            var run = new JSONObject().put("kind", "run_intent").put("candidateId", launcher);
            assertEquals("Search this phone for the app action again.", call(screen, "other", run).getString("message"));
            run.put("query", "unexpected");
            assertEquals("Those arguments do not match the selected app action.",
                call(screen, "first", run).getString("message"));
        }
    }

    private JSObject call(ActivityScenario<MainActivity> screen, String session, JSONObject request) throws Exception {
        var reply = new CompletableFuture<JSObject>();
        var action = PhoneAction.parse(UUID.randomUUID().toString(), request);
        screen.onActivity(activity -> activity.phoneActions.run(session, null, action, () -> true, reply::complete));
        return reply.get(10, TimeUnit.SECONDS);
    }
}
