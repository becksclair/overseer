package com.heliasar.overseer;

import java.util.UUID;

final class AssistantUnlockState {
    private enum Phase { STARTING, PROMPT, PANEL }
    private String pending;
    private long deadline;
    private Phase phase;

    String begin(boolean enabled, long now) {
        if (!enabled || current(pending, now)) return null;
        pending = UUID.randomUUID().toString();
        deadline = now + AssistantLaunchState.TTL_MILLIS;
        phase = Phase.STARTING;
        return pending;
    }

    private boolean current(String id, long now) {
        return pending != null && pending.equals(id) && (phase == Phase.PROMPT || now < deadline);
    }

    boolean open(String id, long now) {
        if (phase != Phase.STARTING || !current(id, now)) return false;
        phase = Phase.PROMPT;
        return true;
    }

    void cancel(String id) {
        if (pending != null && pending.equals(id)) pending = null;
    }

    boolean unlocked(String id, boolean unlocked, long now) {
        if (!unlocked || phase != Phase.PROMPT || !current(id, now)) return false;
        phase = Phase.PANEL;
        deadline = now + AssistantLaunchState.TTL_MILLIS;
        return true;
    }

    boolean claim(String id, long now) {
        if (phase != Phase.PANEL || !current(id, now)) return false;
        cancel(id);
        return true;
    }
}
