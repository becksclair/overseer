package com.heliasar.overseer;

import com.heliasar.overseer.OwnerFaceIdentityDetector.NormalizedBox;
import java.util.ArrayDeque;
import org.json.JSONObject;

/**
 * Decides whether a matched track returned by the web layer may still be drawn.
 *
 * <p>Every located frame is registered here before its event leaves native code. A track is only
 * shown against the frame it was located in, so its age and geometry come from the native capture
 * record. The web layer cannot extend a track or place it on another camera's preview.
 */
final class OwnerTrackGate {
    static final long TRACK_TTL_MS = 250L;
    private static final double MAX_SAFE_INTEGER = 9_007_199_254_740_991.0;

    /** Capture facts for one located analysis frame. Contains no pixels, crops or landmarks. */
    record Frame(
        long sequence,
        long generation,
        long capturedAtMs,
        long capturedElapsedMs,
        int width,
        int height,
        int rotationDegrees,
        float[] sensorToBuffer
    ) {}

    /** A null box clears the current track. */
    record Request(
        long generation,
        long sequence,
        long capturedAtMs,
        String trackId,
        NormalizedBox box
    ) {}

    enum Action { IGNORE, CLEAR, SHOW }

    record Decision(Action action, String trackId, float[] sensorRect, long expiresAtElapsedMs) {
        static final Decision IGNORED = new Decision(Action.IGNORE, null, null, 0L);
        static final Decision CLEARED = new Decision(Action.CLEAR, null, null, 0L);
    }

    private final ArrayDeque<Frame> frames = new ArrayDeque<>();
    private long latestSequence;
    private long appliedSequence;
    private long clearedThrough;
    private String clearedTrackId;
    private String shownTrackId;

    /** Remembers a located frame for as long as a track located in it could be shown. */
    synchronized void register(Frame frame) {
        while (!frames.isEmpty() && isExpired(frames.peekFirst(), frame.capturedElapsedMs)) {
            frames.removeFirst();
        }
        frames.addLast(frame);
        latestSequence = Math.max(latestSequence, frame.sequence);
    }

    /** Rejects every track located up to now, including results still being matched. */
    synchronized void clearThroughLatest() {
        clearedThrough = latestSequence;
        shownTrackId = null;
        frames.clear();
    }

    synchronized Decision resolve(Request request, long currentGeneration, long nowElapsedMs) {
        if (request.generation != currentGeneration
                || request.sequence < appliedSequence
                || request.sequence > latestSequence) {
            return Decision.IGNORED;
        }
        if (request.box == null) {
            appliedSequence = request.sequence;
            clearedTrackId = shownTrackId;
            shownTrackId = null;
            return Decision.CLEARED;
        }

        // One frame can end a track and start another. It can never revive the track it ended.
        boolean revivesClearedTrack = request.sequence == appliedSequence
            && request.trackId.equals(clearedTrackId);
        if (request.sequence <= clearedThrough || revivesClearedTrack) return Decision.IGNORED;

        Frame frame = find(request.sequence);
        if (frame == null
                || frame.generation != request.generation
                || frame.capturedAtMs != request.capturedAtMs
                || isExpired(frame, nowElapsedMs)) {
            return Decision.IGNORED;
        }
        float[] sensorRect = OwnerTrackProjection.uprightToSensor(
            request.box, frame.width, frame.height, frame.rotationDegrees, frame.sensorToBuffer
        );
        if (sensorRect == null) return Decision.IGNORED;

        appliedSequence = request.sequence;
        shownTrackId = request.trackId;
        clearedTrackId = null;
        return new Decision(
            Action.SHOW, request.trackId, sensorRect, frame.capturedElapsedMs + TRACK_TTL_MS
        );
    }

    private Frame find(long sequence) {
        for (Frame frame : frames) {
            if (frame.sequence == sequence) return frame;
        }
        return null;
    }

    private static boolean isExpired(Frame frame, long nowElapsedMs) {
        return nowElapsedMs - frame.capturedElapsedMs >= TRACK_TTL_MS;
    }

    /** Parses the bridge payload, or returns null when it is malformed. */
    static Request parse(JSONObject data) {
        if (data == null) return null;
        Long generation = readInteger(data, "generation");
        Long sequence = readInteger(data, "sequence");
        Long capturedAtMs = readInteger(data, "capturedAtMs");
        if (generation == null || sequence == null || capturedAtMs == null) return null;
        if (data.isNull("box")) return new Request(generation, sequence, capturedAtMs, null, null);

        Long numericTrackId = readInteger(data, "trackId");
        String trackId = numericTrackId != null
            ? numericTrackId.toString()
            : data.opt("trackId") instanceof String text ? text.trim() : "";
        NormalizedBox box = NormalizedBox.fromJson(data.optJSONObject("box"));
        if (trackId.isEmpty() || box == null) return null;
        return new Request(generation, sequence, capturedAtMs, trackId, box);
    }

    private static Long readInteger(JSONObject data, String key) {
        if (!(data.opt(key) instanceof Number number)) return null;
        double value = number.doubleValue();
        if (!(value >= 0.0) || value > MAX_SAFE_INTEGER || Math.rint(value) != value) return null;
        return number.longValue();
    }
}
