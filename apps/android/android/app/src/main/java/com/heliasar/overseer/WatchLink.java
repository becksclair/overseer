package com.heliasar.overseer;

import android.content.Context;
import com.google.android.gms.tasks.Task;
import com.google.android.gms.tasks.Tasks;
import com.google.android.gms.wearable.ChannelClient;
import com.google.android.gms.wearable.Node;
import com.google.android.gms.wearable.Wearable;
import com.heliasar.overseer.wear.WearProtocol;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;

/** The watch as Android's own link sees it, over Bluetooth or whatever else connects them. */
final class WatchLink {
    /** @param info null while no Overseer app answers there */
    record Watch(String node, String name, Info info) {}

    record Info(long versionCode, String versionName, boolean canInstall, String attempt, String state,
                long received, int status, String detail) {
        static Info parse(String json) throws Exception {
            JSONObject reply = new JSONObject(json);
            JSONObject update = reply.getJSONObject("update");
            return new Info(reply.getLong("versionCode"), reply.getString("versionName"),
                reply.getBoolean("canInstall"), update.getString("attempt"), update.getString("state"),
                update.getLong("received"), update.getInt("status"), update.getString("detail"));
        }
    }

    private final Context app;
    private volatile ChannelClient.Channel sending;

    WatchLink(Context context) { app = context.getApplicationContext(); }

    /** The watch with Overseer if one answers, else the nearest one, else null. */
    Watch find() {
        List<Node> nodes;
        try {
            nodes = new ArrayList<>(await(Wearable.getNodeClient(app).getConnectedNodes(), 5));
        } catch (Exception unavailable) {
            return null;
        }
        nodes.sort(Comparator.comparing(node -> !node.isNearby()));
        for (Node node : nodes) {
            try {
                return new Watch(node.getId(), node.getDisplayName(), info(node.getId()));
            } catch (Exception silent) {
                // Android reports a missing app and one that is slow to start alike.
            }
        }
        return nodes.isEmpty() ? null : new Watch(nodes.get(0).getId(), nodes.get(0).getDisplayName(), null);
    }

    Info info(String node) throws Exception {
        return Info.parse(ask(node, WearProtocol.WATCH));
    }

    boolean turnOnDebugging(String node) {
        try {
            return new JSONObject(ask(node, WearProtocol.DEBUGGING)).getBoolean("on");
        } catch (Exception silent) {
            return false;
        }
    }

    private String ask(String node, String path) throws Exception {
        byte[] reply = await(Wearable.getMessageClient(app).sendRequest(node, path, new byte[0]), 8);
        return new String(reply, StandardCharsets.UTF_8);
    }

    void send(String node, String attempt, InputStream apk, long size) throws Exception {
        ChannelClient channels = Wearable.getChannelClient(app);
        ChannelClient.Channel channel =
            await(channels.openChannel(node, WearProtocol.UPDATE + size + "/" + attempt), 20);
        sending = channel;
        try (OutputStream out = await(channels.getOutputStream(channel), 20)) {
            apk.transferTo(out);
        } catch (Exception failure) {
            channels.close(channel);
            throw failure;
        }
    }

    void stopSending(String node, String attempt) {
        Wearable.getMessageClient(app)
            .sendRequest(node, WearProtocol.STOP_UPDATE, attempt.getBytes(StandardCharsets.UTF_8));
        ChannelClient.Channel channel = sending;
        sending = null;
        if (channel != null) Wearable.getChannelClient(app).close(channel);
    }

    private static <T> T await(Task<T> task, int seconds) throws Exception {
        return Tasks.await(task, seconds, TimeUnit.SECONDS);
    }
}
