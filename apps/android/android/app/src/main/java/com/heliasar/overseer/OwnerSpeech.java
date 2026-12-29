package com.heliasar.overseer;

record OwnerSpeech(String phase, long atMs, long detectedAtMs) {
    static final long INTERVAL_MS = 1000;

    static OwnerSpeech snapshot(boolean speaking, long now) {
        return new OwnerSpeech(speaking ? "speaking" : "quiet", now, now);
    }
}
