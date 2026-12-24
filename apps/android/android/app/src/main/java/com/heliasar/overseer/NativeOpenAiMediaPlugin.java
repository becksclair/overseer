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
import com.heliasar.overseer.media.OpenAiRtcPeer;
import livekit.org.webrtc.VideoFrame;

/** Media ownership follows the foreground call service. All ownership changes run on its main looper. */
@CapacitorPlugin(name = "NativeOpenAiMedia")
public final class NativeOpenAiMediaPlugin extends Plugin {
    private static volatile Handler mainHandler;
    private static NativeOpenAiMediaPlugin current;
    private static volatile OpenAiMediaPeer activeVideoPeer;
    private static Object activeCameraToken;

    private static final LiveCameraSession.VideoFrameSink VIDEO_SINK = new LiveCameraSession.VideoFrameSink() {
        @Override public void onCameraStarted(Object sourceToken) {
            runOnMain(() -> {
                activeCameraToken = sourceToken;
                NativeOpenAiMediaPlugin plugin = current;
                if (plugin != null && plugin.active != null) {
                    plugin.active.applyVideo(true);
                }
            });
        }

        @Override public void onCameraStopped(Object sourceToken) {
            runOnMain(() -> {
                if (activeCameraToken != sourceToken) return;
                activeCameraToken = null;
                NativeOpenAiMediaPlugin plugin = current;
                if (plugin != null && plugin.active != null) {
                    plugin.active.applyVideo(false);
                }
            });
        }

        @Override public boolean isAcceptingFrames() {
            OpenAiMediaPeer peer = activeVideoPeer;
            return peer != null && peer.isVideoSending();
        }

        @Override public boolean pushVideoFrame(VideoFrame frame) {
            OpenAiMediaPeer peer = activeVideoPeer;
            return peer != null && peer.pushVideoFrame(frame);
        }
    };

    private static final int MAX_CLOSED_PEERS = 128;
    private final Handler main = getMainHandler();
    private OpenAiMediaPeer active;
    private final Set<String> closedPeers = new HashSet<>();

    static LiveCameraSession.VideoFrameSink videoFrameSink() {
        return VIDEO_SINK;
    }

    static boolean isCameraAttached() {
        return activeCameraToken != null;
    }

    private static Handler getMainHandler() {
        Handler handler = mainHandler;
        if (handler == null) {
            handler = new Handler(Looper.getMainLooper());
            mainHandler = handler;
        }
        return handler;
    }

    private static void runOnMain(Runnable action) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            action.run();
        } else {
            getMainHandler().post(action);
        }
    }

    @Override public void load() { current = this; }

    @PluginMethod public void offer(PluginCall call) {
        long startedAt = SystemClock.elapsedRealtime();
        main.post(() -> {
            String id = call.getString("id");
            String callId = call.getString("callId", id);
            if (id == null || id.isBlank() || current != this || closedPeers.contains(id)
                || active != null || !CallAudioPlugin.ownsCall(callId)) {
                call.reject("Android call audio is unavailable");
                return;
            }
            Integer dcid = call.getInt("dcid");
            if (call.getData().has("dcid") && (dcid == null || dcid != 4)) {
                call.reject("Unsupported OpenAI data channel ID");
                return;
            }
            try {
                OpenAiRtcPeer.initialize(getContext());
                OpenAiMediaPeer peer = new OpenAiMediaPeer(id, callId, this, main, dcid != null, startedAt);
                active = peer;
                activeVideoPeer = peer;
                peer.offer(getContext(), call, call.getBoolean("sendOnly", false));
            } catch (RuntimeException | UnsatisfiedLinkError error) {
                // Native SDP failures may contain the offending line. Never echo them across the bridge.
                if (findPeer(id) != null) end(id, "Unable to start native OpenAI media");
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

    @PluginMethod public void setVideoEnabled(PluginCall call) {
        withPeer(call, peer -> {
            peer.videoAllowed = call.getBoolean("enabled", false);
            peer.applyVideo(isCameraAttached());
            call.resolve();
        });
    }

    private OpenAiMediaPeer findPeer(String id) {
        return active != null && active.id.equals(id) ? active : null;
    }

    private void withPeer(PluginCall call, Consumer<OpenAiMediaPeer> operation) {
        main.post(() -> {
            OpenAiMediaPeer target = findPeer(call.getString("id"));
            if (target == null) {
                call.reject("OpenAI media has ended");
                return;
            }
            operation.accept(target);
        });
    }

    @PluginMethod public void close(PluginCall call) {
        main.post(() -> {
            String id = call.getString("id");
            if (id != null && !id.isBlank()) {
                if (closedPeers.size() >= MAX_CLOSED_PEERS) closedPeers.clear();
                closedPeers.add(id); // Also fence an offer still queued by JS.
            }
            end(id, "OpenAI media has ended");
            call.resolve();
        });
    }

    void emit(String event, JSObject data) { notifyListeners(event, data); }

    static void focusChanged(String id) {
        if (current != null && current.active != null && id != null && id.equals(current.active.callId))
            current.active.applyAudio();
    }

    static void endFromAudio(String id) {
        if (current == null || !CallAudioPlugin.ownsCall(id)) return;
        if (current.active != null && id != null && id.equals(current.active.callId))
            current.end(current.active.id, "Android call audio has ended");
        current.closedPeers.clear();
    }

    void end(String id, String reason) {
        OpenAiMediaPeer ending = findPeer(id);
        if (ending == null) return;
        active = null;
        if (activeVideoPeer == ending) activeVideoPeer = null;
        closedPeers.add(id);
        ending.close(reason);
    }

    @Override protected void handleOnDestroy() {
        if (current == this) current = null;
        if (active != null) end(active.id, "Activity destroyed");
    }
}
