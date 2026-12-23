package com.heliasar.overseer;

import com.heliasar.overseer.OwnerFaceIdentityDetector.NormalizedBox;
import java.util.List;

/**
 * Chooses between fast localization and full verification for each analysis frame. Confined to the
 * face-detection thread and replaced whenever the camera source changes.
 */
final class OwnerFaceCadence {
    static final long VERIFY_INTERVAL_MS = 500L;
    /** Bounds crop work when detections flicker and every frame needs confirming. */
    static final long MIN_CROP_INTERVAL_MS = 150L;
    /** Matches {@code DEFAULT_OWNER_TRACKING_IOU_THRESHOLD} in {@code @overseer/camera-vision}. */
    static final double CONTINUITY_IOU = 0.45;

    private List<NormalizedBox> lastBoxes = List.of();
    private long lastVerifyMs = -1L;
    private long lastCropMs = -1L;

    boolean verifyDue(long atMs) {
        return lastVerifyMs < 0L || atMs - lastVerifyMs >= VERIFY_INTERVAL_MS;
    }

    boolean cropsDue(long atMs) {
        return lastCropMs < 0L || atMs - lastCropMs >= MIN_CROP_INTERVAL_MS;
    }

    /** True when these boxes are the same faces as last time, only moved. */
    boolean continues(List<NormalizedBox> boxes) {
        if (boxes.size() != lastBoxes.size()) return false;
        for (NormalizedBox box : boxes) {
            boolean matched = false;
            for (NormalizedBox previous : lastBoxes) {
                if (box.iou(previous) >= CONTINUITY_IOU) {
                    matched = true;
                    break;
                }
            }
            if (!matched) return false;
        }
        return true;
    }

    void located(List<NormalizedBox> boxes) {
        lastBoxes = boxes;
    }

    void verified(List<NormalizedBox> boxes, boolean cropped, long atMs) {
        lastBoxes = boxes;
        lastVerifyMs = atMs;
        if (cropped) lastCropMs = atMs;
    }
}
