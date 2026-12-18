package com.heliasar.overseer.wear;

import android.os.Handler;
import android.os.Looper;
import com.google.android.gms.tasks.Task;
import com.google.android.gms.tasks.Tasks;
import com.google.android.gms.wearable.MessageEvent;
import com.google.android.gms.wearable.WearableListenerService;
import java.nio.charset.StandardCharsets;
import org.json.JSONException;
import org.json.JSONObject;

/** Cold status checks never start a call, open the activity, or acquire the microphone. */
public final class WearCallListener extends WearableListenerService {
    @Override public Task<byte[]> onRequest(String node, String path, byte[] data) {
        if (!WearProtocol.STATUS.equals(path)) return null;
        JSONObject payload = parse(data);
        boolean active = payload != null && WearCallService.matches(node, payload);
        return Tasks.forResult((active ? "{\"active\":true}" : "{\"active\":false}")
            .getBytes(StandardCharsets.UTF_8));
    }

    @Override public void onMessageReceived(MessageEvent event) {
        String path = event.getPath();
        boolean isEnded = WearProtocol.ENDED.equals(path);
        boolean isAnalysisMode = WearProtocol.ANALYSIS_MODE.equals(path);
        boolean isMessageAppended = WearProtocol.MESSAGE_APPENDED.equals(path);
        if (!isEnded && !isAnalysisMode && !isMessageAppended) return;
        JSONObject payload = parse(event.getData());
        if (payload == null) return;
        String node = event.getSourceNodeId();
        new Handler(Looper.getMainLooper()).post(() -> {
            if (isEnded) WearCallService.remoteEnded(node, payload);
            else if (isAnalysisMode) WearCallService.remoteAnalysisMode(node, payload);
            else WearCallService.remoteMessageAppended(node, payload);
        });
    }

    private static JSONObject parse(byte[] data) {
        if (data == null) return null;
        try { return new JSONObject(new String(data, StandardCharsets.UTF_8)); }
        catch (JSONException ignored) { return null; }
    }
}
