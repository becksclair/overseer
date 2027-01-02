package com.heliasar.overseer;

import java.util.UUID;

/** The launch ticket expires quickly. The screen belongs to the call, including a change of window or socket. */
final class AssistantScreenState {
    record Metadata(String id, String appName, long capturedAt, boolean protectedWindow) {}

    private String launch;
    private long startedAt;
    private boolean launchClaimed;
    private String id;
    private String call;
    private Metadata metadata;
    record Snapshot(String text, String jpeg, boolean protectedWindow) {}
    private Snapshot snapshot;

    synchronized String begin(boolean capture, long now) {
        launch = UUID.randomUUID().toString();
        startedAt = now;
        launchClaimed = false;
        if (capture) {
            clear(null);
            id = launch;
        }
        return launch;
    }

    synchronized boolean claimLaunch(String ticket, long now) {
        if (ticket == null || !ticket.equals(launch) || launchClaimed || now < startedAt
                || now - startedAt > AssistantLaunchState.TTL_MILLIS) return false;
        launchClaimed = true;
        return true;
    }

    synchronized boolean expectsCapture(String ticket) {
        return id != null && id.equals(ticket);
    }

    synchronized boolean accept(String ticket, String callId) {
        if (!launchClaimed || !launch.equals(ticket) || !expectsCapture(ticket)) return false;
        call = callId;
        return true;
    }

    synchronized String forCall(String callId) {
        return call != null && call.equals(callId) ? id : null;
    }

    synchronized void stage(String ticket, String source, Snapshot value, long capturedAt) {
        if (expectsCapture(ticket) && metadata == null) {
            metadata = new Metadata(id, source, capturedAt, value.protectedWindow());
            snapshot = value;
        }
    }

    synchronized Metadata metadata() {
        return call == null ? null : metadata;
    }

    synchronized Snapshot read(String ticket) {
        return call != null && expectsCapture(ticket) ? snapshot : null;
    }

    synchronized boolean clear(String ticket) {
        if (id == null || (ticket != null && !ticket.equals(id))) return false;
        id = call = null;
        snapshot = null;
        metadata = null;
        return true;
    }
}
