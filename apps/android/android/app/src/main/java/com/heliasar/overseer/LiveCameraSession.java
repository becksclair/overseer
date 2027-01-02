package com.heliasar.overseer;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.ImageFormat;
import android.graphics.Matrix;
import android.graphics.Rect;
import android.graphics.YuvImage;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.hardware.display.DisplayManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.location.LocationRequest;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Size;
import android.view.Display;
import android.view.Surface;
import androidx.annotation.NonNull;
import androidx.camera.core.Camera;
import androidx.camera.core.CameraInfo;
import androidx.camera.core.CameraSelector;
import androidx.camera.core.FocusMeteringAction;
import androidx.camera.core.ImageAnalysis;
import androidx.camera.core.ImageCapture;
import androidx.camera.core.ImageCaptureException;
import androidx.camera.core.ImageProxy;
import androidx.camera.core.MeteringPoint;
import androidx.camera.core.Preview;
import androidx.camera.core.SurfaceOrientedMeteringPointFactory;
import androidx.camera.core.ZoomState;
import androidx.camera.core.resolutionselector.AspectRatioStrategy;
import androidx.camera.core.resolutionselector.ResolutionSelector;
import androidx.camera.core.resolutionselector.ResolutionStrategy;
import androidx.camera.lifecycle.ProcessCameraProvider;
import androidx.camera.view.PreviewView;
import androidx.core.content.ContextCompat;
import androidx.lifecycle.LifecycleOwner;
import com.google.android.gms.tasks.Tasks;
import com.google.common.util.concurrent.ListenableFuture;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.face.Face;
import com.google.mlkit.vision.face.FaceDetection;
import com.google.mlkit.vision.face.FaceDetector;
import com.google.mlkit.vision.face.FaceDetectorOptions;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BiConsumer;
import livekit.org.webrtc.JavaI420Buffer;
import livekit.org.webrtc.VideoFrame;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Owns CameraX (~4 fps, plus full pictures on request), SensorManager IMU orientation/gyroscope, foreground fused GPS,
 * on-device luma+IMU filtering, optional dev trace recording, and single-flight uploads to
 * {@code /v1/sessions/:id/camera}. All raw frames and coordinates stay in RAM (unless the
 * user explicitly opted into the local dev trace recorder).
 */
final class LiveCameraSession {
    interface Callbacks {
        void onStoppedByServer(String reason);
        void onError(String message);
        default void onIdentityHint(JSONObject payload) {}
        /** The matched owner's position is no longer valid. May run on any thread. */
        default void onOwnerTrackLost() {}
    }

    /** Who stands in front of the camera while a picture is being prepared. Called on the main thread. */
    interface PhotoWatch {
        void onFraming(PhotoFraming framing);
    }

    /** One full picture as the camera wrote it. */
    record Still(byte[] jpeg, long atMs, double straighten, Location place) {}

    interface VideoFrameSink {
        void onCameraStarted(Object sourceToken);
        void onCameraStopped(Object sourceToken);
        boolean isAcceptingFrames();
        boolean pushVideoFrame(VideoFrame frame);
    }

    private static final long MIN_FRAME_INTERVAL_MS = 230L; // ~4 fps target for HTTP frame ring
    static final long MIN_VIDEO_FRAME_INTERVAL_MS = 80L; // ~12.5 fps target for WebRTC H.264
    private static final long MIN_FACE_DETECT_INTERVAL_MS = 60L;
    private static final long PHOTO_FRAMING_INTERVAL_MS = 150L;
    /** At 640 pixels, someone a few metres away is too small for the face detector. */
    private static final Size PHOTO_ANALYSIS = new Size(1280, 960);
    private static final Size LIVE_ANALYSIS = new Size(640, 480);
    private static final long KEEPALIVE_INTERVAL_MS = 2_000L; // Keep below server FROZEN_AFTER_MS (3s)
    private static final long MAX_CACHED_LOCATION_AGE_MS = 15L * 60_000L;
    private static final int LUMA_TARGET_WIDTH = 160;
    private static final int JPEG_MAX_WIDTH = 640;
    private static final int JPEG_QUALITY = 78;
    private static final int MAX_CONSECUTIVE_UPLOAD_REJECTIONS = 3;
    private static final int MAX_IDENTITY_HINT_BYTES = 4 * 1024;
    private static final MediaType OCTET_STREAM = MediaType.get("application/octet-stream");
    private static final MediaType APPLICATION_JSON = MediaType.get("application/json");
    private static final OkHttpClient UPLOAD_CLIENT = DaemonAddresses.client()
        .connectTimeout(5, TimeUnit.SECONDS)
        .writeTimeout(5, TimeUnit.SECONDS)
        .readTimeout(5, TimeUnit.SECONDS)
        .retryOnConnectionFailure(false)
        .build();

    private record YuvSnapshot(
        byte[] nv21,
        int width,
        int height,
        int rotationDegrees,
        CameraPoseMath.FramePoseSnapshot pose,
        EncodedJpeg preEncoded
    ) {}

    private record PendingUpload(
        long atMs,
        YuvSnapshot snapshot,
        CameraFrameFilter.LumaPlane luma,
        CameraPoseMath.FramePoseSnapshot pose,
        long locationVersion
    ) {}

    private final Activity activity;
    private final LifecycleOwner lifecycleOwner;
    private final PreviewView previewView;
    private final SecureCredentialPlugin.DeviceConfig device;
    private final String sessionId;
    private final int connectionEpoch;
    private final String cameraId;
    private final Callbacks callbacks;
    private final VideoFrameSink videoSink;
    private final CameraTraceRecorder traceRecorder;

    private final ExecutorService analysisExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService uploadExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService faceExecutor = Executors.newSingleThreadExecutor();
    private final OwnerFaceIdentityDetector faceDetector = new OwnerFaceIdentityDetector();
    private final CameraFrameFilter<YuvSnapshot> frameFilter = new CameraFrameFilter<>();
    private final GeospatialPoseMath.BurstPolicy geospatialPolicy = new GeospatialPoseMath.BurstPolicy();
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private final AtomicBoolean terminalCallbackSent = new AtomicBoolean(false);
    private final AtomicBoolean uploaderRunning = new AtomicBoolean(false);
    private final AtomicBoolean faceDetectInFlight = new AtomicBoolean(false);
    private final OwnerTrackGate ownerTrackGate = new OwnerTrackGate();
    private final AtomicBoolean identityHintPostInFlight = new AtomicBoolean(false);
    private final AtomicReference<PendingUpload> pendingUpload = new AtomicReference<>();

    private volatile String facing;
    private volatile long bindGeneration = 0L;
    private volatile int displayRotation = Surface.ROTATION_0;
    private volatile long firstFrameElapsedMs = -1L;
    private volatile long lastSampleElapsedMs = 0L;
    private volatile long lastVideoFrameElapsedMs = 0L;
    private volatile long lastFaceDetectElapsedMs = 0L;
    private volatile byte[] faceBuffer;
    private long faceSequence = 0L; // Analysis thread only; continues across lens changes.
    private long cadenceGeneration = -1L;
    private OwnerFaceCadence faceCadence = new OwnerFaceCadence();
    private volatile long lastUploadEnqueuedMs = -1L;
    private int consecutiveUploadRejections = 0;
    private volatile GeospatialBurstLocalizer activeBurst;
    private boolean cameraPausedForBurst = false;
    private ProcessCameraProvider cameraProvider;
    private ImageAnalysis activeImageAnalysis;
    private Camera camera;
    /** What was last asked of this lens. CameraX forgets it whenever the camera is bound again. */
    private Double zoomed;
    private ImageCapture imageCapture;
    /** Set while a picture is being prepared. */
    private volatile PhotoWatch photoWatch;
    private volatile PhotoLevel level;
    private volatile int frameRotation;
    private FaceDetector framingDetector; // Face thread only.
    private DisplayManager displayManager;
    private final DisplayManager.DisplayListener displayListener = new DisplayManager.DisplayListener() {
        @Override public void onDisplayAdded(int displayId) {}
        @Override public void onDisplayRemoved(int displayId) {}
        @Override public void onDisplayChanged(int displayId) {
            if (closed.get()) return;
            int rot = readDisplaySurfaceRotation();
            displayRotation = rot;
            ImageAnalysis analysis = activeImageAnalysis;
            // Pictures follow gravity, as a phone that is propped up may keep its screen in portrait.
            if (analysis != null && photoWatch == null) {
                analysis.setTargetRotation(rot);
            }
        }
    };

    // IMU + foreground location state (written on sensor/main threads, read on analysis thread).
    private SensorManager sensorManager;
    private final float[] rotationMatrix = new float[9];
    private volatile boolean hasRotation;
    private volatile double peakAngularVelDegPerSec;
    private volatile boolean hasGyro;
    private LocationManager locationManager;
    private volatile Location lastLocation;

    private final SensorEventListener sensorListener = new SensorEventListener() {
        @Override public void onSensorChanged(SensorEvent event) {
            if (closed.get() || event == null || event.values == null) return;
            if (event.sensor.getType() == Sensor.TYPE_ROTATION_VECTOR) {
                float[] tmp = new float[9];
                SensorManager.getRotationMatrixFromVector(tmp, event.values);
                synchronized (rotationMatrix) {
                    System.arraycopy(tmp, 0, rotationMatrix, 0, 9);
                    hasRotation = true;
                }
                if (photoWatch != null) turnTo(tmp);
            } else if (event.sensor.getType() == Sensor.TYPE_GYROSCOPE && event.values.length >= 3) {
                double vel = CameraPoseMath.angularVelocityDegPerSec(
                    event.values[0], event.values[1], event.values[2]
                );
                synchronized (rotationMatrix) {
                    if (!hasGyro || vel > peakAngularVelDegPerSec) {
                        peakAngularVelDegPerSec = vel;
                    }
                    hasGyro = true;
                }
            }
        }
        @Override public void onAccuracyChanged(Sensor sensor, int accuracy) {}
    };

    private LocationListener locationListener;
    private final Runnable locationChanged = this::refreshCallLocation;
    private volatile long locationGeneration;
    private volatile okhttp3.Call locationUpload;

    private void refreshCallLocation() {
        if (closed.get()) return;
        if (CallLocality.enabled(activity)) {
            if (locationManager == null) startForegroundLocation();
            return;
        }
        if (locationManager == null) return;
        stopForegroundLocation();
        cancelActiveBurst(true);
        synchronized (frameFilter) {
            locationGeneration++;
            frameFilter.reset();
            pendingUpload.set(null);
        }
        okhttp3.Call upload = locationUpload;
        if (upload != null) upload.cancel();
        long generation = locationGeneration;
        java.util.concurrent.CompletableFuture.runAsync(() -> sendCameraControl(generation));
    }

    LiveCameraSession(
        Activity activity,
        LifecycleOwner lifecycleOwner,
        PreviewView previewView,
        SecureCredentialPlugin.DeviceConfig device,
        String sessionId,
        int connectionEpoch,
        String cameraId,
        String initialFacing,
        boolean recordTrace,
        Callbacks callbacks
    ) {
        this(
            activity,
            lifecycleOwner,
            previewView,
            device,
            sessionId,
            connectionEpoch,
            cameraId,
            initialFacing,
            recordTrace,
            callbacks,
            NativeOpenAiMediaPlugin.videoFrameSink()
        );
    }

    LiveCameraSession(
        Activity activity,
        LifecycleOwner lifecycleOwner,
        PreviewView previewView,
        SecureCredentialPlugin.DeviceConfig device,
        String sessionId,
        int connectionEpoch,
        String cameraId,
        String initialFacing,
        boolean recordTrace,
        Callbacks callbacks,
        VideoFrameSink videoSink
    ) {
        this.activity = activity;
        this.lifecycleOwner = lifecycleOwner;
        this.previewView = previewView;
        this.device = device;
        this.sessionId = sessionId;
        this.connectionEpoch = connectionEpoch;
        this.cameraId = cameraId;
        this.facing = "user".equals(initialFacing) ? "user" : "environment";
        this.callbacks = callbacks;
        this.videoSink = videoSink;
        CameraTraceRecorder rec = null;
        if (recordTrace) {
            try {
                rec = CameraTraceRecorder.create(activity);
            } catch (IOException ignored) {}
        }
        this.traceRecorder = rec;
    }

    /**
     * Gets the camera ready for full pictures next to the live view, or back to the live view alone with null.
     * The live view pauses for a moment while the camera changes over.
     */
    void prepare(String nextFacing, PhotoWatch watch) throws Exception {
        boolean sameLens = nextFacing == null || nextFacing.equals(facing);
        boolean same = (watch == null) == (photoWatch == null);
        photoWatch = watch;
        if (same && sameLens || closed.get()) return;
        lastFaceDetectElapsedMs = 0L;
        if (!sameLens) {
            // It binds the other lens for what is wanted now.
            switchFacing(nextFacing);
            return;
        }
        // Another localization would take the camera away.
        cancelActiveBurst(false);
        if (cameraPausedForBurst) return;
        bindUseCases();
    }

    private void turnTo(float[] matrix) {
        PhotoLevel next = PhotoLevel.of(matrix, "user".equals(facing), level);
        level = next;
        ImageAnalysis analysis = activeImageAnalysis;
        ImageCapture capture = imageCapture;
        if (capture == null || capture.getTargetRotation() == next.surfaceRotation()) return;
        capture.setTargetRotation(next.surfaceRotation());
        if (analysis != null) analysis.setTargetRotation(next.surfaceRotation());
    }

    /** The zoom that the lens really has, which can be less than what was asked for. */
    double zoom(Double wanted) {
        Camera lens = camera;
        ZoomState can = lens == null ? null : lens.getCameraInfo().getZoomState().getValue();
        if (can == null) return 1;
        if (wanted == null) return can.getZoomRatio();
        float ratio = Math.max(can.getMinZoomRatio(), Math.min(can.getMaxZoomRatio(), wanted.floatValue()));
        lens.getCameraControl().setZoomRatio(ratio);
        zoomed = (double) ratio;
        return ratio;
    }

    boolean canShoot() { return imageCapture != null && !closed.get(); }

    /** The lamp of the rear camera, which people see who cannot see the screen. */
    void lamp(boolean on) {
        Camera lens = camera;
        if (lens != null && "environment".equals(facing) && lens.getCameraInfo().hasFlashUnit())
            lens.getCameraControl().enableTorch(on);
    }

    /** Sets focus and exposure for these faces. */
    void focusOn(List<OwnerFaceIdentityDetector.NormalizedBox> faces) {
        Camera lens = camera;
        if (lens == null || faces.isEmpty()) return;
        var points = new SurfaceOrientedMeteringPointFactory(1f, 1f);
        FocusMeteringAction.Builder action = null;
        for (var face : faces) {
            double[] at = PhotoFraming.onSensor(frameRotation,
                (face.xMin() + face.xMax()) / 2, (face.yMin() + face.yMax()) / 2);
            MeteringPoint point = points.createPoint((float) at[0], (float) at[1]);
            // The phone uses as many as its lens can.
            if (action == null) action = new FocusMeteringAction.Builder(point);
            else action.addPoint(point);
        }
        lens.getCameraControl().startFocusAndMetering(action.setAutoCancelDuration(8, TimeUnit.SECONDS).build());
    }

    /** Takes them one after the other. `done` gets those that worked, on the given thread, and what went wrong. */
    void shoot(int count, Executor executor, Runnable onShutter, BiConsumer<List<Still>, String> done) {
        var stills = new ArrayList<Still>();
        var failure = new AtomicReference<String>();
        var left = new AtomicInteger(count);
        for (int i = 0; i < count; i++) {
            imageCapture.takePicture(executor, new ImageCapture.OnImageCapturedCallback() {
                private PhotoLevel held;
                private long atMs = System.currentTimeMillis();

                @Override public void onCaptureStarted() {
                    atMs = System.currentTimeMillis();
                    held = level;
                    onShutter.run();
                }

                @Override public void onCaptureSuccess(@NonNull ImageProxy image) {
                    byte[] jpeg;
                    try (image) {
                        jpeg = withoutPadding(image.getPlanes()[0].getBuffer());
                    }
                    PhotoLevel now = held == null ? level : held;
                    stills.add(new Still(jpeg, atMs, now == null ? 0 : now.straighten(), lastLocation));
                    finish();
                }

                @Override public void onError(@NonNull ImageCaptureException error) {
                    failure.compareAndSet(null, error.getMessage());
                    finish();
                }

                private void finish() {
                    if (left.decrementAndGet() == 0) done.accept(stills, failure.get());
                }
            });
        }
    }

    /** Some phones hand over a buffer that is longer than the picture. */
    static byte[] withoutPadding(ByteBuffer buffer) {
        byte[] bytes = new byte[buffer.remaining()];
        buffer.get(bytes);
        int end = bytes.length;
        while (end > 2 && bytes[end - 1] == 0) end--;
        return end == bytes.length ? bytes : Arrays.copyOf(bytes, end);
    }

    String cameraId() { return cameraId; }
    String sessionId() { return sessionId; }
    String facing() { return facing; }
    boolean isRecordingTrace() { return traceRecorder != null; }

    void start(Runnable onReady) {
        startSensorsAndLocation();
        ListenableFuture<ProcessCameraProvider> future = ProcessCameraProvider.getInstance(activity);
        future.addListener(() -> {
            if (closed.get()) return;
            try {
                cameraProvider = future.get();
                bindUseCases();
                if (videoSink != null) videoSink.onCameraStarted(this);
                if (onReady != null) onReady.run();
            } catch (Exception error) {
                if (videoSink != null) videoSink.onCameraStopped(this);
                callbacks.onError("Unable to open camera: " + error.getMessage());
            }
        }, ContextCompat.getMainExecutor(activity));
    }

    void switchFacing(String nextFacing) {
        if (closed.get()) return;
        String normalized = "user".equals(nextFacing) ? "user" : "environment";
        if (normalized.equals(facing)) return;
        facing = normalized;
        zoomed = null;
        revokeOwnerTrack();
        lastVideoFrameElapsedMs = 0L;
        lastFaceDetectElapsedMs = 0L;
        cancelActiveBurst(true);
        pendingUpload.set(null);
        synchronized (frameFilter) {
            frameFilter.reset();
        }
        // If CameraX is currently paused for an active ARCore burst, let the burst's onComplete
        // rebind once session.close() releases the Camera2 hardware instead of racing it.
        if (cameraPausedForBurst) return;
        if (cameraProvider != null) {
            if (videoSink != null) videoSink.onCameraStopped(this);
            try {
                bindUseCases();
                if (!closed.get() && videoSink != null) videoSink.onCameraStarted(this);
            } catch (Exception error) {
                if (videoSink != null) videoSink.onCameraStopped(this);
                callbacks.onError("Unable to switch camera: " + error.getMessage());
            }
        }
    }

    String stop(boolean notifyServer) {
        if (!closed.compareAndSet(false, true)) return null;
        bindGeneration++;
        if (videoSink != null) {
            videoSink.onCameraStopped(this);
        }
        cancelActiveBurst(true);
        pendingUpload.set(null);
        stopSensorsAndLocation();
        activeImageAnalysis = null;
        imageCapture = null;
        photoWatch = null;
        if (cameraProvider != null) {
            try {
                cameraProvider.unbindAll();
            } catch (RuntimeException ignored) {}
            cameraProvider = null;
        }
        String traceDir = traceRecorder != null ? traceRecorder.closeAndGetPath() : null;
        if (notifyServer) {
            uploadExecutor.execute(() -> sendCameraControl(null));
        }
        analysisExecutor.shutdown();
        uploadExecutor.shutdown();
        // Close ML Kit's JNI detector on the same single-threaded faceExecutor after any
        // in-flight detectNv21() completes so native resources are never closed mid-inference.
        try {
            faceExecutor.execute(() -> {
                faceDetector.close();
                if (framingDetector != null) framingDetector.close();
            });
        } catch (RejectedExecutionException ignored) {
            faceDetector.close();
        }
        faceExecutor.shutdown();
        return traceDir;
    }

    private void cancelActiveBurst(boolean clearLock) {
        GeospatialBurstLocalizer burst = activeBurst;
        activeBurst = null;
        if (burst != null) {
            burst.cancel();
        }
        if (clearLock) {
            geospatialPolicy.clearLock();
        }
    }

    private void bindUseCases() {
        ProcessCameraProvider provider = cameraProvider;
        if (provider == null || closed.get()) return;
        long gen = ++bindGeneration;
        callbacks.onOwnerTrackLost();
        provider.unbindAll();

        CameraSelector selector = "user".equals(facing)
            ? CameraSelector.DEFAULT_FRONT_CAMERA
            : CameraSelector.DEFAULT_BACK_CAMERA;
        if (!hasCamera(provider, selector)) {
            String alternateFacing = "user".equals(facing) ? "environment" : "user";
            CameraSelector alternateSelector = "user".equals(alternateFacing)
                ? CameraSelector.DEFAULT_FRONT_CAMERA
                : CameraSelector.DEFAULT_BACK_CAMERA;
            if (!hasCamera(provider, alternateSelector)) {
                throw new IllegalStateException("No available camera lens");
            }
            facing = alternateFacing;
            selector = alternateSelector;
        }

        int targetRotation = readDisplaySurfaceRotation();
        displayRotation = targetRotation;
        // The other lens leans the other way.
        if (photoWatch != null) synchronized (rotationMatrix) {
            level = hasRotation ? PhotoLevel.of(rotationMatrix, "user".equals(facing), level) : null;
        }

        Preview preview = new Preview.Builder()
            .setTargetRotation(targetRotation)
            .build();
        preview.setSurfaceProvider(previewView.getSurfaceProvider());

        imageCapture = null;
        if (photoWatch == null) {
            camera = provider.bindToLifecycle(lifecycleOwner, selector, preview,
                analysis(LIVE_ANALYSIS, targetRotation, gen));
        } else {
            bindForPhotos(provider, selector, preview, level == null ? targetRotation : level.surfaceRotation(), gen);
        }
        zoom(zoomed);
    }

    private ImageAnalysis analysis(Size size, int rotation, long generation) {
        ImageAnalysis analysis = new ImageAnalysis.Builder()
            .setTargetRotation(rotation)
            .setResolutionSelector(new ResolutionSelector.Builder()
                .setResolutionStrategy(new ResolutionStrategy(
                    size,
                    ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER
                ))
                .build())
            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
            .build();
        final String boundFacing = facing;
        analysis.setAnalyzer(analysisExecutor, image -> analyzeImage(image, boundFacing, generation));
        activeImageAnalysis = analysis;
        return analysis;
    }

    /**
     * Live view, analysis and the largest 4:3 picture at once. Every Camera2 phone has this combination, but not
     * every one with HDR or with larger frames to look for faces in.
     */
    private void bindForPhotos(
        ProcessCameraProvider provider,
        CameraSelector selector,
        Preview preview,
        int rotation,
        long generation
    ) {
        CameraInfo lens = provider.getCameraInfo(selector);
        boolean hdr = ImageCapture.getImageCaptureCapabilities(lens).getSupportedOutputFormats()
            .contains(ImageCapture.OUTPUT_FORMAT_JPEG_ULTRA_HDR);
        IllegalArgumentException refused = null;
        for (int attempt = hdr ? 0 : 1; attempt < 3; attempt++) {
            ImageCapture capture = new ImageCapture.Builder()
                .setTargetRotation(rotation)
                .setCaptureMode(ImageCapture.CAPTURE_MODE_MINIMIZE_LATENCY)
                .setJpegQuality(97)
                .setOutputFormat(attempt == 0
                    ? ImageCapture.OUTPUT_FORMAT_JPEG_ULTRA_HDR : ImageCapture.OUTPUT_FORMAT_JPEG)
                .setResolutionSelector(new ResolutionSelector.Builder()
                    .setAspectRatioStrategy(AspectRatioStrategy.RATIO_4_3_FALLBACK_AUTO_STRATEGY)
                    .setResolutionStrategy(ResolutionStrategy.HIGHEST_AVAILABLE_STRATEGY)
                    .build())
                .build();
            try {
                camera = provider.bindToLifecycle(lifecycleOwner, selector, preview,
                    analysis(attempt == 2 ? LIVE_ANALYSIS : PHOTO_ANALYSIS, rotation, generation), capture);
                imageCapture = capture;
                return;
            } catch (IllegalArgumentException unsupported) {
                refused = unsupported;
                provider.unbindAll();
            }
        }
        throw refused;
    }

    private static boolean hasCamera(ProcessCameraProvider provider, CameraSelector selector) {
        try {
            return provider.hasCamera(selector);
        } catch (Exception ignored) {
            return false;
        }
    }

    private void startSensorsAndLocation() {
        displayRotation = readDisplaySurfaceRotation();
        displayManager = (DisplayManager) activity.getSystemService(Context.DISPLAY_SERVICE);
        if (displayManager != null) {
            displayManager.registerDisplayListener(displayListener, new Handler(Looper.getMainLooper()));
        }
        sensorManager = (SensorManager) activity.getSystemService(Context.SENSOR_SERVICE);
        if (sensorManager != null) {
            Sensor rot = sensorManager.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR);
            if (rot != null) {
                sensorManager.registerListener(sensorListener, rot, SensorManager.SENSOR_DELAY_GAME);
            }
            Sensor gyro = sensorManager.getDefaultSensor(Sensor.TYPE_GYROSCOPE);
            if (gyro != null) {
                sensorManager.registerListener(sensorListener, gyro, SensorManager.SENSOR_DELAY_GAME);
            }
        }
        CallLocality.observe(locationChanged);
        refreshCallLocation();
    }

    @SuppressLint("MissingPermission")
    private void startForegroundLocation() {
        boolean fine = activity.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
            == PackageManager.PERMISSION_GRANTED;
        boolean coarse = activity.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION)
            == PackageManager.PERMISSION_GRANTED;
        if (!fine && !coarse) return;
        locationManager = (LocationManager) activity.getSystemService(Context.LOCATION_SERVICE);
        if (locationManager == null) return;
        String provider = null;
        if (locationManager.isProviderEnabled(LocationManager.FUSED_PROVIDER)) {
            provider = LocationManager.FUSED_PROVIDER;
        } else if (fine && locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
            provider = LocationManager.GPS_PROVIDER;
        } else if (locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
            provider = LocationManager.NETWORK_PROVIDER;
        }
        if (provider == null) { locationManager = null; return; }
        try {
            long generation = locationGeneration;
            locationListener = location -> {
                if (!closed.get() && generation == locationGeneration && location != null) lastLocation = location;
            };
            Location cached = generation == 0 ? locationManager.getLastKnownLocation(provider) : null;
            if (cached != null) {
                long cachedAgeMs = Math.max(
                    0L,
                    TimeUnit.NANOSECONDS.toMillis(
                        SystemClock.elapsedRealtimeNanos() - cached.getElapsedRealtimeNanos()
                    )
                );
                if (cachedAgeMs <= MAX_CACHED_LOCATION_AGE_MS) {
                    lastLocation = cached;
                }
            }
            if (lastLocation == null && fine) {
                // A balanced fused subscription can wait indefinitely without a cached fix.
                LocationRequest request = new LocationRequest.Builder(1_000L)
                    .setMinUpdateDistanceMeters(1.0f)
                    .setQuality(LocationRequest.QUALITY_HIGH_ACCURACY).build();
                locationManager.requestLocationUpdates(provider, request, activity.getMainExecutor(), locationListener);
            } else {
                locationManager.requestLocationUpdates(provider, 1_000L, 1.0f, locationListener, Looper.getMainLooper());
            }
        } catch (SecurityException | IllegalArgumentException ignored) {
            stopForegroundLocation();
        }
    }

    private void stopSensorsAndLocation() {
        if (displayManager != null) {
            displayManager.unregisterDisplayListener(displayListener);
            displayManager = null;
        }
        if (sensorManager != null) {
            sensorManager.unregisterListener(sensorListener);
            sensorManager = null;
        }
        CallLocality.removeObserver(locationChanged);
        stopForegroundLocation();
    }

    private void stopForegroundLocation() {
        if (locationManager != null && locationListener != null) {
            try {
                locationManager.removeUpdates(locationListener);
            } catch (SecurityException | IllegalArgumentException ignored) {}
        }
        locationManager = null;
        locationListener = null;
        lastLocation = null;
    }

    private void analyzeImage(@NonNull ImageProxy image, String boundFacing, long generation) {
        try {
            if (closed.get() || generation != bindGeneration) return;
            long now = SystemClock.elapsedRealtime();

            // Decoupled WebRTC H.264 video push (~12.5 fps), independent of the 4 fps
            // motion-gated HTTP frame-ring upload below.
            maybePushWebRtcVideoFrame(image, now);

            if (firstFrameElapsedMs < 0) firstFrameElapsedMs = now;
            long atMs = Math.max(0L, now - firstFrameElapsedMs);
            boolean faceDetectDue = isFaceDetectDue(now);
            boolean sceneSampleDue = lastSampleElapsedMs == 0L
                || now - lastSampleElapsedMs >= MIN_FRAME_INTERVAL_MS;
            if (!sceneSampleDue && !faceDetectDue) return;

            int rotation = image.getImageInfo().getRotationDegrees();
            int width = image.getWidth();
            int height = image.getHeight();
            ImageProxy.PlaneProxy[] planes = image.getPlanes();
            if (planes.length < 1) return;

            if (!sceneSampleDue) {
                scheduleFaceDetect(image, null, atMs, now, generation);
                return;
            }

            lastSampleElapsedMs = now;

            long locationVersion = locationGeneration;
            CameraPoseMath.FramePoseSnapshot pose = capturePoseSnapshot(boundFacing);
            boolean keepaliveDue = lastUploadEnqueuedMs >= 0
                && (now - lastUploadEnqueuedMs) >= KEEPALIVE_INTERVAL_MS;
            boolean motionStable = CameraFrameFilter.isMotionStable(
                pose.angularVelDegPerSec(),
                CameraFrameFilter.DEFAULT_MAX_ANGULAR_VEL_DEG_PER_SEC
            );
            // Skip scene luma/upload work when a motion-blurred frame will be dropped anyway,
            // while still allowing the off-thread face detector to run.
            if (traceRecorder == null && !keepaliveDue && !motionStable) {
                if (faceDetectDue) {
                    scheduleFaceDetect(image, null, atMs, now, generation);
                }
                return;
            }

            ImageProxy.PlaneProxy yPlane = planes[0];
            ByteBuffer yBuf = yPlane.getBuffer().duplicate();
            byte[] yBytes = new byte[yBuf.remaining()];
            yBuf.get(yBytes);
            CameraFrameFilter.LumaPlane luma = CameraFrameFilter.downsampleLuma(
                yBytes,
                width,
                height,
                yPlane.getRowStride(),
                yPlane.getPixelStride(),
                LUMA_TARGET_WIDTH,
                rotation
            );

            byte[] nv21 = new byte[nv21Size(width, height)];
            copyToNv21(image, nv21);
            if (faceDetectDue) {
                scheduleFaceDetect(image, nv21, atMs, now, generation);
            }
            EncodedJpeg preEncoded = null;
            if (traceRecorder != null) {
                preEncoded = encodeJpeg(new YuvSnapshot(nv21, width, height, rotation, pose, null));
                if (preEncoded != null) {
                    synchronized (frameFilter) {
                        if (locationVersion != locationGeneration) return;
                        traceRecorder.record(atMs, preEncoded.bytes, CameraPoseMath.toPoseTrackJsonLine(atMs, pose));
                    }
                }
            }
            YuvSnapshot snapshot = new YuvSnapshot(nv21, width, height, rotation, pose, preEncoded);

            CameraFrameFilter.Kept<YuvSnapshot> kept;
            synchronized (frameFilter) {
                if (locationVersion != locationGeneration) return;
                kept = frameFilter.offer(snapshot, luma, atMs, pose.angularVelDegPerSec());
            }
            if (closed.get() || generation != bindGeneration) return;

            PendingUpload toUpload = null;
            if (kept != null) {
                toUpload = new PendingUpload(
                    kept.atMs(),
                    kept.payload(),
                    kept.luma(),
                    kept.payload().pose(), locationVersion
                );
            } else if (keepaliveDue) {
                toUpload = new PendingUpload(atMs, snapshot, luma, pose, locationVersion);
            }
            if (toUpload == null) return;

            lastUploadEnqueuedMs = now;
            synchronized (frameFilter) {
                if (locationVersion != locationGeneration) return;
                pendingUpload.set(toUpload);
            }
            scheduleUploadDrain();
            maybeTriggerGeospatialBurst(boundFacing, now, locationVersion);
        } catch (RuntimeException ignored) {
            // Skip malformed camera buffer without killing the session.
        } finally {
            image.close();
        }
    }

    private void maybeTriggerGeospatialBurst(String boundFacing, long nowMs, long version) {
        if (version != locationGeneration || lastLocation == null || photoWatch != null) return;
        if (closed.get() || !"environment".equals(boundFacing) || !BuildConfig.OVERSEER_ARCORE_CONFIGURED) {
            return;
        }
        boolean fine = activity.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
            == PackageManager.PERMISSION_GRANTED;
        Location loc = lastLocation;
        Double gpsLat = loc != null ? loc.getLatitude() : null;
        Double gpsLon = loc != null ? loc.getLongitude() : null;
        Double gpsAcc = (loc != null && loc.hasAccuracy()) ? (double) loc.getAccuracy() : null;
        Long gpsAgeMs = loc != null
            ? Math.max(
                0L,
                TimeUnit.NANOSECONDS.toMillis(
                    SystemClock.elapsedRealtimeNanos() - loc.getElapsedRealtimeNanos()
                )
            )
            : null;
        if (!geospatialPolicy.shouldStartBurst(
                boundFacing,
                BuildConfig.OVERSEER_ARCORE_CONFIGURED,
                fine,
                gpsLat,
                gpsLon,
                gpsAcc,
                gpsAgeMs,
                nowMs)) {
            return;
        }
        if (!geospatialPolicy.tryBeginBurst()) return;

        final double burstLat = gpsLat;
        final double burstLon = gpsLon;
        activity.runOnUiThread(() -> checkAvailabilityAndStartBurstOnMain(burstLat, burstLon, version));
    }

    private boolean canStartBurst(long version) {
        return !closed.get() && photoWatch == null && "environment".equals(facing) && cameraProvider != null
            && version == locationGeneration && CallLocality.enabled(activity);
    }

    private void checkAvailabilityAndStartBurstOnMain(double gpsLat, double gpsLon, long version) {
        if (!canStartBurst(version)) {
            geospatialPolicy.recordBurstCancelled();
            return;
        }
        // Resolve ARCore availability BEFORE unbinding CameraX so unsupported devices or
        // transient UNKNOWN_CHECKING states never freeze the live camera preview.
        GeospatialBurstLocalizer.checkAvailabilityAsync(activity, (supportedInstalled, permanentFailure) ->
            activity.runOnUiThread(() -> {
                if (!canStartBurst(version)) {
                    geospatialPolicy.recordBurstCancelled();
                    return;
                }
                if (!supportedInstalled) {
                    geospatialPolicy.recordBurstFailed(permanentFailure, SystemClock.elapsedRealtime());
                    return;
                }
                startGeospatialBurstOnMain(gpsLat, gpsLon);
            })
        );
    }

    private void startGeospatialBurstOnMain(double gpsLat, double gpsLon) {
        bindGeneration++;
        callbacks.onOwnerTrackLost();
        cameraPausedForBurst = true;
        if (videoSink != null) videoSink.onCameraStopped(this);
        try {
            cameraProvider.unbindAll();
        } catch (RuntimeException ignored) {}

        GeospatialBurstLocalizer localizer = new GeospatialBurstLocalizer(activity);
        activeBurst = localizer;
        localizer.runBurstAsync(
            gpsLat,
            gpsLon,
            displayRotation,
            () -> currentImuHeading("environment"),
            GeospatialBurstLocalizer.MAX_BURST_DURATION_MS,
            outcome -> activity.runOnUiThread(() -> {
                boolean wasCurrent = (activeBurst == localizer);
                if (wasCurrent) {
                    activeBurst = null;
                }
                if (wasCurrent && !outcome.cancelled() && outcome.lock() != null
                        && !closed.get() && "environment".equals(facing)) {
                    geospatialPolicy.recordBurstSucceeded(outcome.lock());
                } else if (!wasCurrent || outcome.cancelled()) {
                    geospatialPolicy.recordBurstCancelled();
                } else {
                    geospatialPolicy.recordBurstFailed(
                        outcome.permanentFailure(),
                        SystemClock.elapsedRealtime()
                    );
                }
                if (cameraPausedForBurst && !closed.get() && cameraProvider != null) {
                    cameraPausedForBurst = false;
                    try {
                        bindUseCases();
                        if (!closed.get() && videoSink != null) videoSink.onCameraStarted(this);
                    } catch (Exception error) {
                        if (videoSink != null) videoSink.onCameraStopped(this);
                        callbacks.onError("Unable to resume camera after VPS lock: " + error.getMessage());
                    }
                }
            })
        );
    }

    private Double currentImuHeading(String activeFacing) {
        float[] mat = null;
        synchronized (rotationMatrix) {
            if (hasRotation) mat = rotationMatrix.clone();
        }
        if (mat == null) return null;
        return CameraPoseMath.fromRotationMatrix(
            mat,
            surfaceRotationToDegrees(displayRotation),
            activeFacing
        ).headingDeg();
    }

    private void scheduleUploadDrain() {
        if (closed.get() || terminalCallbackSent.get() || !uploaderRunning.compareAndSet(false, true)) return;
        try {
            uploadExecutor.execute(() -> {
                try {
                    while (!closed.get() && !terminalCallbackSent.get()) {
                        PendingUpload next = pendingUpload.getAndSet(null);
                        if (next == null) break;
                        EncodedJpeg encoded = next.snapshot.preEncoded() != null
                            ? next.snapshot.preEncoded()
                            : encodeJpeg(next.snapshot);
                        if (encoded == null || closed.get() || terminalCallbackSent.get()) continue;
                        if (!uploadFrame(next.atMs, encoded, next.luma, next.pose, next.locationVersion)) {
                            pendingUpload.set(null);
                            break;
                        }
                    }
                } finally {
                    uploaderRunning.set(false);
                    if (!closed.get() && !terminalCallbackSent.get() && pendingUpload.get() != null) {
                        scheduleUploadDrain();
                    }
                }
            });
        } catch (RejectedExecutionException ignored) {
            uploaderRunning.set(false);
        }
    }

    private CameraPoseMath.FramePoseSnapshot capturePoseSnapshot(String activeFacing) {
        float[] mat = null;
        Double angularVel = null;
        synchronized (rotationMatrix) {
            if (hasRotation) {
                mat = rotationMatrix.clone();
            }
            if (hasGyro) {
                angularVel = peakAngularVelDegPerSec;
                peakAngularVelDegPerSec = 0.0;
            }
        }
        Double headingDeg = null;
        Double pitchDeg = null;
        Double rollDeg = null;
        if (mat != null) {
            CameraPoseMath.Orientation orient = CameraPoseMath.fromRotationMatrix(
                mat,
                surfaceRotationToDegrees(displayRotation),
                activeFacing
            );
            headingDeg = orient.headingDeg();
            pitchDeg = orient.pitchDeg();
            rollDeg = orient.rollDeg();
        }
        CameraPoseMath.LocationFix locFix = null;
        Location loc = lastLocation;
        Double gpsLat = loc != null ? loc.getLatitude() : null;
        Double gpsLon = loc != null ? loc.getLongitude() : null;
        if ("environment".equals(activeFacing)) {
            GeospatialPoseMath.FusedPose fused = geospatialPolicy.fuse(
                headingDeg,
                gpsLat,
                gpsLon,
                SystemClock.elapsedRealtime()
            );
            if (fused != null) {
                headingDeg = fused.headingDeg();
                locFix = fused.location();
            }
        }
        if (locFix == null && loc != null) {
            long ageMs = Math.max(
                0L,
                TimeUnit.NANOSECONDS.toMillis(
                    SystemClock.elapsedRealtimeNanos() - loc.getElapsedRealtimeNanos()
                )
            );
            locFix = new CameraPoseMath.LocationFix(
                loc.getLatitude(),
                loc.getLongitude(),
                loc.hasAccuracy() ? (double) loc.getAccuracy() : null,
                loc.hasAltitude() ? loc.getAltitude() : null,
                null,
                "gps",
                ageMs
            );
        }
        return new CameraPoseMath.FramePoseSnapshot(
            activeFacing,
            headingDeg,
            pitchDeg,
            rollDeg,
            angularVel,
            locFix
        );
    }

    private int readDisplaySurfaceRotation() {
        Display display = activity.getDisplay();
        return display != null ? display.getRotation() : Surface.ROTATION_0;
    }

    private static int surfaceRotationToDegrees(int surfaceRotation) {
        return switch (surfaceRotation) {
            case Surface.ROTATION_90 -> 90;
            case Surface.ROTATION_180 -> 180;
            case Surface.ROTATION_270 -> 270;
            default -> 0;
        };
    }

    private record EncodedJpeg(byte[] bytes, int width, int height) {}

    private static EncodedJpeg encodeJpeg(YuvSnapshot snap) {
        YuvImage yuv = new YuvImage(snap.nv21, ImageFormat.NV21, snap.width, snap.height, null);
        ByteArrayOutputStream rawOut = new ByteArrayOutputStream();
        if (!yuv.compressToJpeg(new Rect(0, 0, snap.width, snap.height), JPEG_QUALITY, rawOut)) {
            return null;
        }
        byte[] rawBytes = rawOut.toByteArray();
        boolean needsTransform = snap.rotationDegrees != 0 || snap.width > JPEG_MAX_WIDTH;
        if (!needsTransform) {
            return new EncodedJpeg(rawBytes, snap.width, snap.height);
        }
        Bitmap decoded = BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.length);
        if (decoded == null) return null;
        Bitmap transformed = decoded;
        try {
            Matrix matrix = new Matrix();
            if (snap.rotationDegrees != 0) matrix.postRotate(snap.rotationDegrees);
            int uprightWidth = (snap.rotationDegrees == 90 || snap.rotationDegrees == 270)
                ? decoded.getHeight()
                : decoded.getWidth();
            if (uprightWidth > JPEG_MAX_WIDTH) {
                float scale = (float) JPEG_MAX_WIDTH / (float) uprightWidth;
                matrix.postScale(scale, scale);
            }
            transformed = Bitmap.createBitmap(decoded, 0, 0, decoded.getWidth(), decoded.getHeight(), matrix, true);
            ByteArrayOutputStream finalOut = new ByteArrayOutputStream();
            transformed.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, finalOut);
            return new EncodedJpeg(finalOut.toByteArray(), transformed.getWidth(), transformed.getHeight());
        } finally {
            if (transformed != decoded) transformed.recycle();
            decoded.recycle();
        }
    }

    static int nv21Size(int width, int height) {
        return width * height + (width * height) / 2;
    }

    private static void copyToNv21(ImageProxy image, byte[] out) {
        ImageProxy.PlaneProxy[] planes = image.getPlanes();
        ImageProxy.PlaneProxy yPlane = planes[0];
        ImageProxy.PlaneProxy uPlane = planes.length < 3 ? null : planes[1];
        ImageProxy.PlaneProxy vPlane = planes.length < 3 ? null : planes[2];
        copyYuv420ToNv21(
            image.getWidth(),
            image.getHeight(),
            yPlane.getBuffer(),
            yPlane.getRowStride(),
            yPlane.getPixelStride(),
            uPlane == null ? null : uPlane.getBuffer(),
            uPlane == null ? 0 : uPlane.getRowStride(),
            uPlane == null ? 1 : uPlane.getPixelStride(),
            vPlane == null ? null : vPlane.getBuffer(),
            vPlane == null ? 0 : vPlane.getRowStride(),
            vPlane == null ? 1 : vPlane.getPixelStride(),
            out
        );
    }

    /** Fills every byte of {@code out}, so a reused buffer never keeps pixels from an older frame. */
    static void copyYuv420ToNv21(
        int width,
        int height,
        ByteBuffer ySrc,
        int yRowStride,
        int yPixelStride,
        ByteBuffer uSrc,
        int uRowStride,
        int uPixelStride,
        ByteBuffer vSrc,
        int vRowStride,
        int vPixelStride,
        byte[] out
    ) {
        int ySize = width * height;
        for (int row = 0; row < height; row++) {
            copyRow(ySrc, row * yRowStride, yPixelStride, out, row * width, 1, width, (byte) 0);
        }
        int chromaWidth = width / 2;
        for (int row = 0; row < height / 2; row++) {
            int dst = ySize + row * chromaWidth * 2;
            copyRow(vSrc, row * vRowStride, vPixelStride, out, dst, 2, chromaWidth, (byte) 128);
            copyRow(uSrc, row * uRowStride, uPixelStride, out, dst + 1, 2, chromaWidth, (byte) 128);
        }
    }

    private static void copyRow(
        ByteBuffer src,
        int srcOffset,
        int srcStep,
        byte[] dst,
        int dstOffset,
        int dstStep,
        int count,
        byte fillValue
    ) {
        int start = src == null ? 0 : src.position() + srcOffset;
        int limit = src == null ? 0 : src.limit();
        if (srcStep == 1 && dstStep == 1 && start + count <= limit) {
            ByteBuffer row = src.duplicate();
            row.position(start);
            row.get(dst, dstOffset, count);
            return;
        }
        for (int i = 0; i < count; i++) {
            int index = start + i * srcStep;
            dst[dstOffset + i * dstStep] = index < limit ? src.get(index) : fillValue;
        }
    }

    private void maybePushWebRtcVideoFrame(@NonNull ImageProxy image, long now) {
        VideoFrameSink sink = videoSink;
        if (sink == null || !sink.isAcceptingFrames()) return;
        if (!shouldPushVideoFrame(now, lastVideoFrameElapsedMs)) return;

        int width = image.getWidth();
        int height = image.getHeight();
        ImageProxy.PlaneProxy[] planes = image.getPlanes();
        if (width <= 0 || height <= 0 || planes.length < 3) return;

        lastVideoFrameElapsedMs = now;
        JavaI420Buffer i420 = null;
        VideoFrame frame = null;
        try {
            i420 = JavaI420Buffer.allocate(width, height);
            ImageProxy.PlaneProxy yPlane = planes[0];
            ImageProxy.PlaneProxy uPlane = planes[1];
            ImageProxy.PlaneProxy vPlane = planes[2];
            copyYuv420888PlanesToI420(
                width,
                height,
                yPlane.getBuffer(),
                yPlane.getRowStride(),
                yPlane.getPixelStride(),
                uPlane.getBuffer(),
                uPlane.getRowStride(),
                uPlane.getPixelStride(),
                vPlane.getBuffer(),
                vPlane.getRowStride(),
                vPlane.getPixelStride(),
                i420.getDataY(),
                i420.getStrideY(),
                i420.getDataU(),
                i420.getStrideU(),
                i420.getDataV(),
                i420.getStrideV()
            );
            int rotation = normalizeVideoRotation(image.getImageInfo().getRotationDegrees());
            VideoFrame.Buffer shown = i420;
            if (width > LIVE_ANALYSIS.getWidth()) {
                // Larger frames are for the face detector. The call keeps its usual size.
                shown = i420.cropAndScale(0, 0, width, height,
                    LIVE_ANALYSIS.getWidth(), LIVE_ANALYSIS.getWidth() * height / width);
                i420.release();
            }
            i420 = null;
            frame = new VideoFrame(shown, rotation, SystemClock.elapsedRealtimeNanos());
            sink.pushVideoFrame(frame);
        } catch (RuntimeException ignored) {
            // Never let a transient WebRTC video frame error disrupt the HTTP frame-ring path.
        } finally {
            if (frame != null) {
                frame.release();
            } else if (i420 != null) {
                i420.release();
            }
        }
    }

    static boolean shouldPushVideoFrame(long nowMs, long lastVideoFrameMs) {
        return lastVideoFrameMs <= 0L || (nowMs - lastVideoFrameMs) >= MIN_VIDEO_FRAME_INTERVAL_MS;
    }

    static int normalizeVideoRotation(int degrees) {
        int normalized = Math.floorMod(degrees, 360);
        return switch (normalized) {
            case 90, 180, 270 -> normalized;
            default -> 0;
        };
    }

    static void copyYuv420888PlanesToI420(
        int width,
        int height,
        ByteBuffer ySrc,
        int yRowStride,
        int yPixelStride,
        ByteBuffer uSrc,
        int uRowStride,
        int uPixelStride,
        ByteBuffer vSrc,
        int vRowStride,
        int vPixelStride,
        ByteBuffer yDst,
        int dstStrideY,
        ByteBuffer uDst,
        int dstStrideU,
        ByteBuffer vDst,
        int dstStrideV
    ) {
        int chromaWidth = (width + 1) / 2;
        int chromaHeight = (height + 1) / 2;
        copyPlane(ySrc, yRowStride, yPixelStride, yDst, dstStrideY, width, height, (byte) 0);
        copyPlane(uSrc, uRowStride, uPixelStride, uDst, dstStrideU, chromaWidth, chromaHeight, (byte) 128);
        copyPlane(vSrc, vRowStride, vPixelStride, vDst, dstStrideV, chromaWidth, chromaHeight, (byte) 128);
    }

    private static void copyPlane(
        ByteBuffer src,
        int srcRowStride,
        int srcPixelStride,
        ByteBuffer dst,
        int dstStride,
        int planeWidth,
        int planeHeight,
        byte fillValue
    ) {
        ByteBuffer srcDup = src.duplicate();
        ByteBuffer dstDup = dst.duplicate();
        int srcBase = srcDup.position();
        int srcLimit = srcDup.limit();
        int dstBase = dstDup.position();

        if (srcPixelStride == 1) {
            for (int row = 0; row < planeHeight; row++) {
                int srcRow = srcBase + row * srcRowStride;
                int dstRow = dstBase + row * dstStride;
                int available = Math.max(0, srcLimit - srcRow);
                int copyLen = Math.min(planeWidth, available);
                if (copyLen > 0) {
                    srcDup.limit(srcLimit);
                    srcDup.position(srcRow);
                    srcDup.limit(srcRow + copyLen);
                    dstDup.position(dstRow);
                    dstDup.put(srcDup);
                }
                for (int col = copyLen; col < planeWidth; col++) {
                    dstDup.put(dstRow + col, fillValue);
                }
            }
            return;
        }

        for (int row = 0; row < planeHeight; row++) {
            int srcRow = srcBase + row * srcRowStride;
            int dstRow = dstBase + row * dstStride;
            for (int col = 0; col < planeWidth; col++) {
                int idx = srcRow + col * srcPixelStride;
                dstDup.put(dstRow + col, idx < srcLimit ? srcDup.get(idx) : fillValue);
            }
        }
    }

    private boolean uploadFrame(
        long atMs,
        EncodedJpeg jpeg,
        CameraFrameFilter.LumaPlane luma,
        CameraPoseMath.FramePoseSnapshot pose,
        long locationVersion
    ) {
        if (closed.get() || terminalCallbackSent.get()) return false;
        byte[] payload = new byte[luma.data().length + jpeg.bytes.length];
        System.arraycopy(luma.data(), 0, payload, 0, luma.data().length);
        System.arraycopy(jpeg.bytes, 0, payload, luma.data().length, jpeg.bytes.length);

        String url = device.origin().replaceAll("/$", "")
            + "/v1/sessions/" + SecureCredentialPlugin.encodePathComponent(sessionId) + "/camera";
        Request.Builder req = new Request.Builder()
            .url(url)
            .header("Authorization", "Bearer " + device.credential())
            .header("X-Connection-Epoch", String.valueOf(connectionEpoch))
            .header("X-Camera-Id", cameraId)
            .header("X-Location-Generation", String.valueOf(locationVersion))
            .header("X-Frame-At-Ms", String.valueOf(atMs))
            .header("X-Frame-Size", jpeg.width + "x" + jpeg.height)
            .header("X-Luma-Size", luma.width() + "x" + luma.height())
            .post(RequestBody.create(payload, OCTET_STREAM));
        if (pose != null) {
            JSONObject poseJson = CameraPoseMath.toPoseJson(pose);
            if (poseJson.length() > 0) {
                req.header("X-Camera-Pose", poseJson.toString());
            }
        }
        okhttp3.Call call = UPLOAD_CLIENT.newCall(req.build());
        if (pose != null && pose.location() != null) locationUpload = call;
        try {
            if (locationVersion != locationGeneration) return true;
            return executeUpload(call);
        } finally {
            locationUpload = null;
        }
    }

    private boolean executeUpload(okhttp3.Call call) {
        try (Response response = call.execute()) {
            if (closed.get() || terminalCallbackSent.get()) return false;
            int code = response.code();
            if (code >= 200 && code < 300) {
                consecutiveUploadRejections = 0;
                return true;
            }
            if (code == 409 || code == 404 || code == 403 || code == 401) {
                if (terminalCallbackSent.compareAndSet(false, true)) {
                    if (videoSink != null) videoSink.onCameraStopped(this);
                    callbacks.onStoppedByServer("server_stopped");
                }
                return false;
            }
            if (++consecutiveUploadRejections >= MAX_CONSECUTIVE_UPLOAD_REJECTIONS) {
                if (terminalCallbackSent.compareAndSet(false, true)) {
                    if (videoSink != null) videoSink.onCameraStopped(this);
                    callbacks.onError("Camera upload rejected (HTTP " + code + ")");
                }
                return false;
            }
            return true;
        } catch (IOException ignored) {
            // Transient tailnet blips drop one frame; next sharp frame uploads cleanly.
            return !closed.get() && !terminalCallbackSent.get();
        }
    }

    private boolean isFaceDetectDue(long nowMs) {
        return !closed.get()
            && !terminalCallbackSent.get()
            && !faceDetectInFlight.get()
            && (lastFaceDetectElapsedMs == 0L || nowMs - lastFaceDetectElapsedMs
                >= (photoWatch == null ? MIN_FACE_DETECT_INTERVAL_MS : PHOTO_FRAMING_INTERVAL_MS));
    }

    /**
     * Hands one frame to the face thread. At most one frame is in flight and newer frames are
     * skipped until it finishes, so slow devices lower the rate instead of queueing stale work.
     * {@code sharedNv21} is an existing copy of this frame, or null to fill the reusable buffer.
     */
    private void scheduleFaceDetect(
        ImageProxy image,
        byte[] sharedNv21,
        long atMs,
        long nowMs,
        long generation
    ) {
        if (closed.get() || terminalCallbackSent.get() || generation != bindGeneration) return;
        if (!faceDetectInFlight.compareAndSet(false, true)) return;
        lastFaceDetectElapsedMs = nowMs;
        try {
            long captureAgeMs = captureAgeMs(
                image.getImageInfo().getTimestamp(),
                SystemClock.elapsedRealtimeNanos(),
                System.nanoTime()
            );
            float[] sensorToBuffer = new float[9];
            image.getImageInfo().getSensorToBufferTransformMatrix().getValues(sensorToBuffer);
            OwnerTrackGate.Frame frame = new OwnerTrackGate.Frame(
                ++faceSequence,
                generation,
                System.currentTimeMillis() - captureAgeMs,
                nowMs - captureAgeMs,
                image.getWidth(),
                image.getHeight(),
                image.getImageInfo().getRotationDegrees(),
                sensorToBuffer
            );
            byte[] nv21 = sharedNv21 != null ? sharedNv21 : fillFaceBuffer(image);
            faceExecutor.execute(() -> {
                try {
                    if (photoWatch == null) detectFaces(nv21, frame, atMs);
                    else measureFraming(nv21, frame);
                } catch (Exception ignored) {
                    // Never disrupt live camera streaming on a transient face-detection error.
                } finally {
                    faceDetectInFlight.set(false);
                }
            });
        } catch (RuntimeException ignored) {
            faceDetectInFlight.set(false);
        }
    }

    private byte[] fillFaceBuffer(ImageProxy image) {
        int size = nv21Size(image.getWidth(), image.getHeight());
        byte[] buffer = faceBuffer;
        if (buffer == null || buffer.length != size) {
            buffer = new byte[size];
            faceBuffer = buffer;
        }
        copyToNv21(image, buffer);
        return buffer;
    }

    private void detectFaces(byte[] nv21, OwnerTrackGate.Frame frame, long atMs) throws JSONException {
        if (!isCurrentSource(frame.generation())) return;
        if (cadenceGeneration != frame.generation()) {
            cadenceGeneration = frame.generation();
            faceCadence = new OwnerFaceCadence();
        }
        OwnerFaceIdentityDetector.IdentityHintResult result = faceDetector.detectNv21(
            nv21, frame.width(), frame.height(), frame.rotationDegrees(), atMs, faceCadence
        );
        if (result == null) {
            // A timed-out detector may still be reading this buffer, so never refill it.
            faceBuffer = null;
            return;
        }
        if (!isCurrentSource(frame.generation())) return;

        ownerTrackGate.register(frame);
        if (result.faceCount() == 0) revokeOwnerTrack();
        callbacks.onIdentityHint(identityHintEvent(result, cameraId, frame));
    }

    private void measureFraming(byte[] nv21, OwnerTrackGate.Frame frame) throws Exception {
        if (framingDetector == null) framingDetector = FaceDetection.getClient(new FaceDetectorOptions.Builder()
            .setPerformanceMode(FaceDetectorOptions.PERFORMANCE_MODE_FAST).setMinFaceSize(0.05f).build());
        List<Face> found;
        try {
            found = Tasks.await(framingDetector.process(InputImage.fromByteArray(nv21, frame.width(), frame.height(),
                frame.rotationDegrees(), InputImage.IMAGE_FORMAT_NV21)), 2, TimeUnit.SECONDS);
        } catch (TimeoutException slow) {
            // It may still be reading this buffer, so never refill it.
            faceBuffer = null;
            return;
        }
        boolean portrait = frame.rotationDegrees() % 180 != 0;
        double width = portrait ? frame.height() : frame.width(), height = portrait ? frame.width() : frame.height();
        var faces = PhotoFraming.posing(found.stream().map(Face::getBoundingBox)
            .map(box -> new OwnerFaceIdentityDetector.NormalizedBox(
                box.left / width, box.top / height, box.right / width, box.bottom / height)).toList());
        Double[] light = PhotoFraming.light(nv21, frame.width(), frame.height(), frame.rotationDegrees(), faces);
        activity.runOnUiThread(() -> {
            PhotoWatch watch = photoWatch;
            if (watch == null || !isCurrentSource(frame.generation())) return;
            frameRotation = frame.rotationDegrees();
            watch.onFraming(new PhotoFraming("user".equals(facing) ? "front" : "rear", zoom(null), portrait, faces,
                level, light[0], light[1]));
        });
    }

    private boolean isCurrentSource(long generation) {
        return !closed.get() && !terminalCallbackSent.get() && generation == bindGeneration;
    }

    static JSONObject identityHintEvent(
        OwnerFaceIdentityDetector.IdentityHintResult result,
        String cameraId,
        OwnerTrackGate.Frame frame
    ) throws JSONException {
        return result.toJsonObject(cameraId)
            .put("sequence", frame.sequence())
            .put("capturedAtMs", frame.capturedAtMs())
            .put("generation", frame.generation());
    }

    /** CameraX may report elapsed realtime or monotonic time. Never refresh an invalid timestamp. */
    static long captureAgeMs(long timestampNanos, long elapsedRealtimeNanos, long monotonicNanos) {
        if (timestampNanos <= 0L) return OwnerTrackGate.TRACK_TTL_MS;
        long elapsedAge = elapsedRealtimeNanos - timestampNanos;
        long monotonicAge = monotonicNanos - timestampNanos;
        long age = monotonicAge >= 0L ? monotonicAge : elapsedAge;
        return age < 0L ? OwnerTrackGate.TRACK_TTL_MS : TimeUnit.NANOSECONDS.toMillis(age);
    }

    /** Resolves a track from the web layer against the native record of the frame it names. */
    OwnerTrackGate.Decision resolveOwnerTrack(String requestedId, OwnerTrackGate.Request request) {
        if (!isActiveCamera(requestedId)) return OwnerTrackGate.Decision.IGNORED;
        return ownerTrackGate.resolve(request, bindGeneration, SystemClock.elapsedRealtime());
    }

    /** Withdraws the shown track and any match still in progress. */
    void revokeOwnerTrack() {
        ownerTrackGate.clearThroughLatest();
        callbacks.onOwnerTrackLost();
    }

    boolean isActiveCamera(String requestedId) {
        return cameraId.equals(requestedId) && !closed.get() && !terminalCallbackSent.get();
    }

    private Request.Builder identityRequest(String endpoint) {
        String url = device.origin().replaceAll("/$", "")
            + "/v1/sessions/" + SecureCredentialPlugin.encodePathComponent(sessionId)
            + "/camera/" + endpoint;
        return new Request.Builder()
            .url(url)
            .header("Authorization", "Bearer " + device.credential())
            .header("X-Connection-Epoch", String.valueOf(connectionEpoch))
            .header("X-Camera-Id", cameraId);
    }

    JSONObject loadOwnerProfile(OkHttpClient client, String requestedId) throws IOException, JSONException {
        if (!isActiveCamera(requestedId)) return null;
        Request request = identityRequest("owner-profile")
            .header("Cache-Control", "no-store")
            .get()
            .build();
        try (Response response = client.newCall(request).execute()) {
            if (!response.isSuccessful() || response.body() == null) {
                throw new IOException("Owner profile unavailable");
            }
            JSONObject result = new JSONObject(SecureCredentialPlugin.readBoundedResponse(
                response.body().byteStream(), response.body().contentLength(), 256 * 1024
            ));
            Object profile = result.get("profile");
            if (profile == JSONObject.NULL || !isActiveCamera(requestedId)) return null;
            if (!(profile instanceof JSONObject)) throw new IOException("Invalid owner profile");
            String revision = result.optString("revision", "");
            if (!revision.matches("[A-Za-z0-9-]+")) return null;
            return new JSONObject().put("profile", profile).put("revision", revision);
        }
    }

    enum HintResult { ACCEPTED, DENIED, UNDELIVERED }

    HintResult postIdentityHint(byte[] hintJsonBytes, String revision) {
        return postIdentityHint(UPLOAD_CLIENT, hintJsonBytes, revision);
    }

    HintResult postIdentityHint(OkHttpClient client, byte[] hintJsonBytes, String revision) {
        if (closed.get() || terminalCallbackSent.get()
                || hintJsonBytes == null || hintJsonBytes.length == 0
                || hintJsonBytes.length > MAX_IDENTITY_HINT_BYTES) {
            return HintResult.UNDELIVERED;
        }
        if (!identityHintPostInFlight.compareAndSet(false, true)) {
            return HintResult.UNDELIVERED;
        }
        try {
            Request.Builder builder = identityRequest("identity-hint");
            if (revision != null) {
                if (!revision.matches("[A-Za-z0-9-]+")) return HintResult.UNDELIVERED;
                builder.header("X-Owner-Revision", revision);
            }
            Request req = builder
                .post(RequestBody.create(hintJsonBytes, APPLICATION_JSON))
                .build();
            try (Response response = client.newCall(req).execute()) {
                if (response.code() == 401 || response.code() == 403) return HintResult.DENIED;
                boolean delivered = response.isSuccessful() && response.body() != null
                    && Boolean.TRUE.equals(new JSONObject(response.body().string()).opt("delivered"))
                    && !closed.get() && !terminalCallbackSent.get();
                return delivered ? HintResult.ACCEPTED : HintResult.UNDELIVERED;
            }
        } catch (IOException | JSONException ignored) {
            return HintResult.UNDELIVERED;
        } finally {
            identityHintPostInFlight.set(false);
        }
    }

    private void sendCameraControl(Long revokedGeneration) {
        String url = device.origin().replaceAll("/$", "")
            + "/v1/sessions/" + SecureCredentialPlugin.encodePathComponent(sessionId) + "/camera";
        Request.Builder builder = new Request.Builder()
            .url(url)
            .header("Authorization", "Bearer " + device.credential())
            .header("X-Connection-Epoch", String.valueOf(connectionEpoch))
            .header("X-Camera-Id", cameraId);
        Request req = revokedGeneration == null ? builder.delete().build()
            : builder.header("X-Location-Generation", revokedGeneration.toString())
                .patch(RequestBody.create(new byte[0], OCTET_STREAM)).build();
        try (Response ignored = UPLOAD_CLIENT.newCall(req).execute()) {
            // Best-effort stop signal; daemon also closes camera on connection loss or timeout.
        } catch (IOException ignored) {}
    }
}
