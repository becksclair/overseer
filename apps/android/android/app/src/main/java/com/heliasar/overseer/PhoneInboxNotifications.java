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
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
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
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Presents already-validated owner PhoneInbox snapshots as private, generic Android
 * notifications. Intents carry only process-local opaque action tokens; consuming a token never
 * performs the action, it only tells the foreground UI what to focus or confirm.
 */
public final class PhoneInboxNotifications {
    static final String CHANNEL_ID = "phone-inbox";
    static final String CHANNEL_NAME = "Private updates";
    static final String CHANNEL_DESCRIPTION = "Private notifications from Overseer";
    static final String NOTIFICATION_TITLE = "Overseer";
    static final String NOTIFICATION_BODY = "Open Overseer to review this update.";
    static final String ACTION_PHONE_INBOX = "com.heliasar.overseer.action.PHONE_INBOX_OPEN";
    static final String EXTRA_ACTION_TOKEN = "com.heliasar.overseer.extra.PHONE_INBOX_ACTION_TOKEN";
    static final int NOTIFICATION_ID = 0x50494e42;
    static final int MAX_TRACKED_ENTRIES = 250;
    static final int MAX_TRACKED_TARGETS = 1000;
    static final int PENDING_INTENT_FLAGS =
        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
    static final int NOTIFICATION_VISIBILITY = NotificationCompat.VISIBILITY_SECRET;
    static final boolean NOTIFICATION_LOCAL_ONLY = true;
    private static final String TAG = "PhoneInboxNotifications";

    private static final Object LOCK = new Object();
    private static final Tracker TRACKER = new Tracker();
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final AtomicInteger NEXT_REQUEST_CODE = new AtomicInteger(1);

    private PhoneInboxNotifications() {}

    /**
     * Reconciles private notifications with the current validated owner snapshot. Only new unread
     * high/critical items and pending, unexpired decisions are posted; entries no longer present or
     * eligible are cancelled and forgotten.
     */
    public static void sync(Activity activity, JSONObject snapshot) {
        if (activity == null || snapshot == null) return;
        long nowMs = System.currentTimeMillis();
        List<Candidate> desired = select(snapshot, nowMs);
        NotificationManager manager;
        Tracker.Plan plan;
        synchronized (LOCK) {
            plan = TRACKER.plan(desired, nowMs);
            manager = activity.getSystemService(NotificationManager.class);
            if (manager != null) {
                for (Tracker.Entry retired : plan.retired) {
                    manager.cancel(retired.notificationTag, NOTIFICATION_ID);
                }
            }
            if (manager == null || !manager.areNotificationsEnabled()) return;
            ensureChannel(manager);
            for (Candidate candidate : plan.fresh) {
                post(activity, manager, candidate);
            }
        }
    }

    /** Cancels every notification and token owned by this process. Never requests permissions. */
    public static void clear(Context context) {
        if (context == null) return;
        synchronized (LOCK) {
            List<Tracker.Entry> entries = TRACKER.entriesSnapshot();
            TRACKER.clear();
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager == null) return;
            for (Tracker.Entry entry : entries) {
                manager.cancel(entry.notificationTag, NOTIFICATION_ID);
            }
        }
    }

    /**
     * Consumes one opaque action token from a foreground, unlocked activity exactly once. Returns
     * only enough information for the UI to focus or confirm; it never answers, calls, or dials.
     */
    public static JSObject consume(Activity activity, Intent intent) {
        if (activity == null || intent == null) return null;
        if (!ACTION_PHONE_INBOX.equals(intent.getAction())) return null;
        ComponentName component = intent.getComponent();
        if (component == null
                || !MainActivity.class.getName().equals(component.getClassName())
                || !activity.getPackageName().equals(component.getPackageName())) {
            return null;
        }
        if (intent.getData() != null || intent.getClipData() != null) return null;
        Bundle extras = intent.getExtras();
        Object rawToken = extras == null ? null : extras.get(EXTRA_ACTION_TOKEN);
        if (!(rawToken instanceof String token) || token.isEmpty()) return null;

        boolean foreground = isForeground(activity);
        KeyguardManager keyguard = activity.getSystemService(KeyguardManager.class);
        PowerManager power = activity.getSystemService(PowerManager.class);
        boolean unlocked = keyguard != null && !keyguard.isKeyguardLocked();
        boolean interactive = power != null && power.isInteractive();
        Tracker.Target target;
        synchronized (LOCK) {
            target = claim(TRACKER, token, System.currentTimeMillis(), foreground, unlocked, interactive);
            if (target == null) return null;
            NotificationManager manager = activity.getSystemService(NotificationManager.class);
            if (manager != null) manager.cancel(target.notificationTag, NOTIFICATION_ID);
            return targetResult(target);
        }
    }

    private static boolean post(Activity activity, NotificationManager manager, Candidate candidate) {
        long remaining = candidate.expiresAtMs - System.currentTimeMillis();
        if (remaining <= 0L) return false;
        LinkedHashMap<Action, String> tokens = newTokens(candidate);
        boolean committed = false;
        try {
            PendingIntent openIntent = actionPendingIntent(activity, tokens.get(Action.OPEN));

            NotificationCompat.Builder builder = new NotificationCompat.Builder(activity, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_voice_call)
                .setContentTitle(NOTIFICATION_TITLE)
                .setContentText(NOTIFICATION_BODY)
                .setVisibility(NOTIFICATION_VISIBILITY)
                .setLocalOnly(NOTIFICATION_LOCAL_ONLY)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_STATUS)
                .setOnlyAlertOnce(true)
                .setAutoCancel(true)
                .setTimeoutAfter(remaining)
                .setContentIntent(openIntent);

            for (Action action : candidate.actions) {
                PendingIntent pendingIntent = actionPendingIntent(activity, tokens.get(action));
                builder.addAction(new NotificationCompat.Action.Builder(
                    R.drawable.ic_voice_call, actionLabel(action), pendingIntent
                ).build());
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

    private static PendingIntent actionPendingIntent(Activity activity, String token) {
        Intent intent = new Intent(activity, MainActivity.class);
        intent.setAction(ACTION_PHONE_INBOX);
        intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        intent.putExtra(EXTRA_ACTION_TOKEN, token);
        return PendingIntent.getActivity(
            activity,
            NEXT_REQUEST_CODE.getAndIncrement(),
            intent,
            PENDING_INTENT_FLAGS
        );
    }

    private static void ensureChannel(NotificationManager manager) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_HIGH
        );
        channel.setDescription(CHANNEL_DESCRIPTION);
        channel.setLockscreenVisibility(Notification.VISIBILITY_SECRET);
        manager.createNotificationChannel(channel);
    }

    private static String actionLabel(Action action) {
        return switch (action) {
            case YES -> "Yes";
            case NO -> "No";
            case OTHER -> "Other";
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
        if (target.itemId != null) result.put("itemId", target.itemId);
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
                // A linked decision is represented only by its authoritative pending card.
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
                    key, false, itemId, null, 0, expiresAtMs,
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
                    key, true, null, cardId, revision, expiresAtMs,
                    actionKinds(card.optJSONArray("options"))
                ));
            }
        }
        return List.copyOf(selected.values());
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

    static final class Candidate {
        final String key;
        final String notificationTag;
        final boolean decision;
        final String itemId;
        final String cardId;
        final int revision;
        final long expiresAtMs;
        final List<Action> actions;

        Candidate(
            String key,
            boolean decision,
            String itemId,
            String cardId,
            int revision,
            long expiresAtMs,
            List<Action> actions
        ) {
            this.key = key;
            this.notificationTag = tagFor(key);
            this.decision = decision;
            this.itemId = itemId;
            this.cardId = cardId;
            this.revision = revision;
            this.expiresAtMs = expiresAtMs;
            this.actions = actions;
        }
    }

    /** Process-local identity and token store. It is bounded and drops retired entries on sync. */
    static final class Tracker {
        static final class Entry {
            final String key;
            final String notificationTag;
            final boolean decision;
            final String itemId;
            final String cardId;
            final int revision;
            final HashSet<Action> actions = new HashSet<>();
            long expiresAtMs;

            Entry(Candidate candidate) {
                key = candidate.key;
                notificationTag = candidate.notificationTag;
                decision = candidate.decision;
                itemId = candidate.itemId;
                cardId = candidate.cardId;
                revision = candidate.revision;
                expiresAtMs = candidate.expiresAtMs;
                actions.addAll(candidate.actions);
            }
        }

        static final class Target {
            final String entryKey;
            final String notificationTag;
            final Action action;
            final String itemId;
            final String cardId;
            final int revision;

            Target(Entry entry, Action action) {
                entryKey = entry.key;
                notificationTag = entry.notificationTag;
                this.action = action;
                itemId = entry.itemId;
                cardId = entry.cardId;
                revision = entry.revision;
            }
        }

        static final class Plan {
            final List<Entry> retired;
            final List<Candidate> fresh;

            Plan(List<Entry> retired, List<Candidate> fresh) {
                this.retired = retired;
                this.fresh = fresh;
            }
        }

        private final LinkedHashMap<String, Entry> entries = new LinkedHashMap<>();
        private final LinkedHashMap<String, Target> targets = new LinkedHashMap<>();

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
            Iterator<Map.Entry<String, Entry>> iterator = entries.entrySet().iterator();
            while (iterator.hasNext()) {
                Map.Entry<String, Entry> current = iterator.next();
                Entry entry = current.getValue();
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
            return new Plan(List.copyOf(retired), List.copyOf(fresh));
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
            return target;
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
