package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Android itself decides which notifications of an app it bundles, and mutes those that it does. */
@RunWith(AndroidJUnit4.class)
public class PhoneInboxAlertsTest {
    /** Notification.FLAG_SILENT, which only the system sets. */
    private static final int FLAG_SILENT = 1 << 17;

    private final Context context =
        InstrumentationRegistry.getInstrumentation().getTargetContext();

    @Before
    public void allow() {
        InstrumentationRegistry.getInstrumentation().getUiAutomation().grantRuntimePermission(
            context.getPackageName(),
            Manifest.permission.POST_NOTIFICATIONS
        );
        clear();
    }

    @After
    public void clear() {
        PhoneInboxNotifications.clear(context);
        SystemClock.sleep(500);
    }

    @Test
    public void everyReminderAlertsWhileEarlierOnesWait() throws Exception {
        List<String> ids = new ArrayList<>();
        for (int count = 1; count <= 4; count++) {
            ids.add("reminder-" + count);
            show(ids);
            assertAllAlerted(count);
        }
        // Android regroups what an app posted a few seconds later.
        SystemClock.sleep(5_000);
        assertAllAlerted(4);
        // What is left stays, and nothing of the group outlives its last entry.
        ids.subList(0, 3).clear();
        show(ids);
        assertEquals(1, alerts().size());
        show(List.of());
        assertEquals(0, active().size());
    }

    @Test
    public void theGroupLeavesWithAnEntryThatExpires() throws Exception {
        String expiresAt = Instant.now().plusSeconds(3).toString();
        JSONObject result = new JSONObject()
            .put("itemId", "result")
            .put("errandId", "errand")
            .put("state", "unread")
            .put("priority", "high")
            .put("expiresAt", expiresAt)
            .put("actions", new JSONArray());
        PhoneInboxNotifications.show(
            context,
            new JSONObject()
                .put("current", new JSONArray().put("item:result"))
                .put("items", new JSONArray().put(result))
                .put("pendingDecisions", new JSONArray())
                .put("reminders", new JSONArray()),
            PhoneInboxNotifications.beginRead()
        );
        SystemClock.sleep(1_000);
        assertEquals(1, alerts().size());
        assertEquals(2, active().size());
        SystemClock.sleep(4_000);
        assertEquals(0, active().size());
    }

    @Test
    public void aBootReportedWhileATappedAlertOpensDoesNotPutItBack() throws Exception {
        show(List.of("tapped", "waiting"));
        Intent tap = new Intent(context, MainActivity.class)
            .setAction(PhoneInboxNotifications.ACTION_PHONE_INBOX)
            .putExtra(PhoneInboxNotifications.EXTRA_ACTION_TOKEN, openToken("tapped"));
        // Android takes a tapped notification down itself.
        String tag = PhoneInboxNotifications.tagFor(PhoneInboxNotifications.REMINDER_KEY + "tapped");
        context.getSystemService(NotificationManager.class)
            .cancel(tag, PhoneInboxNotifications.NOTIFICATION_ID);
        PhoneInboxNotifications.opening(context, tap);
        PhoneInboxNotifications.repost(context);
        PhoneInboxNotifications.restoreFollowed(context);
        SystemClock.sleep(1_000);
        assertEquals(1, alerts().size());
        assertEquals(tap.getStringExtra(PhoneInboxNotifications.EXTRA_ACTION_TOKEN), openToken("tapped"));
    }

    @Test
    public void whatComesBackAfterABootStaysSilent() throws Exception {
        show(List.of("waiting"));
        context.getSystemService(NotificationManager.class).cancelAll();
        PhoneInboxNotifications.repost(context);
        PhoneInboxNotifications.restoreFollowed(context);
        SystemClock.sleep(1_000);
        assertEquals(1, alerts().size());
        assertEquals(
            Notification.GROUP_ALERT_SUMMARY,
            alerts().get(0).getNotification().getGroupAlertBehavior()
        );
        // One that is new still alerts next to it.
        show(List.of("waiting", "new"));
        assertEquals(2, alerts().size());
        assertEquals(1, alerts().stream()
            .filter(shown -> shown.getNotification().getGroupAlertBehavior()
                == Notification.GROUP_ALERT_CHILDREN)
            .count());
    }

    @Test public void answersWithoutOpeningAndKeepsActionsAfterLostReply() throws Exception {
        String id = "quick_booking";
        var options = new JSONArray();
        for (String kind : List.of("yes", "no", "other")) options.put(new JSONObject().put("kind", kind));
        var card = new JSONObject().put("cardId", id).put("revision", 2).put("state", "pending")
            .put("expiresAt", Instant.now().plusSeconds(120).toString()).put("options", options);
        var snapshot = new JSONObject().put("pendingDecisions", new JSONArray().put(card));
        PhoneInboxNotifications.sync(context, snapshot, PhoneInboxNotifications.beginRead());
        var actions = awaitTitle(null).actions;
        for (int i = 0; i < 2; i++) {
            assertTrue(actions[i].actionIntent.isBroadcast());
            assertTrue(actions[i].isAuthenticationRequired());
        }
        assertTrue(actions[2].actionIntent.isActivity());
        PhoneInboxNotifications.answer(context, yesToken(), body -> { throw new java.io.IOException(); }, () -> true);
        assertEquals(3, awaitTitle("Answer not confirmed. Tap again.").actions.length);
        PhoneInboxNotifications.answer(context, yesToken(), body -> {
            assertEquals(id, body.getString("cardId"));
            assertEquals(2, body.getInt("revision"));
            assertEquals("yes", body.getString("choice"));
            return new JSONObject().put("status", "already_answered").put("answer", "no");
        }, () -> true);
        assertEquals(null, awaitTitle("Answered No").actions);
        context.getSystemService(NotificationManager.class).cancelAll();
        card.put("cardId", "card_purchase");
        PhoneInboxNotifications.sync(context, snapshot, PhoneInboxNotifications.beginRead());
        assertTrue(awaitTitle(null).actions[0].actionIntent.isActivity());
    }

    private Notification awaitTitle(String title) {
        long deadline = SystemClock.elapsedRealtime() + 10_000;
        do {
            for (var entry : alerts()) {
                Notification n = entry.getNotification();
                if (title == null ? n.actions != null : title.equals(n.extras.getString(Notification.EXTRA_TITLE))) return n;
            }
            SystemClock.sleep(50);
        } while (SystemClock.elapsedRealtime() < deadline);
        throw new AssertionError("Missing notification: " + title);
    }

    private String yesToken() throws Exception {
        var entries = new JSONArray(context.getSharedPreferences("phone-inbox-notifications", Context.MODE_PRIVATE)
            .getString("entries", "[]"));
        JSONObject tokens = entries.getJSONObject(0).getJSONObject("tokens");
        for (var keys = tokens.keys(); keys.hasNext();) {
            String key = keys.next();
            if ("YES".equals(tokens.getString(key))) return key;
        }
        throw new AssertionError("Missing Yes");
    }

    private String openToken(String id) throws Exception {
        JSONArray entries = new JSONArray(context
            .getSharedPreferences("phone-inbox-notifications", Context.MODE_PRIVATE)
            .getString("entries", "[]"));
        for (int index = 0; index < entries.length(); index++) {
            JSONObject entry = entries.getJSONObject(index);
            if (!entry.getString("key").equals(PhoneInboxNotifications.REMINDER_KEY + id)) continue;
            JSONObject tokens = entry.getJSONObject("tokens");
            return tokens.keys().next();
        }
        throw new AssertionError("Not tracked: " + id);
    }

    private void show(List<String> ids) throws Exception {
        JSONArray current = new JSONArray();
        JSONArray reminders = new JSONArray();
        for (String id : ids) {
            current.put(PhoneInboxNotifications.REMINDER_KEY + id);
            reminders.put(new JSONObject().put("id", id).put("title", "Call the vet"));
        }
        JSONObject pending = new JSONObject()
            .put("current", current)
            .put("items", new JSONArray())
            .put("pendingDecisions", new JSONArray())
            .put("reminders", reminders);
        List<String> posted =
            PhoneInboxNotifications.show(context, pending, PhoneInboxNotifications.beginRead());
        assertEquals(ids.size(), posted.size());
        SystemClock.sleep(1_000);
    }

    private void assertAllAlerted(int count) {
        List<StatusBarNotification> alerts = alerts();
        assertEquals(count, alerts.size());
        for (StatusBarNotification alert : alerts)
            assertEquals(alert.getTag(), 0, alert.getNotification().flags & FLAG_SILENT);
    }

    private List<StatusBarNotification> alerts() {
        List<StatusBarNotification> alerts = active();
        alerts.removeIf(shown ->
            (shown.getNotification().flags & Notification.FLAG_GROUP_SUMMARY) != 0);
        return alerts;
    }

    private List<StatusBarNotification> active() {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        assertTrue(manager.areNotificationsEnabled());
        return new ArrayList<>(List.of(manager.getActiveNotifications()));
    }
}
