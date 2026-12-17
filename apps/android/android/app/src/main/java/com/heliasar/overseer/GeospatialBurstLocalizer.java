package com.heliasar.overseer;

import android.app.Activity;
import android.opengl.EGL14;
import android.opengl.EGLConfig;
import android.opengl.EGLContext;
import android.opengl.EGLDisplay;
import android.opengl.EGLSurface;
import android.opengl.GLES11Ext;
import android.opengl.GLES20;
import android.os.SystemClock;
import com.google.ar.core.ArCoreApk;
import com.google.ar.core.Config;
import com.google.ar.core.Earth;
import com.google.ar.core.GeospatialPose;
import com.google.ar.core.Session;
import com.google.ar.core.TrackingState;
import com.google.ar.core.VpsAvailability;
import com.google.ar.core.VpsAvailabilityFuture;
import com.google.ar.core.exceptions.UnavailableArcoreNotInstalledException;
import com.google.ar.core.exceptions.UnavailableDeviceNotCompatibleException;
import com.google.ar.core.exceptions.UnavailableSdkTooOldException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Runs a bounded offscreen ARCore Geospatial (VPS) localization burst on a background thread.
 *
 * <p>Uses a minimal 1x1 EGL pbuffer + external OES texture so ARCore can localize without owning
 * the UI surface continuously. Releases the ARCore {@link Session} and EGL context in {@code finally}
 * before invoking the completion callback so CameraX can rebind immediately.
 */
final class GeospatialBurstLocalizer {
    static final long MAX_BURST_DURATION_MS = 4_500L;
    private static final long POLL_INTERVAL_MS = 100L;

    record BurstOutcome(
            GeospatialPoseMath.VpsLock lock,
            boolean cancelled,
            boolean permanentFailure) {}

    interface Listener {
        void onComplete(BurstOutcome outcome);
    }

    private final Activity activity;
    private final AtomicBoolean cancelled = new AtomicBoolean(false);
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    GeospatialBurstLocalizer(Activity activity) {
        this.activity = activity;
    }

    void cancel() {
        cancelled.set(true);
    }

    void runBurstAsync(
            double gpsLat,
            double gpsLon,
            Double imuHeadingAtStartDeg,
            long maxDurationMs,
            Listener listener) {
        executor.execute(() -> {
            BurstOutcome outcome;
            try {
                outcome = runBurstBlocking(gpsLat, gpsLon, imuHeadingAtStartDeg, maxDurationMs);
            } catch (Throwable error) {
                outcome = new BurstOutcome(null, cancelled.get(), false);
            } finally {
                executor.shutdown();
            }
            listener.onComplete(outcome);
        });
    }

    private BurstOutcome runBurstBlocking(
            double gpsLat,
            double gpsLon,
            Double imuHeadingAtStartDeg,
            long maxDurationMs) {
        if (cancelled.get()) return new BurstOutcome(null, true, false);

        ArCoreApk.Availability availability;
        try {
            availability = ArCoreApk.getInstance().checkAvailability(activity);
        } catch (Throwable error) {
            return new BurstOutcome(null, false, true);
        }
        if (availability == ArCoreApk.Availability.UNSUPPORTED_DEVICE_NOT_CAPABLE) {
            return new BurstOutcome(null, false, true);
        }
        if (availability != ArCoreApk.Availability.SUPPORTED_INSTALLED) {
            // Do not interrupt a live voice call with a Play Services for AR install sheet.
            return new BurstOutcome(null, false, true);
        }

        EGLDisplay eglDisplay = EGL14.EGL_NO_DISPLAY;
        EGLContext eglContext = EGL14.EGL_NO_CONTEXT;
        EGLSurface eglSurface = EGL14.EGL_NO_SURFACE;
        int[] textures = new int[] {0};
        Session session = null;
        VpsAvailabilityFuture vpsCheck = null;

        try {
            eglDisplay = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY);
            int[] version = new int[2];
            if (eglDisplay == EGL14.EGL_NO_DISPLAY
                    || !EGL14.eglInitialize(eglDisplay, version, 0, version, 1)) {
                return new BurstOutcome(null, false, false);
            }
            int[] configAttribs = new int[] {
                EGL14.EGL_SURFACE_TYPE, EGL14.EGL_PBUFFER_BIT,
                EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT,
                EGL14.EGL_RED_SIZE, 8,
                EGL14.EGL_GREEN_SIZE, 8,
                EGL14.EGL_BLUE_SIZE, 8,
                EGL14.EGL_NONE
            };
            EGLConfig[] configs = new EGLConfig[1];
            int[] numConfigs = new int[1];
            if (!EGL14.eglChooseConfig(eglDisplay, configAttribs, 0, configs, 0, 1, numConfigs, 0)
                    || numConfigs[0] <= 0) {
                return new BurstOutcome(null, false, false);
            }
            int[] ctxAttribs = new int[] {EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE};
            eglContext = EGL14.eglCreateContext(eglDisplay, configs[0], EGL14.EGL_NO_CONTEXT, ctxAttribs, 0);
            int[] surfAttribs = new int[] {EGL14.EGL_WIDTH, 1, EGL14.EGL_HEIGHT, 1, EGL14.EGL_NONE};
            eglSurface = EGL14.eglCreatePbufferSurface(eglDisplay, configs[0], surfAttribs, 0);
            if (eglContext == EGL14.EGL_NO_CONTEXT
                    || eglSurface == EGL14.EGL_NO_SURFACE
                    || !EGL14.eglMakeCurrent(eglDisplay, eglSurface, eglSurface, eglContext)) {
                return new BurstOutcome(null, false, false);
            }

            GLES20.glGenTextures(1, textures, 0);
            GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, textures[0]);

            session = new Session(activity);
            if (!session.isGeospatialModeSupported(Config.GeospatialMode.ENABLED)) {
                return new BurstOutcome(null, false, true);
            }
            Config config = session.getConfig();
            config.setGeospatialMode(Config.GeospatialMode.ENABLED);
            config.setPlaneFindingMode(Config.PlaneFindingMode.DISABLED);
            config.setLightEstimationMode(Config.LightEstimationMode.DISABLED);
            config.setDepthMode(Config.DepthMode.DISABLED);
            config.setUpdateMode(Config.UpdateMode.LATEST_CAMERA_IMAGE);
            session.configure(config);
            session.setCameraTextureName(textures[0]);
            session.resume();

            AtomicBoolean vpsUnavailable = new AtomicBoolean(false);
            vpsCheck = session.checkVpsAvailabilityAsync(gpsLat, gpsLon, result -> {
                if (result == VpsAvailability.UNAVAILABLE) {
                    vpsUnavailable.set(true);
                }
            });

            long deadlineMs = SystemClock.elapsedRealtime() + Math.max(1_000L, maxDurationMs);
            while (!cancelled.get() && !vpsUnavailable.get() && SystemClock.elapsedRealtime() < deadlineMs) {
                session.update();
                Earth earth = session.getEarth();
                if (earth != null) {
                    Earth.EarthState earthState = earth.getEarthState();
                    if (earthState == Earth.EarthState.ERROR_NOT_AUTHORIZED
                            || earthState == Earth.EarthState.ERROR_RESOURCE_EXHAUSTED
                            || earthState == Earth.EarthState.ERROR_APK_VERSION_TOO_OLD) {
                        return new BurstOutcome(null, false, true);
                    }
                    if (earthState == Earth.EarthState.ENABLED
                            && earth.getTrackingState() == TrackingState.TRACKING) {
                        GeospatialPose geo = earth.getCameraGeospatialPose();
                        double hAcc = geo.getHorizontalAccuracy();
                        double yawAcc = geo.getOrientationYawAccuracy();
                        if (GeospatialPoseMath.isLockAcceptable(hAcc, yawAcc)) {
                            CameraPoseMath.Orientation orient =
                                    GeospatialPoseMath.fromEastUpSouthQuaternion(
                                            geo.getEastUpSouthQuaternion());
                            GeospatialPoseMath.VpsLock lock = new GeospatialPoseMath.VpsLock(
                                    geo.getLatitude(),
                                    geo.getLongitude(),
                                    geo.getAltitude(),
                                    hAcc,
                                    orient.headingDeg(),
                                    yawAcc,
                                    imuHeadingAtStartDeg,
                                    SystemClock.elapsedRealtime());
                            return new BurstOutcome(lock, false, false);
                        }
                    }
                }
                try {
                    Thread.sleep(POLL_INTERVAL_MS);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            return new BurstOutcome(null, cancelled.get(), false);
        } catch (UnavailableDeviceNotCompatibleException
                | UnavailableArcoreNotInstalledException
                | UnavailableSdkTooOldException permanent) {
            return new BurstOutcome(null, false, true);
        } catch (Exception error) {
            return new BurstOutcome(null, cancelled.get(), false);
        } finally {
            if (vpsCheck != null) {
                try {
                    vpsCheck.cancel();
                } catch (RuntimeException ignored) {}
            }
            if (session != null) {
                try {
                    session.pause();
                } catch (RuntimeException ignored) {}
                try {
                    session.close();
                } catch (RuntimeException ignored) {}
            }
            if (textures[0] != 0) {
                try {
                    GLES20.glDeleteTextures(1, textures, 0);
                } catch (RuntimeException ignored) {}
            }
            if (eglDisplay != EGL14.EGL_NO_DISPLAY) {
                EGL14.eglMakeCurrent(eglDisplay, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT);
                if (eglSurface != EGL14.EGL_NO_SURFACE) EGL14.eglDestroySurface(eglDisplay, eglSurface);
                if (eglContext != EGL14.EGL_NO_CONTEXT) EGL14.eglDestroyContext(eglDisplay, eglContext);
                EGL14.eglTerminate(eglDisplay);
            }
        }
    }
}
