package com.heliasar.overseer;

import org.json.JSONException;
import org.json.JSONObject;

record WalkingHandoff(PhoneAction action, long expiresAt) {
    static WalkingHandoff parse(String id, JSONObject response) throws JSONException {
        PhoneAction action = PhoneAction.parse(id, response.getJSONObject("action"));
        if (!"walk_to".equals(action.kind())) throw new IllegalArgumentException("Expected walking directions");
        return new WalkingHandoff(action, response.getLong("expiresAt"));
    }
}
