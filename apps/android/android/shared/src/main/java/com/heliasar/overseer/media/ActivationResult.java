package com.heliasar.overseer.media;

import org.json.JSONObject;

/** Only an explicit rejection is safe to discard without reconciling a posted activation. */
public enum ActivationResult {
    ACTIVE, REJECTED, UNKNOWN;

    public static ActivationResult parse(JSONObject reply, String providerSessionId) {
        if (reply == null) return UNKNOWN;
        Object ok = reply.opt("ok");
        if (Boolean.FALSE.equals(ok)) return REJECTED;
        if (Boolean.TRUE.equals(ok) && providerSessionId.equals(reply.opt("providerSessionId"))) return ACTIVE;
        return UNKNOWN;
    }
}
