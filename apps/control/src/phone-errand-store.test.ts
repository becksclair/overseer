import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PHONE_INBOX_POST_REVIEW_TTL_MS, type PhoneInboxItem } from "@overseer/protocol";
import { Ledger, SCHEMA_VERSION } from "./ledger.ts";
import { PhoneErrandStore } from "./phone-errand-store.ts";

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

describe("PhoneErrandStore durable operations and v68 schema", () => {
  test("creates, updates, persists across SQLite reopen, and locks commitments monotonically", () => {
    const dir = mkdtempSync(join(tmpdir(), "overseer-errand-store-"));
    const dbPath = join(dir, "ledger.sqlite");
    try {
      const ledger1 = new Ledger(dbPath);
      try {
        expect(SCHEMA_VERSION).toBe(68);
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
        expiresAt: T1,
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
        expiresAt: T1,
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

      // Expired card returns harmless expired.
      const card3 = ctx.store.createDecisionCard({
        sessionId: "owner-1",
        title: "Expiring card",
        question: "Proceed?",
        lockScreenPrompt: "Decision needed",
        urgency: "normal",
        options: [{ id: "yes", label: "Yes", kind: "yes" }],
        allowFreeText: false,
        createdAt: T0,
        expiresAt: T1,
      });
      const expired = ctx.store.answerDecisionCard(
        {
          cardId: card3.cardId,
          revision: 1,
          clientRequestId: "req-late",
          selectedOptionId: "yes",
        },
        T2,
      );
      expect(expired).toMatchObject({ ok: true, status: "expired" });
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
});
