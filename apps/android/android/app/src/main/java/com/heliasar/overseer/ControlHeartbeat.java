package com.heliasar.overseer;

import java.util.function.BiFunction;
import java.util.function.LongSupplier;
import java.util.function.Predicate;

/** One socket, under the plugin lock. A command or a network change must not wait for idle cadence. */
final class ControlHeartbeat {
    static final String CHECK = "{\"type\":\"control.check\"}";
    // Before negotiation was available, every Android service already answered this read.
    static final String LEGACY = "{\"type\":\"phone_line.active_call.get\",\"requestId\":\"native-heartbeat\"}";
    private final BiFunction<Runnable, Long, Runnable> schedule;
    private final Predicate<String> send;
    private final LongSupplier queueSize;
    private final Runnable disconnect;
    private final boolean negotiated;
    private final boolean interactive;
    private Runnable pending;
    private Runnable cancel;
    private final LongSupplier now;
    private long nextCheck;
    private boolean checking;
    private boolean busy;
    private boolean uploading;

    ControlHeartbeat(boolean negotiated, boolean interactive, LongSupplier now, BiFunction<Runnable, Long, Runnable> schedule,
                     Predicate<String> send, LongSupplier queueSize, Runnable disconnect) {
        this.negotiated = negotiated || interactive;
        this.interactive = interactive;
        this.now = now;
        this.schedule = schedule;
        this.send = send;
        this.queueSize = queueSize;
        this.disconnect = disconnect;
        idle();
    }

    private void idle() {
        checking = false;
        nextCheck = now.getAsLong() + (negotiated && !interactive && !busy ? 20_000 : 5_000);
        scheduleCheck();
    }

    private void scheduleCheck() {
        after(Math.max(0, nextCheck - now.getAsLong()), this::check);
    }

    private void after(long delay, Runnable action) {
        stop();
        pending = new Runnable() {
            @Override public void run() {
                if (pending == this) action.run();
            }
        };
        cancel = schedule.apply(pending, delay);
    }

    void uploading(boolean value) {
        uploading = value;
    }

    void busy(boolean value) {
        busy = value;
        if (busy) activity();
    }

    void activity() {
        if (pending == null) return;
        long deadline = now.getAsLong() + 5_000;
        // A pong already in flight cannot vouch for a later command. Keep its deadline too.
        if (deadline >= nextCheck) return;
        nextCheck = deadline;
        if (!checking) scheduleCheck();
    }

    private void check() {
        // A check behind a screen picture cannot reach the daemon yet. OkHttp's write timeout
        // still fails a stalled socket. Start the reply deadline only once the queue drains.
        if (queueSize.getAsLong() > 0) {
            after(5_000, this::check);
            return;
        }
        if (!send.test(negotiated ? CHECK : LEGACY)) {
            stop();
            disconnect.run();
            return;
        }
        checking = true;
        nextCheck = Long.MAX_VALUE;
        // The check shares the phone's uplink queue with the photo, even if it went out first.
        after(5_000, () -> {
            if (uploading && !interactive) after(15_000, this::expire);
            else expire();
        });
    }

    private void expire() {
        stop();
        disconnect.run();
    }

    boolean received(String type, String requestId) {
        boolean reply = "control.alive".equals(type) || (!negotiated
            && "phone_line.active_call.response".equals(type) && "native-heartbeat".equals(requestId));
        if (pending != null && checking && reply) {
            checking = false;
            if (nextCheck == Long.MAX_VALUE) idle();
            else scheduleCheck();
        } else if (pending != null && !checking && !negotiated && "phone_line.active_call.response".equals(type)) {
            // An old service already answers the visible panel every two seconds.
            idle();
        }
        return reply;
    }

    void stop() {
        pending = null;
        if (cancel != null) cancel.run();
        cancel = null;
    }
}
