package com.heliasar.overseer;

import org.json.JSONObject;

/** Keeps one private call's calendar current. Sends it at call start and again after a change. */
final class CallCalendarWatch {
    // A calendar sync reports many changes. Wait for it to settle, but never longer than the limit.
    static final long SETTLE_MS = 500;
    static final long LIMIT_MS = 2_000;

    interface Device {
        /** Tasks run one at a time. Scheduling a task again replaces its earlier schedule. */
        void schedule(Runnable task, long delayMillis);
        void cancel(Runnable task);
        long elapsedMillis();
        long millisToMidnight();
        boolean sharing();
        /** Reports calendar, clock and time zone changes until told to stop. */
        void observe(Runnable changed);
        void ignore();
        /** The current calendar, or null when it cannot be read. */
        JSONObject read();
        void close();
    }

    interface Sender {
        /** Returns false when the frame could not be sent. A later change then sends it again. */
        boolean send(String frame, boolean shared);
    }

    private final Device device;
    private final String sessionId;
    private final int epoch;
    private final Sender sender;
    private final Runnable refresh = this::refresh;
    private final Runnable midnight = this::changed;
    private volatile boolean stopped;
    private boolean observing;
    private long firstChange = -1;
    private String sent;

    CallCalendarWatch(Device device, String sessionId, int epoch, Sender sender) {
        this.device = device;
        this.sessionId = sessionId;
        this.epoch = epoch;
        this.sender = sender;
    }

    /** Also applies a change of the sharing setting at once. */
    void update() {
        if (!stopped) device.schedule(refresh, 0);
    }

    void stop() {
        if (stopped) return;
        stopped = true;
        device.schedule(() -> {
            ignore();
            device.close();
        }, 0);
    }

    private void changed() {
        if (stopped) return;
        long now = device.elapsedMillis();
        if (firstChange < 0) firstChange = now;
        device.schedule(refresh, Math.max(0, Math.min(SETTLE_MS, firstChange + LIMIT_MS - now)));
    }

    private void refresh() {
        if (stopped) return;
        firstChange = -1;
        boolean sharing = device.sharing();
        JSONObject calendar = null;
        if (sharing) {
            try {
                observe(); // Before the read, so that a change during it is not missed.
                calendar = device.read();
            } catch (RuntimeException unavailable) {
                // Permission or the provider can disappear at any point.
            }
            device.schedule(midnight, device.millisToMidnight());
        } else ignore();

        boolean shared = calendar != null && device.sharing();
        String frame = CallCalendar.frame(sessionId, epoch, shared ? calendar : CallCalendar.withdrawn());
        if (!stopped && !frame.equals(sent) && sender.send(frame, shared)) sent = frame;
    }

    private void observe() {
        if (observing) return;
        device.observe(this::changed);
        observing = true;
    }

    private void ignore() {
        device.cancel(midnight);
        if (observing) device.ignore();
        observing = false;
    }
}
