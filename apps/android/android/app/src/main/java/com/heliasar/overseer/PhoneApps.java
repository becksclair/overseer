package com.heliasar.overseer;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.os.StrictMode;
import android.os.SystemClock;
import android.provider.MediaStore;
import androidx.core.app.NotificationCompat;
import com.getcapacitor.JSObject;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import org.json.JSONArray;
import org.json.JSONException;

/**
 * Opens other apps for the owner and runs commands in Termux, whichever part of Overseer was asked:
 * the app, or a call from the assistant button. What it offered and the music that waits for the end
 * of a call stay when a call passes from one to the other. Runs on the main looper.
 */
final class PhoneApps {
    private static final String CHANNEL = "phone-actions";
    private static final Set<String> KINDS =
        Set.of("open_link", "walk_to", "find_intents", "run_intent", "cancel_after_call_playback",
            PhoneCommands.KIND, PhotoRequest.USE, PhotoRequest.TAKE, PhotoRequest.STOP, PhotoRequest.FINISH);
    /** Android tells of a refusal while the start is still under way. This leaves it ample time. */
    private static final long REFUSED_WITHIN_MS = 1_000;
    /** The SDK does not name this class. */
    private static final String REFUSAL = "android.os.strictmode.BackgroundActivityLaunchViolation";

    private static final int ACCEPTED_CHARS = 12_000;

    private static PhoneApps instance;
    /** While the app is in front, Android lets it open others. */
    private static boolean appInFront;

    private record IntentChoice(String session, long expires, AndroidIntentCatalog.Candidate candidate) {}
    private record PendingPlayback(String callId, String sessionId, String requestId, Intent destination, String title) {}
    private record Destination(String requestId, Intent intent, String title) {}

    /** A start that Android can still refuse. */
    private final class Opening {
        final Destination destination;
        final Consumer<JSObject> done;
        final String status;
        final Runnable over = this::over;
        boolean told;

        Opening(Destination destination, String status, Consumer<JSObject> done) {
            this.destination = destination;
            this.status = status;
            this.done = done;
        }

        void tell(JSObject result) {
            if (told) return;
            told = true;
            done.accept(result);
        }

        void opened() {
            if (told) return;
            CallWindow.makeRoom();
            tell(new JSObject().put("status", status));
        }

        void over() {
            if (opening == this) opening = null;
            main.removeCallbacks(over);
            opened();
        }
    }

    private final Context app;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final LinkedHashMap<String, JSObject> completed = new LinkedHashMap<>();
    private final LinkedHashMap<String, IntentChoice> intentChoices = new LinkedHashMap<>();
    private final ExecutorService intentDiscovery = Executors.newSingleThreadExecutor();
    private PendingPlayback pendingPlayback;
    private Opening opening;

    private PhoneApps(Context app) {
        this.app = app;
        // An app that may not open another is told so by nothing else.
        StrictMode.setVmPolicy(new StrictMode.VmPolicy.Builder(StrictMode.getVmPolicy())
            .detectBlockedBackgroundActivityLaunch()
            .penaltyListener(app.getMainExecutor(), violation -> {
                if (REFUSAL.equals(violation.getClass().getName())) refused();
            }).build());
    }

    static PhoneApps of(Context context) {
        if (instance == null) instance = new PhoneApps(context.getApplicationContext());
        return instance;
    }

    static void appInFront(boolean inFront) { appInFront = inFront; }

    static boolean handles(PhoneAction action) { return KINDS.contains(action.kind()); }

    void run(String sessionId, String voiceCallId, PhoneAction action, BooleanSupplier current, Consumer<JSObject> reply) {
        if (!current.getAsBoolean()) return;
        String key = sessionId + ":" + action.id();
        JSObject previous = completed.get(key);
        if (previous != null) {
            reply.accept(previous);
            return;
        }
        Consumer<JSObject> finish = result -> {
            completed.put(key, result);
            if (completed.size() > 128) completed.remove(completed.keySet().iterator().next());
            if (current.getAsBoolean()) reply.accept(result);
        };
        try {
            switch (action.kind()) {
                case "cancel_after_call_playback" -> finish.accept(cancelPlayback(sessionId, voiceCallId));
                case "find_intents" -> findIntents(sessionId, action, current, finish);
                case "run_intent" -> {
                    if (action.intentRequest().android() == null) runIntent(sessionId, voiceCallId, action, finish);
                    else runRequest(sessionId, voiceCallId, action, current, finish);
                }
                case PhoneCommands.KIND -> PhoneCommands.run(app, action.command(), finish);
                case PhotoRequest.FINISH -> PhotoFinish.run(app, action, finish);
                // Also while Android's question about the camera covers the app.
                case PhotoRequest.STOP -> finish.accept(new JSObject().put("status",
                    LiveCameraPlugin.stopPhoto() ? "stopped" : "nothing_to_stop"));
                // The camera needs the app in front. The computer asks again once it is there.
                case PhotoRequest.USE, PhotoRequest.TAKE -> launch(new Destination(action.id(),
                    new Intent(app, MainActivity.class), CallPersona.language(app).text("Open the camera in Overseer",
                        "Abrir la cámara en Overseer", "Apri la fotocamera in Overseer")), "opening", finish);
                default -> open(action, finish);
            }
        } catch (ActivityNotFoundException | SecurityException error) {
            finish.accept(PhoneActions.unavailable("No permitted app can open this destination."));
        }
    }

    private JSObject cancelPlayback(String sessionId, String voiceCallId) {
        if (!hasPlayback(voiceCallId) || !pendingPlayback.sessionId().equals(sessionId))
            return PhoneActions.unavailable("There is no playback waiting for this call to end.");
        pendingPlayback = null;
        return new JSObject().put("status", "cancelled");
    }

    private void findIntents(String sessionId, PhoneAction action, BooleanSupplier current, Consumer<JSObject> finish) {
        var request = action.intentRequest();
        intentDiscovery.execute(() -> {
            try {
                var pm = app.getPackageManager();
                var apps = AndroidIntentCatalog.named(pm, request.app());
                if (apps.isEmpty()) throw AndroidIntentCatalog.unknown(pm, request.app());
                var candidates = AndroidIntentCatalog.find(app, apps, request.query());
                var accepted = AndroidIntentCatalog.accepted(app, apps.keySet(), request.query());
                main.post(() -> {
                    if (current.getAsBoolean()) finish.accept(accept(rememberIntents(sessionId, candidates), accepted));
                });
            } catch (AndroidRequest.Untaken unknown) {
                main.post(() -> finish.accept(unknown.result()));
            } catch (Exception failure) {
                main.post(() -> finish.accept(PhoneActions.unavailable("Could not read the app’s available actions.")));
            }
        });
    }

    private JSObject rememberIntents(String sessionId, List<AndroidIntentCatalog.Candidate> candidates) {
        long now = SystemClock.elapsedRealtime();
        intentChoices.values().removeIf(choice -> choice.expires() <= now);
        JSONArray items = new JSONArray();
        for (var candidate : candidates) {
            String id = UUID.randomUUID().toString();
            intentChoices.put(id, new IntentChoice(sessionId, now + 15 * 60_000L, candidate));
            items.put(new JSObject().put("id", id).put("app", candidate.app()).put("label", candidate.label())
                .put("action", candidate.action()).put("description", candidate.description()));
        }
        while (intentChoices.size() > 256) intentChoices.remove(intentChoices.keySet().iterator().next());
        return new JSObject().put("status", "intents").put("candidates", items);
    }

    /** As much as fits one reading. She is told of the rest, and can ask for something more specific. */
    private static JSObject accept(JSObject found, List<AndroidIntentCatalog.Accepted> accepted) {
        JSONArray shown = new JSONArray();
        int room = ACCEPTED_CHARS;
        for (var one : accepted) {
            JSObject item = one.json();
            room -= item.toString().length();
            if (room < 0 && shown.length() > 0) break;
            shown.put(item);
        }
        return found.put("accepts", shown).put("acceptsNotShown", accepted.size() - shown.length());
    }

    /** What she put in Android's own terms. The app that takes it is looked for off the main thread. */
    private void runRequest(String sessionId, String voiceCallId, PhoneAction action, BooleanSupplier current,
            Consumer<JSObject> finish) {
        var request = action.intentRequest().android();
        intentDiscovery.execute(() -> {
            try {
                var target = request.target(app);
                main.post(() -> {
                    if (!current.getAsBoolean()) return;
                    try {
                        start(sessionId, voiceCallId, action.id(), target.intent(), target.label(), result -> finish.accept(
                            target.choosing() && "opened".equals(result.optString("status"))
                                ? result.put("message", "Android asks the owner which app to use.") : result));
                    } catch (RuntimeException refused) {
                        finish.accept(refusedBecause(refused));
                    }
                });
            } catch (AndroidRequest.Untaken untaken) {
                main.post(() -> finish.accept(untaken.result()));
            } catch (JSONException | RuntimeException refused) {
                main.post(() -> finish.accept(refusedBecause(refused)));
            }
        });
    }

    private static JSObject refusedBecause(Exception refused) {
        return PhoneActions.unavailable("Android refused it: " + refused.getMessage());
    }

    private void runIntent(String sessionId, String voiceCallId, PhoneAction action, Consumer<JSObject> finish) {
        var request = action.intentRequest();
        var choice = intentChoices.get(request.candidateId());
        if (choice == null || !sessionId.equals(choice.session()) || choice.expires() <= SystemClock.elapsedRealtime()) {
            finish.accept(PhoneActions.unavailable("Search this phone for the app action again."));
            return;
        }
        var candidate = choice.candidate();
        Intent intent;
        try {
            intent = candidate.intent(request.query(), request.mediaType(), request.artist());
        } catch (IllegalArgumentException invalid) {
            finish.accept(PhoneActions.unavailable("Those arguments do not match the selected app action."));
            return;
        }
        if (intent.resolveActivity(app.getPackageManager()) == null) {
            finish.accept(PhoneActions.unavailable("The app no longer offers that action."));
            return;
        }
        start(sessionId, voiceCallId, action.id(), intent, candidate.label(), finish);
    }

    /** `label` names the app, if it is known which one. */
    private void start(String sessionId, String voiceCallId, String requestId, Intent intent, String label,
            Consumer<JSObject> finish) {
        boolean playback = MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH.equals(intent.getAction());
        var language = CallPersona.language(app);
        String title = label == null ? language.text("Choose an app", "Elige una app", "Scegli un’app")
            : (playback ? language.text("Play in ", "Reproducir en ", "Riproduci in ")
                : language.text("Open ", "Abrir ", "Apri ")) + label;
        var destination = new Destination(requestId, intent, title);
        if (!playback) launch(destination, "opened", finish);
        else if (voiceCallId == null) requestPlayback(destination, false, finish);
        else if (!voiceCallId.equals(AssistantVoice.runningCall()))
            finish.accept(PhoneActions.unavailable("The voice call is no longer active."));
        else {
            pendingPlayback = new PendingPlayback(voiceCallId, sessionId, requestId, intent, title);
            finish.accept(new JSObject().put("status", "after_call"));
        }
    }

    boolean hasPlayback(String callId) {
        return callId != null && pendingPlayback != null && callId.equals(pendingPlayback.callId());
    }

    void discardPlayback(String callId) {
        if (hasPlayback(callId)) pendingPlayback = null;
    }

    void playAfterCall(String callId, Consumer<JSObject> done) {
        if (!hasPlayback(callId)) {
            done.accept(PhoneActions.unavailable("No playback is waiting for that call."));
            return;
        }
        PendingPlayback playback = pendingPlayback;
        pendingPlayback = null;
        try {
            requestPlayback(new Destination(playback.requestId(), playback.destination(), playback.title()), true, done);
        } catch (ActivityNotFoundException | SecurityException e) {
            done.accept(PhoneActions.unavailable("The music app could not open the request."));
        }
    }

    private void requestPlayback(Destination music, boolean afterCall, Consumer<JSObject> done) {
        boolean unlocked = AssistantVoice.unlocked(app);
        if ((unlocked || afterCall) && MusicPlaybackAccess.playFromSearch(app, music.intent())) {
            if (unlocked) {
                try {
                    Intent player = app.getPackageManager().getLaunchIntentForPackage(music.intent().getPackage());
                    if (player != null) app.startActivity(player);
                } catch (ActivityNotFoundException | SecurityException ignored) {
                    // Playback was already requested. Opening the player is optional.
                }
            }
            done.accept(new JSObject().put("status", "requested"));
            return;
        }
        launch(music, "requested", done);
    }

    private void open(PhoneAction action, Consumer<JSObject> done) {
        Intent intent = action.webIntent();
        boolean walking = "walk_to".equals(action.kind());
        if (walking && action.mapsIntent().resolveActivity(app.getPackageManager()) != null) intent = action.mapsIntent();
        var language = CallPersona.language(app);
        String prefix = walking
            ? language.text("Walk to ", "Ir a pie a ", "Vai a piedi a ")
            : language.text("Open link on ", "Abrir enlace en ", "Apri link su ");
        launch(new Destination(action.id(), intent, prefix + action.label()), "opened", done);
    }

    /** In a task of its own, so that going back to Overseer does not close what was opened. */
    private void launch(Destination destination, String status, Consumer<JSObject> done) {
        if (!AssistantVoice.unlocked(app)) {
            done.accept(offer(destination));
            return;
        }
        if (opening != null) opening.over();
        var next = new Opening(destination, status, done);
        opening = next;
        try {
            app.startActivity(new Intent(destination.intent()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (RuntimeException failure) {
            opening = null;
            throw failure;
        }
        main.postDelayed(next.over, REFUSED_WITHIN_MS);
        // Without a call the app loses its connection as soon as the other one covers it.
        if (appInFront) next.opened();
    }

    private void refused() {
        Opening refused = opening;
        if (refused == null) return;
        opening = null;
        main.removeCallbacks(refused.over);
        refused.tell(offer(refused.destination));
    }

    /** What cannot open by itself waits in a notification. */
    private JSObject offer(Destination destination) {
        if (destination.intent().resolveActivity(app.getPackageManager()) == null)
            return PhoneActions.unavailable("No app is available to open the destination.");
        NotificationManager notifications = app.getSystemService(NotificationManager.class);
        if (!notifications.areNotificationsEnabled())
            return PhoneActions.unavailable("Allow Overseer notifications or bring the app to the foreground.");
        var language = CallPersona.language(app);
        notifications.createNotificationChannel(new NotificationChannel(CHANNEL, language.text(
            "Requested phone actions", "Acciones solicitadas en el teléfono", "Azioni richieste sul telefono"
        ), NotificationManager.IMPORTANCE_DEFAULT));
        if (notifications.getNotificationChannel(CHANNEL).getImportance() == NotificationManager.IMPORTANCE_NONE)
            return PhoneActions.unavailable("Enable notifications for requested phone actions.");
        PendingIntent open = PendingIntent.getActivity(app, destination.requestId().hashCode(), destination.intent(),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_ONE_SHOT);
        notifications.notify(destination.requestId(), 1, new NotificationCompat.Builder(app, CHANNEL)
            .setSmallIcon(R.drawable.ic_voice_call)
            .setContentTitle(destination.title())
            .setContentText(language.text("Tap to open", "Toca para abrir", "Tocca per aprire"))
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setContentIntent(open).setAutoCancel(true).setTimeoutAfter(5 * 60_000L).build());
        return new JSObject().put("status", "awaiting_tap");
    }
}
