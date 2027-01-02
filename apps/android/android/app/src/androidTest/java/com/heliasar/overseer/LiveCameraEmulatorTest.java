package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

import android.os.Bundle;
import androidx.camera.view.PreviewView;
import androidx.lifecycle.Lifecycle;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * End-to-end Android Emulator proof for CameraX capture, IMU pose serialization,
 * on-device luma filtering, `/v1/sessions/:id/camera` uploads, lens switching, and stop teardown.
 * Runs only when explicitly invoked with `-e overseerLiveCameraTest 1`.
 */
@RunWith(AndroidJUnit4.class)
public class LiveCameraEmulatorTest {
    @Test public void theAssistantCanCancelAnInterruptedViewWhileTheAppIsAway() throws Exception {
        assumeTrue("1".equals(InstrumentationRegistry.getArguments().getString("overseerLiveCameraTest")));
        var answer = new CompletableFuture<JSONObject>();
        var off = PhoneAction.parse(UUID.randomUUID().toString(), new JSONObject()
            .put("kind", "use_camera").put("upload", "off").put("camera", "off"));
        try (var screen = ActivityScenario.launch(MainActivity.class)) {
            screen.moveToState(Lifecycle.State.CREATED);
            screen.onActivity(activity -> activity.phoneActions.run("live", "call", 1, off, () -> true, answer::complete));
            var result = answer.get(30, TimeUnit.SECONDS);
            assertEquals("camera", result.getString("status"));
            assertFalse(result.getBoolean("on"));
            screen.moveToState(Lifecycle.State.RESUMED);
        }
    }

    /** Hold back CameraX frames for a whole photo request, as when another app has the lens. */
    @Test public void theLiveViewReturnsAfterThePhotoCouldNotStart() throws Exception {
        assumeTrue("1".equals(InstrumentationRegistry.getArguments().getString("overseerLiveCameraTest")));
        var started = new CompletableFuture<LiveCameraSession>();
        var overlay = new AtomicReference<LiveCameraOverlay>();
        var answer = new CompletableFuture<JSONObject>();
        var view = new CompletableFuture<Void>();
        var request = PhoneAction.parse(UUID.randomUUID().toString(), new JSONObject()
            .put("kind", "use_camera").put("upload", "setup").put("setUp", true));

        try (var screen = ActivityScenario.launch(MainActivity.class)) {
            screen.onActivity(activity -> {
                overlay.set(LiveCameraOverlay.attach(activity, "environment", new LiveCameraOverlay.Callbacks() {
                    @Override public void onFlipRequested() {}
                    @Override public void onStopRequested() {}
                    @Override public void onDetached() {}
                }));
                var session = new LiveCameraSession(activity, activity, overlay.get().previewView(),
                    new SecureCredentialPlugin.DeviceConfig("http://127.0.0.1:9", "test", "QA", "test"),
                    "live", 1, "live", "environment", false, new LiveCameraSession.Callbacks() {
                        @Override public void onStoppedByServer(String reason) {}
                        @Override public void onError(String message) {
                            started.completeExceptionally(new AssertionError(message));
                        }
                    });
                session.start(() -> started.complete(session));
            });
            var camera = started.get(30, TimeUnit.SECONDS);
            screen.moveToState(Lifecycle.State.CREATED);
            screen.onActivity(activity -> {
                var booth = new PhotoBooth(activity, new PhotoBooth.Camera() {
                    @Override public void on(String id, int epoch, String facing, BooleanSupplier wanted,
                            Consumer<String> done) { done.accept(null); }
                    @Override public void off() {
                        camera.stop(false);
                        view.completeExceptionally(new AssertionError("The live camera was turned off"));
                    }
                    @Override public LiveCameraSession session() { return camera; }
                    @Override public LiveCameraOverlay overlay() { return overlay.get(); }
                    @Override public void lensChanged() {}
                });
                booth.run("live", 1, request, () -> true, answer::complete);
            });
            assertTrue(answer.get(30, TimeUnit.SECONDS).getString("message").contains("no picture"));
            screen.moveToState(Lifecycle.State.RESUMED);
            screen.onActivity(activity -> overlay.get().previewView().getPreviewStreamState().observe(activity,
                state -> { if (state == PreviewView.StreamState.STREAMING) view.complete(null); }));
            view.get(30, TimeUnit.SECONDS);
            screen.onActivity(activity -> {
                camera.stop(false);
                overlay.get().detach();
            });
        }
    }

    @Test
    public void capturesAndUploadsFramesWithPoseAndStopsCleanly() throws Exception {
        Bundle args = InstrumentationRegistry.getArguments();
        assumeTrue("1".equals(args.getString("overseerLiveCameraTest")));
        String sessionId = args.getString("sessionId", "emu-walk-1");
        int epoch = Integer.parseInt(args.getString("connectionEpoch", "1"));
        boolean privacy = "1".equals(args.getString("privacy"));
        boolean recordTrace = privacy || "1".equals(args.getString("recordTrace"));

        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            CountDownLatch started = new CountDownLatch(1);
            AtomicReference<LiveCameraOverlay> overlayRef = new AtomicReference<>();
            AtomicReference<LiveCameraSession> sessionRef = new AtomicReference<>();
            AtomicReference<String> errorRef = new AtomicReference<>();

            scenario.onActivity(activity -> {
                try {
                    if (privacy) activity.phoneActions.enableCallLocation(false);
                    SecureCredentialPlugin.DeviceConfig device = privacy
                        ? new SecureCredentialPlugin.DeviceConfig("http://127.0.0.1:19838", "test", "QA", "test")
                        : SecureCredentialPlugin.config(activity);
                    LiveCameraOverlay overlay = LiveCameraOverlay.attach(
                        activity,
                        "environment",
                        new LiveCameraOverlay.Callbacks() {
                            @Override public void onFlipRequested() {}
                            @Override public void onStopRequested() {}
                            @Override public void onDetached() {}
                        }
                    );
                    assertNotNull("Overlay must attach to MainActivity", overlay);
                    overlayRef.set(overlay);
                    LiveCameraSession session = new LiveCameraSession(
                        activity,
                        activity,
                        overlay.previewView(),
                        device,
                        sessionId,
                        epoch,
                        UUID.randomUUID().toString(),
                        "environment",
                        recordTrace,
                        new LiveCameraSession.Callbacks() {
                            @Override public void onStoppedByServer(String reason) {}
                            @Override public void onError(String message) {
                                errorRef.set(message);
                                started.countDown();
                            }
                        }
                    );
                    sessionRef.set(session);
                    session.start(started::countDown);
                } catch (Exception error) {
                    errorRef.set(error.toString());
                    started.countDown();
                }
            });

            assertTrue("CameraX failed to start within 10s", started.await(10, TimeUnit.SECONDS));
            if (errorRef.get() != null) {
                throw new AssertionError("LiveCameraSession error: " + errorRef.get());
            }

            // Capture rear camera frames for ~2 seconds.
            Thread.sleep(2_200);

            if (privacy) {
                LiveCameraSession session = sessionRef.get();
                var manager = LiveCameraSession.class.getDeclaredField("locationManager");
                manager.setAccessible(true);
                var fix = LiveCameraSession.class.getDeclaredField("lastLocation");
                fix.setAccessible(true);
                for (boolean enabled : new boolean[] {false, true, false, true}) {
                    scenario.onActivity(activity -> {
                        activity.phoneActions.enableCallLocation(enabled);
                        if (enabled) activity.phoneActions.offerCallLocation(ignored -> {});
                    });
                    assertEquals("Location updates", enabled, manager.get(session) != null);
                    for (int i = 0; enabled && fix.get(session) == null && i < 100; i++) Thread.sleep(100);
                    assertEquals("Retained fix", enabled, fix.get(session) != null);
                    Thread.sleep(5_000);
                }
            }

            // Flip to front camera and capture ~2 seconds.
            scenario.onActivity(activity -> {
                LiveCameraSession s = sessionRef.get();
                LiveCameraOverlay o = overlayRef.get();
                if (s != null) s.switchFacing("user");
                if (o != null) o.setFacing("user", recordTrace);
            });
            Thread.sleep(2_200);

            // Stop capture and detach overlay (sends DELETE /v1/sessions/:id/camera).
            AtomicReference<String> traceDir = new AtomicReference<>();
            scenario.onActivity(activity -> {
                LiveCameraSession s = sessionRef.get();
                LiveCameraOverlay o = overlayRef.get();
                if (s != null) traceDir.set(s.stop(true));
                if (o != null) o.detach();
            });
            if (recordTrace) {
                assertNotNull("Dev trace directory should be created", traceDir.get());
            }
            Thread.sleep(500);
        }
    }
}
