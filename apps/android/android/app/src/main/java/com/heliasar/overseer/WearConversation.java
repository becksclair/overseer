package com.heliasar.overseer;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.zip.GZIPOutputStream;
import okhttp3.OkHttpClient;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Reads the same ordered pages and update snapshots as the Android chat. */
final class WearConversation {
    private final OkHttpClient http;
    private final Map<String, Transfer> pending = new HashMap<>();

    WearConversation(OkHttpClient http) { this.http = http; }

    private JSONObject read(SecureCredentialPlugin.DeviceConfig device, String path) throws Exception {
        return SecureCredentialPlugin.executeRequest(http, device, path, "GET", null, null);
    }

    JSONObject leg(SecureCredentialPlugin.DeviceConfig device) throws Exception {
        return read(device, "/v1/conversation?limit=1").getJSONObject("leg");
    }

    JSONObject persona(SecureCredentialPlugin.DeviceConfig device) throws Exception {
        String id = read(device, "/v1/settings/defaults?chatChoices=1").getJSONObject("settings").getString("persona_id");
        JSONArray choices = read(device, "/v1/settings/capabilities").getJSONArray("personas");
        for (int i = 0; i < choices.length(); i++) {
            JSONObject choice = choices.getJSONObject(i);
            if (id.equals(choice.getString("id"))) return identity(choice);
        }
        throw new IOException("Unknown assistant");
    }

    static JSONObject identity(JSONObject persona) throws JSONException {
        // The protocol intentionally omits Italian. Match personaSummaryLanguage on the phone.
        String id = persona.optString("id");
        boolean italian = "renata".equals(id) || "renata-public".equals(id);
        return new JSONObject().put("name", persona.getString("displayName"))
            .put("language", persona.optString("language", italian ? "it-IT" : "en"));
    }

    static String path(JSONObject request) throws JSONException {
        if (request.has("after"))
            return "/v1/conversation/updates?after=" + SecureCredentialPlugin.encodePathComponent(request.getString("after"));
        String path = "/v1/conversation?limit=20";
        if (request.has("before")) path += "&before=" + SecureCredentialPlugin.encodePathComponent(request.getString("before"));
        return path;
    }

    // Only the chat executor reads and advances transfers. A later page replaces an abandoned one.
    JSONObject page(SecureCredentialPlugin.DeviceConfig device, String node, JSONObject request) throws Exception {
        Transfer transfer = pending.remove(node);
        if (request.has("next")) {
            if (transfer == null || !transfer.deviceId.equals(device.deviceId()) ||
                !transfer.next.equals(request.getString("next"))) throw new IOException("Page expired");
        } else {
            JSONObject page;
            try {
                page = read(device, path(request));
            } catch (SecureCredentialPlugin.HttpStatusException status) {
                if (status.code != 409) throw status;
                page = new JSONObject().put("state", "reload");
            }
            // Spoken turns are in events. The watch shows the transcript inline.
            page.remove("calls");
            page.remove("devices");
            page.remove("leg");
            transfer = new Transfer(device.deviceId(), page);
        }
        JSONObject part = transfer.take();
        if (transfer.next != null) pending.put(node, transfer);
        return part;
    }

    /** Keep each ASCII envelope under the Wear message limit, even for one very long turn. */
    static final class Transfer {
        private final String deviceId;
        private final String compressed;
        private int offset;
        private String next;

        Transfer(String deviceId, JSONObject page) throws IOException {
            this.deviceId = deviceId;
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            try (GZIPOutputStream gzip = new GZIPOutputStream(out)) {
                gzip.write(page.toString().getBytes(StandardCharsets.UTF_8));
            }
            compressed = Base64.getUrlEncoder().encodeToString(out.toByteArray());
        }

        JSONObject take() throws JSONException {
            int end = Math.min(offset + 94_000, compressed.length());
            next = end < compressed.length() ? UUID.randomUUID().toString() : null;
            JSONObject part = new JSONObject().put("data", compressed.substring(offset, end)).put("next", next);
            offset = end;
            return part;
        }
    }
}
