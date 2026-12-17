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
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Size;
import android.view.Display;
import android.view.Surface;
import androidx.annotation.NonNull;
import androidx.camera.core.CameraSelector;
import androidx.camera.core.ImageAnalysis;
import androidx.camera.core.ImageProxy;
import androidx.camera.core.Preview;
import androidx.camera.core.resolutionselector.ResolutionSelector;
import androidx.camera.core.resolutionselector.ResolutionStrategy;
import androidx.camera.lifecycle.ProcessCameraProvider;
import androidx.camera.view.PreviewView;
import androidx.core.content.ContextCompat;
import androidx.lifecycle.LifecycleOwner;
import com.google.common.util.concurrent.ListenableFuture;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONObject;

/**
 * Owns CameraX (~4 fps), SensorManager IMU orientation/gyroscope, foreground fused GPS,
 * on-device luma+IMU filtering, optional dev trace recording, and single-flight uploads to
 * {@code /v1/sessions/:id/camera}. All raw frames and coordinates stay in RAM (unless the
 * user explicitly opted into the local dev trace recorder).
 */
final class LiveCameraSession {
    interface Callbacks {
        void onStoppedByServer(String reason);
        void onError(String message);
    }

    private static final long MIN_FRAME_INTERVAL_MS = 230L; // ~4 fps target
    private static final int LUMA_TARGET_WIDTH = 160;
    private static final int JPEG_MAX_WIDTH = 640;
    private static final int JPEG_QUALITY = 78;
    private static final MediaType OCTET_STREAM = MediaType.get("application/octet-stream");
    private static final OkHttpClient UPLOAD_CLIENT = new OkHttpClient.Builder()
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
        CameraPoseMath.FramePoseSnapshot pose
    ) {}

    private final Activity activity;
    private final LifecycleOwner lifecycleOwner;
    private final PreviewView previewView;
    private final SecureCredentialPlugin.DeviceConfig device;
    private final String sessionId;
    private final int connectionEpoch;
    private final String cameraId;
    private final Callbacks callbacks;
    private final CameraTraceRecorder traceRecorder;

    private final ExecutorService analysisExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService uploadExecutor = Executors.newSingleThreadExecutor();
    private final CameraFrameFilter<YuvSnapshot> frameFilter = new CameraFrameFilter<>();
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private final AtomicBoolean uploadInFlight = new AtomicBoolean(false);

    private volatile String facing;
    private volatile long firstFrameElapsedMs = -1L;
    private volatile long lastSampleElapsedMs = 0L;
    private ProcessCameraProvider cameraProvider;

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

    private final LocationListener locationListener = location -> {
        if (!closed.get() && location != null) lastLocation = location;
    };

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
        this.activity = activity;
        this.lifecycleOwner = lifecycleOwner;
        this.previewView = previewView;
        this.device = device;
        this.sessionId = sessionId;
        this.connectionEpoch = connectionEpoch;
        this.cameraId = cameraId;
        this.facing = "user".equals(initialFacing) ? "user" : "environment";
        this.callbacks = callbacks;
        CameraTraceRecorder rec = null;
        if (recordTrace) {
            try {
                rec = CameraTraceRecorder.create(activity);
            } catch (IOException ignored) {}
        }
        this.traceRecorder = rec;
    }

    String cameraId() { return cameraId; }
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
                if (onReady != null) onReady.run();
            } catch (Exception error) {
                callbacks.onError("Unable to open camera: " + error.getMessage());
            }
        }, ContextCompat.getMainExecutor(activity));
    }

    void switchFacing(String nextFacing) {
        if (closed.get()) return;
        String normalized = "user".equals(nextFacing) ? "user" : "environment";
        if (normalized.equals(facing)) return;
        facing = normalized;
        synchronized (frameFilter) {
            frameFilter.reset();
        }
        if (cameraProvider != null) {
            try {
                bindUseCases();
            } catch (Exception error) {
                callbacks.onError("Unable to switch camera: " + error.getMessage());
            }
        }
    }

    String stop(boolean notifyServer) {
        if (!closed.compareAndSet(false, true)) return null;
        stopSensorsAndLocation();
        if (cameraProvider != null) {
            try {
                cameraProvider.unbindAll();
            } catch (RuntimeException ignored) {}
            cameraProvider = null;
        }
        String traceDir = traceRecorder != null ? traceRecorder.closeAndGetPath() : null;
        if (notifyServer) {
            uploadExecutor.execute(this::sendDeleteToServer);
        }
        analysisExecutor.shutdown();
        uploadExecutor.shutdown();
        return traceDir;
    }

    private void bindUseCases() {
        ProcessCameraProvider provider = cameraProvider;
        if (provider == null || closed.get()) return;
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

        Preview preview = new Preview.Builder().build();
        preview.setSurfaceProvider(previewView.getSurfaceProvider());

        ResolutionSelector resolutionSelector = new ResolutionSelector.Builder()
            .setResolutionStrategy(new ResolutionStrategy(
                new Size(640, 480),
                ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER
            ))
            .build();
        ImageAnalysis analysis = new ImageAnalysis.Builder()
            .setResolutionSelector(resolutionSelector)
            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
            .build();
        analysis.setAnalyzer(analysisExecutor, this::analyzeImage);

        provider.bindToLifecycle(lifecycleOwner, selector, preview, analysis);
    }

    private static boolean hasCamera(ProcessCameraProvider provider, CameraSelector selector) {
        try {
            return provider.hasCamera(selector);
        } catch (Exception ignored) {
            return false;
        }
    }

    private void startSensorsAndLocation() {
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
        startForegroundLocation();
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
        if (Build.VERSION.SDK_INT >= 31 && locationManager.isProviderEnabled(LocationManager.FUSED_PROVIDER)) {
            provider = LocationManager.FUSED_PROVIDER;
        } else if (fine && locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
            provider = LocationManager.GPS_PROVIDER;
        } else if (locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
            provider = LocationManager.NETWORK_PROVIDER;
        }
        if (provider == null) return;
        try {
            Location cached = locationManager.getLastKnownLocation(provider);
            if (cached != null) lastLocation = cached;
            locationManager.requestLocationUpdates(provider, 1_000L, 1.0f, locationListener, Looper.getMainLooper());
        } catch (SecurityException | IllegalArgumentException ignored) {}
    }

    private void stopSensorsAndLocation() {
        if (sensorManager != null) {
            sensorManager.unregisterListener(sensorListener);
            sensorManager = null;
        }
        if (locationManager != null) {
            try {
                locationManager.removeUpdates(locationListener);
            } catch (SecurityException | IllegalArgumentException ignored) {}
            locationManager = null;
        }
        lastLocation = null;
    }

    private void analyzeImage(@NonNull ImageProxy image) {
        try {
            if (closed.get()) return;
            long now = SystemClock.elapsedRealtime();
            if (lastSampleElapsedMs > 0 && now - lastSampleElapsedMs < MIN_FRAME_INTERVAL_MS) return;
            lastSampleElapsedMs = now;
            if (firstFrameElapsedMs < 0) firstFrameElapsedMs = now;
            long atMs = Math.max(0L, now - firstFrameElapsedMs);

            int rotation = image.getImageInfo().getRotationDegrees();
            int width = image.getWidth();
            int height = image.getHeight();
            ImageProxy.PlaneProxy[] planes = image.getPlanes();
            if (planes.length < 1) return;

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

            CameraPoseMath.FramePoseSnapshot pose = capturePoseSnapshot();

            // Record every sampled frame into opt-in dev trace (even frames dropped by change filter)
            // so Mac offline replay sees the true 4 fps walk + IMU noise.
            byte[] nv21 = yuv420ToNv21(image, yBytes);
            YuvSnapshot snapshot = new YuvSnapshot(nv21, width, height, rotation, pose);

            if (traceRecorder != null) {
                EncodedJpeg recorded = encodeJpeg(snapshot);
                if (recorded != null) {
                    traceRecorder.record(atMs, recorded.bytes, CameraPoseMath.toPoseTrackJsonLine(atMs, pose));
                }
            }

            CameraFrameFilter.Kept<YuvSnapshot> kept;
            synchronized (frameFilter) {
                kept = frameFilter.offer(snapshot, luma, atMs, pose.angularVelDegPerSec());
            }
            if (kept == null || closed.get()) return;
            if (!uploadInFlight.compareAndSet(false, true)) return;

            CameraFrameFilter.Kept<YuvSnapshot> toUpload = kept;
            try {
                uploadExecutor.execute(() -> {
                    try {
                        if (closed.get()) return;
                        EncodedJpeg encoded = encodeJpeg(toUpload.payload());
                        if (encoded == null || closed.get()) return;
                        uploadFrame(toUpload.atMs(), encoded, toUpload.luma(), toUpload.payload().pose());
                    } finally {
                        uploadInFlight.set(false);
                    }
                });
            } catch (RejectedExecutionException ignored) {
                uploadInFlight.set(false);
            }
        } catch (RuntimeException ignored) {
            // Skip malformed camera buffer without killing the session.
        } finally {
            image.close();
        }
    }

    private CameraPoseMath.FramePoseSnapshot capturePoseSnapshot() {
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
        String activeFacing = facing;
        Double headingDeg = null;
        Double pitchDeg = null;
        Double rollDeg = null;
        if (mat != null) {
            CameraPoseMath.Orientation orient = CameraPoseMath.fromRotationMatrix(
                mat,
                displayRotationDegrees(),
                activeFacing
            );
            headingDeg = orient.headingDeg();
            pitchDeg = orient.pitchDeg();
            rollDeg = orient.rollDeg();
        }
        CameraPoseMath.LocationFix locFix = null;
        Location loc = lastLocation;
        if (loc != null) {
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

    private int displayRotationDegrees() {
        Display display = Build.VERSION.SDK_INT >= 30
            ? activity.getDisplay()
            : activity.getWindowManager().getDefaultDisplay();
        if (display == null) return 0;
        return switch (display.getRotation()) {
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

    private static byte[] yuv420ToNv21(ImageProxy image, byte[] yBytes) {
        int width = image.getWidth();
        int height = image.getHeight();
        int ySize = width * height;
        int uvSize = ySize / 2;
        byte[] nv21 = new byte[ySize + uvSize];

        ImageProxy.PlaneProxy yPlane = image.getPlanes()[0];
        int yRowStride = yPlane.getRowStride();
        int yPixelStride = yPlane.getPixelStride();
        int pos = 0;
        for (int row = 0; row < height; row++) {
            int rowStart = row * yRowStride;
            for (int col = 0; col < width; col++) {
                int idx = rowStart + col * yPixelStride;
                nv21[pos++] = idx < yBytes.length ? yBytes[idx] : 0;
            }
        }

        if (image.getPlanes().length < 3) return nv21;
        ImageProxy.PlaneProxy uPlane = image.getPlanes()[1];
        ImageProxy.PlaneProxy vPlane = image.getPlanes()[2];
        ByteBuffer uBuf = uPlane.getBuffer().duplicate();
        ByteBuffer vBuf = vPlane.getBuffer().duplicate();
        int uBase = uBuf.position();
        int vBase = vBuf.position();
        int uLimit = uBuf.limit();
        int vLimit = vBuf.limit();
        int uRowStride = uPlane.getRowStride();
        int uPixelStride = uPlane.getPixelStride();
        int vRowStride = vPlane.getRowStride();
        int vPixelStride = vPlane.getPixelStride();
        int chromaHeight = height / 2;
        int chromaWidth = width / 2;
        for (int row = 0; row < chromaHeight; row++) {
            int uRow = uBase + row * uRowStride;
            int vRow = vBase + row * vRowStride;
            for (int col = 0; col < chromaWidth; col++) {
                int vIdx = vRow + col * vPixelStride;
                int uIdx = uRow + col * uPixelStride;
                nv21[pos++] = vIdx < vLimit ? vBuf.get(vIdx) : (byte) 128;
                nv21[pos++] = uIdx < uLimit ? uBuf.get(uIdx) : (byte) 128;
            }
        }
        return nv21;
    }

    private void uploadFrame(
        long atMs,
        EncodedJpeg jpeg,
        CameraFrameFilter.LumaPlane luma,
        CameraPoseMath.FramePoseSnapshot pose
    ) {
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
        try (Response response = UPLOAD_CLIENT.newCall(req.build()).execute()) {
            int code = response.code();
            if (code == 409 || code == 403 || code == 401) {
                callbacks.onStoppedByServer("server_stopped");
            }
        } catch (IOException ignored) {
            // Transient tailnet blips drop one frame; next sharp frame uploads cleanly.
        }
    }

    private void sendDeleteToServer() {
        String url = device.origin().replaceAll("/$", "")
            + "/v1/sessions/" + SecureCredentialPlugin.encodePathComponent(sessionId) + "/camera";
        Request req = new Request.Builder()
            .url(url)
            .header("Authorization", "Bearer " + device.credential())
            .header("X-Connection-Epoch", String.valueOf(connectionEpoch))
            .header("X-Camera-Id", cameraId)
            .delete()
            .build();
        try (Response ignored = UPLOAD_CLIENT.newCall(req).execute()) {
            // Best-effort stop signal; daemon also closes camera on connection loss or timeout.
        } catch (IOException ignored) {}
    }
}
