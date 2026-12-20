package com.heliasar.overseer;

import java.util.UUID;

/** Process-local, single invocation. The launch ticket is independent of consent to share text. */
final class AssistantScreenState {
    static final long TTL_MS = 30_000;
    record Metadata(String id, String appName, long remainingMs) {}

    private String id;
    private long startedAt;
    private boolean launchClaimed;
    private boolean captureAllowed;
    private boolean geometryAllowed;
    private boolean accepted;
    private String appName;
    private String text;

    synchronized String begin(boolean allowCapture, long now) {
        id = UUID.randomUUID().toString();
        startedAt = now;
        launchClaimed = accepted = false;
        captureAllowed = geometryAllowed = allowCapture;
        text = appName = null;
        return id;
    }

    synchronized boolean claimLaunch(String ticket, long now) {
        if (!matches(ticket, now) || launchClaimed || now - startedAt > AssistantLaunchState.TTL_MILLIS) {
            return false;
        }
        launchClaimed = true;
        return true;
    }

    synchronized boolean expectsCapture(String ticket, long now) {
        return matches(ticket, now) && captureAllowed;
    }

    synchronized boolean accept(String ticket, long now) {
        if (!launchClaimed || !expectsCapture(ticket, now)) return false;
        accepted = true;
        return true;
    }

    synchronized void stage(String ticket, String source, String value, long now) {
        if (expectsCapture(ticket, now) && appName == null) {
            appName = source;
            text = value;
        }
    }

    synchronized Metadata metadata(long now) {
        if (!matches(id, now) || !accepted || appName == null) return null;
        return new Metadata(id, appName, TTL_MS - (now - startedAt));
    }

    synchronized String take(String ticket, long now) {
        if (!accepted || !expectsCapture(ticket, now)) return null;
        String result = text;
        text = null;
        return result;
    }

    // The provider consumes a single text offer. Placement still needs the non-text
    // rectangles on this same invocation until expiry, explicit revocation or hide.
    synchronized boolean consumeText(String ticket) {
        if (!captureAllowed || !id.equals(ticket)) return false;
        captureAllowed = accepted = false;
        text = appName = null;
        return true;
    }

    synchronized boolean mayPlace(String ticket, long now) {
        return matches(ticket, now) && geometryAllowed;
    }

    synchronized boolean clear(String ticket) {
        if (!geometryAllowed || (ticket != null && !ticket.equals(id))) return false;
        geometryAllowed = captureAllowed = accepted = false;
        text = appName = null;
        return true;
    }

    private boolean matches(String ticket, long now) {
        if (now < startedAt || now - startedAt >= TTL_MS) clear(null);
        return ticket != null && ticket.equals(id) && now >= startedAt && now - startedAt < TTL_MS;
    }
}
