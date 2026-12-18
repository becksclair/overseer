package com.heliasar.overseer.wear;

import android.content.Context;
import com.google.android.gms.tasks.Task;
import com.google.android.gms.tasks.Tasks;
import com.google.android.gms.wearable.CapabilityClient;
import com.google.android.gms.wearable.Node;
import com.google.android.gms.wearable.Wearable;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** The node that supplied the thread list owns every subsequent request for that selection. */
public final class WearPhone {
    public static final class ThreadItem {
        public final String id;
        public final String title;
        ThreadItem(JSONObject json) throws JSONException {
            id = json.getString("id");
            title = json.getString("title");
        }
    }

    public static final class ThreadList {
        public final String nodeId;
        public final String selectedId;
        public final String nextCursor;
        public final List<ThreadItem> threads;
        ThreadList(String nodeId, JSONObject json) throws JSONException {
            this.nodeId = nodeId;
            selectedId = json.optString("selectedId", "");
            nextCursor = json.optString("nextCursor", "");
            List<ThreadItem> items = new ArrayList<>();
            JSONArray entries = json.getJSONArray("threads");
            for (int i = 0; i < entries.length(); i++) items.add(new ThreadItem(entries.getJSONObject(i)));
            threads = Collections.unmodifiableList(items);
        }
    }

    public static final class ChatMessage {
        public final String id;
        public final int sequence;
        public final String role;
        public final String text;
        public final String createdAt;
        public final boolean truncated;

        public ChatMessage(String id, int sequence, String role, String text, String createdAt, boolean truncated) {
            this.id = id;
            this.sequence = sequence;
            this.role = role;
            this.text = text;
            this.createdAt = createdAt;
            this.truncated = truncated;
        }

        public static ChatMessage fromJson(JSONObject json) throws JSONException {
            String role = json.getString("role");
            if (!"user".equals(role) && !"assistant".equals(role)) {
                throw new JSONException("Unsupported chat role: " + role);
            }
            return new ChatMessage(
                json.getString("id"),
                json.getInt("sequence"),
                role,
                json.getString("text"),
                json.optString("createdAt", ""),
                json.optBoolean("truncated", false)
            );
        }

        public boolean isUser() {
            return "user".equals(role);
        }
    }

    public static final class ChatPage {
        public final String sessionId;
        public final String assistantName;
        public final List<ChatMessage> messages;
        public final boolean hasMore;
        public final Integer nextBeforeSequence;

        ChatPage(JSONObject json) throws JSONException {
            sessionId = json.getString("sessionId");
            String name = json.optString("assistantName", "Overseer").trim();
            assistantName = name.isEmpty() ? "Overseer" : name;
            List<ChatMessage> items = new ArrayList<>();
            JSONArray entries = json.optJSONArray("messages");
            if (entries != null) {
                for (int i = 0; i < entries.length(); i++) {
                    items.add(ChatMessage.fromJson(entries.getJSONObject(i)));
                }
            }
            messages = Collections.unmodifiableList(items);
            hasMore = json.optBoolean("hasMore", false);
            int next = json.isNull("nextBeforeSequence") ? 0 : json.optInt("nextBeforeSequence", 0);
            nextBeforeSequence = hasMore && next > 0 ? next : null;
        }
    }

    static class PhoneError extends Exception {
        PhoneError(String reason) { super(reason); }
    }

    public static Task<ThreadList> threads(Context context) {
        Context app = context.getApplicationContext();
        return Tasks.withTimeout(Wearable.getCapabilityClient(app)
            .getCapability(WearProtocol.PHONE_CAPABILITY, CapabilityClient.FILTER_REACHABLE), 10, TimeUnit.SECONDS)
            .onSuccessTask(info -> {
                Set<Node> nodes = info.getNodes();
                if (nodes.size() != 1) throw new PhoneError(nodes.isEmpty()
                    ? "Open Overseer on your paired phone."
                    : "More than one phone is reachable. Connect only the phone you want to use.");
                String node = nodes.iterator().next().getId();
                return threads(app, node, "");
            });
    }

    public static Task<ThreadList> threads(Context context, String nodeId, String cursor) {
        JSONObject body = new JSONObject();
        try {
            if (!cursor.isEmpty()) body.put("cursor", cursor);
        } catch (JSONException impossible) { throw new IllegalArgumentException(impossible); }
        return request(context.getApplicationContext(), nodeId, WearProtocol.THREADS, body, 20)
            .onSuccessTask(reply -> Tasks.forResult(new ThreadList(nodeId, reply)));
    }

    public static Task<ChatPage> messages(Context context, String nodeId, String sessionId, Integer beforeSequence) {
        JSONObject body = new JSONObject();
        try {
            body.put("sessionId", sessionId);
            if (beforeSequence != null && beforeSequence > 0) body.put("beforeSequence", beforeSequence);
        } catch (JSONException impossible) { throw new IllegalArgumentException(impossible); }
        return request(context.getApplicationContext(), nodeId, WearProtocol.MESSAGES, body, 20)
            .onSuccessTask(reply -> Tasks.forResult(new ChatPage(reply)));
    }

    static JSONObject identity(String session, String call) {
        try {
            return new JSONObject().put("sessionId", session).put("callId", call);
        } catch (JSONException impossible) {
            throw new IllegalArgumentException(impossible);
        }
    }

    static Task<JSONObject> request(Context app, String node, String path, JSONObject body, int timeoutSeconds) {
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        return Tasks.withTimeout(Wearable.getMessageClient(app).sendRequest(node, path, bytes),
            timeoutSeconds, TimeUnit.SECONDS).onSuccessTask(data -> {
                if (data == null || data.length == 0) throw new PhoneError("The phone did not answer.");
                JSONObject reply = new JSONObject(new String(data, StandardCharsets.UTF_8));
                if (reply.has("error")) throw new PhoneError(reply.getString("error"));
                return Tasks.forResult(reply);
            });
    }

    private WearPhone() {}
}
