package com.heliasar.overseer;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Objects;

/** Reads WebRTC's processed mono float samples. All durations use the capture clock. */
final class OwnerSpeechDetector {
    private static final int FRAME_MS = 10;
    private static final int ONSET_FRAMES = 6;
    private static final int HANGOVER_MS = 500;
    // WebRTC float samples use the signed 16-bit range. -46 dBFS starts, with 6 dB hysteresis.
    private static final double MIN_FLOOR = 40;
    private double floor = MIN_FLOOR;
    private int onset;
    private long first;
    private long last;
    private boolean speaking;
    private String lastRoute;
    private long lastReport = -OwnerSpeech.INTERVAL_MS;

    OwnerSpeech capture(ByteBuffer pcm, long now, String route) {
        ByteOrder original = pcm.order();
        double energy = 0;
        try {
            pcm.order(ByteOrder.nativeOrder());
            for (int i = 0; i < pcm.limit(); i += Float.BYTES) {
                double sample = pcm.getFloat(i);
                energy += sample * sample;
            }
        } finally {
            pcm.order(original);
        }
        double level = Math.sqrt(energy * Float.BYTES / pcm.limit());
        if (!Double.isFinite(level)) throw new IllegalArgumentException("Invalid audio frame");
        floor += (level - floor) * (level < floor ? 0.1 : 0.002);
        boolean active = level > Math.max(MIN_FLOOR, floor) * (speaking ? 2 : 4);
        OwnerSpeech event = null;
        if (active) {
            last = now;
            if (!speaking) {
                if (onset == 0) first = now - FRAME_MS;
                if (++onset == ONSET_FRAMES) {
                    speaking = true;
                    event = new OwnerSpeech("start", first, now, route);
                }
            }
        } else if (speaking) {
            if (now - last >= HANGOVER_MS) {
                speaking = false;
                onset = 0;
                event = new OwnerSpeech("end", last, now, route);
            }
        } else if (onset > 0) onset--;
        if (event == null && (!Objects.equals(route, lastRoute) || now - lastReport >= OwnerSpeech.INTERVAL_MS))
            event = new OwnerSpeech(speaking ? "speaking" : "quiet", now, now, route);
        if (event != null) {
            lastReport = now;
            lastRoute = route;
        }
        return event;
    }
}
