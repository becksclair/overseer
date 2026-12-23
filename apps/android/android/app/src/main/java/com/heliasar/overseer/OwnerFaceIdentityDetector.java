package com.heliasar.overseer;

import android.graphics.PointF;
import android.graphics.Rect;
import com.google.android.gms.tasks.Tasks;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.face.Face;
import com.google.mlkit.vision.face.FaceDetection;
import com.google.mlkit.vision.face.FaceDetector;
import com.google.mlkit.vision.face.FaceDetectorOptions;
import com.google.mlkit.vision.face.FaceLandmark;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Supplier;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * On-device face detector and 112x112 ArcFace/SFace similarity aligner for Android live
 * camera frames.
 *
 * <p>Most frames use a fast locator that only yields boxes. A slower verifier with landmarks runs
 * periodically, and whenever the located faces change, to produce aligned crops for local owner
 * matching. Classification is disabled.
 */
final class OwnerFaceIdentityDetector {
    static final int FACE_CROP_SIZE = 112;
    static final int FACE_CROP_PIXELS = FACE_CROP_SIZE * FACE_CROP_SIZE;
    static final int FACE_CROP_RGB_BYTES = FACE_CROP_PIXELS * 3;
    static final int MAX_WIRE_FACE_COUNT = 32;
    private static final long DETECT_TIMEOUT_MS = 2_000L;

    /** Standard ArcFace/SFace 112x112 five-point template (viewer-left eye first). */
    static final Point2[] ARCFACE_112_TEMPLATE = new Point2[] {
        new Point2(38.2946, 51.6963),
        new Point2(73.5318, 51.5014),
        new Point2(56.0252, 71.7366),
        new Point2(41.5493, 92.3655),
        new Point2(70.7299, 92.2041),
    };

    private static final char[] BASE64_ALPHABET =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".toCharArray();

    record Point2(double x, double y) {}

    record Affine2D(double a, double b, double tx, double c, double d, double ty) {}

    /** Canonical normalized [0, 1] face box matching `@overseer/camera-vision`'s `OwnerFaceBox`. */
    record NormalizedBox(double xMin, double yMin, double xMax, double yMax) {
        double area() {
            return Math.max(0.0, xMax - xMin) * Math.max(0.0, yMax - yMin);
        }

        double iou(NormalizedBox other) {
            double overlap = new NormalizedBox(
                Math.max(xMin, other.xMin),
                Math.max(yMin, other.yMin),
                Math.min(xMax, other.xMax),
                Math.min(yMax, other.yMax)
            ).area();
            double union = area() + other.area() - overlap;
            return union > 0.0 ? overlap / union : 0.0;
        }

        /** Reads a box inside [0, 1] with positive area, or returns null. */
        static NormalizedBox fromJson(JSONObject json) {
            if (json == null) return null;
            double xMin = readCoordinate(json, "xMin");
            double yMin = readCoordinate(json, "yMin");
            double xMax = readCoordinate(json, "xMax");
            double yMax = readCoordinate(json, "yMax");
            boolean valid = xMin >= 0.0 && yMin >= 0.0 && xMax <= 1.0 && yMax <= 1.0
                && xMax > xMin && yMax > yMin;
            return valid ? new NormalizedBox(xMin, yMin, xMax, yMax) : null;
        }

        private static double readCoordinate(JSONObject json, String key) {
            return json.opt(key) instanceof Number number ? number.doubleValue() : Double.NaN;
        }

        JSONObject toJsonObject() throws JSONException {
            JSONObject obj = new JSONObject();
            obj.put("xMin", round4(xMin));
            obj.put("yMin", round4(yMin));
            obj.put("xMax", round4(xMax));
            obj.put("yMax", round4(yMax));
            return obj;
        }
    }

    /** Upright pixel-space face detection input (decoupled from ML Kit types for JVM unit tests). */
    record DetectedFaceInput(
        double xMinPx,
        double yMinPx,
        double xMaxPx,
        double yMaxPx,
        Point2 subjectRightEye,
        Point2 subjectLeftEye,
        Point2 noseBase,
        Point2 mouthRight,
        Point2 mouthLeft
    ) {}

    /**
     * Faces located in one frame. Zero faces is an explicit loss. {@code cropsRgb112} is null when
     * the frame was only located, otherwise it aligns with {@code boxes}.
     */
    record IdentityHintResult(
        int faceCount,
        List<NormalizedBox> boxes,
        List<String> cropsRgb112,
        long atMs
    ) {
        JSONObject toJsonObject(String cameraId) throws JSONException {
            JSONObject obj = new JSONObject();
            if (cameraId != null && !cameraId.isEmpty()) {
                obj.put("cameraId", cameraId);
            }
            obj.put("faceCount", faceCount);
            JSONArray boxesArr = new JSONArray();
            for (NormalizedBox box : boxes) {
                boxesArr.put(box.toJsonObject());
            }
            obj.put("boxes", boxesArr);
            if (cropsRgb112 != null) {
                JSONArray cropsArr = new JSONArray();
                for (String crop : cropsRgb112) {
                    cropsArr.put(crop);
                }
                obj.put("cropsRgb112", cropsArr);
            }
            obj.put("atMs", Math.max(0L, atMs));
            return obj;
        }
    }

    private record ValidFace(NormalizedBox box, DetectedFaceInput input) {}

    private final Object detectorLock = new Object();
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private final Supplier<FaceDetector> verifierFactory;
    private final Supplier<FaceDetector> locatorFactory;
    private FaceDetector verifier;
    private FaceDetector locator;

    OwnerFaceIdentityDetector() {
        this(
            () -> createDetector(
                FaceDetectorOptions.PERFORMANCE_MODE_ACCURATE,
                FaceDetectorOptions.LANDMARK_MODE_ALL
            ),
            () -> createDetector(
                FaceDetectorOptions.PERFORMANCE_MODE_FAST,
                FaceDetectorOptions.LANDMARK_MODE_NONE
            )
        );
    }

    OwnerFaceIdentityDetector(
        Supplier<FaceDetector> verifierFactory,
        Supplier<FaceDetector> locatorFactory
    ) {
        this.verifierFactory = verifierFactory;
        this.locatorFactory = locatorFactory;
    }

    private static FaceDetector createDetector(int performanceMode, int landmarkMode) {
        FaceDetectorOptions options = new FaceDetectorOptions.Builder()
            .setPerformanceMode(performanceMode)
            .setLandmarkMode(landmarkMode)
            .setClassificationMode(FaceDetectorOptions.CLASSIFICATION_MODE_NONE)
            .setContourMode(FaceDetectorOptions.CONTOUR_MODE_NONE)
            .setMinFaceSize(0.1f)
            .build();
        return FaceDetection.getClient(options);
    }

    /** Finds faces in one frame. Returns null when detection failed, which is not a loss. */
    interface FaceFinder {
        List<DetectedFaceInput> find(boolean verify);
    }

    /**
     * Runs on-device ML Kit face detection on an NV21 frame. Must be called on a background thread
     * off the WebRTC capture thread. Returns null when detection failed or the detector closed.
     */
    IdentityHintResult detectNv21(
        byte[] nv21,
        int rawWidth,
        int rawHeight,
        int rotationDegrees,
        long atMs,
        OwnerFaceCadence cadence
    ) {
        if (closed.get() || nv21 == null || rawWidth <= 0 || rawHeight <= 0) return null;
        int rotation = normalizeRotationDegrees(rotationDegrees);
        IdentityHintResult result = detect(
            verify -> findFaces(verify, nv21, rawWidth, rawHeight, rotation),
            nv21, rawWidth, rawHeight, rotation, atMs, cadence
        );
        return closed.get() ? null : result;
    }

    /**
     * Locates faces cheaply and escalates the same frame to the verifier when verification is due or
     * the faces changed. The fast model can miss a face the accurate one finds, so a loss is only
     * reported once the verifier agrees.
     */
    static IdentityHintResult detect(
        FaceFinder finder,
        byte[] nv21,
        int rawWidth,
        int rawHeight,
        int rotationDegrees,
        long atMs,
        OwnerFaceCadence cadence
    ) {
        if (!cadence.verifyDue(atMs)) {
            IdentityHintResult located =
                evaluate(finder.find(false), null, rawWidth, rawHeight, rotationDegrees, atMs);
            if (located == null) return null;
            if (cadence.continues(located.boxes)) {
                cadence.located(located.boxes);
                return located;
            }
        }
        byte[] cropSource = cadence.cropsDue(atMs) ? nv21 : null;
        IdentityHintResult verified =
            evaluate(finder.find(true), cropSource, rawWidth, rawHeight, rotationDegrees, atMs);
        if (verified != null) {
            cadence.verified(verified.boxes, verified.cropsRgb112 != null, atMs);
        }
        return verified;
    }

    private List<DetectedFaceInput> findFaces(
        boolean verify,
        byte[] nv21,
        int rawWidth,
        int rawHeight,
        int rotationDegrees
    ) {
        FaceDetector activeDetector = verify ? ensureVerifier() : ensureLocator();
        if (activeDetector == null) return null;

        List<Face> mlFaces;
        try {
            InputImage image = InputImage.fromByteArray(
                nv21,
                rawWidth,
                rawHeight,
                rotationDegrees,
                InputImage.IMAGE_FORMAT_NV21
            );
            mlFaces = Tasks.await(activeDetector.process(image), DETECT_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (Exception ignored) {
            return null;
        }
        if (mlFaces == null) return null;

        List<DetectedFaceInput> inputs = new ArrayList<>(mlFaces.size());
        for (Face face : mlFaces) {
            Rect bounds = face.getBoundingBox();
            inputs.add(new DetectedFaceInput(
                bounds.left,
                bounds.top,
                bounds.right,
                bounds.bottom,
                landmarkPoint(face, FaceLandmark.RIGHT_EYE),
                landmarkPoint(face, FaceLandmark.LEFT_EYE),
                landmarkPoint(face, FaceLandmark.NOSE_BASE),
                landmarkPoint(face, FaceLandmark.MOUTH_RIGHT),
                landmarkPoint(face, FaceLandmark.MOUTH_LEFT)
            ));
        }
        return inputs;
    }

    void close() {
        closed.set(true);
        FaceDetector activeVerifier;
        FaceDetector activeLocator;
        synchronized (detectorLock) {
            activeVerifier = verifier;
            activeLocator = locator;
            verifier = null;
            locator = null;
        }
        closeQuietly(activeVerifier);
        closeQuietly(activeLocator);
    }

    FaceDetector ensureVerifier() {
        synchronized (detectorLock) {
            if (verifier == null) verifier = createWhileOpen(verifierFactory);
            return verifier;
        }
    }

    FaceDetector ensureLocator() {
        synchronized (detectorLock) {
            if (locator == null) locator = createWhileOpen(locatorFactory);
            return locator;
        }
    }

    private FaceDetector createWhileOpen(Supplier<FaceDetector> factory) {
        if (closed.get()) return null;
        FaceDetector created = factory.get();
        if (!closed.get()) return created;
        closeQuietly(created);
        return null;
    }

    private static void closeQuietly(FaceDetector detector) {
        if (detector == null) return;
        try {
            detector.close();
        } catch (RuntimeException ignored) {}
    }

    private static Point2 landmarkPoint(Face face, int type) {
        FaceLandmark landmark = face.getLandmark(type);
        if (landmark == null) return null;
        PointF pos = landmark.getPosition();
        if (pos == null || !Double.isFinite(pos.x) || !Double.isFinite(pos.y)) return null;
        return new Point2(pos.x, pos.y);
    }

    /**
     * Pure-Java evaluation, deterministic sorting, 5-keypoint similarity alignment, and bilinear
     * NV21 -> 112x112 RGB cropping. Returns {@code null} only for unusable input.
     */
    static IdentityHintResult evaluateAndAlignNv21(
        List<DetectedFaceInput> faces,
        byte[] nv21,
        int rawWidth,
        int rawHeight,
        int rotationDegrees,
        long atMs
    ) {
        return nv21 == null
            ? null
            : evaluate(faces, nv21, rawWidth, rawHeight, rotationDegrees, atMs);
    }

    /** Normalizes and orders located faces, aligning crops only when {@code cropSource} is set. */
    private static IdentityHintResult evaluate(
        List<DetectedFaceInput> faces,
        byte[] cropSource,
        int rawWidth,
        int rawHeight,
        int rotationDegrees,
        long atMs
    ) {
        if (faces == null || rawWidth <= 0 || rawHeight <= 0) return null;
        int normalizedRotation = normalizeRotationDegrees(rotationDegrees);
        int uprightWidth = (normalizedRotation == 90 || normalizedRotation == 270) ? rawHeight : rawWidth;
        int uprightHeight = (normalizedRotation == 90 || normalizedRotation == 270) ? rawWidth : rawHeight;

        List<ValidFace> valid = new ArrayList<>(faces.size());
        for (DetectedFaceInput face : faces) {
            if (face == null) continue;
            if (!Double.isFinite(face.xMinPx) || !Double.isFinite(face.yMinPx)
                    || !Double.isFinite(face.xMaxPx) || !Double.isFinite(face.yMaxPx)) {
                continue;
            }
            double xMin = clamp01(Math.min(face.xMinPx, face.xMaxPx) / uprightWidth);
            double yMin = clamp01(Math.min(face.yMinPx, face.yMaxPx) / uprightHeight);
            double xMax = clamp01(Math.max(face.xMinPx, face.xMaxPx) / uprightWidth);
            double yMax = clamp01(Math.max(face.yMinPx, face.yMaxPx) / uprightHeight);
            if (!(xMax > xMin) || !(yMax > yMin)) continue;
            valid.add(new ValidFace(new NormalizedBox(xMin, yMin, xMax, yMax), face));
        }

        // Deterministic ordering: largest normalized box area first, then xMin asc, then yMin asc.
        valid.sort((lhs, rhs) -> {
            int areaCmp = Double.compare(rhs.box.area(), lhs.box.area());
            if (areaCmp != 0) return areaCmp;
            int xCmp = Double.compare(lhs.box.xMin, rhs.box.xMin);
            if (xCmp != 0) return xCmp;
            return Double.compare(lhs.box.yMin, rhs.box.yMin);
        });

        List<NormalizedBox> sortedBoxes = new ArrayList<>(valid.size());
        for (ValidFace entry : valid) sortedBoxes.add(entry.box);

        // A crowd over the wire limit reports every face without crops. Matching a subset could
        // name the owner while silently hiding a competing face.
        boolean crop = cropSource != null && !valid.isEmpty() && valid.size() <= MAX_WIRE_FACE_COUNT;
        List<String> crops = crop
            ? alignCrops(valid, cropSource, rawWidth, rawHeight, normalizedRotation)
            : null;
        if (crop && crops == null) return null;
        return new IdentityHintResult(sortedBoxes.size(), sortedBoxes, crops, Math.max(0L, atMs));
    }

    private static List<String> alignCrops(
        List<ValidFace> faces,
        byte[] nv21,
        int rawWidth,
        int rawHeight,
        int normalizedRotation
    ) {
        int expectedMinLength = rawWidth * rawHeight + (rawWidth * rawHeight) / 2;
        if (nv21.length < expectedMinLength) return null;

        List<String> crops = new ArrayList<>(faces.size());
        for (ValidFace entry : faces) {
            String encodedCrop = "";
            try {
                Point2[] keypoints = resolveFiveKeypoints(entry.input);
                Affine2D affine = computeSimilarityTransform112(keypoints);
                byte[] rgb112 = warpNv21ToRgb112(nv21, rawWidth, rawHeight, normalizedRotation, affine);
                encodedCrop = encodeBase64(rgb112);
            } catch (IllegalArgumentException ignored) {
                // Isolate degenerate per-face alignment errors so remaining faces still match.
            }
            crops.add(encodedCrop);
        }
        return crops;
    }

    /**
     * Resolves the 5 ArcFace alignment keypoints in upright pixel coordinates (viewer-left eye
     * first), falling back to bounding-box proportions when any landmark is missing/occluded.
     */
    static Point2[] resolveFiveKeypoints(DetectedFaceInput face) {
        double minX = Math.min(face.xMinPx, face.xMaxPx);
        double maxX = Math.max(face.xMinPx, face.xMaxPx);
        double minY = Math.min(face.yMinPx, face.yMaxPx);
        double maxY = Math.max(face.yMinPx, face.yMaxPx);
        double bw = Math.max(1.0, maxX - minX);
        double bh = Math.max(1.0, maxY - minY);

        Point2 leftEye = isFinitePoint(face.subjectRightEye)
            ? face.subjectRightEye
            : new Point2(minX + 0.32 * bw, minY + 0.38 * bh);
        Point2 rightEye = isFinitePoint(face.subjectLeftEye)
            ? face.subjectLeftEye
            : new Point2(minX + 0.68 * bw, minY + 0.38 * bh);
        Point2 noseTip = isFinitePoint(face.noseBase)
            ? face.noseBase
            : new Point2(minX + 0.50 * bw, minY + 0.56 * bh);
        Point2 mouthLeft = isFinitePoint(face.mouthRight)
            ? face.mouthRight
            : new Point2(minX + 0.35 * bw, minY + 0.76 * bh);
        Point2 mouthRight = isFinitePoint(face.mouthLeft)
            ? face.mouthLeft
            : new Point2(minX + 0.65 * bw, minY + 0.76 * bh);

        // Preserve right-handed ArcFace template orientation: (rightEye - leftEye) x (nose - eyeMid) >= 0.
        double ex = rightEye.x - leftEye.x;
        double ey = rightEye.y - leftEye.y;
        double eyeMidX = (leftEye.x + rightEye.x) * 0.5;
        double eyeMidY = (leftEye.y + rightEye.y) * 0.5;
        double cross = ex * (noseTip.y - eyeMidY) - ey * (noseTip.x - eyeMidX);
        if (cross < 0.0) {
            Point2 tmp = leftEye;
            leftEye = rightEye;
            rightEye = tmp;
            ex = rightEye.x - leftEye.x;
            ey = rightEye.y - leftEye.y;
        }
        double mouthDot = (mouthRight.x - mouthLeft.x) * ex + (mouthRight.y - mouthLeft.y) * ey;
        if (mouthDot < 0.0) {
            Point2 tmp = mouthLeft;
            mouthLeft = mouthRight;
            mouthRight = tmp;
        }
        return new Point2[] { leftEye, rightEye, noseTip, mouthLeft, mouthRight };
    }

    /** Least-squares 2D similarity transform aligning 5 keypoints to `ARCFACE_112_TEMPLATE`. */
    static Affine2D computeSimilarityTransform112(Point2[] keypoints) {
        if (keypoints == null || keypoints.length < 2) {
            throw new IllegalArgumentException("At least two keypoints are required for alignment");
        }
        int count = Math.min(keypoints.length, ARCFACE_112_TEMPLATE.length);
        double sourceMeanX = 0.0;
        double sourceMeanY = 0.0;
        double targetMeanX = 0.0;
        double targetMeanY = 0.0;
        for (int i = 0; i < count; i++) {
            Point2 src = keypoints[i];
            Point2 dst = ARCFACE_112_TEMPLATE[i];
            if (!isFinitePoint(src)) {
                throw new IllegalArgumentException("Face keypoints must be finite");
            }
            sourceMeanX += src.x;
            sourceMeanY += src.y;
            targetMeanX += dst.x;
            targetMeanY += dst.y;
        }
        sourceMeanX /= count;
        sourceMeanY /= count;
        targetMeanX /= count;
        targetMeanY /= count;

        double denominator = 0.0;
        double uNumerator = 0.0;
        double vNumerator = 0.0;
        for (int i = 0; i < count; i++) {
            Point2 src = keypoints[i];
            Point2 dst = ARCFACE_112_TEMPLATE[i];
            double px = src.x - sourceMeanX;
            double py = src.y - sourceMeanY;
            double qx = dst.x - targetMeanX;
            double qy = dst.y - targetMeanY;
            denominator += px * px + py * py;
            uNumerator += px * qx + py * qy;
            vNumerator += px * qy - py * qx;
        }
        if (!(denominator > 1e-9)) {
            throw new IllegalArgumentException("Degenerate face keypoints");
        }

        double u = uNumerator / denominator;
        double v = vNumerator / denominator;
        return new Affine2D(
            u,
            -v,
            targetMeanX - (u * sourceMeanX - v * sourceMeanY),
            v,
            u,
            targetMeanY - (v * sourceMeanX + u * sourceMeanY)
        );
    }

    static Point2 applyAffine(Affine2D matrix, double x, double y) {
        return new Point2(
            matrix.a * x + matrix.b * y + matrix.tx,
            matrix.c * x + matrix.d * y + matrix.ty
        );
    }

    static Affine2D invertAffine(Affine2D matrix) {
        double det = matrix.a * matrix.d - matrix.b * matrix.c;
        if (Math.abs(det) < 1e-12) {
            throw new IllegalArgumentException("Affine matrix is not invertible");
        }
        return new Affine2D(
            matrix.d / det,
            -matrix.b / det,
            (matrix.b * matrix.ty - matrix.d * matrix.tx) / det,
            -matrix.c / det,
            matrix.a / det,
            (matrix.c * matrix.tx - matrix.a * matrix.ty) / det
        );
    }

    /**
     * Bilinear-warps an NV21 frame (rotated into upright space by {@code rotationDegrees}) into an
     * interleaved 112x112x3 RGB byte array (37,632 bytes). Out-of-bounds pixels sample as 0,
     * matching `@overseer/camera-vision`'s `warpFaceCrop112`.
     */
    static byte[] warpNv21ToRgb112(
        byte[] nv21,
        int rawWidth,
        int rawHeight,
        int rotationDegrees,
        Affine2D matrix
    ) {
        int expectedMinLength = rawWidth * rawHeight + (rawWidth * rawHeight) / 2;
        if (rawWidth <= 0 || rawHeight <= 0 || nv21.length < expectedMinLength) {
            throw new IllegalArgumentException("NV21 buffer is smaller than frame dimensions");
        }
        int normalizedRotation = normalizeRotationDegrees(rotationDegrees);
        int uprightWidth = (normalizedRotation == 90 || normalizedRotation == 270) ? rawHeight : rawWidth;
        int uprightHeight = (normalizedRotation == 90 || normalizedRotation == 270) ? rawWidth : rawHeight;
        Affine2D inverse = invertAffine(matrix);

        byte[] rgbOut = new byte[FACE_CROP_RGB_BYTES];
        int[] c00 = new int[3];
        int[] c01 = new int[3];
        int[] c10 = new int[3];
        int[] c11 = new int[3];

        for (int dy = 0; dy < FACE_CROP_SIZE; dy++) {
            for (int dx = 0; dx < FACE_CROP_SIZE; dx++) {
                double sx = inverse.a * dx + inverse.b * dy + inverse.tx;
                double sy = inverse.c * dx + inverse.d * dy + inverse.ty;
                int dstOffset = (dy * FACE_CROP_SIZE + dx) * 3;
                if (!Double.isFinite(sx) || !Double.isFinite(sy)
                        || sx < -1.0 || sy < -1.0
                        || sx > uprightWidth || sy > uprightHeight) {
                    continue;
                }
                int x0 = (int) Math.floor(sx);
                int y0 = (int) Math.floor(sy);
                double fx = sx - x0;
                double fy = sy - y0;
                double w00 = (1.0 - fx) * (1.0 - fy);
                double w01 = fx * (1.0 - fy);
                double w10 = (1.0 - fx) * fy;
                double w11 = fx * fy;

                sampleUprightNv21Rgb(nv21, rawWidth, rawHeight, uprightWidth, uprightHeight, normalizedRotation, x0, y0, c00);
                sampleUprightNv21Rgb(nv21, rawWidth, rawHeight, uprightWidth, uprightHeight, normalizedRotation, x0 + 1, y0, c01);
                sampleUprightNv21Rgb(nv21, rawWidth, rawHeight, uprightWidth, uprightHeight, normalizedRotation, x0, y0 + 1, c10);
                sampleUprightNv21Rgb(nv21, rawWidth, rawHeight, uprightWidth, uprightHeight, normalizedRotation, x0 + 1, y0 + 1, c11);

                for (int ch = 0; ch < 3; ch++) {
                    double blended =
                        w00 * c00[ch] + w01 * c01[ch] + w10 * c10[ch] + w11 * c11[ch];
                    rgbOut[dstOffset + ch] = (byte) clampByte((int) Math.round(blended));
                }
            }
        }
        return rgbOut;
    }

    private static void sampleUprightNv21Rgb(
        byte[] nv21,
        int rawWidth,
        int rawHeight,
        int uprightWidth,
        int uprightHeight,
        int rotationDegrees,
        int ux,
        int uy,
        int[] rgbOut
    ) {
        if (ux < 0 || uy < 0 || ux >= uprightWidth || uy >= uprightHeight) {
            rgbOut[0] = 0;
            rgbOut[1] = 0;
            rgbOut[2] = 0;
            return;
        }
        int rx;
        int ry;
        switch (rotationDegrees) {
            case 90 -> {
                rx = uy;
                ry = rawHeight - 1 - ux;
            }
            case 180 -> {
                rx = rawWidth - 1 - ux;
                ry = rawHeight - 1 - uy;
            }
            case 270 -> {
                rx = rawWidth - 1 - uy;
                ry = ux;
            }
            default -> {
                rx = ux;
                ry = uy;
            }
        }
        int y = nv21[ry * rawWidth + rx] & 0xFF;
        int uvIndex = rawWidth * rawHeight + (ry >> 1) * rawWidth + (rx & ~1);
        int v = (uvIndex < nv21.length ? (nv21[uvIndex] & 0xFF) : 128) - 128;
        int u = (uvIndex + 1 < nv21.length ? (nv21[uvIndex + 1] & 0xFF) : 128) - 128;

        rgbOut[0] = clampByte((int) Math.round(y + 1.402 * v));
        rgbOut[1] = clampByte((int) Math.round(y - 0.344136 * u - 0.714136 * v));
        rgbOut[2] = clampByte((int) Math.round(y + 1.772 * u));
    }

    /** Pure-Java RFC 4648 Base64 encoder (works on JVM unit tests and Android API 24+). */
    static String encodeBase64(byte[] data) {
        if (data == null || data.length == 0) return "";
        int fullGroups = data.length / 3;
        int remainder = data.length % 3;
        StringBuilder sb = new StringBuilder((data.length + 2) / 3 * 4);
        int offset = 0;
        for (int i = 0; i < fullGroups; i++) {
            int b0 = data[offset++] & 0xFF;
            int b1 = data[offset++] & 0xFF;
            int b2 = data[offset++] & 0xFF;
            int triple = (b0 << 16) | (b1 << 8) | b2;
            sb.append(BASE64_ALPHABET[(triple >>> 18) & 0x3F]);
            sb.append(BASE64_ALPHABET[(triple >>> 12) & 0x3F]);
            sb.append(BASE64_ALPHABET[(triple >>> 6) & 0x3F]);
            sb.append(BASE64_ALPHABET[triple & 0x3F]);
        }
        if (remainder == 1) {
            int b0 = data[offset] & 0xFF;
            sb.append(BASE64_ALPHABET[(b0 >>> 2) & 0x3F]);
            sb.append(BASE64_ALPHABET[(b0 << 4) & 0x3F]);
            sb.append('=').append('=');
        } else if (remainder == 2) {
            int b0 = data[offset] & 0xFF;
            int b1 = data[offset + 1] & 0xFF;
            sb.append(BASE64_ALPHABET[(b0 >>> 2) & 0x3F]);
            sb.append(BASE64_ALPHABET[((b0 << 4) | (b1 >>> 4)) & 0x3F]);
            sb.append(BASE64_ALPHABET[(b1 << 2) & 0x3F]);
            sb.append('=');
        }
        return sb.toString();
    }

    static int normalizeRotationDegrees(int degrees) {
        int mod = Math.floorMod(degrees, 360);
        return switch (mod) {
            case 90, 180, 270 -> mod;
            default -> 0;
        };
    }

    private static boolean isFinitePoint(Point2 p) {
        return p != null && Double.isFinite(p.x) && Double.isFinite(p.y);
    }

    private static double clamp01(double value) {
        return Math.max(0.0, Math.min(1.0, value));
    }

    private static int clampByte(int value) {
        return value < 0 ? 0 : Math.min(255, value);
    }

    private static double round4(double value) {
        double rounded = Math.rint(value * 10_000.0) / 10_000.0;
        return rounded == 0.0 ? 0.0 : rounded;
    }
}
