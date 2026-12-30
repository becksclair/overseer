package com.heliasar.overseer;

import java.util.UUID;

final class AssistantUnlockState {
    private String pending;
    private long deadline;
    private boolean dismissed;

    String begin(boolean enabled, long now) {
        if (!enabled || (pending != null && now < deadline)) return null;
        pending = UUID.randomUUID().toString();
        deadline = now + AssistantLaunchState.TTL_MILLIS;
        dismissed = false;
        return pending;
    }

    long remaining(String id, long now) {
        return pending != null && pending.equals(id) ? Math.max(0, deadline - now) : 0;
    }

    void cancel(String id) {
        if (pending != null && pending.equals(id)) pending = null;
    }

    boolean succeeded(String id, long now) {
        if (dismissed || remaining(id, now) == 0) return false;
        dismissed = true;
        return true;
    }

    boolean claim(String id, long now) {
        if (!dismissed || remaining(id, now) == 0) return false;
        cancel(id);
        return true;
    }
}
