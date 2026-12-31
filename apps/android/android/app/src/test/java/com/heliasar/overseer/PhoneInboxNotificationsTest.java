package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.app.PendingIntent;
import com.getcapacitor.JSObject;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class PhoneInboxNotificationsTest {
    private static final long NOW = Instant.parse("2026-12-19T10:00:00Z").toEpochMilli();
    private static final String FUTURE = "2026-12-19T12:00:00Z";
    private static final String PAST = "2026-12-19T09:59:59Z";
    /** What an entry says elsewhere. A notification shows only what the daemon has it say. */
    private static final String OTHER_TEXT = "TITLE-PHONE-QUESTION-ANSWER";

    private static JSONObject item(
        String itemId,
        String priority,
        String state,
        String expiresAt,
        JSONArray actions
    ) throws Exception {
        JSONObject item = new JSONObject()
            .put("kind", "callback_update")
            .put("priority", priority)
            .put("state", state)
            .put("title", OTHER_TEXT)
            .put("summary", OTHER_TEXT)
            .put("lockScreenSummary", OTHER_TEXT)
            .put("actions", actions == null ? new JSONArray() : actions)
            .put("expiresAt", expiresAt);
        if (itemId != null) item.put("itemId", itemId);
        return item;
    }

    private static JSONObject card(
        String cardId,
        int revision,
        String state,
        String urgency,
        String expiresAt,
        JSONArray options
    ) throws Exception {
        return new JSONObject()
            .put("cardId", cardId)
            .put("sessionId", "owner-1")
            .put("revision", revision)
            .put("title", OTHER_TEXT)
            .put("question", OTHER_TEXT)
            .put("lockScreenPrompt", OTHER_TEXT)
            .put("urgency", urgency)
            .put("state", state)
            .put("options", options == null ? new JSONArray() : options)
            .put("allowFreeText", true)
            .put("expiresAt", expiresAt);
    }

    private static JSONObject says(JSONObject entry, String title, String text) throws Exception {
        return entry.put("alert", new JSONObject().put("title", title).put("text", text));
    }

    private static JSONArray kinds(Object... kinds) throws Exception {
        JSONArray array = new JSONArray();
        for (int index = 0; index < kinds.length; index++) {
            Object kind = kinds[index];
            if (kind == null) {
                array.put(JSONObject.NULL);
            } else {
                array.put(new JSONObject()
                    .put("id", "opt-" + index)
                    .put("label", OTHER_TEXT)
                    .put("kind", kind));
            }
        }
        return array;
    }

    private static JSONObject snapshot(JSONArray items, JSONArray decisions) throws Exception {
        return new JSONObject()
            .put("items", items == null ? new JSONArray() : items)
            .put("pendingDecisions", decisions == null ? new JSONArray() : decisions)
            .put("unreadCount", 0)
            .put("updatedAt", "2026-12-19T10:00:00Z")
            .put("recordCalls", false);
    }

    private static Set<PhoneInboxNotifications.Action> actionSet(
        PhoneInboxNotifications.Candidate candidate
    ) {
        return new HashSet<>(candidate.actions);
    }

    private static Set<String> keys(JSObject object) {
        Set<String> keys = new HashSet<>();
        for (var iterator = object.keys(); iterator.hasNext();) keys.add(iterator.next());
        return keys;
    }

    private static PhoneInboxNotifications.Candidate candidate(
        List<PhoneInboxNotifications.Candidate> candidates,
        String key
    ) {
        for (PhoneInboxNotifications.Candidate candidate : candidates) {
            if (candidate.key.equals(key)) return candidate;
        }
        throw new AssertionError("Missing candidate " + key);
    }

    private static LinkedHashMap<PhoneInboxNotifications.Action, String> commit(
        PhoneInboxNotifications.Tracker tracker,
        PhoneInboxNotifications.Candidate candidate
    ) {
        LinkedHashMap<PhoneInboxNotifications.Action, String> tokens =
            PhoneInboxNotifications.newTokens(candidate);
        assertTrue(tracker.commit(candidate, tokens));
        return tokens;
    }

    @Test
    public void selectsOnlyEligibleUnexpiredItemsAndPendingDecisions() throws Exception {
        JSONArray items = new JSONArray()
            .put(item("item-high", "high", "unread", FUTURE, kinds()))
            .put(item("item-critical", "critical", "unread", "2026-12-19T12:01:00+02:00", kinds()))
            .put(item("item-normal", "normal", "unread", FUTURE, kinds()))
            .put(item("item-quiet", "quiet", "unread", FUTURE, kinds()))
            .put(item("item-read", "high", "read", FUTURE, kinds()))
            .put(item("item-acted", "critical", "acted", FUTURE, kinds()))
            .put(item("item-dismissed", "high", "dismissed", FUTURE, kinds()))
            .put(item("item-expired-state", "high", "expired", FUTURE, kinds()))
            .put(item("item-expired-time", "high", "unread", PAST, kinds()))
            .put(item("item-exact-now", "high", "unread", "2026-12-19T12:00:00+02:00", kinds()))
            .put(item("item-bad-time", "high", "unread", "not-a-time", kinds()))
            .put(item("item-high", "critical", "unread", FUTURE, kinds()));

        JSONArray decisions = new JSONArray()
            .put(card("card-low", 1, "pending", "low", FUTURE, kinds("yes")))
            .put(card("card-offset", 2, "pending", "high", "2026-12-19T12:01:00+02:00", kinds("no")))
            .put(card("card-answered", 1, "answered", "high", FUTURE, kinds("yes")))
            .put(card("card-expired-state", 1, "expired", "high", FUTURE, kinds("yes")))
            .put(card("card-superseded", 1, "superseded", "high", FUTURE, kinds("yes")))
            .put(card("card-expired-time", 1, "pending", "high", PAST, kinds("yes")))
            .put(card("card-bad-revision", 0, "pending", "high", FUTURE, kinds("yes")));

        List<PhoneInboxNotifications.Candidate> selected =
            PhoneInboxNotifications.select(snapshot(items, decisions), NOW);

        assertEquals(
            List.of("item:item-high", "item:item-critical", "card:card-low:1", "card:card-offset:2"),
            selected.stream().map(candidate -> candidate.key).toList()
        );
        assertEquals(Instant.parse("2026-12-19T12:00:00Z").toEpochMilli(), selected.get(0).expiresAtMs);
        assertEquals("item-high", selected.get(0).itemId);
        assertNull(selected.get(0).cardId);
        assertEquals(PhoneInboxNotifications.Kind.UPDATE, selected.get(0).kind);
        assertEquals("card-low", selected.get(2).cardId);
        assertEquals(1, selected.get(2).revision);
        assertNull(selected.get(2).itemId);
        assertEquals(PhoneInboxNotifications.Kind.DECISION, selected.get(2).kind);
        assertEquals(Instant.parse("2026-12-19T10:01:00Z").toEpochMilli(), selected.get(3).expiresAtMs);
    }

    @Test
    public void linkedDecisionItemsNeverDuplicateOrOutliveTheAuthoritativeCard() throws Exception {
        JSONArray pendingItems = new JSONArray()
            .put(item("linked-pending", "high", "unread", FUTURE, kinds("yes", "no"))
                .put("decisionCardId", "card-1"))
            .put(item("unlinked-pending", "high", "unread", FUTURE, kinds("yes")));
        JSONArray pendingDecisions = new JSONArray()
            .put(card("card-1", 2, "pending", "high", FUTURE, kinds("yes", "no")));
        assertEquals(
            List.of("item:unlinked-pending", "card:card-1:2"),
            PhoneInboxNotifications.select(snapshot(pendingItems, pendingDecisions), NOW)
                .stream().map(candidate -> candidate.key).toList()
        );

        JSONArray answeredItems = new JSONArray()
            .put(item("linked-answered", "critical", "unread", FUTURE, kinds("yes", "no"))
                .put("decisionCardId", "card-1"))
            .put(item("unlinked-answered", "critical", "unread", FUTURE, kinds("yes")));
        JSONArray answeredDecisions = new JSONArray()
            .put(card("card-1", 3, "answered", "high", FUTURE, kinds("yes")));
        assertEquals(
            List.of("item:unlinked-answered"),
            PhoneInboxNotifications.select(snapshot(answeredItems, answeredDecisions), NOW)
                .stream().map(candidate -> candidate.key).toList()
        );

        JSONArray staleItems = new JSONArray()
            .put(item("linked-expired", "high", "unread", FUTURE, kinds("yes"))
                .put("decisionCardId", "card-two"))
            .put(item("linked-orphan", "high", "unread", FUTURE, kinds("yes"))
                .put("decisionCardId", "card-missing"))
            .put(item("unlinked-stale", "high", "unread", FUTURE, kinds("yes")));
        JSONArray expiredDecisions = new JSONArray()
            .put(card("card-two", 1, "expired", "high", FUTURE, kinds("yes")));
        assertEquals(
            List.of("item:unlinked-stale"),
            PhoneInboxNotifications.select(snapshot(staleItems, expiredDecisions), NOW)
                .stream().map(candidate -> candidate.key).toList()
        );
    }

    @Test
    public void extractsOnlyYesNoAndOtherActionsWithOpaqueTokens() throws Exception {
        JSONArray itemActions = kinds("other", "open", "yes", "callback", "yes", "cancel", "no");
        JSONArray cardOptions = kinds("other", "no", "yes", "no");
        JSONObject snapshot = snapshot(
            new JSONArray().put(item("item-1", "high", "unread", FUTURE, itemActions)),
            new JSONArray().put(card("card-1", 4, "pending", "normal", FUTURE, cardOptions))
        );

        PhoneInboxNotifications.Candidate itemCandidate =
            candidate(PhoneInboxNotifications.select(snapshot, NOW), "item:item-1");
        PhoneInboxNotifications.Candidate cardCandidate =
            candidate(PhoneInboxNotifications.select(snapshot, NOW), "card:card-1:4");

        assertEquals(
            List.of(PhoneInboxNotifications.Action.YES, PhoneInboxNotifications.Action.NO,
                PhoneInboxNotifications.Action.OTHER),
            itemCandidate.actions
        );
        assertEquals(
            List.of(PhoneInboxNotifications.Action.YES, PhoneInboxNotifications.Action.NO,
                PhoneInboxNotifications.Action.OTHER),
            cardCandidate.actions
        );
        assertEquals(
            Set.of(PhoneInboxNotifications.Action.YES, PhoneInboxNotifications.Action.NO,
                PhoneInboxNotifications.Action.OTHER),
            actionSet(itemCandidate)
        );
        assertEquals(3, itemCandidate.actions.size());

        assertEquals(PhoneInboxNotifications.tagFor("item:item-1"), itemCandidate.notificationTag);
        assertNotEquals(
            PhoneInboxNotifications.tagFor("card:card-1:4"),
            PhoneInboxNotifications.tagFor("card:card-1:5")
        );
        assertTrue(itemCandidate.notificationTag.matches("phone-inbox-[0-9a-f]{64}"));
        assertFalse(itemCandidate.notificationTag.contains("item-1"));
        assertFalse(cardCandidate.notificationTag.contains("card-1"));

        LinkedHashMap<PhoneInboxNotifications.Action, String> tokens =
            PhoneInboxNotifications.newTokens(cardCandidate);
        assertEquals(
            Set.of(PhoneInboxNotifications.Action.OPEN, PhoneInboxNotifications.Action.YES,
                PhoneInboxNotifications.Action.NO, PhoneInboxNotifications.Action.OTHER),
            tokens.keySet()
        );
        Set<String> uniqueTokens = new HashSet<>(tokens.values());
        assertEquals(4, uniqueTokens.size());
        for (String token : uniqueTokens) {
            assertTrue(token.matches("[0-9a-f]{32}"));
            assertFalse(token.contains("card-1"));
        }

        assertEquals(
            PendingIntent.FLAG_IMMUTABLE,
            PhoneInboxNotifications.PENDING_INTENT_FLAGS & PendingIntent.FLAG_IMMUTABLE
        );
        assertEquals(0, PhoneInboxNotifications.PENDING_INTENT_FLAGS & PendingIntent.FLAG_MUTABLE);
    }

    @Test
    public void showsWhoWroteAndWhatForEveryKind() throws Exception {
        String answer = "Ya hay limones.\n\n• 2 kg · 3 €";
        List<PhoneInboxNotifications.Candidate> selected = PhoneInboxNotifications.select(snapshot(
            new JSONArray()
                .put(says(item("chat", "high", "unread", FUTURE, kinds()).put("kind", "assistant_message"), "Marta", answer))
                .put(says(item("job", "high", "unread", FUTURE, kinds()).put("job", "finished"), "Marta", answer))
                .put(says(item("errand", "high", "unread", FUTURE, kinds()).put("errandId", "errand-1"), "Marta", answer))
                .put(says(item("whatsapp", "high", "unread", FUTURE, kinds()), "WhatsApp · Mira", answer)),
            new JSONArray().put(says(card("card-1", 1, "pending", "high", FUTURE, kinds("yes")), "Marta", "¿A las nueve?"))
        ), NOW);
        assertEquals(
            List.of("Marta", "Marta", "Marta", "WhatsApp · Mira", "Marta"),
            selected.stream().map(entry -> PhoneInboxNotifications.title(entry, CallPersona.Language.EN)).toList());
        assertEquals(
            List.of(answer, answer, answer, answer, "¿A las nueve?"),
            selected.stream().map(PhoneInboxNotifications::body).toList());

        // Android removes them on a reboot, and they come back as they were.
        PhoneInboxNotifications.Tracker ended = new PhoneInboxNotifications.Tracker();
        for (PhoneInboxNotifications.Candidate entry : selected) commit(ended, entry);
        PhoneInboxNotifications.Tracker started = new PhoneInboxNotifications.Tracker();
        started.restore(new JSONArray(ended.stored().toString()));
        PhoneInboxNotifications.Candidate chat = started.entriesSnapshot().get(0).candidate();
        assertEquals("Marta", chat.from);
        assertEquals(answer, chat.text);
        // Other words for the same entry do not alert again.
        for (PhoneInboxNotifications.Tracker tracker : List.of(ended, started)) {
            assertTrue(tracker.plan(PhoneInboxNotifications.select(snapshot(new JSONArray()
                .put(says(item("chat", "high", "unread", FUTURE, kinds()), "Marta", "Ya no quedan."))
            , null), NOW), NOW).fresh.isEmpty());
        }
    }

    @Test
    public void anEntryWithoutTextHasTheWordsOfItsKind() throws Exception {
        List<PhoneInboxNotifications.Candidate> selected = PhoneInboxNotifications.select(snapshot(
            new JSONArray()
                .put(item("errand", "high", "unread", FUTURE, kinds()).put("errandId", "errand-1"))
                .put(item("message", "high", "unread", FUTURE, kinds())),
            new JSONArray().put(card("card-1", 1, "pending", "high", FUTURE, kinds("yes")))
        ), NOW);
        PhoneInboxNotifications.Candidate errand = candidate(selected, "item:errand");
        PhoneInboxNotifications.Candidate message = candidate(selected, "item:message");
        PhoneInboxNotifications.Candidate decision = candidate(selected, "card:card-1:1");

        assertEquals("A phone errand has a result for you.", PhoneInboxNotifications.body(errand));
        assertEquals("A phone errand needs your decision.", PhoneInboxNotifications.body(decision));
        assertEquals(PhoneInboxNotifications.NOTIFICATION_BODY, PhoneInboxNotifications.body(message));
        for (String tag : List.of("es-ES", "it-IT")) {
            var language = CallPersona.Language.of(tag);
            for (var kind : PhoneInboxNotifications.Kind.values()) {
                assertNotEquals(kind.body(CallPersona.Language.EN), kind.body(language));
            }
            assertEquals(tag.equals("es-ES") ? "Sí" : "Sì",
                PhoneInboxNotifications.actionLabel(PhoneInboxNotifications.Action.YES, language));
        }
        assertEquals("Overseer", PhoneInboxNotifications.title(message, CallPersona.Language.EN));
    }

    @Test
    public void aJobWithoutTextSaysHowItStands() throws Exception {
        // The worker gets only the status, and the open app the whole item.
        List<PhoneInboxNotifications.Candidate> selected = PhoneInboxNotifications.select(snapshot(
            new JSONArray()
                .put(item("finished", "high", "unread", FUTURE, kinds()).put("job", "finished"))
                .put(item("failed", "high", "unread", FUTURE, kinds()).put("job", "failed"))
                .put(item("asks", "high", "unread", FUTURE, kinds())
                    .put("job", new JSONObject().put("status", "needs_decision").put("eventSequence", 4))),
            null
        ), NOW);
        assertEquals(
            List.of(
                "A job you handed over is finished.",
                "A job you handed over could not be finished.",
                "A job you handed over needs your decision."),
            selected.stream().map(PhoneInboxNotifications::body).toList());
        for (PhoneInboxNotifications.Candidate job : selected) {
            assertTrue(job.kind.followed());
        }
    }

    @Test
    public void aReminderWaitsUntilItIsDone() throws Exception {
        List<PhoneInboxNotifications.Candidate> selected = PhoneInboxNotifications.select(
            new JSONObject().put("reminders", new JSONArray()
                .put(new JSONObject().put("id", "vet").put("title", "Call the vet"))
                .put(new JSONObject().put("id", "").put("title", "No ID"))
                .put(new JSONObject().put("id", "no-title"))),
            NOW);
        assertEquals(List.of("reminder:vet"), selected.stream().map(entry -> entry.key).toList());
        PhoneInboxNotifications.Candidate vet = selected.get(0);
        assertEquals("Call the vet", PhoneInboxNotifications.body(vet));
        assertEquals("Reminder", PhoneInboxNotifications.title(vet, CallPersona.Language.EN));

        PhoneInboxNotifications.Tracker tracker = new PhoneInboxNotifications.Tracker();
        String open = commit(tracker, vet).get(PhoneInboxNotifications.Action.OPEN);
        // The open app's inbox does not know about reminders, and they do not expire.
        assertTrue(tracker.plan(List.of(), NOW).retired.isEmpty());
        tracker.dropExpired(NOW + 365L * 24 * 60 * 60_000);
        assertTrue(tracker.retireSettled(new JSONArray().put("reminder:vet")).isEmpty());

        PhoneInboxNotifications.Tracker started = new PhoneInboxNotifications.Tracker();
        started.restore(new JSONArray(tracker.stored().toString()));
        assertEquals("Call the vet", started.entriesSnapshot().get(0).candidate().text);
        JSObject target = PhoneInboxNotifications.targetResult(started.consume(open, NOW));
        assertEquals(Set.of("action", "reminderId"), keys(target));
        assertEquals("vet", target.getString("reminderId"));
        assertEquals(List.of("reminder:vet"),
            started.retireSettled(new JSONArray()).stream().map(entry -> entry.key).toList());
    }

    @Test
    public void readsWhatAnEarlierVersionStored() throws Exception {
        JSONObject entry = new JSONObject()
            .put("closed", false).put("revision", 0).put("expiresAtMs", NOW + 1_000L)
            .put("actions", new JSONArray()).put("tokens", new JSONObject());
        PhoneInboxNotifications.Tracker tracker = new PhoneInboxNotifications.Tracker();
        tracker.restore(new JSONArray()
            .put(new JSONObject(entry.toString()).put("key", "item:1").put("itemId", "1").put("errand", true))
            .put(new JSONObject(entry.toString()).put("key", "item:2").put("itemId", "2").put("errand", false))
            .put(new JSONObject(entry.toString()).put("key", "card:3:1").put("cardId", "3").put("errand", true))
            .put(new JSONObject(entry.toString()).put("key", "reminder:4").put("itemId", "4")
                .put("kind", "REMINDER").put("title", "Call the vet")));
        assertEquals(
            List.of(
                PhoneInboxNotifications.Kind.ERRAND,
                PhoneInboxNotifications.Kind.UPDATE,
                PhoneInboxNotifications.Kind.DECISION,
                PhoneInboxNotifications.Kind.REMINDER),
            tracker.entriesSnapshot().stream().map(stored -> stored.kind).toList());
        assertEquals("Call the vet", tracker.entriesSnapshot().get(3).text);
    }

    @Test
    public void aTapStillFindsItsTargetAfterTheProcessEnded() throws Exception {
        List<PhoneInboxNotifications.Candidate> selected = PhoneInboxNotifications.select(snapshot(
            new JSONArray().put(item("item-1", "high", "unread", FUTURE, kinds())),
            new JSONArray().put(card("card-1", 2, "pending", "high", FUTURE, kinds("yes", "no")))
        ), NOW);
        PhoneInboxNotifications.Tracker ended = new PhoneInboxNotifications.Tracker();
        String openItem = commit(ended, candidate(selected, "item:item-1"))
            .get(PhoneInboxNotifications.Action.OPEN);
        String no = commit(ended, candidate(selected, "card:card-1:2"))
            .get(PhoneInboxNotifications.Action.NO);
        String stored = ended.stored().toString();

        PhoneInboxNotifications.Tracker started = new PhoneInboxNotifications.Tracker();
        started.restore(new JSONArray(stored));
        assertEquals(List.of(false, false),
            started.entriesSnapshot().stream().map(entry -> entry.closed).toList());
        assertEquals(List.of("item:item-1", "card:card-1:2"),
            started.entriesSnapshot().stream().map(entry -> entry.candidate().key).toList());
        assertTrue(started.contains("item:item-1"));
        assertEquals(List.of(false, true),
            started.entriesSnapshot().stream().map(entry -> entry.kind.followed()).toList());
        // Already shown, so a later sync posts neither again.
        assertTrue(started.plan(selected, NOW).fresh.isEmpty());
        assertEquals("item-1", started.consume(openItem, NOW).itemId);
        PhoneInboxNotifications.Tracker.Target decision = started.consume(no, NOW);
        assertEquals("card-1", decision.cardId);
        assertEquals(2, decision.revision);
        assertEquals(PhoneInboxNotifications.Action.NO, decision.action);
        assertNull(started.consume(no, NOW));

        // An opened one does not return after an app update.
        assertEquals(List.of(true, true),
            started.entriesSnapshot().stream().map(entry -> entry.closed).toList());
        started.dropExpired(Instant.parse(FUTURE).toEpochMilli());
        assertEquals(0, started.entryCount());
        assertEquals(0, started.targetCount());
    }

    @Test
    public void takesDownOnlyWhatTheDaemonFollowsAndNoLongerLists() throws Exception {
        List<PhoneInboxNotifications.Candidate> selected = PhoneInboxNotifications.select(snapshot(
            new JSONArray()
                .put(item("read", "high", "unread", FUTURE, kinds()).put("errandId", "errand-1"))
                .put(item("not-sent", "high", "unread", FUTURE, kinds()).put("kind", "whatsapp"))
                .put(item("message", "high", "unread", FUTURE, kinds())),
            new JSONArray().put(card("card-1", 1, "pending", "high", FUTURE, kinds("yes")))
        ), NOW);
        PhoneInboxNotifications.Tracker tracker = new PhoneInboxNotifications.Tracker();
        for (PhoneInboxNotifications.Candidate candidate : selected) commit(tracker, candidate);

        // A daemon that does not list them says nothing about them.
        assertTrue(tracker.retireSettled(null).isEmpty());
        assertEquals(List.of("item:read", "item:not-sent"),
            tracker.retireSettled(new JSONArray().put("card:card-1:1").put("card:card-2:1"))
                .stream().map(entry -> entry.key).toList());
        assertEquals(List.of("card:card-1:1"),
            tracker.retireSettled(new JSONArray().put("card:card-1:2"))
                .stream().map(entry -> entry.key).toList());
        assertTrue(tracker.contains("item:message"));
    }

    @Test
    public void newWordsReplaceThoseOfAPostedEntryOnlyWhileItIsUp() throws Exception {
        PhoneInboxNotifications.Tracker tracker = new PhoneInboxNotifications.Tracker();
        var before = PhoneInboxNotifications.select(snapshot(new JSONArray().put(
            says(item("whatsapp", "high", "unread", FUTURE, kinds()), "Marta", "Lo envío ahora.")
        ), null), NOW);
        var after = PhoneInboxNotifications.select(snapshot(new JSONArray().put(
            says(item("whatsapp", "high", "unread", FUTURE, kinds()), "Marta", "Enviado.")
        ), null), NOW);
        var fromOlderDaemon = PhoneInboxNotifications.select(snapshot(new JSONArray().put(
            item("whatsapp", "high", "unread", FUTURE, kinds())
        ), null), NOW);
        commit(tracker, before.get(0));

        assertTrue(tracker.plan(before, NOW).reworded.isEmpty());
        assertTrue(tracker.plan(fromOlderDaemon, NOW).reworded.isEmpty());
        PhoneInboxNotifications.Tracker.Plan plan = tracker.plan(after, NOW);
        assertTrue(plan.fresh.isEmpty());
        assertEquals("Enviado.", plan.reworded.get(0).text);

        tracker.close("item:whatsapp");
        assertTrue(tracker.plan(after, NOW).reworded.isEmpty());
    }

    @Test
    public void collapsedTextRunsItsLinesTogether() {
        assertEquals("Listo. Hay tres. • Uno", PhoneInboxNotifications.oneLine("Listo.\n\nHay tres.\n• Uno"));
    }

    @Test
    public void trackerDeduplicatesStableKeysRetiresMissingEntriesAndPrunesOldTokens()
            throws Exception {
        PhoneInboxNotifications.Tracker tracker = new PhoneInboxNotifications.Tracker();
        JSONObject firstSnapshot = snapshot(
            new JSONArray().put(item("item-1", "high", "unread", FUTURE, kinds("yes", "no"))),
            new JSONArray().put(card("card-1", 1, "pending", "high", FUTURE, kinds("yes", "no")))
        );

        List<PhoneInboxNotifications.Candidate> first =
            PhoneInboxNotifications.select(firstSnapshot, NOW);
        PhoneInboxNotifications.Tracker.Plan firstPlan = tracker.plan(first, NOW);
        assertTrue(firstPlan.retired.isEmpty());
        assertEquals(2, firstPlan.fresh.size());
        LinkedHashMap<PhoneInboxNotifications.Action, String> itemTokens =
            commit(tracker, candidate(first, "item:item-1"));
        LinkedHashMap<PhoneInboxNotifications.Action, String> cardTokens =
            commit(tracker, candidate(first, "card:card-1:1"));
        assertEquals(2, tracker.entryCount());
        assertEquals(3 + 3, tracker.targetCount());

        PhoneInboxNotifications.Tracker.Plan duplicate = tracker.plan(first, NOW);
        assertTrue(duplicate.retired.isEmpty());
        assertTrue(duplicate.fresh.isEmpty());
        assertEquals(2, tracker.entryCount());
        assertEquals(6, tracker.targetCount());

        JSONObject changedSnapshot = snapshot(
            new JSONArray().put(item("item-1", "high", "read", FUTURE, kinds("yes", "no"))),
            new JSONArray().put(card("card-1", 2, "pending", "high", FUTURE, kinds("yes")))
        );
        List<PhoneInboxNotifications.Candidate> changed =
            PhoneInboxNotifications.select(changedSnapshot, NOW);
        PhoneInboxNotifications.Tracker.Plan changedPlan = tracker.plan(changed, NOW);
        assertEquals(2, changedPlan.retired.size());
        assertEquals(1, changedPlan.fresh.size());
        assertEquals("card:card-1:2", changedPlan.fresh.get(0).key);
        LinkedHashMap<PhoneInboxNotifications.Action, String> revisionTwoTokens =
            commit(tracker, changedPlan.fresh.get(0));
        assertEquals(1, tracker.entryCount());
        assertEquals(1 + 1, tracker.targetCount());

        assertNull(tracker.consume(cardTokens.get(PhoneInboxNotifications.Action.YES), NOW));
        assertNull(tracker.consume(itemTokens.get(PhoneInboxNotifications.Action.OPEN), NOW));

        JSONObject narrowedSnapshot = snapshot(
            new JSONArray(),
            new JSONArray().put(card("card-1", 2, "pending", "high", FUTURE, kinds("no")))
        );
        List<PhoneInboxNotifications.Candidate> narrowed =
            PhoneInboxNotifications.select(narrowedSnapshot, NOW);
        PhoneInboxNotifications.Tracker.Plan narrowedPlan = tracker.plan(narrowed, NOW);
        assertTrue(narrowedPlan.retired.isEmpty());
        assertTrue(narrowedPlan.fresh.isEmpty());
        assertEquals(1, tracker.entryCount());
        assertEquals(1, tracker.targetCount());
        assertNull(tracker.consume(revisionTwoTokens.get(PhoneInboxNotifications.Action.YES), NOW));
        assertTrue(tracker.consume(revisionTwoTokens.get(PhoneInboxNotifications.Action.OPEN), NOW) != null);

        PhoneInboxNotifications.Tracker.Plan empty = tracker.plan(List.of(), NOW);
        assertEquals(1, empty.retired.size());
        assertTrue(empty.fresh.isEmpty());
        assertEquals(0, tracker.entryCount());
        assertEquals(0, tracker.targetCount());
    }

    @Test
    public void trackerBoundsRetainedEntriesAndTargetsAcrossSyncs() throws Exception {
        PhoneInboxNotifications.Tracker tracker = new PhoneInboxNotifications.Tracker();
        List<PhoneInboxNotifications.Candidate> many = new ArrayList<>();
        for (int index = 0; index < PhoneInboxNotifications.MAX_TRACKED_ENTRIES + 75; index++) {
            many.add(new PhoneInboxNotifications.Candidate(
                "item:" + index, PhoneInboxNotifications.Kind.UPDATE, null, null, "item-" + index, null, 0, NOW + 60_000L,
                List.of(PhoneInboxNotifications.Action.YES)
            ));
        }

        PhoneInboxNotifications.Tracker.Plan first = tracker.plan(many, NOW);
        assertEquals(PhoneInboxNotifications.MAX_TRACKED_ENTRIES, first.fresh.size());
        for (PhoneInboxNotifications.Candidate candidate : first.fresh) {
            commit(tracker, candidate);
        }
        assertEquals(PhoneInboxNotifications.MAX_TRACKED_ENTRIES, tracker.entryCount());
        assertEquals(PhoneInboxNotifications.MAX_TRACKED_ENTRIES * 2, tracker.targetCount());

        PhoneInboxNotifications.Tracker.Plan empty = tracker.plan(List.of(), NOW);
        assertEquals(PhoneInboxNotifications.MAX_TRACKED_ENTRIES, empty.retired.size());
        assertTrue(empty.fresh.isEmpty());
        assertEquals(0, tracker.entryCount());
        assertEquals(0, tracker.targetCount());
    }

    @Test
    public void claimConsumesOnceOnlyForCurrentUnexpiredTargetsInUnlockedForeground()
            throws Exception {
        JSONObject snapshot = snapshot(
            new JSONArray().put(item("item-1", "high", "unread", FUTURE, kinds("yes", "no"))),
            new JSONArray().put(card(
                "card-1", 2, "pending", "high", FUTURE, kinds("yes", "no", "other")
            ))
        );
        List<PhoneInboxNotifications.Candidate> selected = PhoneInboxNotifications.select(snapshot, NOW);
        PhoneInboxNotifications.Tracker tracker = new PhoneInboxNotifications.Tracker();
        PhoneInboxNotifications.Tracker.Plan plan = tracker.plan(selected, NOW);
        assertEquals(2, plan.fresh.size());
        LinkedHashMap<PhoneInboxNotifications.Action, String> itemTokens =
            commit(tracker, candidate(selected, "item:item-1"));
        LinkedHashMap<PhoneInboxNotifications.Action, String> cardTokens =
            commit(tracker, candidate(selected, "card:card-1:2"));
        assertEquals(3 + 4, tracker.targetCount());

        String itemYes = itemTokens.get(PhoneInboxNotifications.Action.YES);
        assertNull(PhoneInboxNotifications.claim(tracker, itemYes, NOW, false, true, true));
        assertNull(PhoneInboxNotifications.claim(tracker, itemYes, NOW, true, false, true));
        assertNull(PhoneInboxNotifications.claim(tracker, itemYes, NOW, true, true, false));
        assertEquals(7, tracker.targetCount());

        PhoneInboxNotifications.Tracker.Target claimed =
            PhoneInboxNotifications.claim(tracker, itemYes, NOW, true, true, true);
        assertTrue(claimed != null);
        assertEquals(PhoneInboxNotifications.Action.YES, claimed.action);
        assertEquals("item-1", claimed.itemId);
        assertNull(claimed.cardId);
        JSObject itemResult = PhoneInboxNotifications.targetResult(claimed);
        assertEquals(Set.of("action", "itemId"), keys(itemResult));
        assertEquals("yes", itemResult.getString("action"));
        assertEquals("item-1", itemResult.getString("itemId"));
        assertEquals(6, tracker.targetCount());
        assertNull(PhoneInboxNotifications.claim(tracker, itemYes, NOW, true, true, true));

        PhoneInboxNotifications.Tracker.Target cardAction =
            PhoneInboxNotifications.claim(
                tracker,
                cardTokens.get(PhoneInboxNotifications.Action.OTHER),
                NOW + 1_000L,
                true,
                true,
                true
            );
        assertTrue(cardAction != null);
        JSObject cardResult = PhoneInboxNotifications.targetResult(cardAction);
        assertEquals(Set.of("action", "cardId", "revision"), keys(cardResult));
        assertEquals("other", cardResult.getString("action"));
        assertEquals("card-1", cardResult.getString("cardId"));
        assertEquals(2, cardResult.getInt("revision"));

        PhoneInboxNotifications.Tracker.Target open =
            PhoneInboxNotifications.claim(
                tracker,
                cardTokens.get(PhoneInboxNotifications.Action.OPEN),
                NOW + 1_000L,
                true,
                true,
                true
            );
        assertTrue(open != null);
        assertEquals(PhoneInboxNotifications.Action.OPEN, open.action);
        assertNull(PhoneInboxNotifications.claim(tracker, "not-a-token", NOW, true, true, true));

        PhoneInboxNotifications.Tracker expiring = new PhoneInboxNotifications.Tracker();
        PhoneInboxNotifications.Candidate soon = new PhoneInboxNotifications.Candidate(
            "card:soon:1", PhoneInboxNotifications.Kind.DECISION, null, null, null, "soon", 1, NOW + 1_000L,
            List.of(PhoneInboxNotifications.Action.YES)
        );
        LinkedHashMap<PhoneInboxNotifications.Action, String> soonTokens = commit(expiring, soon);
        String soonYes = soonTokens.get(PhoneInboxNotifications.Action.YES);
        assertNull(PhoneInboxNotifications.claim(expiring, soonYes, NOW + 1_000L, true, true, true));
        assertNull(PhoneInboxNotifications.claim(expiring, soonYes, NOW + 999L, true, true, true));
    }

    @Test
    public void clearInvalidatesEveryOutstandingTokenForReauthorization() throws Exception {
        PhoneInboxNotifications.Tracker tracker = new PhoneInboxNotifications.Tracker();
        JSONObject snapshot = snapshot(
            new JSONArray().put(item("item-1", "high", "unread", FUTURE, kinds("yes"))),
            new JSONArray().put(card("card-1", 2, "pending", "high", FUTURE, kinds("no")))
        );
        List<PhoneInboxNotifications.Candidate> selected = PhoneInboxNotifications.select(snapshot, NOW);
        LinkedHashMap<PhoneInboxNotifications.Action, String> itemTokens =
            commit(tracker, candidate(selected, "item:item-1"));
        LinkedHashMap<PhoneInboxNotifications.Action, String> cardTokens =
            commit(tracker, candidate(selected, "card:card-1:2"));
        assertEquals(2, tracker.entryCount());
        assertEquals(2 + 2, tracker.targetCount());

        tracker.clear();
        assertEquals(0, tracker.entryCount());
        assertEquals(0, tracker.targetCount());
        assertNull(tracker.consume(itemTokens.get(PhoneInboxNotifications.Action.OPEN), NOW));
        assertNull(tracker.consume(itemTokens.get(PhoneInboxNotifications.Action.YES), NOW));
        assertNull(tracker.consume(cardTokens.get(PhoneInboxNotifications.Action.OPEN), NOW));
        assertNull(tracker.consume(cardTokens.get(PhoneInboxNotifications.Action.NO), NOW));
        assertEquals(2, tracker.plan(selected, NOW).fresh.size());
    }

    @Test
    public void ignoresMalformedEntriesFailClosed() throws Exception {
        JSONObject snapshot = new JSONObject()
            .put("items", new JSONArray()
                .put(JSONObject.NULL)
                .put(item(null, "high", "unread", FUTURE, kinds()))
                .put(item("bad-expiry", "high", "unread", "", kinds()))
                .put(item("good", "critical", "unread", FUTURE, kinds("yes"))))
            .put("pendingDecisions", new JSONArray()
                .put(JSONObject.NULL)
                .put(card("bad", 1, "pending", "high", "", kinds("yes"))));
        List<PhoneInboxNotifications.Candidate> selected =
            PhoneInboxNotifications.select(snapshot, NOW);
        assertEquals(List.of("item:good"), selected.stream().map(candidate -> candidate.key).toList());
        assertTrue(PhoneInboxNotifications.select(null, NOW).isEmpty());
        assertTrue(PhoneInboxNotifications.select(new JSONObject(), NOW).isEmpty());
    }
}
