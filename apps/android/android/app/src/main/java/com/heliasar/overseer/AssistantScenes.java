package com.heliasar.overseer;

import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.Parcel;
import java.util.Objects;
import java.util.HashSet;
import android.os.ResultReceiver;
import android.os.SystemClock;
import android.provider.Settings;
import android.view.ViewTreeObserver;
import com.getcapacitor.JSObject;
import java.util.UUID;
import java.util.function.Consumer;
import org.json.JSONArray;
import org.json.JSONObject;

final class AssistantScenes {
    private static final String BIFROST = "dev.bex.skybifrost";
    private static final String HOST = BuildConfig.DEBUG ? BIFROST + ".scenelab.voice" : BIFROST;
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private final AssistantSceneRequests requests = new AssistantSceneRequests();
    private static AssistantScenes current;
    private static long generation;

    private final Context app;
    private final AssistantVoice.Binding call;
    private final String ticket;
    private final String surfaceId = UUID.randomUUID().toString();
    private OverseerVoiceInteractionSession session;
    private AssistantPanel panel;
    private String id, receiver, delivery;
    private int revision;
    private String selected;
    private boolean handedOff, attaching, selecting, awaitingDraw;
    private volatile boolean stopped;
    private JSONArray remoteItems;
    private Bundle futureDraw;
    private final HashSet<String> keys = new HashSet<>();
    private boolean closing;
    private String drawId;

    private final Runnable timeout = () -> fallback(false);

    private AssistantScenes(OverseerVoiceInteractionSession session, AssistantPanel panel,
                            AssistantVoice.Binding call, String ticket) {
        this.session = session;
        this.panel = panel;
        this.call = call;
        this.ticket = ticket;
        app = session.getContext().getApplicationContext();
    }

    static AssistantScenes open(OverseerVoiceInteractionSession session, AssistantPanel panel,
                                AssistantVoice.Binding call, String ticket) {
        if (current != null && current.handedOff && !current.closing
                && current.call.equals(call) && current.active()) return current;
        if (current != null) current.stop();
        current = new AssistantScenes(session, panel, call, ticket);
        current.begin();
        return current;
    }

    static void screenOff() {
        if (current != null) current.stop();
    }

    private void begin() {
        post(new JSObject().put("type", "open").put("generation", ++generation), response -> {
            if (response == null || !response.optBoolean("idle")) {
                if (panel != null) panel.label.setText("Voice only");
                stop();
                return;
            }
            poll();
        });
    }

    private boolean active() {
        return !stopped && call.equals(AssistantVoice.binding()) &&
            app.getSystemService(PowerManager.class).isInteractive() &&
            !app.getSystemService(KeyguardManager.class).isKeyguardLocked();
    }

    private void post(JSObject event, Consumer<JSONObject> reply) {
        if (!active()) { stop(); return; }
        JSObject request = new JSObject().put("sessionId", call.sessionId()).put("epoch", call.epoch())
            .put("callId", call.callId()).put("surfaceId", surfaceId).put("event", event);
        requests.execute(() -> {
            if (stopped || !active()) return;
            try {
                var response = SecureCredentialPlugin.executeRequest(requests.client, SecureCredentialPlugin.config(app),
                    "/v1/assistant/scene", "POST", request, null);
                MAIN.post(() -> {
                    if (active()) reply.accept(response);
                    else stop();
                });
            } catch (Exception unavailable) {
                MAIN.post(() -> {
                    if (active()) reply.accept(null);
                    else stop();
                });
            }
        });
    }

    private void poll() {
        if (stopped || closing) return;
        long started = SystemClock.elapsedRealtime();
        JSObject event = new JSObject().put("type", "poll").put("canMove", prepared && !attaching);
        if (drawId != null) event.put("applied", drawId);
        if (id != null) event.put("id", id).put("revision", revision);
        post(event, response -> {
            if (closing) return;
            if (response == null) {
                if (panel != null && id != null) panel.label.setText("Scene unavailable");
            } else if (response.has("command") && response.optString("id").equals(id)
                    && response.optInt("revision") == revision
                    && SystemClock.elapsedRealtime() - started < response.optLong("remainingMs")) {
                String request = response.optString("requestId", null);
                String action = response.optString("command");
                if (request != null && "leave".equals(action)) {
                    dismiss(request);
                    return;
                }
                if (prepared && !attaching && request != null && !request.equals(drawId)
                        && ("move".equals(action) || "show".equals(action))) {
                    drawId = request;
                    awaitingDraw = true;
                    if (handedOff) command(action);
                    else {
                        if ("move".equals(action)) panel.move();
                        afterDraw();
                    }
                }
            } else if (response.has("scene")) {
                id = response.optString("id");
                revision = response.optInt("revision");
                selected = response.optJSONObject("scene").optString("selected", null);
                remoteItems = null;
                keys.clear();
                JSONArray cards = response.optJSONObject("scene").optJSONArray("items");
                for (int i = 0; cards != null && i < cards.length(); i++)
                    keys.add(cards.optJSONObject(i).optString("id"));
                if (futureDraw != null && futureDraw.getInt("revision") <= revision) {
                    Bundle pending = futureDraw;
                    futureDraw = null;
                    drawn(pending);
                }
                if (!handedOff) {
                    panel.scene(response, this::select);
                    panel.interactive(!attaching && !selecting);
                    afterDraw();
                }
            } else if (response.optBoolean("idle") && id != null) {
                stop();
                return;
            } else if (response.optBoolean("unchanged")) {
                if (handedOff && remoteItems != null) report(remoteItems, false);
                else if (panel != null && panel.isShown()) report(panel.visibleItems(), false);
            }
            if (!stopped) MAIN.postDelayed(this::poll, id == null ? 800 : 1200);
        });
    }

    private void select(String item) {
        if (selecting || attaching || handedOff) return;
        selecting = true;
        panel.interactive(false);
        post(new JSObject().put("type", "select").put("id", id).put("revision", revision)
            .put("itemId", item), result -> {
                selecting = false;
                if (panel == null) return;
                panel.interactive(!attaching);
                if (result == null) panel.label.setText("Selection unconfirmed");
            });
    }

    static JSObject item(String key, int left, int top, int right, int bottom) {
        return new JSObject().put("id", key).put("bounds",
            new JSONArray().put(left).put(top).put(right).put(bottom));
    }

    private void report(JSONArray items, boolean changed) {
        JSObject layout = new JSObject().put("id", id).put("revision", revision).put("items", items);
        if (selected != null) layout.put("selected", selected);
        JSObject event = new JSObject().put("type", "layout").put("layout", layout);
        if (drawId != null && (changed || !awaitingDraw)) event.put("requestId", drawId);
        post(event, ignored -> {});
    }

    private boolean prepared;
    private void afterDraw() {
        AssistantPanel source = panel;
        int expected = revision;
        source.getViewTreeObserver().addOnDrawListener(new ViewTreeObserver.OnDrawListener() {
            boolean fired;
            @Override public void onDraw() {
                if (fired) return;
                fired = true;
                MAIN.post(() -> {
                    if (source.getViewTreeObserver().isAlive()) source.getViewTreeObserver().removeOnDrawListener(this);
                    if (closing || session == null || !active() || panel != source ||
                            !source.isShown() || expected != revision) return;
                    JSONArray items = source.visibleItems();
                    if (items.length() == 0) return;
                    report(items, awaitingDraw);
                    awaitingDraw = false;
                    if (!prepared && !stopped && session != null) prepare();
                });
            }
        });
        source.invalidate();
    }

    // A foreign process cannot instantiate the anonymous ResultReceiver subclass.
    static ResultReceiver frameworkReceiver(ResultReceiver receiver) {
        Parcel parcel = Parcel.obtain();
        try {
            receiver.writeToParcel(parcel, 0);
            parcel.setDataPosition(0);
            return ResultReceiver.CREATOR.createFromParcel(parcel);
        } finally {
            parcel.recycle();
        }
    }

    private void prepare() {
        prepared = true;
        if (android.os.Build.VERSION.SDK_INT < 31 ||
                app.getPackageManager().checkSignatures(app.getPackageName(), HOST) != PackageManager.SIGNATURE_MATCH)
            return;
        attaching = true;
        ResultReceiver reply = new ResultReceiver(MAIN) {
            @Override protected void onReceiveResult(int code, Bundle data) {
                if (closing || !active() || (!attaching && !handedOff)) return;
                try {
                    if (code == 0 || data == null) {
                        if (handedOff) dismiss(null);
                        else fallback(data != null && "overlay_permission".equals(data.getString("reason")));
                    } else if (code == 1 && receiver == null && attaching) {
                        receiver = UUID.fromString(data.getString("receiverId")).toString();
                        offer();
                    } else if (code == 2) drawn(data);
                } catch (RuntimeException malformed) {
                    fallback(false);
                }
            }
        };
        Intent prepare = new Intent(BIFROST + ".PREPARE_SCENE")
            .setClassName(HOST, "sky.bifrost.tv.PrepareSceneActivity")
            .putExtra("sceneId", id).putExtra("revision", revision).putExtra("reply", frameworkReceiver(reply));
        if (AssistantScreenPlugin.state.mayPlace(ticket, SystemClock.elapsedRealtime())
                && AssistantScreenPlugin.mayCapture(app)) prepare.putExtra("avoid", panel.avoid());
        try {
            MAIN.postDelayed(timeout, 12_000);
            session.startAssistantActivity(prepare);
        } catch (RuntimeException unavailable) {
            fallback(false);
        }
    }

    private void offer() {
        int offered = revision;
        post(new JSObject().put("type", "offer").put("id", id).put("revision", offered)
            .put("receiverId", receiver), receipt -> {
                if (!attaching || closing) return;
                if (receipt == null || revision != offered || !receipt.has("deliveryId")) {
                    fallback(false);
                    return;
                }
                delivery = receipt.optString("deliveryId");
                panel.interactive(false);
                command("attach");
            });
    }

    private void drawn(Bundle data) {
        if (delivery == null || !delivery.equals(data.getString("deliveryId")) ||
            !receiver.equals(data.getString("receiverId")) || !id.equals(data.getString("sceneId")) ||
            revision > data.getInt("revision")) return;
        if (revision < data.getInt("revision")) {
            if (futureDraw == null || futureDraw.getInt("revision") < data.getInt("revision"))
                futureDraw = data;
            remoteItems = null;
            return;
        }
        if (!Objects.equals(selected, data.getString("selected"))) return;
        String[] ids = data.getStringArray("itemIds");
        int[] bounds = data.getIntArray("itemBounds");
        if (ids == null || bounds == null || ids.length == 0 || ids.length > 3 || bounds.length != ids.length * 4) return;
        HashSet<String> remaining = new HashSet<>(keys);
        JSONArray items = new JSONArray();
        for (int i = 0; i < ids.length; i++) {
            int k = i * 4;
            if (!remaining.remove(ids[i]) || bounds[k] >= bounds[k + 2] || bounds[k + 1] >= bounds[k + 3]) return;
            items.put(item(ids[i], bounds[k], bounds[k+1], bounds[k+2], bounds[k+3]));
        }
        if (!remaining.isEmpty()) return;
        remoteItems = items;
        MAIN.removeCallbacks(timeout);
        handedOff = true;
        attaching = false;
        report(items, awaitingDraw);
        awaitingDraw = false;
        if (session != null) {
            var source = session;
            panel = null;
            session = null;
            source.finish();
        }
    }

    private void command(String command) {
        if (delivery == null) return;
        app.sendBroadcast(new Intent(BIFROST + ".CONTROL_SCENE").setPackage(HOST)
            .putExtra("sceneId", id).putExtra("deliveryId", delivery).putExtra("command", command));
    }

    private void fallback(boolean needsPermission) {
        if (!attaching) return;
        MAIN.removeCallbacks(timeout);
        attaching = false;
        command("leave");
        delivery = null;
        panel.interactive(!selecting);
        if (needsPermission && android.os.Build.VERSION.SDK_INT >= 31) {
            panel.label.setText("Enable floating view");
            panel.label.setOnClickListener(v -> {
                if (closing || session == null || !active()) return;
                try {
                    session.startAssistantActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                        Uri.parse("package:" + HOST)));
                } catch (RuntimeException missing) {
                    panel.label.setText("Allow Bifröst to appear on top in Settings");
                }
            });
        }
    }

    private void dismiss(String requestId) {
        if (closing || stopped) return;
        closing = true;
        MAIN.removeCallbacks(timeout);
        var source = session;
        if (id != null && active()) {
            command("leave");
            delivery = null;
            JSObject event = new JSObject().put("type", "dismiss").put("id", id);
            if (requestId != null) event.put("requestId", requestId);
            post(event, ignored -> stop());
        } else stop();
        if (source != null) source.finish();
    }

    void hidden() {
        if (!handedOff) {
            session = null;
            dismiss(null);
        }
    }

    private void stop() {
        if (stopped) return;
        stopped = true;
        requests.stop();
        MAIN.removeCallbacks(timeout);
        command("leave");
        if (current == this) current = null;
        if (panel != null) panel.items.removeAllViews();
        panel = null;
        session = null;
    }
}
