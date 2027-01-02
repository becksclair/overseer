package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.runner.lifecycle.ActivityLifecycleCallback;
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry;
import androidx.test.runner.lifecycle.Stage;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * A photo that waits while Android asks whether Overseer may use the camera. Android asks only if the
 * camera is not allowed yet: `adb shell pm revoke com.heliasar.overseer.dev android.permission.CAMERA`.
 */
@RunWith(AndroidJUnit4.class)
public class PhotoPermissionTest {
    private static final long SOON = 20;

    private final Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
    private final CompletableFuture<Void> covered = new CompletableFuture<>();
    private final ActivityLifecycleCallback stages = (activity, stage) -> {
        if (stage == Stage.PAUSED && activity instanceof MainActivity) covered.complete(null);
    };
    private ActivityScenario<MainActivity> screen;
    private Object callBefore;

    private static void main(Runnable action) { InstrumentationRegistry.getInstrumentation().runOnMainSync(action); }

    /** Stands in for a call, without which there is no camera. */
    private static Object call(Object service) throws Exception {
        var current = CallAudioPlugin.class.getDeclaredField("current");
        var field = CallAudioPlugin.class.getDeclaredField("service");
        current.setAccessible(true);
        field.setAccessible(true);
        Object before = field.get(current.get(null));
        field.set(current.get(null), service);
        return before;
    }

    @Before public void onCallWithoutPermission() throws Exception {
        assumeTrue(app.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED);
        screen = ActivityScenario.launch(MainActivity.class);
        callBefore = call(new VoiceCallService());
    }

    @After public void close() throws Exception {
        if (screen == null) return;
        call(callBefore);
        main(() -> ActivityLifecycleMonitorRegistry.getInstance().removeLifecycleCallback(stages));
        InstrumentationRegistry.getInstrumentation().getUiAutomation().performGlobalAction(
            android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_BACK);
        screen.close();
    }

    private CompletableFuture<JSONObject> ask(String json) {
        var answer = new CompletableFuture<JSONObject>();
        Consumer<MainActivity> ask = activity -> {
            try {
                var action = PhoneAction.parse(java.util.UUID.randomUUID().toString(), new JSONObject(json));
                activity.phoneActions.run("session", "call", 1, action, () -> true, answer::complete);
            } catch (Exception error) {
                answer.completeExceptionally(error);
            }
        };
        screen.onActivity(ask::accept);
        return answer;
    }

    /** A photo that Android's question now holds up. */
    private CompletableFuture<JSONObject> waiting() throws Exception {
        main(() -> ActivityLifecycleMonitorRegistry.getInstance().addLifecycleCallback(stages));
        var photo = ask("{\"kind\":\"take_photo\",\"upload\":\"waits\"}");
        covered.get(SOON, TimeUnit.SECONDS);
        return photo;
    }

    @Test public void isTakenBackWhileAndroidAsks() throws Exception {
        var photo = waiting();
        var stop = ask("{\"kind\":\"stop_photo\"}").get(SOON, TimeUnit.SECONDS);
        assertEquals("stopped", stop.getString("status"));
        assertEquals("stopped", photo.get(SOON, TimeUnit.SECONDS).getString("status"));
    }

    @Test public void endsWithTheCall() throws Exception {
        var photo = waiting();
        main(() -> LiveCameraPlugin.stopFromSystem("call_ended"));
        String told = photo.get(SOON, TimeUnit.SECONDS).getString("message");
        assertTrue(told, told.contains("call ended"));
    }

    @Test public void endsWhenTheAppLeavesTheScreen() throws Exception {
        var photo = waiting();
        main(() -> app.startActivity(new android.content.Intent(android.content.Intent.ACTION_MAIN)
            .addCategory(android.content.Intent.CATEGORY_HOME).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)));
        String told = photo.get(SOON, TimeUnit.SECONDS).getString("message");
        assertTrue(told, told.contains("left the screen"));
    }
}
