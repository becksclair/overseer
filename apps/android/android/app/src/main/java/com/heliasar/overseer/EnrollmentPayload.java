package com.heliasar.overseer;

import java.net.URI;
import java.time.Instant;
import java.util.Set;
import org.json.JSONObject;

final class EnrollmentPayload {
    private static final Set<String> KEYS = Set.of(
        "version", "origin", "displayName", "ticket", "expiresAt"
    );

    static final class Expired extends IllegalArgumentException {}

    record Value(String origin, String displayName, String ticket, long expiresAtMs) {}

    static Value parse(String raw, long nowMs) throws Exception {
        // The QR is one line. A literal line wrap is never part of a JSON string
        // (a newline in a field is escaped). Validate the same input for scans and pastes.
        JSONObject value = new JSONObject(raw.replace("\r", "").replace("\n", ""));
        if (value.length() != KEYS.size() || KEYS.stream().anyMatch(key -> !value.has(key))
            || value.getInt("version") != 1)
            throw new IllegalArgumentException("Unsupported enrollment QR");
        URI origin = URI.create(value.getString("origin"));
        if (!"https".equals(origin.getScheme()) || origin.getHost() == null || origin.getUserInfo() != null
            || origin.getPort() == 0 || origin.getPort() > 65535 || !"/".equals(origin.getPath())
            || origin.getQuery() != null || origin.getFragment() != null)
            throw new IllegalArgumentException("Enrollment origin must be canonical HTTPS");
        String displayName = value.getString("displayName").trim();
        String ticket = value.getString("ticket");
        long expiresAtMs = Instant.parse(value.getString("expiresAt")).toEpochMilli();
        if (displayName.isEmpty() || displayName.length() > 80 || ticket.length() < 32 || ticket.length() > 256)
            throw new IllegalArgumentException("Enrollment QR fields are invalid");
        if (nowMs >= expiresAtMs) throw new Expired();
        return new Value(origin.toString(), displayName, ticket, expiresAtMs);
    }

    private EnrollmentPayload() {}
}
