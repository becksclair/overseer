package com.heliasar.overseer.wear;

import android.content.Context;
import com.google.android.gms.tasks.Task;
import com.google.android.gms.tasks.Tasks;
import com.google.android.gms.wearable.CapabilityClient;
import com.google.android.gms.wearable.ChannelClient;
import com.google.android.gms.wearable.Node;
import com.google.android.gms.wearable.Wearable;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Base64;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.zip.GZIPInputStream;
import org.json.JSONException;
import org.json.JSONObject;

/** The watch identifies calls by phone and call UUID. Only the phone needs the daemon session. */
public final class WearPhone {
    private static final ExecutorService CHAT = Executors.newSingleThreadExecutor();
    private static final ExecutorService REPLIES = Executors.newCachedThreadPool();

    public record Persona(String nodeId, String name, String language) {
        static Persona from(String node, JSONObject json) throws JSONException {
            return new Persona(node, json.getString("name"), json.getString("language"));
        }
    }

    static class PhoneError extends Exception {
        PhoneError(String reason) { super(reason); }
    }

    private static Task<String> phone(Context app) {
        return Tasks.withTimeout(Wearable.getCapabilityClient(app)
            .getCapability(WearProtocol.PHONE_CAPABILITY, CapabilityClient.FILTER_REACHABLE), 10, TimeUnit.SECONDS)
            .onSuccessTask(info -> {
                Set<Node> nodes = info.getNodes();
                if (nodes.size() != 1) throw new PhoneError(nodes.isEmpty()
                    ? "Open Overseer on your paired phone."
                    : "More than one phone is reachable. Connect only the phone you want to use.");
                return Tasks.forResult(nodes.iterator().next().getId());
            });
    }

    public static Task<Persona> connect(Context context) {
        Context app = context.getApplicationContext();
        return phone(app).onSuccessTask(node -> request(app, node, WearProtocol.PERSONA, new JSONObject(), 20)
            .onSuccessTask(reply -> Tasks.forResult(Persona.from(node, reply))));
    }

    /** Waits until the phone says what became of a recording. Without the audio it goes on with what it has. Blocks. */
    static JSONObject dictate(Context app, String id, long milliseconds, File audio) throws Exception {
        long size = audio == null ? 0 : audio.length();
        ChannelClient channels = Wearable.getChannelClient(app);
        Task<ChannelClient.Channel> opening = phone(app).onSuccessTask(node ->
            channels.openChannel(node, WearProtocol.DICTATION + id + "/" + milliseconds + "/" + size));
        ChannelClient.Channel channel;
        try {
            channel = Tasks.await(opening, 10, TimeUnit.SECONDS);
        } catch (TimeoutException late) {
            // The phone would wait for the audio on a channel that opens after all.
            opening.addOnSuccessListener(channels::close);
            throw late;
        }
        try {
            try (OutputStream out = Tasks.await(channels.getOutputStream(channel))) {
                if (audio != null) Files.copy(audio.toPath(), out);
            }
            InputStream in = Tasks.await(channels.getInputStream(channel));
            // The phone waits up to two minutes for the words. Closing the channel ends a read that takes longer.
            String reply = Tasks.await(Tasks.call(REPLIES, () -> read(in)), 4, TimeUnit.MINUTES);
            return new JSONObject(reply);
        } finally {
            channels.close(channel);
        }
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
            return new JSONObject(read(in));
        }
    }

    private static String read(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int count;
        while ((count = in.read(buffer)) != -1) out.write(buffer, 0, count);
        return out.toString("UTF-8");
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
