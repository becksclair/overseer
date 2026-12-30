import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  phoneDecisionCardSchema,
  PHONE_INBOX_POST_REVIEW_TTL_MS,
  type PhoneInboxItem,
} from "@overseer/protocol";
import { Ledger, SCHEMA_VERSION } from "./ledger.ts";
import {
  ownerPhoneThrottleScope,
  PhoneAuthThrottle,
  SqlitePhoneAuthThrottleStore,
  type PhoneAuthSecurityAlert,
} from "./phone-auth-throttle.ts";
import {
  addQuestionColumns,
  PhoneErrandStore,
  purgePhoneErrandsForSession,
} from "./phone-errand-store.ts";

const T0 = "2026-12-19T10:00:00.000Z";
const T1 = "2026-12-19T12:00:00.000Z";
const T2 = "2026-12-22T15:00:00.000Z";

function makeInboxItem(overrides: Partial<PhoneInboxItem> = {}): PhoneInboxItem {
  return {
    itemId: "inbox_1",
    kind: "callback_update",
    priority: "normal",
    state: "unread",
    errandId: "errand_1",
    sessionId: "owner-1",
    title: "Taller Norte called back",
    summary: "Brake repair confirmed at 52,50 €, ready at 18:00.",
    lockScreenSummary: "Phone errand update ready",
    agreements: ["Total 52,50 €", "Ready at 18:00"],
    openItems: [],
    linkedNowFollowupId: "errand_1",
    actions: [{ id: "open", label: "Open", kind: "open" }],
    deepLink: "overseer://phone-inbox/inbox_1",
    createdAt: T0,
    updatedAt: T0,
    expiresAt: T2,
    dedupeKey: "callback:errand_1:call-1",
    ...overrides,
  };
}

const askOwner = (store: PhoneErrandStore, question = "Is 95 € fine?", createdAt = T0) => {
  const card = store.createDecisionCard({
    errandId: "errand_1",
    sessionId: "owner-1",
    title: "Decision needed",
    question,
    lockScreenPrompt: "Decision needed",
    urgency: "normal",
    options: [
      { id: "yes", label: "Yes", kind: "yes" },
      { id: "no", label: "No", kind: "no" },
    ],
    allowFreeText: true,
    createdAt,
  });
  store.upsertInboxItem(
    makeInboxItem({
      itemId: `item-${card.cardId}`,
      kind: "owner_decision",
      decisionCardId: card.cardId,
      dedupeKey: `phone-inbox:decision:${card.cardId}`,
      createdAt,
      updatedAt: createdAt,
      expiresAt: new Date(Date.parse(createdAt) + 72 * 60 * 60 * 1000).toISOString(),
    }),
  );
  return card;
};

const asked = () => {
  const ctx = PhoneErrandStore.inMemory();
  ctx.store.createErrand({
    errandId: "errand_1",
    originatingSessionId: "owner-1",
    venueName: "Taller Norte",
    normalizedPhone: "+34900111222",
    goal: "Brake repair",
    state: "awaiting_owner_input",
    createdAt: T0,
  });
  return { ...ctx, card: askOwner(ctx.store) };
};

describe("PhoneErrandStore durable operations and v68 schema", () => {
  test("creates, updates, persists across SQLite reopen, and locks commitments monotonically", () => {
    const dir = mkdtempSync(join(tmpdir(), "overseer-errand-store-"));
    const dbPath = join(dir, "ledger.sqlite");
    try {
      const ledger1 = new Ledger(dbPath);
      try {
        expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(68);
        const created = ledger1.phoneErrands.createErrand({
          errandId: "errand_repair_1",
          originatingSessionId: "owner-session-1",
          venueName: "Taller Norte",
          normalizedPhone: "+34900111222",
          alternatePhones: ["+34900111223"],
          goal: "Check bike brake replacement price and ready time",
          state: "awaiting_venue_callback",
          outcomeClassification: "pending_callback",
          callbackExpectedUntil: T1,
          callbackWindowText: "in a couple of hours",
          nowFollowupId: "errand_repair_1",
          nowFollowupSection: "Waiting",
          createdAt: T0,
        });
        expect(created.recordCalls).toBe(false);
        expect(created.commitmentLocked).toBe(false);

        ledger1.phoneErrands.recordAttempt({
          errandId: "errand_repair_1",
          direction: "outbound",
          phoneSessionId: "phone-out-1",
          callerNumberNormalized: "+34900111222",
          matchConfidence: "direct_outbound",
          startedAt: T0,
          endedAt: T0,
          connected: true,
          outcomeClassification: "pending_callback",
          scrubbedSummary: "Shop promised callback in 2 hours.",
        });
      } finally {
        ledger1.close();
      }

      // Simulated daemon restart: reopen same SQLite file.
      const ledger2 = new Ledger(dbPath);
      try {
        const loaded = ledger2.phoneErrands.getErrand("errand_repair_1");
        expect(loaded).toBeDefined();
        expect(loaded!.state).toBe("awaiting_venue_callback");
        expect(loaded!.venueName).toBe("Taller Norte");
        expect(loaded!.callbackExpectedUntil).toBe(T1);
        expect(ledger2.phoneErrands.listAttempts("errand_repair_1")).toHaveLength(1);

        expect(ledger2.phoneErrands.lockCommitment("errand_repair_1", T1)).toBe(true);
        const afterAttemptUnlock = ledger2.phoneErrands.updateErrand("errand_repair_1", {
          commitmentLocked: false,
          updatedAt: T1,
        });
        // Monotonic invariant: once locked, commitment_locked never reverts to false.
        expect(afterAttemptUnlock!.commitmentLocked).toBe(true);
      } finally {
        ledger2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("claimEffect/completeEffect/failEffect guarantee atomic idempotency", () => {
    const ctx = PhoneErrandStore.inMemory();
    try {
      ctx.store.createErrand({
        errandId: "errand_fx",
        originatingSessionId: "owner-1",
        venueName: "Taller Norte",
        normalizedPhone: "+34900111222",
        goal: "Check quote",
        state: "awaiting_venue_callback",
        createdAt: T0,
      });

      const first = ctx.store.claimEffect(
        "owner_chat:errand_fx:cb-1",
        "errand_fx",
        "owner_chat_notify",
        "hash-1",
        T0,
      );
      expect(first).toEqual({ claimed: true });

      // Concurrent/duplicate claim while in-flight is rejected.
      const whileClaimed = ctx.store.claimEffect(
        "owner_chat:errand_fx:cb-1",
        "errand_fx",
        "owner_chat_notify",
        "hash-1",
        T0,
      );
      expect(whileClaimed).toEqual({ claimed: false, status: "claimed" });

      // Failed claim can be retried cleanly.
      ctx.store.failEffect("owner_chat:errand_fx:cb-1");
      const retried = ctx.store.claimEffect(
        "owner_chat:errand_fx:cb-1",
        "errand_fx",
        "owner_chat_notify",
        "hash-1",
        T1,
      );
      expect(retried).toEqual({ claimed: true });

      // Completed claim can NEVER be re-claimed.
      ctx.store.completeEffect("owner_chat:errand_fx:cb-1", "msg-123", T1);
      expect(ctx.store.hasCompletedEffect("owner_chat:errand_fx:cb-1")).toBe(true);
      const afterComplete = ctx.store.claimEffect(
        "owner_chat:errand_fx:cb-1",
        "errand_fx",
        "owner_chat_notify",
        "hash-1",
        T1,
      );
      expect(afterComplete).toEqual({
        claimed: false,
        status: "completed",
        externalRef: "msg-123",
      });
    } finally {
      ctx.close();
    }
  });

  test("findPendingCallbackCandidates classifies none, single_exact, ambiguous_multiple, and no_number_match", () => {
    const ctx = PhoneErrandStore.inMemory();
    try {
      expect(ctx.store.findPendingCallbackCandidates("+34900111222", T0).matchMode).toBe("none");

      ctx.store.createErrand({
        errandId: "errand_a",
        originatingSessionId: "owner-1",
        venueName: "Taller Norte",
        normalizedPhone: "+34900111222",
        goal: "Brake repair",
        state: "awaiting_venue_callback",
        createdAt: T0,
      });

      const single = ctx.store.findPendingCallbackCandidates("+34 900 111 222", T0);
      expect(single.matchMode).toBe("single_exact");
      expect(single.numberMatched.map((e) => e.errandId)).toEqual(["errand_a"]);

      const differentNumber = ctx.store.findPendingCallbackCandidates("+34900999888", T0);
      expect(differentNumber.matchMode).toBe("no_number_match");
      expect(differentNumber.numberMatched).toEqual([]);
      expect(differentNumber.allOpenCallbackErrands.map((e) => e.errandId)).toEqual(["errand_a"]);

      ctx.store.createErrand({
        errandId: "errand_b",
        originatingSessionId: "owner-1",
        venueName: "Taller Norte — Wheel Desk",
        normalizedPhone: "+34900111222",
        goal: "Wheel truing",
        state: "awaiting_venue_callback",
        createdAt: T1,
      });

      const ambiguous = ctx.store.findPendingCallbackCandidates("+34900111222", T1);
      expect(ambiguous.matchMode).toBe("ambiguous_multiple");
      expect(ambiguous.numberMatched).toHaveLength(2);
    } finally {
      ctx.close();
    }
  });

  test("decision cards are single-use, revision-checked, idempotent, and expire cleanly", () => {
    const ctx = PhoneErrandStore.inMemory();
    try {
      ctx.store.createErrand({
        errandId: "errand_dec",
        originatingSessionId: "owner-1",
        venueName: "Taller Norte",
        normalizedPhone: "+34900111222",
        goal: "Replace chain",
        state: "awaiting_owner_input",
        createdAt: T0,
      });

      const card1 = ctx.store.createDecisionCard({
        errandId: "errand_dec",
        sessionId: "owner-1",
        title: "Approve 95 € quote?",
        question: "Chain + cassette is 95 € (cap 80 €). Proceed?",
        lockScreenPrompt: "Phone errand needs decision",
        urgency: "high",
        options: [
          { id: "yes", label: "Approve", kind: "yes", value: "Approve 95 EUR" },
          { id: "no", label: "Cancel", kind: "no", value: "Cancel" },
        ],
        allowFreeText: true,
        createdAt: T0,
      });

      // Creating a second card for the same errand supersedes card1 and increments revision.
      const card2 = ctx.store.createDecisionCard({
        errandId: "errand_dec",
        sessionId: "owner-1",
        title: "Approve updated 90 € quote?",
        question: "Updated quote is 90 €. Proceed?",
        lockScreenPrompt: "Phone errand needs decision",
        urgency: "high",
        options: [
          { id: "yes", label: "Approve", kind: "yes", value: "Approve 90 EUR" },
          { id: "no", label: "Cancel", kind: "no", value: "Cancel" },
        ],
        allowFreeText: true,
        createdAt: T0,
      });
      expect(card2.revision).toBe(2);

      // Answering superseded card1 returns harmless stale.
      const staleSuperseded = ctx.store.answerDecisionCard(
        {
          cardId: card1.cardId,
          revision: card1.revision,
          clientRequestId: "req-old",
          selectedOptionId: "yes",
        },
        T0,
      );
      expect(staleSuperseded).toMatchObject({ ok: true, status: "stale" });

      // Stale revision on card2 returns harmless stale.
      const staleRev = ctx.store.answerDecisionCard(
        {
          cardId: card2.cardId,
          revision: 1,
          clientRequestId: "req-wrong-rev",
          selectedOptionId: "yes",
        },
        T0,
      );
      expect(staleRev).toMatchObject({ ok: true, status: "stale" });

      // Valid answer accepted once.
      const accepted = ctx.store.answerDecisionCard(
        {
          cardId: card2.cardId,
          revision: 2,
          clientRequestId: "req-1",
          singleUseNonce: card2.singleUseNonce,
          selectedOptionId: "yes",
        },
        T0,
      );
      expect(accepted).toMatchObject({
        ok: true,
        status: "accepted",
        errandId: "errand_dec",
      });
      expect(accepted.card?.selectedOptionId).toBe("yes");

      // Duplicate / second tap returns harmless already_answered without changing answer.
      const dup = ctx.store.answerDecisionCard(
        {
          cardId: card2.cardId,
          revision: 2,
          clientRequestId: "req-2",
          selectedOptionId: "no",
        },
        T0,
      );
      expect(dup).toMatchObject({ ok: true, status: "already_answered" });
      expect(dup.card?.selectedOptionId).toBe("yes");
    } finally {
      ctx.close();
    }
  });

  describe("a question to the owner", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const after = (days: number) => new Date(Date.parse(T0) + days * DAY).toISOString();
    /** What the daemon does on its rounds, once a day. */
    const live = (store: PhoneErrandStore, from: number, to: number) => {
      let renewals = 0;
      for (let day = from; day <= to; day += 1) {
        if (!store.scheduledWorkDue(after(day)).purge) continue;
        store.purgeExpiredInboxItems(after(day));
        renewals += 1;
      }
      return renewals;
    };

    test("stays, read or not, for as long as the errand waits for the answer", () => {
      const { store, card, close } = asked();
      try {
        store.markInboxItemReviewed(`item-${card.cardId}`, "read", after(1));
        // A few times in ten weeks, not on each round.
        expect(live(store, 1, 70)).toBeLessThan(12);

        const { items, pendingDecisions } = store.getInboxSnapshot(after(70));
        expect(items).toMatchObject([{ decisionCardId: card.cardId, state: "read" }]);
        expect(pendingDecisions).toMatchObject([
          { cardId: card.cardId, revision: 1, state: "pending", createdAt: T0 },
        ]);
        // The apps close what is past its time, and a browser's timer holds no more than 24 days.
        for (const { expiresAt } of [...items, ...pendingDecisions]) {
          expect(expiresAt > after(76)).toBe(true);
          expect(expiresAt <= after(94)).toBe(true);
        }

        const reply = {
          cardId: card.cardId,
          revision: 1,
          clientRequestId: "late",
          selectedOptionId: "yes",
        };
        expect(store.answerDecisionCard(reply, after(70)).status).toBe("accepted");
        expect(store.getInboxSnapshot(after(70))).toMatchObject({
          items: [{ state: "acted" }],
          pendingDecisions: [],
        });
        live(store, 70, 72);
        expect(store.listInboxItems({ includeExpired: true })).toEqual([]);
      } finally {
        close();
      }
    });

    test("stays although the daemon was off for a month", () => {
      const { store, card, close } = asked();
      try {
        live(store, 30, 30);
        const { items, pendingDecisions } = store.getInboxSnapshot(after(30));
        expect(items).toMatchObject([{ decisionCardId: card.cardId }]);
        expect(pendingDecisions).toMatchObject([{ cardId: card.cardId, state: "pending" }]);
        expect(pendingDecisions[0]!.expiresAt > after(36)).toBe(true);
      } finally {
        close();
      }
    });

    test("does not come back if it had run out before questions stayed", () => {
      const { store, database, card, close } = asked();
      try {
        // Asked by an earlier release, which gave the card a day and its item three.
        database.run("UPDATE phone_decision_cards SET expires_at = ?", [after(1)]);
        database.run("UPDATE phone_inbox_items SET expires_at = ?", [after(3)]);
        live(store, 4, 4);
        expect(store.getInboxSnapshot(after(4))).toMatchObject({ items: [], pendingDecisions: [] });
        expect(store.getDecisionCard(card.cardId)?.state).toBe("expired");
      } finally {
        close();
      }
    });

    test("leaves no item that stays if it had run out, whatever arrives before the first round", () => {
      const { store, database, card, close } = asked();
      try {
        database.run("UPDATE phone_decision_cards SET expires_at = ?", [after(1)]);
        database.run("UPDATE phone_inbox_items SET expires_at = ?", [after(3)]);
        const other = { itemId: "other", dedupeKey: "other", updatedAt: after(2) };
        store.upsertInboxItem(makeInboxItem(other));
        expect(store.getDecisionCard(card.cardId)?.state).toBe("expired");
        live(store, 2, 4);
        const { items, pendingDecisions } = store.getInboxSnapshot(after(4));
        expect(items.map(({ decisionCardId }) => decisionCardId)).not.toContain(card.cardId);
        expect(pendingDecisions).toEqual([]);
      } finally {
        close();
      }
    });

    test("can be kept by a store that makes its own tables", () => {
      const database = new Database(":memory:", { strict: true });
      const store = new PhoneErrandStore(database, { ensureSchema: true });
      const { cardId } = store.createDecisionCard({
        sessionId: "owner-1",
        title: "Decision needed",
        question: "Is Friday fine?",
        lockScreenPrompt: "Decision needed",
        urgency: "normal",
        options: [{ id: "yes", label: "Yes", kind: "yes" }],
        allowFreeText: false,
        usefulUntil: after(9),
      });
      expect(store.decisionUsefulUntil(cardId)).toBe(after(9));
      database.close();
    });

    test("can still be read by the release before, whatever date it is about", () => {
      const { store, database, close } = asked();
      try {
        const { cardId } = store.createDecisionCard({
          ...askOwner(store),
          cardId: "dated",
          options: [{ id: "yes", label: "Yes", kind: "yes" }],
          usefulUntil: after(9),
        });
        expect(store.decisionUsefulUntil(cardId)).toBe(after(9));
        // How v19.16.2 reads a row. It refuses fields that it does not know.
        const row = database
          .query<Record<string, string>, [string]>(
            "SELECT * FROM phone_decision_cards WHERE card_id = ?",
          )
          .get(cardId)!;
        const read = phoneDecisionCardSchema.safeParse({
          ...JSON.parse(row.payload_json!),
          cardId: row.card_id,
          errandId: row.errand_id,
          sessionId: row.session_id,
          revision: row.revision,
          state: row.state,
          singleUseNonce: row.single_use_nonce,
          createdAt: row.created_at,
          expiresAt: row.expires_at,
        });
        expect(read.error).toBeUndefined();
      } finally {
        close();
      }
    });

    test("can have a date also in a ledger from the release before", () => {
      const dir = mkdtempSync(join(tmpdir(), "overseer-errand-store-"));
      try {
        const file = join(dir, "ledger.sqlite");
        const before = new Ledger(file);
        for (const [table, column] of [
          ["phone_decision_cards", "useful_until"],
          ["phone_errands", "answered_card_id"],
        ])
          before.database.run(`ALTER TABLE ${table} DROP COLUMN ${column}`);
        before.close();

        // Two that start at once. The other one tries as the first is about to add the column.
        const first = new Database(file, { strict: true });
        const other = new Database(file, { strict: true });
        const alter = first.run.bind(first);
        spyOn(first, "run").mockImplementation((...args: Parameters<typeof alter>) => {
          expect(() => addQuestionColumns(other)).toThrow("database is locked");
          return alter(...args);
        });
        addQuestionColumns(first);
        addQuestionColumns(other);
        first.close();
        other.close();

        const ledger = new Ledger(file);
        const { cardId } = ledger.phoneErrands.createDecisionCard({
          sessionId: "owner-1",
          title: "Decision needed",
          question: "Is Friday fine?",
          lockScreenPrompt: "Decision needed",
          urgency: "normal",
          options: [{ id: "yes", label: "Yes", kind: "yes" }],
          allowFreeText: false,
          usefulUntil: after(9),
        });
        expect(ledger.phoneErrands.decisionUsefulUntil(cardId)).toBe(after(9));
        ledger.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test.each(["confirmed", "declined", "cancelled", "failed"] as const)(
      "goes once the errand is %s",
      (state) => {
        const { store, close } = asked();
        try {
          store.updateErrand("errand_1", { state, updatedAt: after(5) });
          expect(store.getInboxSnapshot(after(5))).toMatchObject({
            items: [{ state: "acted", expiresAt: after(6) }],
            pendingDecisions: [],
            unreadCount: 0,
          });
        } finally {
          close();
        }
      },
    );

    test("goes when a newer one takes its place, which stays", () => {
      const { store, card, close } = asked();
      try {
        const newer = askOwner(store, "And 90 €?", after(10));
        const { items, pendingDecisions } = store.getInboxSnapshot(after(10));
        expect(items.find(({ decisionCardId }) => decisionCardId === card.cardId)?.state).toBe(
          "acted",
        );
        expect(pendingDecisions.map(({ cardId }) => cardId)).toEqual([newer.cardId]);
        live(store, 10, 40);
        expect(store.listInboxItems({ includeExpired: true })).toMatchObject([
          { decisionCardId: newer.cardId, state: "unread" },
        ]);
      } finally {
        close();
      }
    });

    test("is not pushed out of the list by newer results, also once it was read", () => {
      const { store, card, close } = asked();
      try {
        store.markInboxItemReviewed(`item-${card.cardId}`, "read", after(1));
        for (let count = 0; count < 5; count += 1)
          store.upsertInboxItem(
            makeInboxItem({
              itemId: `result-${count}`,
              dedupeKey: `result-${count}`,
              updatedAt: after(2),
            }),
          );
        const kept = store.listInboxItems({ nowIso: after(2), limit: 5 });
        expect(kept.some(({ decisionCardId }) => decisionCardId === card.cardId)).toBe(true);
      } finally {
        close();
      }
    });
  });

  test("WhatsApp updates need neither a phone errand nor a call session", () => {
    const ctx = PhoneErrandStore.inMemory();
    try {
      ctx.store.upsertInboxItem(
        makeInboxItem({
          kind: "whatsapp",
          errandId: undefined,
          sessionId: undefined,
          title: "WhatsApp · Alex",
          whatsappMessage: { chatId: "chat123", messageId: "abc123" },
          summary: "Meet at six?",
          lockScreenSummary: "Private update",
          actions: [],
          dedupeKey: "whatsapp:1",
        }),
      );
      expect(ctx.store.getInboxSnapshot(T1)).toMatchObject({
        items: [
          {
            kind: "whatsapp",
            state: "unread",
            actions: [],
            whatsappMessage: { chatId: "chat123", messageId: "abc123" },
          },
        ],
        pendingDecisions: [],
        unreadCount: 1,
      });
    } finally {
      ctx.close();
    }
  });

  test("inbox items dedupe, tighten expiry after review, and purge cleanly on expiry", () => {
    const ctx = PhoneErrandStore.inMemory();
    try {
      ctx.store.createErrand({
        errandId: "errand_1",
        originatingSessionId: "owner-1",
        venueName: "Taller Norte",
        normalizedPhone: "+34900111222",
        goal: "Brake repair",
        state: "confirmed",
        createdAt: T0,
      });

      const inserted = ctx.store.upsertInboxItem(makeInboxItem());
      const updated = ctx.store.upsertInboxItem(
        makeInboxItem({
          itemId: "inbox_different_id",
          summary: "Updated summary after callback",
          updatedAt: T1,
        }),
      );
      // Same dedupeKey preserves original itemId and updates in place.
      expect(updated.itemId).toBe(inserted.itemId);
      expect(ctx.store.listInboxItems({ nowIso: T1 })).toHaveLength(1);

      const reviewed = ctx.store.markInboxItemReviewed(inserted.itemId, "read", T1);
      expect(reviewed?.reviewedAt).toBe(T1);
      expect(Date.parse(reviewed!.expiresAt)).toBe(Date.parse(T1) + PHONE_INBOX_POST_REVIEW_TTL_MS);

      const snapshot = ctx.store.getInboxSnapshot(T1);
      expect(snapshot.recordCalls).toBe(false);
      expect(snapshot.unreadCount).toBe(0);

      const purged = ctx.store.purgeExpiredInboxItems(T2);
      expect(purged.purgedInboxCount).toBe(1);
      expect(ctx.store.listInboxItems({ includeExpired: true })).toHaveLength(0);
    } finally {
      ctx.close();
    }
  });

  test("recoverOnStartup marks crashed active/dialing errands uncertain with commitment lock and preserves waiting/retry errands", () => {
    const ctx = PhoneErrandStore.inMemory();
    try {
      ctx.store.createErrand({
        errandId: "errand_active_crash",
        originatingSessionId: "owner-1",
        venueName: "Kebab El Sol",
        normalizedPhone: "+34900111222",
        goal: "Order usual dinner",
        state: "active",
        activePhoneSessionId: "phone-crashed",
        brief: {
          goal: "Order usual dinner",
          venueName: "Kebab El Sol",
          phoneNumber: "+34900111222",
          targetLanguage: "es-ES",
          personaId: "marta-public",
          personaDisplayName: "Marta Serrano",
          orderOrDetails: "1x Kebab mixto",
          officialBusiness: false,
          clientNameForExternalParty: "Rebecca Clair",
        },
        createdAt: T0,
      });
      ctx.store.createErrand({
        errandId: "errand_waiting",
        originatingSessionId: "owner-1",
        venueName: "Taller Norte",
        normalizedPhone: "+34900111223",
        goal: "Check brake quote",
        state: "awaiting_venue_callback",
        callbackExpectedUntil: T1,
        createdAt: T0,
      });
      ctx.store.createErrand({
        errandId: "errand_owner_input",
        originatingSessionId: "owner-1",
        venueName: "Farmacia Sur",
        normalizedPhone: "+34900111224",
        goal: "Check generic substitute",
        state: "awaiting_owner_input",
        pendingQuestion: "Is generic brand ok?",
        createdAt: T0,
      });
      ctx.store.createErrand({
        errandId: "errand_retry",
        originatingSessionId: "owner-1",
        venueName: "Panadería Sol",
        normalizedPhone: "+34900111225",
        goal: "Reserve sourdough",
        state: "scheduled_retry",
        nextRetryAt: T1,
        retryCount: 1,
        createdAt: T0,
      });

      const recovery = ctx.store.recoverOnStartup(T1);
      expect(recovery.recoveredUncertainErrands.map((e) => e.errandId)).toEqual([
        "errand_active_crash",
      ]);
      const crashed = recovery.recoveredUncertainErrands[0]!;
      expect(crashed.state).toBe("uncertain");
      expect(crashed.outcomeClassification).toBe("uncertain");
      expect(crashed.commitmentLocked).toBe(true);
      expect(crashed.activePhoneSessionId).toBeNull();
      expect(crashed.brief?.checkStatusFirst).toBe(true);
      expect(crashed.pendingQuestion).toContain("DO NOT place a duplicate order");

      expect(recovery.preservedWaitingErrands.map((e) => e.errandId)).toEqual(["errand_waiting"]);
      expect(recovery.preservedAwaitingOwnerInput.map((e) => e.errandId)).toEqual([
        "errand_owner_input",
      ]);
      expect(recovery.preservedScheduledRetries.map((e) => e.errandId)).toEqual(["errand_retry"]);
    } finally {
      ctx.close();
    }
  });

  test("S6/Bugbot #3: findPendingCallbackCandidates NEVER returns awaiting_owner_input errands as callback candidates", () => {
    const ctx = PhoneErrandStore.inMemory();
    try {
      ctx.store.createErrand({
        errandId: "errand_owner_only",
        originatingSessionId: "owner-1",
        venueName: "Taller Norte",
        normalizedPhone: "+34900111222",
        goal: "Approve 95 EUR repair",
        state: "awaiting_owner_input",
        pendingQuestion: "Approve 95 EUR?",
        createdAt: T0,
      });

      const res = ctx.store.findPendingCallbackCandidates("+34900111222", T0);
      expect(res.matchMode).toBe("none");
      expect(res.numberMatched).toEqual([]);
      expect(res.allOpenCallbackErrands).toEqual([]);
      expect(res.awaitingOwnerInputErrands.map((e) => e.errandId)).toEqual(["errand_owner_only"]);
    } finally {
      ctx.close();
    }
  });

  test("S8/Bugbot #4: recoverOnStartup resets stale claimed idempotent effects while quarantining non-idempotent commitments", () => {
    const ctx = PhoneErrandStore.inMemory();
    try {
      ctx.store.createErrand({
        errandId: "errand_idempotent",
        originatingSessionId: "owner-1",
        venueName: "Taller Norte",
        normalizedPhone: "+34900111222",
        goal: "Brake quote",
        state: "awaiting_venue_callback",
        createdAt: T0,
      });
      ctx.store.createErrand({
        errandId: "errand_commit",
        originatingSessionId: "owner-1",
        venueName: "Kebab El Sol",
        normalizedPhone: "+34900111223",
        goal: "Place dinner order",
        state: "scheduled_retry",
        brief: {
          goal: "Place dinner order",
          venueName: "Kebab El Sol",
          phoneNumber: "+34900111223",
          targetLanguage: "es-ES",
          personaId: "marta-public",
          personaDisplayName: "Marta Serrano",
          orderOrDetails: "1x Kebab",
          officialBusiness: false,
          clientNameForExternalParty: "Rebecca Clair",
        },
        createdAt: T0,
      });

      // Leave stale 'claimed' idempotent effects and a stale 'claimed' commitment_commit effect.
      ctx.store.claimEffect("chat:1", "errand_idempotent", "owner_chat_notify", "h1", T0);
      ctx.store.claimEffect("now:1", "errand_idempotent", "now_followup_close", "h2", T0);
      ctx.store.claimEffect("inbox:1", "errand_idempotent", "inbox_upsert", "h3", T0);
      ctx.store.claimEffect("cal:1", "errand_idempotent", "calendar_upsert", "h4", T0);
      ctx.store.claimEffect("commit:1", "errand_commit", "commitment_commit", "h5", T0);

      const recovery = ctx.store.recoverOnStartup(T1);
      expect(recovery.recoveredReclaimableEffects).toEqual(["chat:1", "now:1", "inbox:1", "cal:1"]);
      expect(recovery.quarantinedCommitmentEffects).toEqual(["commit:1"]);

      // Idempotent effects are now reclaimable ('failed' -> claimEffect succeeds!).
      expect(ctx.store.getEffect("chat:1")?.status).toBe("failed");
      expect(
        ctx.store.claimEffect("chat:1", "errand_idempotent", "owner_chat_notify", "h1", T1),
      ).toEqual({
        claimed: true,
      });

      // Non-idempotent commitment stays quarantined ('claimed' -> claimEffect refuses blind retry!)
      // and its errand transitions safely to uncertain + commitmentLocked + checkStatusFirst!
      expect(ctx.store.getEffect("commit:1")?.status).toBe("claimed");
      expect(
        ctx.store.claimEffect("commit:1", "errand_commit", "commitment_commit", "h5", T1),
      ).toEqual({ claimed: false, status: "claimed" });
      const quarantinedErrand = ctx.store.getErrand("errand_commit")!;
      expect(quarantinedErrand.state).toBe("uncertain");
      expect(quarantinedErrand.commitmentLocked).toBe(true);
      expect(quarantinedErrand.brief?.checkStatusFirst).toBe(true);
    } finally {
      ctx.close();
    }
  });

  test("S15: normalizes offset ISO timestamps to canonical UTC and caps listPendingDecisionCards at LIMIT 50", () => {
    const ctx = PhoneErrandStore.inMemory();
    try {
      // +02:00 offset: 14:00+02:00 === 12:00:00.000Z
      const errand = ctx.store.createErrand({
        errandId: "errand_tz",
        originatingSessionId: "owner-1",
        venueName: "Taller Norte",
        normalizedPhone: "+34900111222",
        goal: "Check quote",
        state: "awaiting_venue_callback",
        callbackExpectedUntil: "2026-12-19T14:00:00+02:00",
        createdAt: "2026-12-19T12:00:00+02:00",
      });
      expect(errand.createdAt).toBe("2026-12-19T10:00:00.000Z");
      expect(errand.callbackExpectedUntil).toBe("2026-12-19T12:00:00.000Z");
      // Due check with a different timezone offset (-05:00 -> 07:05-05:00 === 12:05Z > 12:00Z) matches accurately!
      expect(
        ctx.store.listDueCallbackDeadlines("2026-12-19T07:05:00-05:00").map((e) => e.errandId),
      ).toEqual(["errand_tz"]);

      // Insert 55 pending decision cards -> getInboxSnapshot must NOT throw ZodError (max 50)!
      for (let i = 0; i < 55; i += 1) {
        ctx.store.createDecisionCard({
          sessionId: "owner-1",
          title: `Decision #${i}`,
          question: `Question #${i}`,
          lockScreenPrompt: "Decision needed",
          urgency: "normal",
          options: [{ id: "yes", label: "Yes", kind: "yes" }],
          allowFreeText: false,
          createdAt: T0,
        });
      }
      const pending = ctx.store.listPendingDecisionCards();
      expect(pending).toHaveLength(50);
      const snapshot = ctx.store.getInboxSnapshot(T1);
      expect(snapshot.pendingDecisions).toHaveLength(50);
    } finally {
      ctx.close();
    }
  });

  test("S17: purgePhoneErrandsForSession deletes phone attempts and nulls active_phone_session_id without destroying owner errands", () => {
    const ctx = PhoneErrandStore.inMemory();
    try {
      ctx.store.createErrand({
        errandId: "errand_keep",
        originatingSessionId: "owner-session-1",
        venueName: "Taller Norte",
        normalizedPhone: "+34900111222",
        goal: "Brake check",
        state: "active",
        activePhoneSessionId: "phone-session-transient",
        createdAt: T0,
      });
      ctx.store.recordAttempt({
        errandId: "errand_keep",
        direction: "outbound",
        phoneSessionId: "phone-session-transient",
        startedAt: T0,
        connected: true,
      });

      // Purging transient phone_call session deletes attempt and clears active_phone_session_id,
      // while preserving the owner's durable errand!
      purgePhoneErrandsForSession(ctx.database, "phone-session-transient");
      const afterPhonePurge = ctx.store.getErrand("errand_keep");
      expect(afterPhonePurge).toBeDefined();
      expect(afterPhonePurge!.activePhoneSessionId).toBeNull();
      expect(ctx.store.listAttempts("errand_keep")).toHaveLength(0);

      // Purging originating owner session deletes the errand itself!
      purgePhoneErrandsForSession(ctx.database, "owner-session-1");
      expect(ctx.store.getErrand("errand_keep")).toBeUndefined();
    } finally {
      ctx.close();
    }
  });

  test("Cross-lane v68 compatibility: real SqlitePhoneAuthThrottleStore persists numeric timestamps, cooldown, and alert dedupe across ControlLedger close & reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "overseer-v68-throttle-"));
    const dbPath = join(dir, "ledger.sqlite");
    const callerNumber = "+34600000111";
    const callerScope = ownerPhoneThrottleScope(callerNumber)!;
    let nowMs = Date.parse("2026-12-19T10:00:00.000Z");
    const alerts1: PhoneAuthSecurityAlert[] = [];
    const alerts2: PhoneAuthSecurityAlert[] = [];

    try {
      // Phase 1: v68-migrated ControlLedger creates phone_auth_throttle via shared DDL.
      const ledger1 = new Ledger(dbPath);
      try {
        const throttleStore1 = new SqlitePhoneAuthThrottleStore(ledger1.database, {
          ensureSchema: false,
        });
        const throttle1 = new PhoneAuthThrottle({
          store: throttleStore1,
          maxFailedAttempts: 3,
          globalMaxFailedAttempts: 3,
          cooldownScheduleMs: [15 * 60_000, 60 * 60_000],
          alertThresholdAttempts: 3,
          alertCooldownMs: 30 * 60_000,
          now: () => nowMs,
          onSecurityAlert: (alert) => {
            alerts1.push(alert);
            return true;
          },
        });

        throttle1.recordFailedAttempt(callerNumber, "call-1");
        nowMs += 1_000;
        throttle1.recordFailedAttempt(callerNumber, "call-1");
        nowMs += 1_000;
        const lockout = throttle1.recordFailedAttempt(callerNumber, "call-1");
        expect(lockout.cooldownTriggered).toBe(true);
        expect(lockout.inCooldown).toBe(true);
        expect(lockout.alertEmitted).toBe(true);
        expect(alerts1).toHaveLength(1);

        // Verify numeric epoch-ms round-trip (NEVER strings!).
        const rawRecord = throttleStore1.get(callerScope)!;
        expect(rawRecord).toBeDefined();
        expect(typeof rawRecord.windowStartedAt).toBe("number");
        expect(Number.isFinite(rawRecord.windowStartedAt)).toBe(true);
        expect(typeof rawRecord.cooldownUntil).toBe("number");
        expect(Number.isFinite(rawRecord.cooldownUntil)).toBe(true);
        expect(typeof rawRecord.lastAlertAt).toBe("number");
        expect(Number.isFinite(rawRecord.lastAlertAt)).toBe(true);
        expect(typeof rawRecord.updatedAt).toBe("number");
        expect(Number.isFinite(rawRecord.updatedAt)).toBe(true);
      } finally {
        ledger1.close();
      }

      // Phase 2: Reopen ControlLedger from disk -> cooldown & alert dedupe survive restart!
      nowMs += 60_000; // 1 minute into 15-minute cooldown
      const ledger2 = new Ledger(dbPath);
      try {
        const throttleStore2 = new SqlitePhoneAuthThrottleStore(ledger2.database, {
          ensureSchema: false,
        });
        const throttle2 = new PhoneAuthThrottle({
          store: throttleStore2,
          maxFailedAttempts: 3,
          globalMaxFailedAttempts: 3,
          cooldownScheduleMs: [15 * 60_000, 60 * 60_000],
          alertThresholdAttempts: 3,
          alertCooldownMs: 30 * 60_000,
          now: () => nowMs,
          onSecurityAlert: (alert) => {
            alerts2.push(alert);
            return true;
          },
        });

        const persistedRecord = throttleStore2.get(callerScope)!;
        expect(typeof persistedRecord.cooldownUntil).toBe("number");
        expect(Number.isFinite(persistedRecord.cooldownUntil)).toBe(true);
        expect(persistedRecord.totalLockouts).toBe(1);

        const duringCooldown = throttle2.checkStatus(callerNumber, {
          callId: "call-2",
          emitAlert: true,
        });
        expect(duringCooldown.inCooldown).toBe(true);
        expect(duringCooldown.remainingCooldownMs).toBeGreaterThan(0);
        // Alert cooldown (30m) dedupes alerts across daemon restart!
        expect(alerts2).toHaveLength(0);

        // Advance clock past the 15-minute cooldown -> expires cleanly on schedule!
        nowMs += 16 * 60_000;
        const afterExpiry = throttle2.checkStatus(callerNumber, { callId: "call-3" });
        expect(afterExpiry.inCooldown).toBe(false);
        expect(afterExpiry.cooldownUntil).toBeNull();
      } finally {
        ledger2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("v69 inbox migration preserves reviewed cards and accepts WhatsApp", () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-inbox-upgrade-"));
  const path = join(dir, "ledger.sqlite");
  try {
    const old = new Ledger(path);
    try {
      const { sql } = old.database
        .query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='phone_inbox_items'")
        .get()!;
      old.database.exec(`DROP TABLE phone_inbox_items; ${sql.replace(/,\s*'whatsapp'/, "")};
        DROP TABLE whatsapp_subscription_defaults; PRAGMA user_version=69;`);
      old.phoneErrands.upsertInboxItem(
        makeInboxItem({ errandId: undefined, state: "read", reviewedAt: T1 }),
      );
    } finally {
      old.close();
    }
    const migrated = new Ledger(path);
    try {
      migrated.phoneErrands.upsertInboxItem(
        makeInboxItem({ itemId: "wa", dedupeKey: "wa", errandId: undefined, kind: "whatsapp" }),
      );
      const items = migrated.phoneErrands.getInboxSnapshot(T1).items;
      expect(items).toHaveLength(2);
      expect(items.find((i) => i.kind === "callback_update")).toMatchObject({
        state: "read",
        reviewedAt: T1,
      });
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("upgrade assigns legacy briefs to their original conversation, including pending retries", () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-errand-origin-"));
  const path = join(dir, "ledger.sqlite");
  try {
    const old = new Ledger(path);
    try {
      old.startSessionConnection("owner", "openai", "desktop");
      old.database.exec(`
        UPDATE operator_thread_bindings SET created_at = '${T0}', status = 'superseded' WHERE voice_session_id = 'owner';
        INSERT INTO operator_thread_bindings (voice_session_id, thread_generation, context_epoch, status, created_at, updated_at, driver)
        VALUES ('owner', 2, 2, 'active', '${T2}', '${T2}', 'brain');
        PRAGMA user_version=73;
      `);
      for (const [errandId, createdAt] of [
        ["prior", T1],
        ["current", T2],
        ["explicit", T2],
      ] as const) {
        old.phoneErrands.createErrand({
          errandId,
          createdAt,
          originatingSessionId: "owner",
          venueName: "Taller Norte",
          normalizedPhone: "+34900111222",
          goal: "Check pickup",
          state: "scheduled_retry",
          nextRetryAt: T2,
          brief: {
            goal: "Check pickup",
            venueName: "Taller Norte",
            phoneNumber: "+34900111222",
            targetLanguage: "es-ES",
            personaId: "marta-public",
            personaDisplayName: "Marta",
            orderOrDetails: "Check pickup",
            officialBusiness: false,
            clientNameForExternalParty: "Marta",
            ...(errandId === "explicit" ? { originatingGeneration: 1 } : {}),
          },
        });
      }
    } finally {
      old.close();
    }
    const ledger = new Ledger(path);
    try {
      expect(ledger.phoneErrands.listWorkItems("owner", 2).map((row) => row.errandId)).toEqual([
        "current",
      ]);
      expect(ledger.phoneErrands.getErrand("prior")?.brief?.originatingGeneration).toBe(1);
      expect(ledger.phoneErrands.getErrand("current")?.brief?.originatingGeneration).toBe(2);
    } finally {
      ledger.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
