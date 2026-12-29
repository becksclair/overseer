package com.heliasar.overseer;

record OwnerSpeech(String phase, long atMs, long detectedAtMs, String route, String echoCancellation) {
    static final long INTERVAL_MS = 1000;

    OwnerSpeech(String phase, long atMs, long detectedAtMs) { this(phase, atMs, detectedAtMs, null, null); }
    OwnerSpeech(String phase, long atMs, long detectedAtMs, String route) { this(phase, atMs, detectedAtMs, route, null); }

    static OwnerSpeech snapshot(boolean speaking, long now) {
        return new OwnerSpeech(speaking ? "speaking" : "quiet", now, now);
    }
}
