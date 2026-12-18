package com.heliasar.overseer;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Set;
import org.json.JSONObject;

/** Pure-Java phone motion state machine and wire encoding. No Android framework types. */
final class CallMotionState {
    private static final Set<String> ACTIVITIES = Set.of("walking", "running", "cycling", "in_vehicle", "still");
    private static final long MAX_EVENT_AGE_MS = 24L * 60 * 60_000L;
    private static final long MAX_MOVING_AGE_MS = 6L * 60 * 60_000L;
    private static final long MAX_STILL_AGE_MS = 24L * 60 * 60_000L;
    private static final long MAX_FUTURE_MS = 60_000L;

    record Snapshot(String activity, long sinceMs, long updatedElapsedMs, int bootCount) {}

    record Event(String activity, boolean enter, long elapsedNanos) {}

    private CallMotionState() {}

    static boolean isValidActivity(String activity) {
        return activity != null && ACTIVITIES.contains(activity);
    }

    private static boolean isFresh(Snapshot current, long nowWallMs, long nowElapsedMs, int bootCount) {
        if (current == null || !isValidActivity(current.activity())) return false;
        if (bootCount >= 0 && current.bootCount() != bootCount) return false;
        if (nowElapsedMs < current.updatedElapsedMs()) return false;
        if (current.sinceMs() > nowWallMs + MAX_FUTURE_MS) return false;
        long sinceMs = Math.min(current.sinceMs(), nowWallMs);
        long maxAgeMs = "still".equals(current.activity()) ? MAX_STILL_AGE_MS : MAX_MOVING_AGE_MS;
        return nowWallMs - sinceMs <= maxAgeMs;
    }

    static Snapshot apply(Snapshot current, List<Event> events, long nowWallMs, long nowElapsedNanos, int bootCount) {
        if (!isFresh(current, nowWallMs, nowElapsedNanos / 1_000_000L, bootCount)) {
            current = null;
        }
        if (events == null || events.isEmpty()) return current;

        List<Event> ordered = new ArrayList<>();
        for (Event event : events) {
            if (event != null && isValidActivity(event.activity())) ordered.add(event);
        }
        ordered.sort(Comparator.comparingLong(Event::elapsedNanos).thenComparingInt(e -> e.enter() ? 1 : 0));

        for (Event event : ordered) {
            long deltaMs = Math.max(0L, (nowElapsedNanos - event.elapsedNanos()) / 1_000_000L);
            if (deltaMs > MAX_EVENT_AGE_MS) deltaMs = 0L;
            long eventWallMs = nowWallMs - deltaMs;
            long eventElapsedMs = Math.max(0L, event.elapsedNanos() / 1_000_000L);
            if (event.enter()) {
                if (current != null && current.activity().equals(event.activity())) {
                    current = new Snapshot(current.activity(), current.sinceMs(),
                        Math.max(current.updatedElapsedMs(), eventElapsedMs), current.bootCount());
                } else {
                    current = new Snapshot(event.activity(), eventWallMs, eventElapsedMs, bootCount);
                }
            } else if (current != null && current.activity().equals(event.activity())) {
                current = null;
            }
        }
        return current;
    }

    static JSONObject toWireJson(Snapshot current, long nowWallMs, long nowElapsedMs, int bootCount) {
        if (!isFresh(current, nowWallMs, nowElapsedMs, bootCount)) return null;
        long sinceMs = Math.min(current.sinceMs(), nowWallMs);
        try {
            return new JSONObject()
                .put("activity", current.activity())
                .put("since", Instant.ofEpochMilli(sinceMs).toString())
                .put("observedAt", Instant.ofEpochMilli(nowWallMs).toString());
        } catch (Exception impossible) {
            return null;
        }
    }

    static String encode(Snapshot snapshot) {
        if (snapshot == null) return null;
        try {
            return new JSONObject()
                .put("activity", snapshot.activity())
                .put("sinceMs", snapshot.sinceMs())
                .put("updatedElapsedMs", snapshot.updatedElapsedMs())
                .put("bootCount", snapshot.bootCount())
                .toString();
        } catch (Exception impossible) {
            return null;
        }
    }

    static Snapshot decode(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        try {
            JSONObject json = new JSONObject(raw);
            Object activity = json.opt("activity");
            Object sinceMs = json.opt("sinceMs");
            Object updatedElapsedMs = json.opt("updatedElapsedMs");
            Object bootCount = json.opt("bootCount");
            if (!(activity instanceof String name) || !isValidActivity(name)) return null;
            if (!(sinceMs instanceof Number) || !(updatedElapsedMs instanceof Number)
                    || !(bootCount instanceof Number)) return null;
            long since = ((Number) sinceMs).longValue();
            long updated = ((Number) updatedElapsedMs).longValue();
            int boot = ((Number) bootCount).intValue();
            if (since < 0 || updated < 0) return null;
            return new Snapshot(name, since, updated, boot);
        } catch (Exception malformed) {
            return null;
        }
    }
}
