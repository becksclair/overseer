package com.heliasar.overseer;

import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.HashSet;
import java.util.Set;
import java.util.function.Consumer;
import livekit.org.webrtc.PeerConnectionFactory;

/** Media ownership follows the foreground call service. All ownership changes run on its main looper. */
@CapacitorPlugin(name = "NativeOpenAiMedia")
public final class NativeOpenAiMediaPlugin extends Plugin {
    private static NativeOpenAiMediaPlugin current;
    private static boolean initialized;
    private final Handler main = new Handler(Looper.getMainLooper());
    private OpenAiMediaPeer active;
    private final Set<String> closedPeers = new HashSet<>();

    @Override public void load() { current = this; }

    @PluginMethod public void offer(PluginCall call) {
        long startedAt = SystemClock.elapsedRealtime();
        main.post(() -> {
            String id = call.getString("id");
            String callId = call.getString("callId", id);
            if (id == null || id.isBlank() || current != this || active != null ||
                !CallAudioPlugin.ownsCall(callId) || closedPeers.contains(id)) {
                call.reject("Android call audio is unavailable");
                return;
            }
            Integer dcid = call.getInt("dcid");
            if (call.getData().has("dcid") && (dcid == null || dcid != 4)) {
                call.reject("Unsupported OpenAI data channel ID");
                return;
            }
            try {
                if (!initialized) {
                    PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(getContext())
                        .createInitializationOptions());
                    initialized = true;
                }
                active = new OpenAiMediaPeer(id, callId, this, main, dcid != null, startedAt);
                active.offer(getContext(), call, call.getBoolean("sendOnly", false));
            } catch (RuntimeException | UnsatisfiedLinkError error) {
                // Native SDP failures may contain the offending line. Never echo them across the bridge.
                if (active != null) end(id, "Unable to start native OpenAI media");
                else call.reject("Unable to start native OpenAI media");
            }
        });
    }

    @PluginMethod public void answer(PluginCall call) { withPeer(call, peer -> peer.answer(call)); }
    @PluginMethod public void stats(PluginCall call) { withPeer(call, peer -> peer.stats(call)); }
    @PluginMethod public void send(PluginCall call) { withPeer(call, peer -> peer.send(call)); }

    @PluginMethod public void setAudio(PluginCall call) {
        withPeer(call, peer -> {
            peer.inputEnabled = call.getBoolean("inputEnabled", true);
            peer.outputEnabled = call.getBoolean("outputEnabled", true);
            peer.applyAudio();
            call.resolve();
        });
    }

    private void withPeer(PluginCall call, Consumer<OpenAiMediaPeer> operation) {
        main.post(() -> {
            if (active == null || !active.id.equals(call.getString("id"))) {
                call.reject("OpenAI media has ended");
                return;
            }
            operation.accept(active);
        });
    }

    @PluginMethod public void close(PluginCall call) {
        main.post(() -> {
            String id = call.getString("id");
            if (id != null && CallAudioPlugin.ownsCall(call.getString("callId", id)))
                closedPeers.add(id); // Also fence an offer still queued by JS.
            end(id, "OpenAI media has ended");
            call.resolve();
        });
    }

    void emit(String event, JSObject data) { notifyListeners(event, data); }

    static void focusChanged(String id) {
        if (current != null && current.active != null && current.active.callId.equals(id))
            current.active.applyAudio();
    }

    static void endFromAudio(String id) {
        if (current == null || !CallAudioPlugin.ownsCall(id)) return;
        if (current.active != null && current.active.callId.equals(id))
            current.end(current.active.id, "Android call audio has ended");
        current.closedPeers.clear();
    }

    void end(String id, String reason) {
        if (active == null || !active.id.equals(id)) return;
        OpenAiMediaPeer ending = active;
        active = null;
        closedPeers.add(id);
        ending.close(reason);
    }

    @Override protected void handleOnDestroy() {
        if (current == this) current = null;
        if (active != null) end(active.id, "Activity destroyed");
    }
}
