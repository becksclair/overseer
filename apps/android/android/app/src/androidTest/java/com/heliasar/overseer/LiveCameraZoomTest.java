package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

import android.Manifest;
import android.content.pm.PackageManager;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Needs the camera permission and a rear camera that can zoom, as `-camera-back emulated` gives an emulator. */
@RunWith(AndroidJUnit4.class)
public class LiveCameraZoomTest {
    @Test public void staysWhenThePhotoStartsAndEndsButNotOnTheOtherLens() throws Exception {
        var app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assumeTrue(app.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED);

        var started = new CountDownLatch(1);
        var error = new AtomicReference<String>();
        var session = new AtomicReference<LiveCameraSession>();
        var overlay = new AtomicReference<LiveCameraOverlay>();
        try (var screen = ActivityScenario.launch(MainActivity.class)) {
            screen.onActivity(activity -> {
                overlay.set(LiveCameraOverlay.attach(activity, "environment", new LiveCameraOverlay.Callbacks() {
                    @Override public void onFlipRequested() {}
                    @Override public void onStopRequested() {}
                    @Override public void onDetached() {}
                }));
                session.set(new LiveCameraSession(activity, activity, overlay.get().previewView(),
                    new SecureCredentialPlugin.DeviceConfig("http://127.0.0.1:9", "test", "QA", "test"),
                    "zoom", 1, "zoom", "environment", false, new LiveCameraSession.Callbacks() {
                        @Override public void onStoppedByServer(String reason) {}
                        @Override public void onError(String message) {
                            error.set(message);
                            started.countDown();
                        }
                    }));
                session.get().start(started::countDown);
            });
            assertTrue(started.await(30, TimeUnit.SECONDS));
            assertNull(error.get());

            var canZoom = new AtomicReference<Boolean>();
            var seen = new AtomicReference<double[]>();
            screen.onActivity(activity -> {
                LiveCameraSession camera = session.get();
                canZoom.set(camera.zoom(2.0) == 2);
                try {
                    camera.prepare(null, framing -> {});
                    double photo = camera.zoom(null);
                    camera.prepare(null, null);
                    double after = camera.zoom(null);
                    camera.prepare("user", null);
                    seen.set(new double[] {photo, after, camera.zoom(null)});
                } catch (Exception failure) {
                    error.set(failure.toString());
                }
                camera.stop(false);
                overlay.get().detach();
            });
            assumeTrue(canZoom.get());
            assertNull(error.get());
            assertEquals("for the photo", 2, seen.get()[0], 0.01);
            assertEquals("after it", 2, seen.get()[1], 0.01);
            assertEquals("on the other lens", 1, seen.get()[2], 0.01);
        }
    }
}
