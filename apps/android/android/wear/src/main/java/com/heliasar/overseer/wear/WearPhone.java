package com.heliasar.overseer.wear;

import android.content.Context;
import com.google.android.gms.tasks.Task;
import com.google.android.gms.tasks.Tasks;
import com.google.android.gms.wearable.CapabilityClient;
import com.google.android.gms.wearable.Node;
import com.google.android.gms.wearable.Wearable;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.zip.GZIPInputStream;
import org.json.JSONException;
import org.json.JSONObject;

/** The watch identifies calls by phone and call UUID. Only the phone needs the daemon session. */
public final class WearPhone {
    private static final ExecutorService CHAT = Executors.newSingleThreadExecutor();

    public record Persona(String nodeId, String name, String language) {
        static Persona from(String node, JSONObject json) throws JSONException {
            return new Persona(node, json.getString("name"), json.getString("language"));
        }
    }

    static class PhoneError extends Exception {
        PhoneError(String reason) { super(reason); }
    }

    public static Task<Persona> connect(Context context) {
        Context app = context.getApplicationContext();
        return Tasks.withTimeout(Wearable.getCapabilityClient(app)
            .getCapability(WearProtocol.PHONE_CAPABILITY, CapabilityClient.FILTER_REACHABLE), 10, TimeUnit.SECONDS)
            .onSuccessTask(info -> {
                Set<Node> nodes = info.getNodes();
                if (nodes.size() != 1) throw new PhoneError(nodes.isEmpty()
                    ? "Open Overseer on your paired phone."
                    : "More than one phone is reachable. Connect only the phone you want to use.");
                String node = nodes.iterator().next().getId();
                return request(app, node, WearProtocol.PERSONA, new JSONObject(), 20)
                    .onSuccessTask(reply -> Tasks.forResult(Persona.from(node, reply)));
            });
    }

    static Task<JSONObject> conversation(Context context, String node, JSONObject query) {
        return part(context.getApplicationContext(), node, query, new StringBuilder());
    }

    private static Task<JSONObject> part(Context app, String node, JSONObject query, StringBuilder data) {
        return request(app, node, WearProtocol.CONVERSATION, query, 35).onSuccessTask(CHAT, reply -> {
            data.append(reply.getString("data"));
            if (reply.has("next"))
                return part(app, node, new JSONObject().put("next", reply.getString("next")), data);
            return Tasks.forResult(unpack(data.toString()));
        });
    }

    static JSONObject unpack(String data) throws IOException, JSONException {
        try (GZIPInputStream in = new GZIPInputStream(new ByteArrayInputStream(Base64.getUrlDecoder().decode(data)))) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int count;
            while ((count = in.read(buffer)) != -1) out.write(buffer, 0, count);
            return new JSONObject(out.toString("UTF-8"));
        }
    }

    static JSONObject identity(String call) {
        try {
            return new JSONObject().put("callId", call);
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
