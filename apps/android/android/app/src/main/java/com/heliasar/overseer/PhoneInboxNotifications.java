package com.heliasar.overseer;

import android.app.Activity;
import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.os.PowerManager;
import android.service.notification.StatusBarNotification;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.lifecycle.Lifecycle;
import androidx.lifecycle.LifecycleOwner;
import com.getcapacitor.JSObject;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.function.BooleanSupplier;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Presents already-validated owner PhoneInbox entries as Android notifications. Each shows who wrote
 * and what, as the daemon worded it, and Android brings it to the owner's watch as well.
 * The open app syncs its full snapshot. While it is closed, {@link HandoffWorker} fetches what the
 * phone has not shown yet. Intents carry only opaque action tokens; only direct Yes and No actions
 * answer an errand, while taps on the body or a review action open the app. The tokens and
 * the opaque IDs they lead to are stored, so a tap still works after the process has ended.
 * Whether the lock screen shows the text is the owner's choice in Android's own settings.
 */
public final class PhoneInboxNotifications {
    static final String CHANNEL_ID = "phone-inbox-updates";
    /** Hid its notifications from the lock screen, which an app cannot change on a channel. */
    private static final String HIDDEN_CHANNEL_ID = "phone-inbox";
    static final String CHANNEL_NAME = "Private updates";
    static final String CHANNEL_DESCRIPTION = "Private notifications from Overseer";
    static final String NOTIFICATION_TITLE = "Overseer";
    static final String NOTIFICATION_BODY = "Open Overseer to review this update.";
    static final String ACTION_PHONE_INBOX = "com.heliasar.overseer.action.PHONE_INBOX_OPEN";
    static final String EXTRA_ACTION_TOKEN = "com.heliasar.overseer.extra.PHONE_INBOX_ACTION_TOKEN";
    static final int NOTIFICATION_ID = 0x50494e42;
    static final int SUMMARY_ID = NOTIFICATION_ID + 1;
    private static final String GROUP = "phone-inbox";
    static final String REMINDER_KEY = "reminder:";
    /** A reminder waits until it is marked done. */
    static final long NEVER = Long.MAX_VALUE;
    static final int MAX_TRACKED_ENTRIES = 250;
    static final int MAX_TRACKED_TARGETS = 1000;
    static final int PENDING_INTENT_FLAGS =
        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
    private static final String TAG = "PhoneInboxNotifications";
    private static final String STORE = "phone-inbox-notifications";
    private static final String STORED_ENTRIES = "entries";
    private static final String STORED_RESTORE = "restoreErrands";

    private static final Object LOCK = new Object();
    private static final Tracker TRACKER = new Tracker();
    private static boolean restored;
    private static boolean summaryPosted;
    private static final SecureRandom RANDOM = new SecureRandom();

    private PhoneInboxNotifications() {}

    /**
     * Call before requesting the inbox, and pass the result along with the response. The open app and
     * the worker ask separately, so a slow response may describe an inbox that the other has since
     * updated. Applying it would take down a newer decision that the daemon already counts as shown.
     */
    static int beginRead() {
        return TRACKER.beginRead();
    }

    /**
     * Reconciles private notifications with the current validated owner snapshot. Only new unread
     * high/critical items and pending, unexpired decisions are posted; entries no longer present or
     * eligible are cancelled and forgotten. Returns false if the snapshot has to be requested again.
     */
    static boolean sync(Context context, JSONObject snapshot, int read) {
        long nowMs = System.currentTimeMillis();
        List<Candidate> desired = select(snapshot, nowMs);
        synchronized (LOCK) {
            if (!TRACKER.apply(read)) return false;
            restore(context);
            Tracker.Plan plan = TRACKER.plan(desired, nowMs);
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager != null) {
                for (Tracker.Entry retired : plan.retired) {
                    manager.cancel(retired.notificationTag, NOTIFICATION_ID);
                }
            }
            if (canPost(context, manager)) {
                for (Candidate candidate : plan.fresh) post(context, manager, candidate, false);
                for (Candidate candidate : plan.reworded) {
                    TRACKER.remove(candidate.key);
                    // It already alerted with the earlier words.
                    post(context, manager, candidate, true);
                }
            }
            save(context);
            return true;
        }
    }

    /**
     * Posts the entries the daemon says this phone has not shown yet. Takes down what was since
     * answered, replaced, read or marked done elsewhere, and leaves other updates alone.
     * Returns the keys of those now posted, so the daemon records a delivery only for them, or null
     * if the entries have to be requested again.
     */
    static List<String> show(Context context, JSONObject pending, int read) {
        long nowMs = System.currentTimeMillis();
        List<Candidate> wanted = select(pending, nowMs);
        List<String> posted = new ArrayList<>();
        synchronized (LOCK) {
            if (!TRACKER.apply(read)) return null;
            restore(context);
            TRACKER.dropExpired(nowMs);
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            boolean canPost = canPost(context, manager);
            for (Tracker.Entry retired : TRACKER.retireSettled(pending.optJSONArray("current"))) {
                if (manager != null) manager.cancel(retired.notificationTag, NOTIFICATION_ID);
            }
            for (Candidate candidate : wanted) {
                if (TRACKER.contains(candidate.key) || canPost && post(context, manager, candidate, false)) {
                    posted.add(candidate.key);
                }
            }
            save(context);
        }
        return posted;
    }

    /**
     * Android removes every notification on a reboot or app update. This puts back the ones the
     * owner has neither opened nor dismissed, because the daemon counts them as shown. Those the
     * daemon follows wait for {@link #restoreFollowed}, as they may have been settled elsewhere in
     * the meantime.
     */
    static void repost(Context context) {
        synchronized (LOCK) {
            store(context).edit().putBoolean(STORED_RESTORE, true).commit();
            repost(context, false);
        }
    }

    /** Puts the rest back once {@link HandoffWorker} has checked them, or could not reach the daemon. */
    static void restoreFollowed(Context context) {
        synchronized (LOCK) {
            if (!store(context).getBoolean(STORED_RESTORE, false)) return;
            repost(context, true);
            store(context).edit().remove(STORED_RESTORE).commit();
        }
    }

    private static void repost(Context context, boolean followed) {
        restore(context);
        TRACKER.dropExpired(System.currentTimeMillis());
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (canPost(context, manager)) {
            for (Tracker.Entry entry : TRACKER.entriesSnapshot()) {
                if (entry.closed || entry.opening || entry.kind.followed() != followed) continue;
                TRACKER.remove(entry.key);
                // It already alerted when it was first posted.
                post(context, manager, entry.candidate(), true);
            }
        }
        save(context);
    }

    static void dismissed(Context context, String key) {
        synchronized (LOCK) {
            restore(context);
            TRACKER.close(key);
            save(context);
        }
    }

    /** Cancels every tracked notification and token. Never requests permissions. */
    public static void clear(Context context) {
        if (context != null) clear(context, false);
    }

    /** Takes down one notification whose entry was settled in the open app. */
    static void settle(Context context, String key) {
        synchronized (LOCK) {
            restore(context);
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager != null && TRACKER.contains(key)) manager.cancel(tagFor(key), NOTIFICATION_ID);
            TRACKER.close(key);
            save(context);
        }
    }

    /** For a phone that no longer receives the owner's results. It may still show other updates. */
    static void clearFollowed(Context context) {
        clear(context, true);
    }

    private static void clear(Context context, boolean followedOnly) {
        synchronized (LOCK) {
            TRACKER.apply(TRACKER.beginRead());
            restore(context);
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            for (Tracker.Entry entry : TRACKER.entriesSnapshot()) {
                if (followedOnly && !entry.kind.followed()) continue;
                TRACKER.remove(entry.key);
                if (manager != null) manager.cancel(entry.notificationTag, NOTIFICATION_ID);
            }
            save(context);
        }
    }

    /**
     * Keeps the entry of a tapped notification as it is until the web view asks for it. Android can
     * report a boot to an app that the tap starts, and {@link #repost} would then alert the owner again
     * and replace the token.
     */
    static void opening(Context context, Intent intent) {
        String token = token(context, intent);
        if (token == null) return;
        synchronized (LOCK) {
            restore(context);
            TRACKER.opening(token);
        }
    }

    /** The opaque token of an intent that one of these notifications could have sent, or null. */
    private static String token(Context context, Intent intent) {
        if (intent == null || !ACTION_PHONE_INBOX.equals(intent.getAction())) return null;
        ComponentName component = intent.getComponent();
        if (component == null
                || !MainActivity.class.getName().equals(component.getClassName())
                || !context.getPackageName().equals(component.getPackageName())) {
            return null;
        }
        if (intent.getData() != null || intent.getClipData() != null) return null;
        Bundle extras = intent.getExtras();
        Object token = extras == null ? null : extras.get(EXTRA_ACTION_TOKEN);
        return token instanceof String text && !text.isEmpty() ? text : null;
    }

    /**
     * Consumes one opaque action token from a foreground, unlocked activity exactly once. Returns
     * only enough information for the UI to focus or confirm; it never answers, calls, or dials.
     */
    public static JSObject consume(Activity activity, Intent intent) {
        if (activity == null) return null;
        String token = token(activity, intent);
        if (token == null) return null;

        boolean foreground = isForeground(activity);
        KeyguardManager keyguard = activity.getSystemService(KeyguardManager.class);
        PowerManager power = activity.getSystemService(PowerManager.class);
        boolean unlocked = keyguard != null && !keyguard.isKeyguardLocked();
        boolean interactive = power != null && power.isInteractive();
        Tracker.Target target;
        synchronized (LOCK) {
            restore(activity);
            target = claim(TRACKER, token, System.currentTimeMillis(), foreground, unlocked, interactive);
            if (target == null) return null;
            save(activity);
            NotificationManager manager = activity.getSystemService(NotificationManager.class);
            if (manager != null) manager.cancel(target.notificationTag, NOTIFICATION_ID);
            return targetResult(target);
        }
    }

    private static boolean post(
        Context context, NotificationManager manager, Candidate candidate, boolean silent
    ) {
        return post(context, manager, candidate, silent, null);
    }

    private static boolean post(Context context, NotificationManager manager, Candidate candidate,
                                boolean silent, String retry) {
        long remaining = candidate.expiresAtMs - System.currentTimeMillis();
        if (remaining <= 0L) return false;
        LinkedHashMap<Action, String> tokens = newTokens(candidate);
        boolean committed = false;
        try {
            var language = CallPersona.language(context);
            PendingIntent openIntent = actionPendingIntent(context, tokens.get(Action.OPEN));

            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_voice_call)
                .setContentTitle(retry == null ? title(candidate, language) : retry)
                .setContentText(oneLine(body(candidate, language)))
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body(candidate, language)))
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                // Shown instead when the owner hides sensitive content on the lock screen.
                .setPublicVersion(new NotificationCompat.Builder(context, CHANNEL_ID)
                    .setSmallIcon(R.drawable.ic_voice_call)
                    .setContentTitle(NOTIFICATION_TITLE)
                    .setContentText(Kind.UPDATE.body(language))
                    .build())
                .setGroup(GROUP)
                .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
                .setSilent(silent)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(candidate.kind == Kind.REMINDER
                    ? NotificationCompat.CATEGORY_REMINDER
                    : NotificationCompat.CATEGORY_STATUS)
                .setOnlyAlertOnce(true)
                .setAutoCancel(true)
                .setContentIntent(openIntent)
                .setDeleteIntent(PendingIntent.getBroadcast(
                    context,
                    candidate.key.hashCode(),
                    new Intent(context, PhoneInboxDismissReceiver.class)
                        .putExtra(PhoneInboxDismissReceiver.EXTRA_KEY, candidate.key),
                    PENDING_INTENT_FLAGS
                ));

            if (candidate.expiresAtMs != NEVER) builder.setTimeoutAfter(remaining);
            for (Action action : candidate.actions) {
                String token = tokens.get(action);
                boolean direct = direct(candidate.cardId, action);
                PendingIntent pendingIntent = direct ? PendingIntent.getBroadcast(context, 0,
                    new Intent(context, PhoneInboxReplyReceiver.class)
                        .setIdentifier(token).addFlags(Intent.FLAG_RECEIVER_FOREGROUND)
                        .putExtra(EXTRA_ACTION_TOKEN, token), PENDING_INTENT_FLAGS)
                    : actionPendingIntent(context, token);
                builder.addAction(new NotificationCompat.Action.Builder(
                    R.drawable.ic_voice_call, actionLabel(action, language), pendingIntent
                ).setAuthenticationRequired(direct).build());
            }

            Notification notification = builder.build();
            if (!TRACKER.commit(candidate, tokens)) return false;
            committed = true;
            manager.notify(candidate.notificationTag, NOTIFICATION_ID, notification);
            return true;
        } catch (RuntimeException failure) {
            if (committed) TRACKER.remove(candidate.key);
            manager.cancel(candidate.notificationTag, NOTIFICATION_ID);
            Log.w(TAG, "Unable to post private inbox notification");
            return false;
        }
    }

    private static boolean direct(String cardId, Action action) {
        return cardId != null && cardId.startsWith("quick_") && (action == Action.YES || action == Action.NO);
    }

    /** Keep the original actions live on failure. The daemon settles competing taps across devices. */
    static void answer(Context context, String token, PhoneInboxReplyReceiver.Send send, BooleanSupplier current) {
        Tracker.Target target;
        Candidate card;
        synchronized (LOCK) {
            restore(context);
            target = TRACKER.targets.get(token);
            if (target == null || !direct(target.cardId, target.action)) return;
            Tracker.Entry entry = TRACKER.entries.get(target.entryKey);
            if (entry == null || entry.closed || entry.answering || entry.expiresAtMs <= System.currentTimeMillis()) return;
            entry.answering = true;
            card = entry.candidate();
        }
        var language = CallPersona.language(context);
        String receipt = null;
        try {
            var result = send.reply(new JSONObject().put("cardId", target.cardId)
                .put("revision", target.revision).put("choice", target.action.wireName)
                .put("clientRequestId", token));
            receipt = switch (result.getString("status")) {
                case "accepted", "already_answered" -> switch (result.optString("answer")) {
                    case "yes" -> language.text("Answered Yes", "Respuesta: Sí", "Risposta: Sì");
                    case "no" -> language.text("Answered No", "Respuesta: No", "Risposta: No");
                    default -> language.text("Already answered", "Ya respondida", "Già risposto");
                };
                case "expired", "stale", "not_found" ->
                    language.text("Question closed", "Pregunta cerrada", "Domanda chiusa");
                default -> null;
            };
        } catch (Exception unavailable) {
            // A lost response can mean the first answer already won. Retrying asks for that receipt.
        }
        synchronized (LOCK) {
            Tracker.Entry entry = TRACKER.entries.get(target.entryKey);
            if (entry != null) entry.answering = false;
            if (!current.getAsBoolean()) return;
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (receipt == null) {
                if (entry == null || entry.closed || TRACKER.targets.get(token) != target) return;
                String retry = language.text("Answer not confirmed. Tap again.", "Respuesta sin confirmar. Vuelve a pulsar.",
                    "Risposta non confermata. Tocca di nuovo.");
                TRACKER.remove(card.key);
                post(context, manager, card, true, retry);
            } else {
                // A concurrent inbox refresh may already have taken down the question.
                TRACKER.remove(card.key);
                TRACKER.apply(TRACKER.beginRead());
                manager.cancel(card.notificationTag, NOTIFICATION_ID);
                String question = body(card, language);
                manager.notify(card.notificationTag, NOTIFICATION_ID + 2,
                    new NotificationCompat.Builder(context, CHANNEL_ID).setSmallIcon(R.drawable.ic_voice_call)
                        .setContentTitle(receipt).setContentText(oneLine(question))
                        .setStyle(new NotificationCompat.BigTextStyle().bigText(question))
                        .setSilent(true).setAutoCancel(true).build());
            }
            save(context);
        }
    }

    private static PendingIntent actionPendingIntent(Context context, String token) {
        Intent intent = new Intent(context, MainActivity.class);
        intent.setAction(ACTION_PHONE_INBOX);
        intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        intent.putExtra(EXTRA_ACTION_TOKEN, token);
        return PendingIntent.getActivity(
            context,
            // A counter would restart with the process and redirect an older notification's intent.
            token.hashCode(),
            intent,
            PENDING_INTENT_FLAGS
        );
    }

    private static boolean canPost(Context context, NotificationManager manager) {
        var language = CallPersona.language(context);
        if (manager == null || !manager.areNotificationsEnabled()) return false;
        NotificationChannel hidden = manager.getNotificationChannel(HIDDEN_CHANNEL_ID);
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            channelName(language),
            // Someone who silenced the earlier channel chose that for these updates too.
            hidden == null ? NotificationManager.IMPORTANCE_HIGH : hidden.getImportance()
        );
        channel.setDescription(language.text(CHANNEL_DESCRIPTION, "Notificaciones privadas de Overseer", "Notifiche private di Overseer"));
        manager.createNotificationChannel(channel);
        if (hidden != null) manager.deleteNotificationChannel(HIDDEN_CHANNEL_ID);
        return manager.getNotificationChannel(CHANNEL_ID).getImportance()
            != NotificationManager.IMPORTANCE_NONE;
    }

    static String body(Candidate candidate) {
        return body(candidate, CallPersona.Language.EN);
    }

    static String body(Candidate candidate, CallPersona.Language language) {
        return candidate.text == null ? candidate.kind.body(language) : candidate.text;
    }

    /** Collapsed, Android shows nothing after the first line break. */
    static String oneLine(String text) {
        return text.strip().replaceAll("\\s*\n\\s*", " ");
    }

    /** The daemon does not say who wrote if it is older, or if it is a reminder. */
    static String title(Candidate candidate, CallPersona.Language language) {
        if (candidate.from != null) return candidate.from;
        return candidate.text == null ? NOTIFICATION_TITLE : candidate.kind.body(language);
    }

    private static String channelName(CallPersona.Language language) {
        return language.text(CHANNEL_NAME, "Avisos privados", "Avvisi privati");
    }

    private static void restore(Context context) {
        if (restored) return;
        restored = true;
        String stored = store(context).getString(STORED_ENTRIES, null);
        if (stored == null) return;
        try {
            TRACKER.restore(new JSONArray(stored));
        } catch (JSONException unreadable) {
            TRACKER.clear();
        }
    }

    private static void save(Context context) {
        store(context).edit().putString(STORED_ENTRIES, TRACKER.stored().toString()).commit();
        summarize(context);
    }

    /**
     * Android bundles two or more notifications that name no group, and mutes the ones it adds. So
     * these name one, which needs a summary of its own. It never alerts, stays on the phone, as the
     * watch groups the entries itself, and leaves with the last one.
     */
    private static void summarize(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        HashSet<String> active = new HashSet<>();
        for (StatusBarNotification shown : manager.getActiveNotifications()) active.add(shown.getTag());
        // After a reboot or update an entry may still wait to be put back.
        boolean wanted = TRACKER.entriesSnapshot().stream()
            .anyMatch(entry -> !entry.closed && (entry.posted || active.contains(entry.notificationTag)));
        if (!wanted) {
            manager.cancel(SUMMARY_ID);
        } else if (!summaryPosted) {
            manager.notify(SUMMARY_ID, new NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_voice_call)
                .setContentTitle(NOTIFICATION_TITLE)
                .setContentText(channelName(CallPersona.language(context)))
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setLocalOnly(true)
                .setGroup(GROUP)
                .setGroupSummary(true)
                .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
                .setContentIntent(PendingIntent.getActivity(
                    context,
                    SUMMARY_ID,
                    new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                    PENDING_INTENT_FLAGS
                ))
                .build());
        }
        summaryPosted = wanted;
    }

    private static SharedPreferences store(Context context) {
        return context.getSharedPreferences(STORE, Context.MODE_PRIVATE);
    }

    static String actionLabel(Action action, CallPersona.Language language) {
        return switch (action) {
            case YES -> language.text("Yes", "Sí", "Sì");
            case NO -> "No";
            case OTHER -> language.text("Other", "Otra", "Altro");
            case OPEN -> "";
        };
    }

    private static boolean isForeground(Activity activity) {
        if (activity.isFinishing() || activity.isDestroyed()) return false;
        if (activity instanceof LifecycleOwner owner) {
            return owner.getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED);
        }
        return true;
    }

    static Tracker.Target claim(
        Tracker tracker,
        String token,
        long nowMs,
        boolean foreground,
        boolean unlocked,
        boolean interactive
    ) {
        if (tracker == null || token == null || !foreground || !unlocked || !interactive) return null;
        return tracker.consume(token, nowMs);
    }

    static JSObject targetResult(Tracker.Target target) {
        if (target == null) return null;
        JSObject result = new JSObject();
        result.put("action", target.action.wireName);
        if (target.itemId != null) {
            result.put(target.kind == Kind.REMINDER ? "reminderId" : "itemId", target.itemId);
        }
        if (target.cardId != null) {
            result.put("cardId", target.cardId);
            result.put("revision", target.revision);
        }
        return result;
    }

    static List<Candidate> select(JSONObject snapshot, long nowMs) {
        if (snapshot == null) return List.of();
        LinkedHashMap<String, Candidate> selected = new LinkedHashMap<>();

        JSONArray items = snapshot.optJSONArray("items");
        if (items != null) {
            for (int index = 0; index < items.length(); index++) {
                JSONObject item = items.optJSONObject(index);
                if (item == null) continue;
                if (!item.optString("decisionCardId").isEmpty()) continue;
                if (!"unread".equals(item.optString("state"))) continue;
                String priority = item.optString("priority");
                if (!"high".equals(priority) && !"critical".equals(priority)) continue;
                String itemId = item.optString("itemId");
                if (itemId.isEmpty()) continue;
                long expiresAtMs = expiresAt(item.optString("expiresAt"));
                if (expiresAtMs <= nowMs) continue;
                String key = "item:" + itemId;
                if (selected.containsKey(key) || selected.size() >= MAX_TRACKED_ENTRIES) continue;
                selected.put(key, new Candidate(
                    key, itemKind(item), alert(item, "title"), alert(item, "text"), itemId, null, 0, expiresAtMs,
                    actionKinds(item.optJSONArray("actions"))
                ));
            }
        }

        JSONArray decisions = snapshot.optJSONArray("pendingDecisions");
        if (decisions != null) {
            for (int index = 0; index < decisions.length(); index++) {
                JSONObject card = decisions.optJSONObject(index);
                if (card == null) continue;
                if (!"pending".equals(card.optString("state"))) continue;
                String cardId = card.optString("cardId");
                int revision = card.optInt("revision", -1);
                if (cardId.isEmpty() || revision <= 0) continue;
                long expiresAtMs = expiresAt(card.optString("expiresAt"));
                if (expiresAtMs <= nowMs) continue;
                String key = "card:" + cardId + ":" + revision;
                if (selected.containsKey(key) || selected.size() >= MAX_TRACKED_ENTRIES) continue;
                selected.put(key, new Candidate(
                    key, Kind.DECISION, alert(card, "title"), alert(card, "text"), null, cardId, revision, expiresAtMs,
                    actionKinds(card.optJSONArray("options"))
                ));
            }
        }

        // Only the daemon's answer to the worker lists these: the open app shows them by itself.
        JSONArray reminders = snapshot.optJSONArray("reminders");
        if (reminders != null) {
            for (int index = 0; index < reminders.length(); index++) {
                JSONObject reminder = reminders.optJSONObject(index);
                if (reminder == null) continue;
                String id = reminder.optString("id");
                String title = reminder.optString("title");
                if (id.isEmpty() || title.isEmpty()) continue;
                String key = REMINDER_KEY + id;
                if (selected.containsKey(key) || selected.size() >= MAX_TRACKED_ENTRIES) continue;
                selected.put(key,
                    new Candidate(key, Kind.REMINDER, null, title, id, null, 0, NEVER, List.of()));
            }
        }
        return List.copyOf(selected.values());
    }

    /** What the daemon has a notification say, or null if it is too old to. */
    private static String alert(JSONObject entry, String part) {
        JSONObject alert = entry.optJSONObject("alert");
        return alert == null ? null : alert.optString(part, null);
    }

    /** The open app has the whole job, and the worker only how it stands. */
    private static Kind itemKind(JSONObject item) {
        if ("assistant_message".equals(item.optString("kind"))) return Kind.MESSAGE;
        if ("whatsapp".equals(item.optString("kind"))) return Kind.WHATSAPP;
        JSONObject job = item.optJSONObject("job");
        String status = job == null ? item.optString("job") : job.optString("status");
        return switch (status) {
            case "finished" -> Kind.JOB_FINISHED;
            case "failed" -> Kind.JOB_FAILED;
            case "needs_decision" -> Kind.JOB_DECISION;
            default -> item.optString("errandId").isEmpty() ? Kind.UPDATE : Kind.ERRAND;
        };
    }

    private static long expiresAt(String value) {
        if (value == null || value.isEmpty()) return Long.MIN_VALUE;
        try {
            return OffsetDateTime.parse(value).toInstant().toEpochMilli();
        } catch (RuntimeException invalid) {
            return Long.MIN_VALUE;
        }
    }

    private static List<Action> actionKinds(JSONArray entries) {
        if (entries == null) return List.of();
        boolean yes = false;
        boolean no = false;
        boolean other = false;
        for (int index = 0; index < entries.length(); index++) {
            JSONObject entry = entries.optJSONObject(index);
            if (entry == null) continue;
            switch (entry.optString("kind")) {
                case "yes" -> yes = true;
                case "no" -> no = true;
                case "other" -> other = true;
                default -> {
                    // Only Yes, No, and Other are safe generic notification actions.
                }
            }
        }
        List<Action> actions = new ArrayList<>(3);
        if (yes) actions.add(Action.YES);
        if (no) actions.add(Action.NO);
        if (other) actions.add(Action.OTHER);
        return Collections.unmodifiableList(actions);
    }

    static LinkedHashMap<Action, String> newTokens(Candidate candidate) {
        LinkedHashMap<Action, String> tokens = new LinkedHashMap<>();
        tokens.put(Action.OPEN, newActionToken());
        for (Action action : candidate.actions) tokens.put(action, newActionToken());
        return tokens;
    }

    static String newActionToken() {
        byte[] random = new byte[16];
        RANDOM.nextBytes(random);
        return hex(random);
    }

    static String tagFor(String key) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            return "phone-inbox-" + hex(digest.digest(key.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException("SHA-256 unavailable", impossible);
        }
    }

    private static String hex(byte[] bytes) {
        char[] out = new char[bytes.length * 2];
        char[] digits = "0123456789abcdef".toCharArray();
        for (int index = 0; index < bytes.length; index++) {
            int value = bytes[index] & 0xff;
            out[index * 2] = digits[value >>> 4];
            out[index * 2 + 1] = digits[value & 0x0f];
        }
        return new String(out);
    }

    enum Action {
        OPEN("open"),
        YES("yes"),
        NO("no"),
        OTHER("other");

        final String wireName;

        Action(String wireName) {
            this.wireName = wireName;
        }
    }

    /** What a notification announces, with the words for one that brings no text of its own. */
    enum Kind {
        UPDATE, WHATSAPP, ERRAND, DECISION, MESSAGE, JOB_FINISHED, JOB_FAILED, JOB_DECISION, REMINDER;

        String body(CallPersona.Language language) {
            return switch (this) {
                case UPDATE, WHATSAPP -> language.text(
                    NOTIFICATION_BODY, "Abre Overseer para ver la novedad.", "Apri Overseer per vedere la novità."
                );
                case ERRAND -> language.text(
                    "A phone errand has a result for you.", "Ya tengo el resultado de tu llamada.", "Ho novità sulla chiamata che mi hai chiesto di fare."
                );
                case DECISION -> language.text(
                    "A phone errand needs your decision.", "Necesito que decidas algo para la llamada.", "Mi serve una tua decisione per la chiamata."
                );
                case MESSAGE -> language.text("New message", "Mensaje nuevo", "Nuovo messaggio");
                case JOB_FINISHED -> language.text(
                    "A job you handed over is finished.", "He terminado una tarea que me encargaste.", "Ho finito un’attività che mi hai affidato."
                );
                case JOB_FAILED -> language.text(
                    "A job you handed over could not be finished.", "No he podido terminar una tarea que me encargaste.", "Non ho potuto finire un’attività che mi hai affidato."
                );
                case JOB_DECISION -> language.text(
                    "A job you handed over needs your decision.", "Necesito que decidas algo para seguir con tu tarea.", "Mi serve una tua decisione per continuare il lavoro."
                );
                case REMINDER -> language.text("Reminder", "Recordatorio", "Promemoria");
            };
        }

        /** The daemon tells this phone when it is settled. Until then it waits for the owner. */
        boolean followed() {
            return this != UPDATE;
        }
    }

    static final class Candidate {
        final String key;
        final String notificationTag;
        final Kind kind;
        /** Who wrote it, or null for the heading of its kind. */
        final String from;
        /** What it says, or null for the words of its kind. */
        final String text;
        /** An inbox item, or a reminder. */
        final String itemId;
        final String cardId;
        final int revision;
        final long expiresAtMs;
        final List<Action> actions;

        Candidate(
            String key,
            Kind kind,
            String from,
            String text,
            String itemId,
            String cardId,
            int revision,
            long expiresAtMs,
            List<Action> actions
        ) {
            this.key = key;
            this.notificationTag = tagFor(key);
            this.kind = kind;
            this.from = from;
            this.text = text;
            this.itemId = itemId;
            this.cardId = cardId;
            this.revision = revision;
            this.expiresAtMs = expiresAtMs;
            this.actions = actions;
        }
    }

    /** Identity and token store. It is bounded and drops retired entries on sync. */
    static final class Tracker {
        static final class Entry {
            final String key;
            final String notificationTag;
            final Kind kind;
            final String from;
            final String text;
            final String itemId;
            final String cardId;
            final int revision;
            final HashSet<Action> actions = new HashSet<>();
            long expiresAtMs;
            /** The owner opened or dismissed it. */
            boolean closed;
            /** The owner tapped it in this process, and the app is about to open it. */
            boolean opening;
            boolean answering;
            /** This process posted it. Android may not list it as active yet. */
            boolean posted;

            Entry(Candidate candidate) {
                key = candidate.key;
                notificationTag = candidate.notificationTag;
                kind = candidate.kind;
                from = candidate.from;
                text = candidate.text;
                itemId = candidate.itemId;
                cardId = candidate.cardId;
                revision = candidate.revision;
                expiresAtMs = candidate.expiresAtMs;
                actions.addAll(candidate.actions);
            }

            Candidate candidate() {
                return new Candidate(key, kind, from, text, itemId, cardId, revision,
                    expiresAtMs, List.copyOf(actions));
            }
        }

        static final class Target {
            final String entryKey;
            final String notificationTag;
            final Action action;
            final Kind kind;
            final String itemId;
            final String cardId;
            final int revision;

            Target(Entry entry, Action action) {
                entryKey = entry.key;
                notificationTag = entry.notificationTag;
                this.action = action;
                kind = entry.kind;
                itemId = entry.itemId;
                cardId = entry.cardId;
                revision = entry.revision;
            }
        }

        static final class Plan {
            final List<Entry> retired;
            final List<Candidate> fresh;
            /** Already posted, and the daemon has other words for them since. */
            final List<Candidate> reworded;

            Plan(List<Entry> retired, List<Candidate> fresh, List<Candidate> reworded) {
                this.retired = retired;
                this.fresh = fresh;
                this.reworded = reworded;
            }
        }

        private final LinkedHashMap<String, Entry> entries = new LinkedHashMap<>();
        private final LinkedHashMap<String, Target> targets = new LinkedHashMap<>();
        private int applied;

        synchronized int beginRead() {
            return applied;
        }

        /** Claims the only response that may be applied to the state its request began from. */
        synchronized boolean apply(int read) {
            if (read != applied) return false;
            applied++;
            return true;
        }

        synchronized Plan plan(List<Candidate> desired, long nowMs) {
            LinkedHashMap<String, Candidate> desiredByKey = new LinkedHashMap<>();
            for (Candidate candidate : desired) {
                if (candidate == null || candidate.expiresAtMs <= nowMs) continue;
                if (!desiredByKey.containsKey(candidate.key)
                        && desiredByKey.size() >= MAX_TRACKED_ENTRIES) {
                    continue;
                }
                desiredByKey.putIfAbsent(candidate.key, candidate);
            }

            List<Entry> retired = new ArrayList<>();
            List<Candidate> reworded = new ArrayList<>();
            Iterator<Map.Entry<String, Entry>> iterator = entries.entrySet().iterator();
            while (iterator.hasNext()) {
                Map.Entry<String, Entry> current = iterator.next();
                Entry entry = current.getValue();
                // The open app's inbox does not list reminders, which says nothing about them.
                if (entry.kind == Kind.REMINDER) continue;
                Candidate wanted = desiredByKey.get(current.getKey());
                if (wanted == null || entry.expiresAtMs <= nowMs) {
                    retired.add(entry);
                    iterator.remove();
                    removeTargetsFor(entry.key);
                    continue;
                }
                entry.expiresAtMs = wanted.expiresAtMs;
                entry.actions.clear();
                entry.actions.addAll(wanted.actions);
                targets.entrySet().removeIf(target -> {
                    Target value = target.getValue();
                    return value.entryKey.equals(entry.key)
                        && value.action != Action.OPEN
                        && !entry.actions.contains(value.action);
                });
                if (!entry.closed && !entry.opening && wanted.text != null
                        && !(wanted.text.equals(entry.text) && Objects.equals(wanted.from, entry.from))) {
                    reworded.add(wanted);
                }
            }

            List<Candidate> fresh = new ArrayList<>();
            int pendingTokens = 0;
            for (Candidate wanted : desiredByKey.values()) {
                if (entries.containsKey(wanted.key)) continue;
                if (entries.size() + fresh.size() >= MAX_TRACKED_ENTRIES) continue;
                int tokenCount = 1 + wanted.actions.size();
                if (targets.size() + pendingTokens + tokenCount > MAX_TRACKED_TARGETS) continue;
                fresh.add(wanted);
                pendingTokens += tokenCount;
            }
            return new Plan(List.copyOf(retired), List.copyOf(fresh), List.copyOf(reworded));
        }

        synchronized boolean commit(Candidate candidate, Map<Action, String> tokens) {
            if (candidate == null || tokens == null || entries.containsKey(candidate.key)) return false;
            if (entries.size() >= MAX_TRACKED_ENTRIES) return false;
            HashSet<Action> expected = new HashSet<>(candidate.actions);
            expected.add(Action.OPEN);
            if (!tokens.keySet().equals(expected)) return false;
            HashSet<String> distinct = new HashSet<>();
            for (String token : tokens.values()) {
                if (token == null || token.isEmpty() || !distinct.add(token)) return false;
                if (targets.containsKey(token)) return false;
            }
            if (targets.size() + tokens.size() > MAX_TRACKED_TARGETS) return false;
            Entry entry = new Entry(candidate);
            entry.posted = true;
            entries.put(entry.key, entry);
            for (Map.Entry<Action, String> token : tokens.entrySet()) {
                targets.put(token.getValue(), new Target(entry, token.getKey()));
            }
            return true;
        }

        synchronized Target consume(String token, long nowMs) {
            Target target = targets.get(token);
            if (target == null) return null;
            Entry entry = entries.get(target.entryKey);
            if (entry == null || nowMs >= entry.expiresAtMs
                    || (target.action != Action.OPEN && !entry.actions.contains(target.action))) {
                targets.remove(token);
                return null;
            }
            targets.remove(token);
            entry.closed = true;
            return target;
        }

        synchronized void opening(String token) {
            Target target = targets.get(token);
            Entry entry = target == null ? null : entries.get(target.entryKey);
            if (entry != null) entry.opening = true;
        }

        synchronized void close(String key) {
            Entry entry = entries.get(key);
            if (entry != null) entry.closed = true;
        }

        synchronized boolean contains(String key) {
            return entries.containsKey(key);
        }

        synchronized List<Entry> retireSettled(JSONArray current) {
            if (current == null) return List.of();
            HashSet<String> keys = new HashSet<>();
            for (int index = 0; index < current.length(); index++) keys.add(current.optString(index));
            List<Entry> retired = new ArrayList<>();
            for (Entry entry : entriesSnapshot()) {
                if (!entry.kind.followed() || keys.contains(entry.key)) continue;
                remove(entry.key);
                retired.add(entry);
            }
            return retired;
        }

        synchronized void dropExpired(long nowMs) {
            for (Entry entry : entriesSnapshot()) {
                if (entry.expiresAtMs <= nowMs) remove(entry.key);
            }
        }

        /** All that it takes to show each entry again after a reboot. */
        synchronized JSONArray stored() {
            JSONArray stored = new JSONArray();
            try {
                for (Entry entry : entries.values()) {
                    JSONArray actions = new JSONArray();
                    for (Action action : entry.actions) actions.put(action.name());
                    JSONObject tokens = new JSONObject();
                    for (Map.Entry<String, Target> target : targets.entrySet()) {
                        if (target.getValue().entryKey.equals(entry.key)) {
                            tokens.put(target.getKey(), target.getValue().action.name());
                        }
                    }
                    stored.put(new JSONObject()
                        .put("key", entry.key)
                        .put("kind", entry.kind.name())
                        .put("from", entry.from)
                        .put("text", entry.text)
                        .put("closed", entry.closed)
                        .put("itemId", entry.itemId)
                        .put("cardId", entry.cardId)
                        .put("revision", entry.revision)
                        .put("expiresAtMs", entry.expiresAtMs)
                        .put("actions", actions)
                        .put("tokens", tokens));
                }
            } catch (JSONException impossible) {
                throw new IllegalStateException(impossible);
            }
            return stored;
        }

        synchronized void restore(JSONArray stored) throws JSONException {
            clear();
            for (int index = 0; index < stored.length(); index++) {
                JSONObject value = stored.getJSONObject(index);
                List<Action> actions = new ArrayList<>();
                JSONArray names = value.getJSONArray("actions");
                for (int name = 0; name < names.length(); name++) actions.add(action(names.getString(name)));
                String itemId = value.has("itemId") ? value.getString("itemId") : null;
                String cardId = value.has("cardId") ? value.getString("cardId") : null;
                Entry entry = new Entry(new Candidate(
                    value.getString("key"), kind(value, cardId != null),
                    value.optString("from", null),
                    // Until 19.43 a reminder had its text there.
                    value.optString("text", value.optString("title", null)), itemId, cardId,
                    value.getInt("revision"), value.getLong("expiresAtMs"), actions
                ));
                entry.closed = value.getBoolean("closed");
                entries.put(entry.key, entry);
                JSONObject tokens = value.getJSONObject("tokens");
                for (Iterator<String> keys = tokens.keys(); keys.hasNext();) {
                    String token = keys.next();
                    targets.put(token, new Target(entry, action(tokens.getString(token))));
                }
            }
        }

        /** Before 15.8 only whether it was an errand was stored. */
        private static Kind kind(JSONObject value, boolean decision) throws JSONException {
            if (!value.has("kind")) {
                if (decision) return Kind.DECISION;
                return value.getBoolean("errand") ? Kind.ERRAND : Kind.UPDATE;
            }
            try {
                return Kind.valueOf(value.getString("kind"));
            } catch (IllegalArgumentException unknown) {
                throw new JSONException("Unknown notification kind");
            }
        }

        private static Action action(String name) throws JSONException {
            try {
                return Action.valueOf(name);
            } catch (IllegalArgumentException unknown) {
                throw new JSONException("Unknown notification action");
            }
        }

        synchronized void remove(String key) {
            Entry removed = entries.remove(key);
            if (removed != null) removeTargetsFor(key);
        }

        synchronized List<Entry> entriesSnapshot() {
            return List.copyOf(entries.values());
        }

        synchronized void clear() {
            entries.clear();
            targets.clear();
        }

        synchronized int entryCount() {
            return entries.size();
        }

        synchronized int targetCount() {
            return targets.size();
        }

        private void removeTargetsFor(String entryKey) {
            targets.entrySet().removeIf(target -> target.getValue().entryKey.equals(entryKey));
        }
    }
}
