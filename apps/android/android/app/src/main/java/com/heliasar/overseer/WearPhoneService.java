package com.heliasar.overseer;

import android.app.KeyguardManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.PowerManager;
import android.util.Log;
import com.google.android.gms.tasks.Task;
import com.google.android.gms.tasks.Tasks;
import com.google.android.gms.wearable.Node;
import com.google.android.gms.wearable.Wearable;
import com.google.android.gms.wearable.WearableListenerService;
import com.heliasar.overseer.media.ActivationResult;
import com.heliasar.overseer.wear.WearProtocol;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;
import java.util.concurrent.Callable;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Paired phone owns enrollment and the exact daemon session. Wear owns both media tracks. */
public final class WearPhoneService extends WearableListenerService {
    // Ordinary handset startup can check the binding without constructing network clients.
    private static final class Network {
        static final ScheduledExecutorService IO = Executors.newSingleThreadScheduledExecutor();
        static final OkHttpClient HTTP = new OkHttpClient.Builder()
            .followRedirects(false).retryOnConnectionFailure(false)
            .connectTimeout(6, TimeUnit.SECONDS).readTimeout(25, TimeUnit.SECONDS)
            .callTimeout(30, TimeUnit.SECONDS).build();
    }
    private static final int MAX_WEAR_BYTES = 95_000;
    private static final int MAX_MESSAGES_HTTP_BYTES = 2 * 1024 * 1024;
    private static final String CALLS = "/v1/openai/calls";
    private static final String CONNECTIONS = "/v1/openai/connections";
    private static final String CONNECTIONS_ACTIVATE = CONNECTIONS + "/activate";
    private static final Pattern TICKET_ID_PATTERN = Pattern.compile("^[A-Za-z0-9_-]{1,256}$");
    private static final int MAX_TRACKED_WARM_TICKETS = 64;
    // Maps "node\0session\0call" -> ticketId; synchronize on `warmTickets`.
    private static final Map<String, String> warmTickets = new LinkedHashMap<>(16, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, String> eldest) {
            return size() > MAX_TRACKED_WARM_TICKETS;
        }
    };
    // Tracks calls that already received full END so late WARM_OFFER replies self-revoke.
    private static final Map<String, Boolean> endedWarmCalls = new LinkedHashMap<>(16, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, Boolean> eldest) {
            return size() > MAX_TRACKED_WARM_TICKETS;
        }
    };
    // Access to the bootstrap socket and retries is serialized on io.
    private static Bootstrap control;
    private static String monitored;
    private static volatile String negotiatingSession;

    interface WarmTicketDeleter {
        void delete(String path) throws Exception;
    }

    interface WarmActivateDaemon {
        int establishControl() throws Exception;
        JSONObject activateOnDaemon(String path, JSONObject body) throws Exception;
        void finishActivatedCall(int epoch) throws Exception;
        void clearUnactivatedCall();
        void startMonitoring(int epoch);
    }

    static boolean negotiating(String session) { return session.equals(negotiatingSession); }

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("wear-companion", MODE_PRIVATE);
    }

    static WearCallBinding binding(Context c) {
        return WearCallBinding.decode(prefs(c).getString("call", null));
    }

    static void selected(Context c, String sessionId) {
        prefs(c).edit().putString("selected", sessionId).apply();
    }

    static void clearEnrollment(Context c, SecureCredentialPlugin.DeviceConfig device, Callable<Void> clearCredential)
        throws Exception {
        // An offer must finish before cleanup, and the next offer must see the cleared credential.
        try {
            Network.IO.submit(() -> {
                WearCallBinding saved = binding(c);
                if (saved != null) {
                    try {
                        finish(c, device, saved);
                        notifyEnded(c, saved);
                    } catch (Exception unavailable) {
                        Log.w("OverseerWear", "Could not confirm watch hangup before clearing enrollment");
                    }
                }
                revokeTrackedWarmTicketsBestEffort(path -> request(device, path, "DELETE", null));
                clearCredential.call();
                synchronized (warmTickets) {
                    warmTickets.clear();
                    endedWarmCalls.clear();
                }
                WearCallBinding remaining = binding(c);
                prefs(c).edit().clear().apply();
                if (remaining != null) {
                    closeControl(remaining.call());
                    notifyEnded(c, remaining);
                }
                return null;
            }).get();
        } catch (ExecutionException failure) {
            if (failure.getCause() instanceof Exception cause) throw cause;
            throw failure;
        }
    }

    static void locationChanged(boolean enabled) {
        Bootstrap active = control;
        if (active != null && active.ready && active.socket != null)
            active.socket.send(CallLocality.sharingFrame(active.session, active.epoch, enabled).toString());
    }

    static void motionChanged(JSONObject motion) {
        Network.IO.execute(() -> {
            Bootstrap active = control;
            if (active == null || !active.ready || active.socket == null) return;
            try {
                JSONObject frame = new JSONObject().put("type", "call.motion")
                    .put("sessionId", active.session)
                    .put("connectionEpoch", active.epoch)
                    .put("motion", motion != null ? motion : JSONObject.NULL);
                if (!active.socket.send(frame.toString()))
                    Log.w("OverseerWear", "Could not queue watch call motion");
            } catch (JSONException ignored) {
                Log.w("OverseerWear", "Could not encode watch call motion");
            }
        });
    }

    static void recover(Context c) {
        if (binding(c) == null) return;
        Context app = c.getApplicationContext();
        Network.IO.execute(() -> {
            WearCallBinding saved = binding(app);
            if (saved != null && !saved.call().equals(monitored)) checkWatch(app, saved, 0);
        });
    }

    @Override public Task<byte[]> onRequest(String node, String path, byte[] request) {
        if (!(WearProtocol.THREADS.equals(path) || WearProtocol.MESSAGES.equals(path)
            || WearProtocol.OFFER.equals(path) || WearProtocol.WARM_OFFER.equals(path)
            || WearProtocol.WARM_ACTIVATE.equals(path) || WearProtocol.END.equals(path)))
            return null;
        Context app = getApplicationContext();
        return Tasks.call(Network.IO, () -> {
            JSONObject response;
            try {
                if (request == null || request.length > MAX_WEAR_BYTES)
                    throw new WristError("Invalid watch request.");
                if (!SecureCredentialPlugin.hasStoredEnrollment(app))
                    throw new WristError("Enroll Overseer on your phone first.");
                JSONObject body = new JSONObject(new String(request, StandardCharsets.UTF_8));
                var device = SecureCredentialPlugin.config(app);
                if (WearProtocol.THREADS.equals(path)) {
                    response = threads(app, device, body);
                } else if (WearProtocol.MESSAGES.equals(path)) {
                    response = messages(device, body);
                } else {
                    String session = body.getString("sessionId");
                    String call = body.getString("callId");
                    if (session.trim().isEmpty() || !UUID.fromString(call).toString().equals(call))
                        throw new WristError("Invalid watch call.");
                    if (BuildConfig.DEBUG) {
                        boolean locked = app.getSystemService(KeyguardManager.class).isDeviceLocked();
                        boolean interactive = app.getSystemService(PowerManager.class).isInteractive();
                        Log.d("OverseerWear", path + " call=" + call + " locked=" + locked + " interactive=" + interactive);
                    }
                    response = WearProtocol.OFFER.equals(path)
                        ? offer(app, device, node, session, call, body.getString("sdp"))
                        : WearProtocol.WARM_OFFER.equals(path)
                            ? warmOffer(device, node, session, call, body.getString("sdp"))
                            : WearProtocol.WARM_ACTIVATE.equals(path)
                                ? warmActivate(
                                    app,
                                    device,
                                    node,
                                    session,
                                    call,
                                    body.optString("ticketId", ""),
                                    body.optString("providerSessionId", "")
                                )
                                : end(
                                    app,
                                    device,
                                    node,
                                    session,
                                    call,
                                    body.optString("ticketId", ""),
                                    body.optBoolean("warmTicketOnly", false)
                                );
                }
            } catch (Exception e) {
                Log.w("OverseerWear", "Request failed on " + path + " (" + e.getClass().getSimpleName() + ")");
                response = new JSONObject().put("error", problem(e));
            }
            return bytes(response);
        });
    }

    static String problem(Exception error) {
        if (error instanceof WristError) return error.getMessage();
        if (error instanceof SecureCredentialPlugin.HttpStatusException status) {
            if (status.code == 401) return "Reconnect Overseer on your phone.";
            if (status.code == 402) {
                return "Your OpenAI account is out of credits. Voice calls will work again once you top it up.";
            }
        }
        return "Phone could not reach this conversation. Try again.";
    }

    static JSONArray threadRows(JSONArray items) throws JSONException {
        JSONArray rows = new JSONArray();
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.getJSONObject(i);
            if (available(item)) rows.put(row(item));
        }
        return rows;
    }

    private static JSONObject row(JSONObject item) throws JSONException {
        JSONObject library = item.optJSONObject("library");
        String fallback = "Conversation with " + item.getJSONObject("persona").getString("displayName");
        String title = library == null ? fallback : library.optString("title", fallback);
        return new JSONObject().put("id", item.getString("sessionId")).put("title", title);
    }

    private static boolean available(JSONObject item) {
        return "openai".equals(item.optString("provider")) && item.isNull("deletion");
    }

    private static JSONObject threads(Context c, SecureCredentialPlugin.DeviceConfig device, JSONObject body) throws Exception {
        String cursor = body.optString("cursor", "");
        String path = "/v1/sessions?view=library&limit=50";
        if (!cursor.isEmpty()) {
            if (cursor.length() > 4096) throw new WristError("Invalid thread page.");
            path += "&cursor=" + SecureCredentialPlugin.encodePathComponent(cursor);
        }
        JSONObject page = request(device, path, "GET", null);
        JSONArray rows = threadRows(page.getJSONArray("sessions"));
        JSONObject result = new JSONObject().put("threads", rows);
        if (!page.isNull("nextCursor")) result.put("nextCursor", page.getString("nextCursor"));
        String selected = prefs(c).getString("selected", null);
        if (!cursor.isEmpty() || selected == null) return result;

        for (int i = 0; i < rows.length(); i++)
            if (selected.equals(rows.getJSONObject(i).getString("id"))) return result.put("selectedId", selected);
        try {
            JSONObject item = request(device, "/v1/sessions/" + SecureCredentialPlugin.encodePathComponent(selected)
                + "?view=library", "GET", null);
            if (available(item)) {
                rows.put(row(item));
                result.put("selectedId", selected);
            }
        } catch (SecureCredentialPlugin.HttpStatusException gone) {
            if (gone.code != 404) throw gone;
        }
        return result;
    }

    private static JSONObject messages(SecureCredentialPlugin.DeviceConfig device, JSONObject body) throws Exception {
        String session = body.optString("sessionId", "").trim();
        if (session.isEmpty()) throw new WristError("Invalid thread selection.");
        int beforeSequence = 0;
        if (body.has("beforeSequence") && !body.isNull("beforeSequence")) {
            beforeSequence = body.optInt("beforeSequence", -1);
            if (beforeSequence <= 0) throw new WristError("Invalid message page.");
        }
        String path = "/v1/sessions/" + SecureCredentialPlugin.encodePathComponent(session) + "/messages?limit=30";
        if (beforeSequence > 0) path += "&beforeSequence=" + beforeSequence;
        JSONObject page = SecureCredentialPlugin.executeRequest(
            Network.HTTP, device, path, "GET", null, MAX_MESSAGES_HTTP_BYTES);
        return packMessagesReply(page, MAX_WEAR_BYTES);
    }

    static JSONObject packMessagesReply(JSONObject page, int maxBytes) throws JSONException {
        String sessionId = page.getString("sessionId");
        String assistantName = page.optString("assistantName", "Overseer").trim();
        if (assistantName.isEmpty()) assistantName = "Overseer";
        JSONArray incoming = page.optJSONArray("messages");
        int total = incoming == null ? 0 : incoming.length();
        boolean sourceHasMore = page.optBoolean("hasMore", false);
        Integer sourceNext = page.isNull("nextBeforeSequence") ? null : page.optInt("nextBeforeSequence", 0);
        if (sourceNext != null && sourceNext <= 0) sourceNext = null;

        List<JSONObject> normalized = new ArrayList<>(total);
        for (int i = 0; i < total; i++) {
            JSONObject item = incoming.getJSONObject(i);
            String role = item.optString("role", "");
            String text = item.optString("text", "").trim();
            int sequence = item.optInt("sequence", 0);
            if ((!"user".equals(role) && !"assistant".equals(role)) || text.isEmpty() || sequence <= 0) continue;
            normalized.add(new JSONObject()
                .put("id", item.getString("id"))
                .put("sequence", sequence)
                .put("role", role)
                .put("text", text)
                .put("createdAt", item.optString("createdAt", "")));
        }

        List<JSONObject> packed = new ArrayList<>();
        int firstIncluded = normalized.size();
        for (int i = normalized.size() - 1; i >= 0; i--) {
            JSONObject candidateItem = normalized.get(i);
            List<JSONObject> trial = new ArrayList<>(packed.size() + 1);
            trial.add(candidateItem);
            trial.addAll(packed);
            boolean hasMore = sourceHasMore || i > 0;
            Integer nextBefore = hasMore ? (i > 0 ? candidateItem.getInt("sequence") : sourceNext) : null;
            JSONObject trialEnvelope = messagesEnvelope(sessionId, assistantName, trial, hasMore, nextBefore);
            if (bytes(trialEnvelope).length <= maxBytes) {
                packed = trial;
                firstIncluded = i;
                continue;
            }
            if (packed.isEmpty()) {
                // Single message exceeds the Wear Data Layer transport limit; trim explicitly so the page still loads.
                JSONObject clipped = fitSingleMessage(sessionId, assistantName, candidateItem, sourceHasMore || i > 0,
                    (sourceHasMore || i > 0) ? (i > 0 ? candidateItem.getInt("sequence") : sourceNext) : null,
                    maxBytes);
                packed.add(clipped);
                firstIncluded = i;
            }
            break;
        }

        boolean hasMore = !packed.isEmpty() && (sourceHasMore || firstIncluded > 0);
        Integer nextBefore = hasMore
            ? (firstIncluded > 0 ? packed.get(0).getInt("sequence") : sourceNext)
            : null;
        return messagesEnvelope(sessionId, assistantName, packed, hasMore, nextBefore);
    }

    private static JSONObject fitSingleMessage(
        String sessionId, String assistantName, JSONObject item,
        boolean hasMore, Integer nextBefore, int maxBytes
    ) throws JSONException {
        String original = item.getString("text");
        String suffix = "… (continued on phone)";
        int low = 0;
        int high = original.length();
        JSONObject best = null;
        while (low <= high) {
            int mid = (low + high) >>> 1;
            int end = mid;
            if (end > 0 && end < original.length() && Character.isHighSurrogate(original.charAt(end - 1))) end--;
            String snippet = original.substring(0, end).trim() + suffix;
            JSONObject candidate = new JSONObject(item.toString())
                .put("text", snippet)
                .put("truncated", true);
            JSONObject env = messagesEnvelope(sessionId, assistantName, List.of(candidate), hasMore, nextBefore);
            if (bytes(env).length <= maxBytes) {
                best = candidate;
                low = mid + 1;
            } else {
                high = mid - 1;
            }
        }
        return best != null ? best : new JSONObject(item.toString()).put("text", suffix).put("truncated", true);
    }

    private static JSONObject messagesEnvelope(
        String sessionId, String assistantName, List<JSONObject> items,
        boolean hasMore, Integer nextBefore
    ) throws JSONException {
        JSONArray array = new JSONArray();
        for (JSONObject item : items) array.put(item);
        JSONObject out = new JSONObject()
            .put("sessionId", sessionId)
            .put("assistantName", assistantName)
            .put("messages", array)
            .put("hasMore", hasMore);
        if (nextBefore != null) out.put("nextBeforeSequence", nextBefore);
        return out;
    }

    static final class LiveChatTracker {
        private String activeTaskId = "";
        private final Set<String> observedTasks = new HashSet<>();
        private final Map<String, List<String>> taskReplies = new HashMap<>();

        static final class Result {
            final JSONObject message;
            final boolean verifyWithServer;

            Result(JSONObject message, boolean verifyWithServer) {
                this.message = message;
                this.verifyWithServer = verifyWithServer;
            }
        }

        Result apply(JSONObject event, boolean replay) throws JSONException {
            String eventType = event.optString("type", "");
            JSONObject payload = event.optJSONObject("payload");
            String taskId = event.isNull("taskId") ? "" : event.optString("taskId", "");
            boolean wasObserved = !taskId.isEmpty() && observedTasks.contains(taskId);
            if ("TaskAccepted".equals(eventType)) {
                if (!taskId.isEmpty()) observedTasks.add(taskId);
                if (payload != null && !payload.optBoolean("queued", false)) activeTaskId = taskId;
            } else if ("TaskProgress".equals(eventType) && payload != null && payload.optBoolean("started", false)) {
                if (!taskId.isEmpty()) observedTasks.add(taskId);
                activeTaskId = taskId;
            } else if ("TaskCompleted".equals(eventType) || "TaskCancelled".equals(eventType)
                || "TaskFailed".equals(eventType)) {
                if (!taskId.isEmpty()) observedTasks.remove(taskId);
                if (activeTaskId.equals(taskId)) activeTaskId = "";
            }
            JSONObject projected = liveChatMessage(event, activeTaskId, taskReplies);
            if (replay || projected == null) return null;
            boolean verify = "TaskCompleted".equals(eventType) && !taskId.isEmpty() && !wasObserved;
            return new Result(projected, verify);
        }
    }

    static JSONObject liveChatMessage(JSONObject event, String activeTaskId, Map<String, List<String>> taskReplies)
        throws JSONException {
        String type = event.optString("type", "");
        int sequence = event.optInt("sequence", 0);
        String eventId = event.optString("eventId", "");
        String createdAt = event.optString("createdAt", "");
        String taskId = event.isNull("taskId") ? "" : event.optString("taskId", "");
        JSONObject payload = event.optJSONObject("payload");
        if (payload == null || sequence <= 0 || eventId.isEmpty()) return null;

        switch (type) {
            case "UserTurnFinal": {
                String text = payload.optString("text", "").trim();
                return text.isEmpty() ? null : liveMessageRow(eventId, sequence, "user", text, createdAt);
            }
            case "TaskAccepted": {
                JSONObject submission = payload.optJSONObject("submission");
                if (submission == null) return null;
                String text = submission.optString("text", "").trim();
                if (text.isEmpty()) text = joinNames(submission.optJSONArray("attachments"), "filename");
                return text.isEmpty() ? null : liveMessageRow(eventId + ":submission", sequence, "user", text, createdAt);
            }
            case "AssistantTurnFinal": {
                String effectiveTask = !taskId.isEmpty() ? taskId
                    : ("operator".equals(event.optString("source")) ? activeTaskId : "");
                String rawText = payload.optString("text", "");
                if (effectiveTask != null && !effectiveTask.isEmpty()) {
                    taskReplies.computeIfAbsent(effectiveTask, ignored -> new ArrayList<>()).add(rawText);
                }
                if (payload.optBoolean("displayed", false)) return null;
                String text = rawText.trim();
                return text.isEmpty() ? null : liveMessageRow(eventId, sequence, "assistant", text, createdAt);
            }
            case "TaskDisplay": {
                String text = payload.optString("text", "").trim();
                if (text.isEmpty()) text = joinNames(payload.optJSONArray("assets"), "title");
                return text.isEmpty() ? null : liveMessageRow(eventId, sequence, "assistant", text, createdAt);
            }
            case "TaskQuestion":
            case "TaskApprovalRequired": {
                String text = payload.optString("prompt", "").trim();
                return text.isEmpty() ? null : liveMessageRow(eventId, sequence, "assistant", text, createdAt);
            }
            case "TaskCompleted": {
                List<String> spoken = taskId.isEmpty() ? null : taskReplies.remove(taskId);
                String rawSummary = payload.isNull("summary") ? null : payload.optString("summary", null);
                String summary = rawSummary == null ? "" : rawSummary.trim();
                boolean alreadySpoken = rawSummary != null && spoken != null
                    && (spoken.contains(rawSummary) || rawSummary.equals(String.join("\n\n", spoken)));
                return (summary.isEmpty() || alreadySpoken)
                    ? null : liveMessageRow(eventId, sequence, "assistant", summary, createdAt);
            }
            case "TaskCancelled":
            case "TaskFailed":
            case "SessionError":
                if (!taskId.isEmpty()) taskReplies.remove(taskId);
                return null;
            default:
                return null;
        }
    }

    private static String joinNames(JSONArray items, String field) {
        if (items == null) return "";
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.optJSONObject(i);
            String value = item == null ? "" : item.optString(field, "").trim();
            if (value.isEmpty()) continue;
            if (out.length() > 0) out.append(", ");
            out.append(value);
        }
        return out.toString();
    }

    private static JSONObject liveMessageRow(String id, int sequence, String role, String text, String createdAt)
        throws JSONException {
        return new JSONObject()
            .put("id", id)
            .put("sequence", sequence)
            .put("role", role)
            .put("text", text)
            .put("createdAt", createdAt);
    }

    static boolean isAudioOnlyWatchSdp(String sdp) {
        if (sdp == null) return false;
        String lower = sdp.toLowerCase(Locale.ROOT);
        if (!(lower.startsWith("v=0\r\n") || lower.startsWith("v=0\n") || lower.startsWith("v=0\r"))) {
            return false;
        }
        boolean hasAudio = lower.contains("\nm=audio ") || lower.contains("\rm=audio ");
        boolean hasVideo = lower.startsWith("m=video ")
            || lower.contains("\nm=video ")
            || lower.contains("\rm=video ");
        return hasAudio && !hasVideo;
    }

    static boolean isValidTicketId(String ticketId) {
        return ticketId != null && TICKET_ID_PATTERN.matcher(ticketId).matches();
    }

    static boolean isValidProviderSessionId(String providerSessionId) {
        return isValidTicketId(providerSessionId);
    }

    static JSONObject buildWarmActivateDaemonBody(
        String session,
        String call,
        int connectionEpoch,
        String ticketId,
        String providerSessionId
    ) throws JSONException {
        return new JSONObject()
            .put("sessionId", session)
            .put("connectionEpoch", connectionEpoch)
            .put("ticketId", ticketId)
            .put("providerSessionId", providerSessionId)
            .put("surface", "watch")
            .put("voiceCallId", call)
            .put("audioOnly", true);
    }

    static JSONObject buildWarmActivatedWatchReply(
        String session,
        String call,
        String ticketId,
        JSONObject daemonReply
    ) throws JSONException {
        boolean ok = Boolean.TRUE.equals(daemonReply.opt("ok"));
        JSONObject out = new JSONObject()
            .put("sessionId", session)
            .put("callId", call)
            .put("ticketId", ticketId)
            .put("ok", ok);
        if (ok) {
            out.put("type", "WARM_ACTIVATED");
            out.put("connectMode", "instant_connect");
            String providerId = daemonReply.optString("providerSessionId", "");
            if (!providerId.isEmpty()) out.put("providerSessionId", providerId);
            if (daemonReply.has("ticketAgeMs") && !daemonReply.isNull("ticketAgeMs")) {
                out.put("ticketAgeMs", daemonReply.optLong("ticketAgeMs", 0L));
            }
            if (daemonReply.has("refreshedCount") && !daemonReply.isNull("refreshedCount")) {
                out.put("refreshedCount", daemonReply.optInt("refreshedCount", 0));
            }
        } else {
            out.put("connectMode", "instant_connect_fallback");
            String reason = daemonReply == null ? "" : daemonReply.optString("fallbackReason", "");
            out.put("fallbackReason", reason.isEmpty() ? "activate_rejected" : reason);
        }
        return out;
    }

    static JSONObject buildWarmActivateFallbackReply(
        String session,
        String call,
        String ticketId,
        String fallbackReason
    ) throws JSONException {
        return new JSONObject()
            .put("sessionId", session)
            .put("callId", call)
            .put("ticketId", ticketId == null ? "" : ticketId)
            .put("ok", false)
            .put("connectMode", "instant_connect_fallback")
            .put("fallbackReason", fallbackReason == null || fallbackReason.isEmpty() ? "activate_failed" : fallbackReason);
    }

    static JSONObject executeWarmActivate(
        String node,
        String session,
        String call,
        String ticketId,
        String providerSessionId,
        WarmActivateDaemon ops
    ) throws Exception {
        if (!isValidTicketId(ticketId) || !isValidProviderSessionId(providerSessionId)) {
            return buildWarmActivateFallbackReply(session, call, ticketId, "invalid_activate_args");
        }
        if (isWarmCallEnded(node, session, call)) {
            untrackWarmTicketIfMatches(node, session, call, ticketId);
            return buildWarmActivateFallbackReply(session, call, ticketId, "ended");
        }
        int epoch = 0;
        boolean mayBeActive = false;
        try {
            epoch = ops.establishControl();
            if (isWarmCallEnded(node, session, call)) {
                ops.clearUnactivatedCall();
                untrackWarmTicketIfMatches(node, session, call, ticketId);
                return buildWarmActivateFallbackReply(session, call, ticketId, "ended");
            }
            JSONObject body = buildWarmActivateDaemonBody(session, call, epoch, ticketId, providerSessionId);
            mayBeActive = true;
            JSONObject daemonReply;
            try {
                daemonReply = ops.activateOnDaemon(CONNECTIONS_ACTIVATE, body);
            } catch (SecureCredentialPlugin.HttpStatusException status) {
                // A gateway/server error can arrive after the daemon has attached the call.
                mayBeActive = status.code < 400 || status.code >= 500;
                throw status;
            } finally {
                untrackWarmTicketIfMatches(node, session, call, ticketId);
            }
            ActivationResult result = ActivationResult.parse(daemonReply, providerSessionId);
            if (result == ActivationResult.UNKNOWN) throw new java.io.IOException("Invalid activation reply");
            if (result == ActivationResult.REJECTED) {
                ops.clearUnactivatedCall();
                return buildWarmActivatedWatchReply(session, call, ticketId, daemonReply);
            }
            if (isWarmCallEnded(node, session, call)) {
                ops.finishActivatedCall(epoch);
                return buildWarmActivateFallbackReply(session, call, ticketId, "ended");
            }
            ops.startMonitoring(epoch);
            return buildWarmActivatedWatchReply(session, call, ticketId, daemonReply);
        } catch (Exception failure) {
            if (mayBeActive && epoch > 0) {
                try {
                    ops.finishActivatedCall(epoch);
                } catch (Exception cleanup) {
                    failure.addSuppressed(cleanup);
                    // The POST may have succeeded despite a lost response. Keep the saved binding watched.
                    ops.startMonitoring(epoch);
                }
            } else {
                ops.clearUnactivatedCall();
                if (failure instanceof SecureCredentialPlugin.HttpStatusException status) {
                    untrackWarmTicketIfMatches(node, session, call, ticketId);
                    if (status.code != 401 && status.code != 403)
                        return buildWarmActivateFallbackReply(session, call, ticketId, "http_" + status.code);
                }
            }
            throw failure;
        }
    }

    private static String warmTicketKey(String node, String session, String call) {
        return node + "\0" + session + "\0" + call;
    }

    static void trackWarmTicket(String node, String session, String call, String ticketId) {
        tryTrackWarmTicket(node, session, call, ticketId);
    }

    static boolean tryTrackWarmTicket(String node, String session, String call, String ticketId) {
        if (node == null || session == null || call == null) return true;
        String key = warmTicketKey(node, session, call);
        synchronized (warmTickets) {
            if (endedWarmCalls.containsKey(key)) return false;
            if (isValidTicketId(ticketId)) {
                warmTickets.put(key, ticketId);
            }
            return true;
        }
    }

    static boolean isWarmCallEnded(String node, String session, String call) {
        if (node == null || session == null || call == null) return false;
        synchronized (warmTickets) {
            return endedWarmCalls.containsKey(warmTicketKey(node, session, call));
        }
    }

    static void markWarmCallEnded(String node, String session, String call) {
        if (node == null || session == null || call == null) return;
        synchronized (warmTickets) {
            endedWarmCalls.put(warmTicketKey(node, session, call), Boolean.TRUE);
        }
    }

    static void clearTrackedWarmTicketsForTest() {
        synchronized (warmTickets) {
            warmTickets.clear();
            endedWarmCalls.clear();
        }
    }

    static String extractValidTicketId(JSONObject answer) {
        if (answer == null || answer.isNull("ticketId")) return null;
        Object raw = answer.opt("ticketId");
        if (!(raw instanceof String value)) return null;
        return isValidTicketId(value) ? value : null;
    }

    static List<String> collectWarmTicketsForEnd(
        String node,
        String session,
        String call,
        String requestTicketId,
        boolean warmTicketOnly
    ) {
        String tracked = null;
        if (node != null && session != null && call != null) {
            synchronized (warmTickets) {
                tracked = warmTickets.get(warmTicketKey(node, session, call));
            }
        }
        java.util.LinkedHashSet<String> toRevoke = new java.util.LinkedHashSet<>();
        if (isValidTicketId(requestTicketId)) {
            toRevoke.add(requestTicketId);
        }
        boolean includeTracked = !warmTicketOnly
            || !isValidTicketId(requestTicketId)
            || requestTicketId.equals(tracked);
        if (includeTracked && isValidTicketId(tracked)) {
            toRevoke.add(tracked);
        }
        return new ArrayList<>(toRevoke);
    }

    static void untrackWarmTicketIfMatches(String node, String session, String call, String ticketId) {
        if (node == null || session == null || call == null || !isValidTicketId(ticketId)) return;
        String key = warmTicketKey(node, session, call);
        synchronized (warmTickets) {
            if (ticketId.equals(warmTickets.get(key))) {
                warmTickets.remove(key);
            }
        }
    }

    static void revokeTrackedWarmTicketsBestEffort(WarmTicketDeleter deleter) {
        List<String> snapshot;
        synchronized (warmTickets) {
            snapshot = new ArrayList<>(warmTickets.values());
        }
        for (String ticketId : snapshot) {
            try {
                revokeWarmTicket(deleter, ticketId);
            } catch (Exception unavailable) {
                Log.w("OverseerWear", "Could not revoke watch warm ticket during cleanup");
            }
        }
    }

    static boolean revokeWarmTicket(WarmTicketDeleter deleter, String ticketId) throws Exception {
        if (!isValidTicketId(ticketId)) return false;
        String path = CONNECTIONS + "/" + SecureCredentialPlugin.encodePathComponent(ticketId);
        try {
            deleter.delete(path);
            return true;
        } catch (SecureCredentialPlugin.HttpStatusException status) {
            if (status.code == 401 || status.code == 403 || status.code == 404
                || status.code == 405 || status.code == 410 || status.code == 501) {
                return false;
            }
            throw status;
        }
    }

    private static JSONObject warmOffer(SecureCredentialPlugin.DeviceConfig device,
                                        String node, String session, String call, String sdp) throws Exception {
        if (!SecureCredentialPlugin.isValidOpenAiSdp(sdp) || !isAudioOnlyWatchSdp(sdp))
            throw new WristError("Invalid watch audio-only warm offer.");
        if (isWarmCallEnded(node, session, call))
            throw new WristError("Watch call has already ended.");
        JSONObject item = request(device, "/v1/sessions/" + SecureCredentialPlugin.encodePathComponent(session), "GET", null);
        if (!available(item) || !session.equals(item.getString("sessionId")))
            throw new WristError("This thread is unavailable for OpenAI voice.");
        JSONObject payload = new JSONObject()
            .put("sessionId", session)
            .put("voiceCallId", call)
            .put("sdp", sdp)
            .put("dcid", 4)
            .put("surface", "watch")
            .put("audioOnly", true);
        JSONObject answer;
        try {
            answer = request(device, CONNECTIONS, "POST", payload);
        } catch (SecureCredentialPlugin.HttpStatusException status) {
            if (status.code == 404 || status.code == 501)
                throw new WristError("Instant Connect is unavailable on this server.");
            throw status;
        }
        String ticketId = extractValidTicketId(answer);
        try {
            if (answer.has("ticketId") && !answer.isNull("ticketId")) {
                answer.getString("ticketId");
            }
            String remote = answer.getString("answerSdp");
            if (!SecureCredentialPlugin.isValidOpenAiSdp(remote) || !isAudioOnlyWatchSdp(remote)) {
                throw new WristError("Invalid warm voice service answer.");
            }
            JSONObject result = new JSONObject()
                .put("sessionId", session)
                .put("callId", call)
                .put("sdp", remote);
            if (answer.has("ticketId") && !answer.isNull("ticketId")) {
                result.put("ticketId", answer.getString("ticketId"));
            }
            if (answer.has("expiresAtMs") && !answer.isNull("expiresAtMs")) {
                result.put("expiresAtMs", answer.getLong("expiresAtMs"));
            }
            if (bytes(result).length > MAX_WEAR_BYTES) {
                throw new WristError("Warm voice service answer is too large.");
            }
            if (!tryTrackWarmTicket(node, session, call, ticketId)) {
                throw new WristError("Watch call has already ended.");
            }
            return result;
        } catch (Exception failure) {
            if (isValidTicketId(ticketId)) {
                try {
                    revokeWarmTicket(path -> request(device, path, "DELETE", null), ticketId);
                } catch (Exception ignored) {}
            }
            throw failure;
        }
    }

    private static JSONObject warmActivate(
        Context c,
        SecureCredentialPlugin.DeviceConfig device,
        String node,
        String session,
        String call,
        String ticketId,
        String providerSessionId
    ) throws Exception {
        try { CallMotion.syncRegistration(c); } catch (RuntimeException | LinkageError ignored) {}
        if (!isValidTicketId(ticketId) || !isValidProviderSessionId(providerSessionId)) {
            return buildWarmActivateFallbackReply(session, call, ticketId, "invalid_activate_args");
        }
        if (isWarmCallEnded(node, session, call)) {
            untrackWarmTicketIfMatches(node, session, call, ticketId);
            return buildWarmActivateFallbackReply(session, call, ticketId, "ended");
        }
        Task<List<Node>> nodes = Wearable.getNodeClient(c).getConnectedNodes();
        JSONObject item = request(device, "/v1/sessions/" + SecureCredentialPlugin.encodePathComponent(session), "GET", null);
        if (!available(item) || !session.equals(item.getString("sessionId")))
            throw new WristError("This thread is unavailable for OpenAI voice.");
        WearCallBinding opening = new WearCallBinding(node, session, call, 0);
        WearCallBinding previous = binding(c);
        if (previous != null) {
            monitorIfNeeded(c, previous);
            if (!previous.node().equals(node) || previous.call().equals(call) || !watchReportsActive(c, opening))
                throw new WristError("A watch call is already in progress.");
            finish(c, device, previous);
        }
        final WearCallBinding[] liveHolder = new WearCallBinding[] { opening };
        try {
            save(c, opening);
            negotiatingSession = session;
            if (!SecureCredentialPlugin.pauseForWatch(session))
                throw new WristError("Finish the call or connection on your phone first.");
            return executeWarmActivate(node, session, call, ticketId, providerSessionId, new WarmActivateDaemon() {
                @Override public int establishControl() throws Exception {
                    control = new Bootstrap(c, device, opening, item.getInt("lastSequence"), watchName(nodes, node));
                    int epoch = control.establish();
                    WearCallBinding live = new WearCallBinding(node, session, call, epoch);
                    liveHolder[0] = live;
                    save(c, live);
                    return epoch;
                }
                @Override public JSONObject activateOnDaemon(String path, JSONObject body) throws Exception {
                    return request(device, path, "POST", body);
                }
                @Override public void finishActivatedCall(int epoch) throws Exception {
                    WearCallBinding target = liveHolder[0].epoch() == epoch
                        ? liveHolder[0]
                        : new WearCallBinding(node, session, call, epoch);
                    closeControl(call);
                    finish(c, device, target);
                }
                @Override public void clearUnactivatedCall() {
                    closeControl(call);
                    monitored = null;
                    clearFinishedBinding(c, liveHolder[0]);
                }
                @Override public void startMonitoring(int epoch) {
                    WearCallBinding target = liveHolder[0].epoch() == epoch
                        ? liveHolder[0]
                        : new WearCallBinding(node, session, call, epoch);
                    checkLater(c, target, 0);
                }
            });
        } catch (Exception failure) {
            closeControl(call);
            if (liveHolder[0].epoch() == 0) {
                clearFinishedBinding(c, liveHolder[0]);
            }
            throw failure;
        } finally {
            negotiatingSession = null;
            SecureCredentialPlugin.resumeAfterWatch();
        }
    }

    private static JSONObject offer(Context c, SecureCredentialPlugin.DeviceConfig device, String node,
                                    String session, String call, String sdp) throws Exception {
        try { CallMotion.syncRegistration(c); } catch (RuntimeException | LinkageError ignored) {}
        if (!SecureCredentialPlugin.isValidOpenAiSdp(sdp)) throw new WristError("Invalid watch audio offer.");
        Task<List<Node>> nodes = Wearable.getNodeClient(c).getConnectedNodes();
        JSONObject item = request(device, "/v1/sessions/" + SecureCredentialPlugin.encodePathComponent(session), "GET", null);
        if (!available(item) || !session.equals(item.getString("sessionId")))
            throw new WristError("This thread is unavailable for OpenAI voice.");
        WearCallBinding opening = new WearCallBinding(node, session, call, 0);
        WearCallBinding previous = binding(c);
        if (previous != null) {
            monitorIfNeeded(c, previous);
            if (!previous.node().equals(node) || previous.call().equals(call) || !watchReportsActive(c, opening))
                throw new WristError("A watch call is already in progress.");
            // Only the call currently displayed on this watch may replace its abandoned binding.
            finish(c, device, previous);
        }
        WearCallBinding live = opening;
        try {
            save(c, opening);
            negotiatingSession = session;
            if (!SecureCredentialPlugin.pauseForWatch(session))
                throw new WristError("Finish the call or connection on your phone first.");
            control = new Bootstrap(c, device, opening, item.getInt("lastSequence"), watchName(nodes, node));
            int epoch = control.establish();
            live = new WearCallBinding(node, session, call, epoch);
            save(c, live);
            JSONObject answer = request(device, CALLS, "POST", live.daemonFence().put("sdp", sdp).put("dcid", 4));
            String remote = answer.getString("answerSdp");
            if (!SecureCredentialPlugin.isValidOpenAiSdp(remote))
                throw new WristError("Invalid voice service answer.");
            JSONObject result = live.identity().put("sdp", remote);
            if (bytes(result).length > MAX_WEAR_BYTES) throw new WristError("Voice service answer is too large.");
            checkLater(c, live, 0);
            return result;
        } catch (Exception failure) {
            closeControl(call);
            try {
                finish(c, device, live);
            } catch (Exception cleanup) {
                failure.addSuppressed(cleanup);
                checkLater(c, live, 0);
            }
            throw failure;
        } finally {
            negotiatingSession = null;
            SecureCredentialPlugin.resumeAfterWatch();
        }
    }

    private static String watchName(Task<List<Node>> nodes, String nodeId) throws InterruptedException {
        try {
            for (Node peer : Tasks.await(nodes, 250, TimeUnit.MILLISECONDS))
                if (nodeId.equals(peer.getId())) return peer.getDisplayName();
        } catch (CancellationException | ExecutionException | TimeoutException ignored) {
            // Discovery runs alongside session lookup. A missing label must not hold up the call.
        }
        return null;
    }

    static boolean shouldFinishCallOnEnd(
        boolean warmTicketOnly,
        WearCallBinding saved,
        String node,
        String session,
        String call
    ) {
        return !warmTicketOnly && saved != null && saved.matches(node, session, call);
    }

    private static JSONObject end(Context c, SecureCredentialPlugin.DeviceConfig device, String node,
                                  String session, String call, String requestTicketId,
                                  boolean warmTicketOnly) throws Exception {
        if (!warmTicketOnly) {
            markWarmCallEnded(node, session, call);
        }
        WearCallBinding saved = warmTicketOnly ? null : binding(c);
        if (shouldFinishCallOnEnd(warmTicketOnly, saved, node, session, call)) {
            try {
                finish(c, device, saved);
            } catch (Exception failure) {
                monitorIfNeeded(c, saved);
                throw failure;
            }
        }
        revokeWarmTicketsForEnd(
            path -> request(device, path, "DELETE", null),
            node,
            session,
            call,
            requestTicketId,
            warmTicketOnly
        );
        return new JSONObject().put("closed", true);
    }

    static void revokeWarmTicketsForEnd(
        WarmTicketDeleter deleter,
        String node,
        String session,
        String call,
        String requestTicketId,
        boolean warmTicketOnly
    ) throws Exception {
        List<String> ticketsToRevoke = collectWarmTicketsForEnd(
            node, session, call, requestTicketId, warmTicketOnly
        );
        Exception firstFailure = null;
        for (String ticketId : ticketsToRevoke) {
            try {
                revokeWarmTicket(deleter, ticketId);
                untrackWarmTicketIfMatches(node, session, call, ticketId);
            } catch (Exception failure) {
                if (firstFailure == null) firstFailure = failure;
                else firstFailure.addSuppressed(failure);
            }
        }
        if (firstFailure != null) throw firstFailure;
    }

    private static void finish(Context c, SecureCredentialPlugin.DeviceConfig device, WearCallBinding saved) throws Exception {
        if (saved.epoch() > 0) {
            try {
                request(device, CALLS, "DELETE", saved.daemonFence());
            } catch (SecureCredentialPlugin.HttpStatusException e) {
                // A revoked credential or removed session no longer grants access to this call.
                if (e.code != 401 && e.code != 403 && e.code != 404) throw e;
            }
        }
        closeControl(saved.call());
        monitored = null;
        clearFinishedBinding(c, saved);
    }

    private static void clearFinishedBinding(Context c, WearCallBinding finished) {
        WearCallBinding current = binding(c);
        if (current != null && !current.equals(finished)) return;
        // A failed disk commit can already have removed the in-memory preference.
        if (!prefs(c).edit().remove("call").commit())
            Network.IO.schedule(() -> clearFinishedBinding(c, finished), 30, TimeUnit.SECONDS);
    }

    private static void closeControl(String call) {
        if (control == null || !control.call.equals(call)) return;
        Bootstrap obsolete = control;
        control = null;
        if (obsolete.socket != null) obsolete.socket.cancel();
    }

    private static void save(Context c, WearCallBinding value) throws Exception {
        if (!prefs(c).edit().putString("call", value.encode()).commit())
            throw new IOException("Could not save watch call");
    }

    private static boolean watchReportsActive(Context c, WearCallBinding saved) throws Exception {
        byte[] reply = Tasks.await(Wearable.getMessageClient(c).sendRequest(saved.node(), WearProtocol.STATUS,
            bytes(saved.identity())), 8, TimeUnit.SECONDS);
        return new JSONObject(new String(reply, StandardCharsets.UTF_8)).getBoolean("active");
    }

    private static void monitorIfNeeded(Context c, WearCallBinding saved) {
        if (!saved.call().equals(monitored)) checkLater(c, saved, 0);
    }

    private static void checkLater(Context c, WearCallBinding saved, int missed) {
        monitored = saved.call();
        Network.IO.schedule(() -> checkWatch(c, saved, missed), 30, TimeUnit.SECONDS);
    }

    private static void checkWatch(Context c, WearCallBinding saved, int missed) {
        if (!saved.equals(binding(c))) return;
        boolean active;
        try {
            active = watchReportsActive(c, saved);
        } catch (Exception unreachable) {
            if (missed == 0) {
                checkLater(c, saved, 1);
                return;
            }
            active = false;
        }
        if (active && (control != null || !enrollmentRevoked(c))) checkLater(c, saved, 0);
        else endAndNotify(c, saved);
    }

    // A detached bootstrap cannot receive the daemon's device-revoked close frame.
    private static boolean enrollmentRevoked(Context c) {
        try {
            request(SecureCredentialPlugin.config(c), "/v1/android/devices/self", "GET", null);
        } catch (SecureCredentialPlugin.HttpStatusException status) {
            return status.code == 401 || status.code == 403;
        } catch (Exception unavailable) {
            // A temporary control-path outage can leave direct watch audio healthy.
        }
        return false;
    }

    private static void endAndNotify(Context c, WearCallBinding saved) {
        if (!saved.equals(binding(c))) return;
        try {
            finish(c, SecureCredentialPlugin.config(c), saved);
            notifyEnded(c, saved);
        } catch (Exception offline) {
            // Keep this exact fence until the daemon can confirm the hangup.
            checkLater(c, saved, 1);
        }
    }

    private static void notifyEnded(Context c, WearCallBinding saved) {
        try {
            Wearable.getMessageClient(c).sendMessage(saved.node(), WearProtocol.ENDED, bytes(saved.identity()));
        } catch (JSONException invalid) {
            Log.w("OverseerWear", "Could not encode watch hangup");
        }
    }

    private static void notifyAnalysisMode(Context c, String node, String session, String call, boolean active) {
        try {
            JSONObject body = new JSONObject()
                .put("sessionId", session)
                .put("callId", call)
                .put("active", active);
            Wearable.getMessageClient(c).sendMessage(node, WearProtocol.ANALYSIS_MODE, bytes(body));
        } catch (JSONException invalid) {
            Log.w("OverseerWear", "Could not encode watch analysis mode");
        }
    }

    private static void notifyMessageAppended(Context c, String node, String session, String call, JSONObject message) {
        try {
            JSONObject body = new JSONObject()
                .put("sessionId", session)
                .put("callId", call)
                .put("message", message);
            byte[] encoded = bytes(body);
            if (encoded.length > MAX_WEAR_BYTES) {
                JSONObject trimmed = fitSingleMessage(session, "Overseer", message, false, null, MAX_WEAR_BYTES - 256);
                body.put("message", trimmed);
                encoded = bytes(body);
            }
            if (encoded.length <= MAX_WEAR_BYTES) {
                Wearable.getMessageClient(c).sendMessage(node, WearProtocol.MESSAGE_APPENDED, encoded);
            }
        } catch (JSONException invalid) {
            Log.w("OverseerWear", "Could not encode watch chat message");
        }
    }

    private static byte[] bytes(JSONObject json) {
        return json.toString().getBytes(StandardCharsets.UTF_8);
    }

    private static JSONObject request(SecureCredentialPlugin.DeviceConfig device, String path, String method,
                                      JSONObject body) throws Exception {
        return SecureCredentialPlugin.executeRequest(Network.HTTP, device, path, method, body, 512 * 1024);
    }

    private static final class WristError extends IOException {
        WristError(String message) { super(message); }
    }

    private static final class Bootstrap extends WebSocketListener {
        private final Context context;
        private final SecureCredentialPlugin.DeviceConfig device;
        private final String node;
        private final String session;
        private final String call;
        private final String watchName;
        private final int cursor;
        private final CountDownLatch gate = new CountDownLatch(1);
        private WebSocket socket;
        private int epoch;
        private boolean ready;
        private final LiveChatTracker liveChat = new LiveChatTracker();

        Bootstrap(Context c, SecureCredentialPlugin.DeviceConfig d, WearCallBinding fence, int cursor, String watchName) {
            context = c;
            device = d;
            node = fence.node();
            session = fence.session();
            call = fence.call();
            this.cursor = cursor;
            this.watchName = watchName;
        }

        int establish() throws Exception {
            Request request = new Request.Builder().url(device.origin().replaceAll("/$", "") + "/v1/control")
                .header("Authorization", "Bearer " + device.credential())
                .header("X-Overseer-OpenAI-Dcid", "4").build();
            socket = Network.HTTP.newWebSocket(request, this);
            if (!gate.await(10, TimeUnit.SECONDS) || !ready)
                throw new WristError("Could not resume this thread on your phone.");
            return epoch;
        }

        @Override public void onOpen(WebSocket ws, Response response) {
            try {
                ws.send(new JSONObject().put("type", "resume").put("provider", "openai").put("owner", "android")
                    .put("callDevice", new JSONObject().put("kind", "watch").put("name", watchName)
                        .put("timeZone", java.util.TimeZone.getDefault().getID()))
                    .put("voiceCallId", call).put("sessionId", session).put("afterSequence", cursor)
                    .put("callLocality", 1).toString());
            } catch (JSONException e) {
                gate.countDown();
            }
        }

        @Override public void onMessage(WebSocket ws, String text) {
            if (ready) {
                try {
                    JSONObject frame = new JSONObject(text);
                    String type = frame.optString("type");
                    if ("event".equals(type) && !frame.optBoolean("replay")) {
                        JSONObject event = frame.optJSONObject("event");
                        if (event != null
                            && session.equals(event.optString("sessionId"))
                            && epoch == event.optInt("connectionEpoch")) {
                            String eventType = event.optString("type");
                            JSONObject payload = event.optJSONObject("payload");
                            if ("VoiceAnalysisModeChanged".equals(eventType)) {
                                Object active = payload != null ? payload.opt("active") : null;
                                if (active instanceof Boolean) {
                                    notifyAnalysisMode(context, node, session, call, (Boolean) active);
                                }
                            } else {
                                LiveChatTracker.Result tracked = liveChat.apply(event, false);
                                if (tracked != null) {
                                    if (tracked.verifyWithServer) {
                                        forwardVerifiedCompletion(tracked.message.getInt("sequence"));
                                    } else {
                                        notifyMessageAppended(context, node, session, call, tracked.message);
                                    }
                                }
                            }
                        }
                    } else if ("phone.action".equals(type)
                            && session.equals(frame.optString("sessionId"))
                            && epoch == frame.optInt("connectionEpoch")) {
                        JSONObject action = frame.optJSONObject("action");
                        if (action != null && "local_context".equals(action.optString("kind"))) {
                            JSONObject motion = CallMotion.currentSnapshot(context);
                            JSONObject result = motion != null
                                ? new JSONObject().put("status", "local_context").put("motion", motion)
                                : PhoneActions.unavailable("Motion context is unavailable.");
                            ws.send(new JSONObject().put("type", "phone.result")
                                .put("requestId", frame.optString("requestId"))
                                .put("sessionId", session).put("connectionEpoch", epoch)
                                .put("result", result).toString());
                        }
                    }
                } catch (JSONException ignored) {
                    // Ignore malformed event frames on an already-established watch call.
                }
                return;
            }
            try {
                JSONObject frame = new JSONObject(text);
                if ("session".equals(frame.optString("type"))) {
                    if (!session.equals(frame.getString("sessionId")) || !"android".equals(frame.getString("owner"))
                        || !"openai".equals(frame.getString("provider"))
                        || !("android:" + device.deviceId()).equals(frame.getString("recipientId"))
                        || frame.getInt("openaiDataChannelId") != 4) throw new JSONException("Invalid session");
                    epoch = frame.getInt("connectionEpoch");
                } else if ("error".equals(frame.optString("type"))) {
                    gate.countDown();
                } else if ("event".equals(frame.optString("type")) && frame.optBoolean("replay")) {
                    JSONObject event = frame.optJSONObject("event");
                    if (event != null && session.equals(event.optString("sessionId"))) {
                        liveChat.apply(event, true);
                    }
                } else if ("event".equals(frame.optString("type")) && !frame.optBoolean("replay")) {
                    JSONObject event = frame.getJSONObject("event");
                    if (epoch > 0 && session.equals(event.getString("sessionId")) && epoch == event.getInt("connectionEpoch")
                        && "SessionReady".equals(event.optString("type")) && event.getJSONObject("payload").getBoolean("resumed")) {
                        ready = true;
                        socket.send(CallLocality.sharingFrame(session, epoch, CallLocality.enabled(context)).toString());
                        gate.countDown();
                    }
                }
            } catch (JSONException invalid) {
                gate.countDown();
            }
        }

        @Override public void onClosing(WebSocket ws, int code, String reason) { ws.close(1000, null); }
        @Override public void onClosed(WebSocket ws, int code, String reason) { disconnected(code == 4003); }
        @Override public void onFailure(WebSocket ws, Throwable t, Response response) {
            disconnected(response != null && (response.code() == 401 || response.code() == 403));
        }

        private void forwardVerifiedCompletion(int expectedSequence) {
            Network.IO.execute(() -> {
                if (control != this) return;
                try {
                    String path = "/v1/sessions/" + SecureCredentialPlugin.encodePathComponent(session) + "/messages?limit=1";
                    JSONObject page = SecureCredentialPlugin.executeRequest(
                        Network.HTTP, device, path, "GET", null, MAX_MESSAGES_HTTP_BYTES);
                    JSONArray items = page.optJSONArray("messages");
                    if (items == null || items.length() == 0) return;
                    JSONObject latest = items.getJSONObject(items.length() - 1);
                    if (latest.optInt("sequence", 0) == expectedSequence) {
                        notifyMessageAppended(context, node, session, call, latest);
                    }
                } catch (Exception ignored) {
                    // Refresh on the watch will reconcile if the verification lookup fails.
                }
            });
        }

        private void disconnected(boolean revoked) {
            gate.countDown();
            Network.IO.execute(() -> {
                if (control != this) return;
                control = null;
                if (!revoked) return;
                WearCallBinding saved = binding(context);
                if (saved != null && call.equals(saved.call())) endAndNotify(context, saved);
            });
        }
    }
}
