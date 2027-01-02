package com.heliasar.overseer;

import com.heliasar.overseer.OwnerFaceIdentityDetector.NormalizedBox;
import java.util.Set;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * What the assistant asked of the camera.
 *
 * @param upload names this request, also if the connection broke off and it is asked again
 * @param facing as the camera session names it, null to leave the lens as it is
 * @param off `use_camera` can also turn it off
 * @param setUp measure how people stand, for a picture that comes soon
 * @param people how many must be whole in the picture before the countdown starts, null to start at once
 * @param crop the part to keep, null for all of it
 * @param straighten clockwise degrees, null for what the phone measured when it took the picture
 */
record PhotoRequest(String upload, String facing, boolean off, Double zoom, boolean setUp, int shots, int countdownSeconds,
        Integer people, int settleSeconds, int waitSeconds, AndroidRequest.FileOnPhone file, NormalizedBox crop,
        Double straighten) {
    static final String USE = "use_camera", TAKE = "take_photo", STOP = "stop_photo", FINISH = "finish_photo";
    static final Set<String> KINDS = Set.of(USE, TAKE, STOP, FINISH);

    static PhotoRequest parse(JSONObject action) throws JSONException {
        String camera = action.optString("camera", null);
        if (camera != null && !Set.of("rear", "front", "off").contains(camera))
            throw new IllegalArgumentException("Unknown camera");
        JSONObject part = action.optJSONObject("crop");
        NormalizedBox crop = part == null ? null : new NormalizedBox(part.getDouble("left"), part.getDouble("top"),
            part.getDouble("left") + part.getDouble("width"), part.getDouble("top") + part.getDouble("height"));
        if (crop != null && !(crop.xMin() >= 0 && crop.yMin() >= 0 && crop.xMax() <= 1.001 && crop.yMax() <= 1.001
                && crop.area() > 0)) throw new IllegalArgumentException("The crop is not inside the picture");
        boolean finish = FINISH.equals(action.getString("kind"));
        return new PhotoRequest(STOP.equals(action.getString("kind")) ? null : action.getString("upload"),
            "front".equals(camera) ? "user" : "rear".equals(camera) ? "environment" : null,
            "off".equals(camera), number(action, "zoom"), action.optBoolean("setUp"),
            Math.max(1, action.optInt("shots", 5)), Math.max(0, action.optInt("countdownSeconds", 3)),
            action.has("people") ? Integer.valueOf(action.getInt("people")) : null,
            Math.max(0, action.optInt("settleSeconds")), Math.max(0, action.optInt("waitSeconds")),
            finish ? AndroidRequest.FileOnPhone.parse(action.getString("file")) : null, crop,
            number(action, "straighten"));
    }

    private static Double number(JSONObject action, String key) throws JSONException {
        return action.has(key) ? Double.valueOf(action.getDouble(key)) : null;
    }
}
