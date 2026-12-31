import { afterEach, describe, expect, test } from "bun:test";
import type { EventEnvelope, PhoneErrandState, VoiceLocale } from "@overseer/protocol";
import type { ErrandReview } from "@overseer/provider-openai";
import { toolService } from "./control-service-fixture.ts";
import { errandTexts } from "./errand-texts.ts";
import { Ledger } from "./ledger.ts";
import { startSession } from "./main-conversation-fixture.ts";
import { openWork } from "./open-work.ts";
import {
  decidePhoneErrandToolName,
  OutboundErrandOrchestrator,
  type OutboundErrandOrchestratorOptions,
} from "./outbound-errand.ts";
import { describeRequests, goesOnAlone } from "./request-tools.ts";

const NOW = "2026-12-23T15:00:00.000Z";
const VENUE_PHONE = "+34910000211";
const ALT_PHONE = "+34910000222";
const VENUE_NAME = "Bistro Mirador";
const ALT_NAME = "Casa Brisa";

let turnSeq = 0;
const turnEvent = (eventId: string, sessionId: string, text: string): EventEnvelope => ({
  protocolVersion: 1,
  provider: "openai",
  connectionEpoch: 1,
  sequence: ++turnSeq,
  eventId,
  sessionId,
  type: "UserTurnFinal",
  source: "openai",
  createdAt: NOW,
  ingestionPolicy: "eligible",
  payload: { turnId: eventId, text },
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function createHarness(
  options: {
    nowIso?: string;
    locales?: Record<string, VoiceLocale>;
    busy?: () => boolean;
    review?: () => ErrandReview | undefined;
    callbackReview?: () => ErrandReview | undefined;
    readCallBack?: OutboundErrandOrchestratorOptions["readCallBack"];
    asyncScrubber?: OutboundErrandOrchestratorOptions["asyncScrubber"];
    disableLiveInjection?: boolean;
    liveInjectionReturns?: () => boolean;
    businessCallModel?: OutboundErrandOrchestratorOptions["businessCallModel"];
    lookAgain?: OutboundErrandOrchestratorOptions["lookAgain"];
  } = {},
) {
  const ledger = new Ledger(":memory:");
  let at = options.nowIso ?? NOW;
  const dialed: string[] = [];
  const liveInjections: Array<{ phoneSessionId: string; brief: string; withdraws?: boolean }> = [];
  const nowClosed: string[] = [];

  const errands = new OutboundErrandOrchestrator({
    store: ledger.phoneErrands,
    now: () => new Date(at),
    timeZone: "Europe/Madrid",
    ownerLocale: (sessionId) => (sessionId && options.locales?.[sessionId]) || "en",
    schedulerIntervalMs: 0,
    researchSources: {},
    getPhoneLineSettings: () => ledger.phoneLineSettings(),
    judgeErrand: async () => options.review?.(),
    judgeCallback: options.callbackReview ? async () => options.callbackReview?.() : undefined,
    readCallBack: options.readCallBack,
    asyncScrubber: options.asyncScrubber,
    businessCallModel: options.businessCallModel,
    lookAgain: options.lookAgain,
    ...(options.disableLiveInjection
      ? {}
      : {
          injectLiveCallContext: (injection) => {
            if (options.liveInjectionReturns && !options.liveInjectionReturns()) return false;
            liveInjections.push({
              phoneSessionId: injection.phoneSessionId,
              brief: injection.brief,
              ...(injection.withdraws ? { withdraws: true } : {}),
            });
            return true;
          },
        }),
    nowFollowup: () => ({
      bind: () => undefined,
      upsertFollowup: async ({ section, entry }) => ({
        ok: true,
        path: "00 System/Now.md",
        section,
        bullet: entry,
      }),
      resolveFollowup: async ({ resolutionNote }) => {
        nowClosed.push(resolutionNote ?? "");
        return { ok: true, path: "00 System/Now.md", alreadyResolved: false };
      },
    }),
    deliverOwnerChat: async () => ({
      delivered: true,
      persisted: true,
      liveClients: 1,
      pushSent: false,
    }),
    phoneLineControl: {
      snapshot: () => ({ connected: true, deviceId: "line", callState: null, updatedAt: null }),
      isCellularCallInProgress: () => options.busy?.() === true,
      onCallStateChange: () => () => {},
      placeCall: async (number) => {
        dialed.push(number);
        return { ok: true, commandId: `cmd-${dialed.length}`, timestamp: at };
      },
    },
  });
  cleanups.push(() => {
    errands.close();
    ledger.close();
  });

  const bindTool = (
    sessionId = "owner",
    context: Parameters<
      Parameters<OutboundErrandOrchestrator["bindOwnerTool"]>[0]["getPolicyContext"]
    > extends []
      ? ReturnType<Parameters<OutboundErrandOrchestrator["bindOwnerTool"]>[0]["getPolicyContext"]>
      : never = { trustTier: "owner" },
    isCurrent: () => boolean = () => true,
  ) =>
    errands.bindOwnerTool({
      sessionId,
      isCurrent,
      getPolicyContext: () => context,
    });

  const decide = async (
    args: { errandId: string; decision: "resume" | "cancel" | "status"; answer: string },
    sessionId = "owner",
    toolCallId: string = crypto.randomUUID(),
  ) => {
    const binding = bindTool(sessionId);
    return (await binding.invoke(decidePhoneErrandToolName, args, { toolCallId })) as {
      kind: string;
      reason?: string;
      data?: {
        errandId: string;
        venueName?: string;
        status: string;
        resumed: boolean;
        note?: string;
        nextRetryAt?: string;
        checkStatusFirst?: boolean;
        settledCardId?: string;
        standing?: string;
        acceptedTerms?: string;
      };
    };
  };

  const seedErrand = (
    errandId: string,
    state: PhoneErrandState,
    extra: Partial<Parameters<typeof ledger.phoneErrands.createErrand>[0]> = {},
  ) =>
    ledger.phoneErrands.createErrand({
      errandId,
      originatingSessionId: "owner",
      venueName: VENUE_NAME,
      normalizedPhone: VENUE_PHONE,
      goal: "Book a table for two on Thursday at 18:00",
      state,
      brief: {
        goal: "Book a table for two on Thursday at 18:00",
        venueName: VENUE_NAME,
        phoneNumber: VENUE_PHONE,
        targetLanguage: "es-ES",
        personaId: "marta-public",
        personaDisplayName: "Marta",
        orderOrDetails: "Table for two on Thursday at 18:00",
        officialBusiness: false,
        clientNameForExternalParty: "Rebecca",
        mandate: { action: "transaction" },
        earlierCommitment: "none",
      },
      createdAt: at,
      updatedAt: at,
      ...extra,
    });

  const seedCard = (
    errandId: string,
    question = "Only 19:00 is available on Thursday. Should I take it?",
    usefulUntil?: string,
  ) =>
    ledger.phoneErrands.createDecisionCard({
      errandId,
      sessionId: "owner",
      title: `Decision needed — ${VENUE_NAME}`,
      question,
      lockScreenPrompt: "Phone errand needs your decision",
      urgency: "high",
      options: [
        { id: "yes", label: "Yes, proceed", kind: "yes", value: "Yes, proceed" },
        { id: "no", label: "No, cancel", kind: "no", value: "No, cancel" },
        { id: "other", label: "Other instructions", kind: "other" },
      ],
      allowFreeText: true,
      createdAt: at,
      usefulUntil,
    });

  return {
    ledger,
    errands,
    dialed,
    liveInjections,
    nowClosed,
    bindTool,
    decide,
    seedErrand,
    seedCard,
    setNow: (iso: string) => {
      at = iso;
    },
  };
}

describe("decide_phone_errand across every errand state and exit", () => {
  test("unknown errandId returns ignored with localized note", async () => {
    const h = createHarness({ locales: { owner: "en", chatEs: "es-ES" } });
    const en = await h.decide(
      { errandId: "missing", decision: "resume", answer: "Go ahead" },
      "owner",
    );
    expect(en.data).toMatchObject({
      status: "ignored",
      resumed: false,
      note: "No phone errand has that id.",
    });
    const es = await h.decide(
      { errandId: "missing", decision: "resume", answer: "Adelante" },
      "chatEs",
    );
    expect(es.data).toMatchObject({
      status: "ignored",
      resumed: false,
      note: "No hay ningún encargo telefónico con ese identificador.",
    });
    expect(h.dialed).toEqual([]);
  });

  test.each(["confirmed", "declined", "cancelled", "failed"] as const)(
    "terminal state %s ignores resume, status, and cancel without dialing",
    async (state) => {
      const h = createHarness();
      h.seedErrand(`errand_${state}`, state);
      for (const decision of ["resume", "status", "cancel"] as const) {
        const res = await h.decide({
          errandId: `errand_${state}`,
          decision,
          answer: "Move it to Thursday at six",
        });
        expect(res.data).toMatchObject({
          status: "ignored",
          resumed: false,
          note: expect.stringContaining("not used"),
        });
      }
      expect(h.dialed).toEqual([]);
    },
  );

  test.each(["pending_dial", "dialing"] as const)(
    "in-progress state %s without a reachable pending call tells the owner it cannot reach the call",
    async (state) => {
      const h = createHarness();
      h.seedErrand(`errand_${state}`, state);
      for (const decision of ["resume", "status", "cancel"] as const) {
        const res = await h.decide({
          errandId: `errand_${state}`,
          decision,
          answer: "Yes, Thursday at six",
        });
        expect(res.data).toMatchObject({
          status: "ignored",
          resumed: false,
          note: expect.stringContaining(
            decision === "status" ? "still active" : "already in progress",
          ),
        });
      }
      expect(h.dialed).toEqual([]);
    },
  );

  test("dialing call still in pending queue carries a new instruction into the live call once claimed", async () => {
    const h = createHarness();
    const placed = await h.errands.executeOutboundErrand("owner", {
      goal: "Book table for two on Wednesday",
      venueName: VENUE_NAME,
      phoneNumber: VENUE_PHONE,
      mandate: { action: "transaction" },
    });
    if (placed.status !== "dialing") throw new Error("expected dialing");

    const updated = await h.decide({
      errandId: placed.errandId,
      decision: "resume",
      answer: "Make it Thursday at 19:00 instead",
    });
    expect(updated.data).toMatchObject({ status: "updated", resumed: true });
    expect(h.dialed).toEqual([VENUE_PHONE]);

    const active = h.errands.claimPendingOutboundCall({
      phoneSessionId: "phone-dialing-updated",
      dialedNumber: VENUE_PHONE,
      callDirection: "outbound",
    });
    expect(active?.brief.renderedPrompt).toContain("Make it Thursday at 19:00 instead");
  });

  test("active live call injects decisions with or without a pending card, and tells owner if unreachable", async () => {
    const h = createHarness();
    const placed = await h.errands.executeOutboundErrand("owner", {
      goal: "Book table for two",
      venueName: VENUE_NAME,
      phoneNumber: VENUE_PHONE,
      mandate: { action: "transaction" },
    });
    if (placed.status !== "dialing") throw new Error("expected dialing");
    h.errands.claimPendingOutboundCall({
      phoneSessionId: "phone-live-1",
      dialedNumber: VENUE_PHONE,
      callDirection: "outbound",
    });

    // Without a pending card -> injected live into the active call (no second dial!).
    const noCard = await h.decide({
      errandId: placed.errandId,
      decision: "resume",
      answer: "Make it Thursday instead",
    });
    expect(noCard.data).toMatchObject({ status: "updated", resumed: true });
    expect(h.liveInjections).toHaveLength(1);
    expect(h.liveInjections[0]!.brief).toContain("Make it Thursday instead");
    expect(h.dialed).toEqual([VENUE_PHONE]);

    // Cancel without a card injects a withdrawal into the live call.
    const cancelLive = await h.decide({
      errandId: placed.errandId,
      decision: "cancel",
      answer: "Forget it, hang up",
    });
    expect(cancelLive.data).toMatchObject({ status: "updated", resumed: true });
    expect(h.liveInjections).toHaveLength(2);
    expect(h.liveInjections[1]).toMatchObject({
      brief: expect.stringContaining("Forget it, hang up"),
      withdraws: true,
    });

    // Create a live escalation card.
    const card = h.seedCard(placed.errandId);

    // Status is refused while call is live.
    const statusLive = await h.decide({
      errandId: placed.errandId,
      decision: "status",
      answer: "Check status",
    });
    expect(statusLive.data).toMatchObject({
      status: "ignored",
      resumed: false,
      note: expect.stringContaining("still active"),
    });
    expect(h.ledger.phoneErrands.getDecisionCard(card.cardId)?.state).toBe("pending");

    // Resume settles the card and injects into live call (no second dial!).
    const liveAnswer = await h.decide({
      errandId: placed.errandId,
      decision: "resume",
      answer: "Yes, take 19:00",
    });
    expect(liveAnswer.data).toMatchObject({
      status: "updated",
      resumed: true,
      settledCardId: card.cardId,
    });
    expect(h.ledger.phoneErrands.getDecisionCard(card.cardId)?.state).toBe("answered");
    expect(h.liveInjections).toHaveLength(3);
    expect(h.liveInjections[2]!.brief).toContain("Yes, take 19:00");
    expect(h.dialed).toEqual([VENUE_PHONE]);

    // When live injection cannot reach the call (no hook), the owner is told.
    const unreachable = createHarness({ disableLiveInjection: true });
    const placed2 = await unreachable.errands.executeOutboundErrand("owner", {
      goal: "Book table for two",
      venueName: VENUE_NAME,
      phoneNumber: VENUE_PHONE,
      mandate: { action: "transaction" },
    });
    if (placed2.status !== "dialing") throw new Error("expected dialing");
    unreachable.errands.claimPendingOutboundCall({
      phoneSessionId: "phone-live-2",
      dialedNumber: VENUE_PHONE,
      callDirection: "outbound",
    });
    const cannotReach = await unreachable.decide({
      errandId: placed2.errandId,
      decision: "resume",
      answer: "Make it Thursday instead",
    });
    expect(cannotReach.data).toMatchObject({
      status: "ignored",
      resumed: false,
      note: expect.stringContaining("already in progress"),
    });
  });

  test("awaiting_venue_callback enforces doubt first on resume, allows status, and cancels cleanly", async () => {
    const h = createHarness();
    h.seedErrand("e_cb_resume", "awaiting_venue_callback", {
      brief: {
        goal: "Book dinner",
        venueName: VENUE_NAME,
        phoneNumber: VENUE_PHONE,
        targetLanguage: "es-ES",
        personaId: "marta-public",
        personaDisplayName: "Marta",
        orderOrDetails: "Table for two",
        officialBusiness: false,
        clientNameForExternalParty: "Rebecca",
        mandate: { action: "transaction" },
        earlierCommitment: "possible",
      },
    });
    const res = await h.decide({
      errandId: "e_cb_resume",
      decision: "resume",
      answer: "Call them and confirm",
    });
    expect(res.data).toMatchObject({
      status: "dialing",
      resumed: true,
      checkStatusFirst: true,
    });
    expect(h.errands.pendingCalls().at(-1)?.checkStatusFirst).toBe(true);

    h.seedErrand("e_cb_cancel", "awaiting_venue_callback", {
      nowFollowupId: "nf-cb",
      nowFollowupSection: "Waiting",
    });
    const cancelled = await h.decide({
      errandId: "e_cb_cancel",
      decision: "cancel",
      answer: "No, leave it",
    });
    expect(cancelled.data).toMatchObject({ status: "cancelled", resumed: true });
    expect(h.ledger.phoneErrands.getErrand("e_cb_cancel")?.state).toBe("cancelled");
    expect(h.nowClosed).toHaveLength(1);
  });

  test("awaiting_owner_input resumes with authority when no commitment stands, and cancels cleanly", async () => {
    const h = createHarness();
    h.seedErrand("e_wait", "awaiting_owner_input");
    const res = await h.decide({
      errandId: "e_wait",
      decision: "resume",
      answer: "Yes, Thursday at six works",
    });
    expect(res.data).toMatchObject({
      status: "dialing",
      resumed: true,
      checkStatusFirst: false,
    });
    expect(h.errands.pendingCalls().at(-1)?.brief.renderedPrompt).toContain(
      "Yes, Thursday at six works",
    );
  });

  test("scheduled_retry carries resume/status instructions into the queued retry, and cancels cleanly on cancel", async () => {
    const h = createHarness();
    h.seedErrand("e_sched", "scheduled_retry", {
      nextRetryAt: "2026-12-23T17:00:00.000Z",
    });
    const updated = await h.decide({
      errandId: "e_sched",
      decision: "resume",
      answer: "Make it Thursday at 19:00 instead",
    });
    expect(updated.data).toMatchObject({
      status: "updated",
      resumed: true,
      nextRetryAt: "2026-12-23T17:00:00.000Z",
      checkStatusFirst: false,
    });
    expect(h.dialed).toEqual([]);

    // When the queued retry fires, it carries the new instruction into the brief.
    h.setNow("2026-12-23T17:00:00.000Z");
    await h.errands.processScheduledWork();
    expect(h.dialed).toEqual([VENUE_PHONE]);
    expect(h.errands.pendingCalls().at(-1)?.brief.renderedPrompt).toContain(
      "Make it Thursday at 19:00 instead",
    );

    // Status-only update on a queued retry turns that retry into a status check.
    h.seedErrand("e_sched_status", "scheduled_retry", {
      nextRetryAt: "2026-12-23T18:00:00.000Z",
    });
    const statusUpdated = await h.decide({
      errandId: "e_sched_status",
      decision: "status",
      answer: "Only check whether they already booked it",
    });
    expect(statusUpdated.data).toMatchObject({
      status: "updated",
      resumed: true,
      checkStatusFirst: true,
    });
    h.setNow("2026-12-23T18:00:00.000Z");
    await h.errands.processScheduledWork();
    expect(h.errands.pendingCalls().at(-1)?.checkStatusFirst).toBe(true);
    expect(h.errands.pendingCalls().at(-1)?.brief.mandate?.action).toBe("status");

    // Cancel closes the queued retry without dialing.
    h.seedErrand("e_sched_cancel", "scheduled_retry", {
      nextRetryAt: "2026-12-23T19:00:00.000Z",
    });
    const cancelled = await h.decide({
      errandId: "e_sched_cancel",
      decision: "cancel",
      answer: "Forget it",
    });
    expect(cancelled.data).toMatchObject({ status: "cancelled", resumed: true });
    expect(h.ledger.phoneErrands.getErrand("e_sched_cancel")?.state).toBe("cancelled");
    expect(h.ledger.phoneErrands.getErrand("e_sched_cancel")?.nextRetryAt).toBeNull();
  });

  test("partial with toPutRight changes booking without doubt, asks first under doubt, and tells what stands on cancel", async () => {
    const h = createHarness();
    const toPutRight = "Wednesday at 20:00 does not suit; move to Thursday at 18:00.";
    h.seedErrand("e_change", "partial", {
      commitmentLocked: true,
      acceptedTerms: { summary: "Wednesday 20:00" },
      brief: {
        goal: "Book dinner",
        venueName: VENUE_NAME,
        phoneNumber: VENUE_PHONE,
        targetLanguage: "es-ES",
        personaId: "marta-public",
        personaDisplayName: "Marta",
        orderOrDetails: "Table for two",
        officialBusiness: false,
        clientNameForExternalParty: "Rebecca",
        mandate: { action: "transaction" },
        earlierCommitment: "made",
        toPutRight,
      },
    });
    const move = await h.decide({
      errandId: "e_change",
      decision: "resume",
      answer: "Yes, move it to Thursday at six",
    });
    expect(move.data).toMatchObject({
      status: "dialing",
      resumed: true,
      checkStatusFirst: false,
    });
    expect(h.errands.pendingCalls().at(-1)?.brief.renderedPrompt).toContain(toPutRight);

    // Under doubt -> asks first!
    const hDoubt = createHarness();
    hDoubt.seedErrand("e_doubt", "partial", {
      commitmentLocked: true,
      acceptedTerms: { summary: "Wednesday 20:00" },
      brief: {
        goal: "Book dinner",
        venueName: VENUE_NAME,
        phoneNumber: VENUE_PHONE,
        targetLanguage: "es-ES",
        personaId: "marta-public",
        personaDisplayName: "Marta",
        orderOrDetails: "Table for two",
        officialBusiness: false,
        clientNameForExternalParty: "Rebecca",
        mandate: { action: "transaction" },
        earlierCommitment: "made",
        toPutRight,
        checkStatusFirst: true,
      },
    });
    const checkFirst = await hDoubt.decide({
      errandId: "e_doubt",
      decision: "resume",
      answer: "Move it to Thursday at six",
    });
    expect(checkFirst.data).toMatchObject({
      status: "dialing",
      resumed: true,
      checkStatusFirst: true,
    });

    // Cancel without doubt -> tells owner earlier booking still stands!
    h.seedErrand("e_leave", "partial", {
      commitmentLocked: true,
      acceptedTerms: { summary: "Wednesday 20:00" },
      brief: {
        goal: "Book dinner",
        venueName: VENUE_NAME,
        phoneNumber: VENUE_PHONE,
        targetLanguage: "es-ES",
        personaId: "marta-public",
        personaDisplayName: "Marta",
        orderOrDetails: "Table for two",
        officialBusiness: false,
        clientNameForExternalParty: "Rebecca",
        mandate: { action: "transaction" },
        earlierCommitment: "made",
        toPutRight,
      },
    });
    const left = await h.decide({
      errandId: "e_leave",
      decision: "cancel",
      answer: "No, leave it as it is",
    });
    expect(left.data).toMatchObject({
      status: "cancelled",
      resumed: true,
      standing: "made",
      acceptedTerms: "Wednesday 20:00",
      note: expect.stringContaining("What was agreed before still stands there: Wednesday 20:00"),
    });
  });

  test("uncertain errand enforces status-first on resume, and cancel reports uncertainty in the chat language", async () => {
    const h = createHarness({ locales: { owner: "en", chatEs: "es-ES" } });
    h.seedErrand("e_unc", "uncertain", {
      commitmentLocked: true,
      brief: {
        goal: "Book dinner",
        venueName: VENUE_NAME,
        phoneNumber: VENUE_PHONE,
        targetLanguage: "es-ES",
        personaId: "marta-public",
        personaDisplayName: "Marta",
        orderOrDetails: "Table for two",
        officialBusiness: false,
        clientNameForExternalParty: "Rebecca",
        mandate: { action: "transaction" },
        earlierCommitment: "possible",
        checkStatusFirst: true,
      },
    });
    const res = await h.decide({
      errandId: "e_unc",
      decision: "resume",
      answer: "Go ahead and book",
    });
    expect(res.data).toMatchObject({
      status: "dialing",
      resumed: true,
      checkStatusFirst: true,
    });

    h.seedErrand("e_unc_cancel_en", "uncertain", { commitmentLocked: true });
    const cancelEn = await h.decide(
      { errandId: "e_unc_cancel_en", decision: "cancel", answer: "Leave it" },
      "owner",
    );
    expect(cancelEn.data).toMatchObject({
      status: "cancelled",
      standing: "possible",
      note: expect.stringContaining("It is still unclear what stands at the venue."),
    });

    h.seedErrand("e_unc_cancel_es", "uncertain", { commitmentLocked: true });
    const cancelEs = await h.decide(
      { errandId: "e_unc_cancel_es", decision: "cancel", answer: "Déjalo" },
      "chatEs",
    );
    expect(cancelEs.data).toMatchObject({
      status: "cancelled",
      standing: "possible",
      note: expect.stringContaining("Sigue sin saberse cómo quedó en el local."),
    });
  });

  describe.each([
    ["en", "es-ES"],
    ["es-ES", "en"],
  ] as const)("an errand of a chat in %s that is decided in one in %s", (own, chat) => {
    const [inOwn, inChat] = [errandTexts(own), errandTexts(chat)];
    const setup = (nowIso?: string) => {
      const h = createHarness({ nowIso, locales: { owner: own, other: chat } });
      const inbox = () => h.ledger.phoneErrands.listInboxItems({ nowIso: nowIso ?? NOW });
      return { ...h, inbox };
    };

    test("is cancelled in the words of each", async () => {
      const h = setup();
      h.seedErrand("e", "uncertain", { commitmentLocked: true });
      const args = { errandId: "e", decision: "cancel", answer: "No" } as const;
      const { data } = await h.decide(args, "other");
      const cancelled = ({ inbox, decision }: typeof inOwn) =>
        `${inbox.cancelled("No")} ${decision.stillUnclear}`;
      expect(data?.note).toBe(cancelled(inChat));
      expect(h.inbox()).toMatchObject([
        {
          title: `${VENUE_NAME} — ${inOwn.title.cancelled}`,
          summary: cancelled(inOwn),
          lockScreenSummary: inOwn.lockScreen.cancelled,
        },
      ]);
    });

    test("says in each that the answer comes too late", async () => {
      const h = setup("2026-12-23T18:30:00.000Z");
      h.seedErrand("e", "awaiting_owner_input");
      h.seedCard("e", "Table at 18:00?", "2026-12-23T17:00:00.000Z");
      const args = { errandId: "e", decision: "resume", answer: "Yes" } as const;
      const { data } = await h.decide(args, "other");
      const start = ({ late }: typeof inOwn) => late.passed(VENUE_NAME, "@").split("@")[0]!;
      expect(data?.note).toStartWith(start(inChat));
      expect(h.inbox()).toMatchObject([{ summary: expect.stringContaining(start(inOwn)) }]);
      expect(start(inOwn)).not.toBe(start(inChat));
    });

    test("says in each when the venue is called", async () => {
      const h = setup("2026-12-23T22:00:00.000Z");
      const hours = { timezone: "Europe/Madrid", openMinuteOfDay: 600, closeMinuteOfDay: 1080 };
      h.seedErrand("e", "awaiting_owner_input", { policy: { businessHoursWindow: hours } });
      const args = { errandId: "e", decision: "resume", answer: "Yes" } as const;
      const { data } = await h.decide(args, "other");
      const start = ({ answered }: typeof inOwn) =>
        answered.callsAt(VENUE_NAME, "@").split("@")[0]!;
      expect(data?.note).toStartWith(start(inChat));
      expect(h.inbox()).toMatchObject([{ summary: expect.stringContaining(start(inOwn)) }]);
      expect(start(inOwn)).not.toBe(start(inChat));
    });
  });

  test("unanswered errand can be retried, status-checked, or cancelled from chat", async () => {
    const h = createHarness();
    h.seedErrand("e_unans_go", "unanswered");
    const retry = await h.decide({
      errandId: "e_unans_go",
      decision: "resume",
      answer: "Try calling them again",
    });
    expect(retry.data).toMatchObject({
      status: "dialing",
      resumed: true,
      checkStatusFirst: false,
    });

    h.seedErrand("e_unans_cancel", "unanswered");
    const cancel = await h.decide({
      errandId: "e_unans_cancel",
      decision: "cancel",
      answer: "Never mind",
    });
    expect(cancel.data).toMatchObject({ status: "cancelled", resumed: true, standing: "none" });
  });

  test("exits: scheduled_retry for outside business hours and busy line, expired card on usefulUntil, withheld model, and denied non-owner", async () => {
    // Outside business hours (22:00 UTC = 23:00 Madrid, venue open 10:00-18:00).
    const afterHours = createHarness({ nowIso: "2026-12-23T22:00:00.000Z" });
    afterHours.seedErrand("e_closed", "awaiting_owner_input", {
      policy: {
        businessHoursWindow: {
          timezone: "Europe/Madrid",
          openMinuteOfDay: 600,
          closeMinuteOfDay: 1080,
        },
      },
    });
    const closedRes = await afterHours.decide({
      errandId: "e_closed",
      decision: "resume",
      answer: "Yes, book it",
    });
    expect(closedRes.data).toMatchObject({
      status: "scheduled_retry",
      resumed: true,
      nextRetryAt: expect.any(String),
    });
    expect(afterHours.dialed).toEqual([]);

    // Busy phone line -> scheduled_retry.
    const busy = createHarness({ busy: () => true });
    busy.seedErrand("e_busy", "partial");
    const busyRes = await busy.decide({
      errandId: "e_busy",
      decision: "resume",
      answer: "Book Thursday at six",
    });
    expect(busyRes.data).toMatchObject({
      status: "scheduled_retry",
      resumed: true,
      nextRetryAt: expect.any(String),
    });
    expect(busy.dialed).toEqual([]);

    // Pending card whose usefulUntil has already passed -> expires card & cancels errand.
    const late = createHarness({ nowIso: "2026-12-23T18:30:00.000Z" });
    late.seedErrand("e_late", "awaiting_owner_input");
    const lateCard = late.seedCard("e_late", "Table at 18:00?", "2026-12-23T17:00:00.000Z");
    const lateRes = await late.decide({
      errandId: "e_late",
      decision: "resume",
      answer: "Yes, take it",
    });
    expect(lateRes.data).toMatchObject({
      status: "cancelled",
      resumed: false,
      settledCardId: lateCard.cardId,
      note: expect.stringContaining("passed"),
    });
    expect(late.ledger.phoneErrands.getDecisionCard(lateCard.cardId)?.state).toBe("expired");
    expect(late.ledger.phoneErrands.getErrand("e_late")?.state).toBe("cancelled");
    expect(late.dialed).toEqual([]);

    // Business-call model refused -> ignored with refusal note.
    const noModel = createHarness({
      businessCallModel: async () => ({
        refused: "Model unavailable.",
        because: { model: "voice", why: "unreachable" },
      }),
    });
    noModel.seedErrand("e_nomodel", "partial");
    const noModelRes = await noModel.decide({
      errandId: "e_nomodel",
      decision: "resume",
      answer: "Go ahead",
    });
    expect(noModelRes.data).toMatchObject({
      status: "ignored",
      resumed: false,
      note: "Model unavailable.",
    });

    // Denied: non-owner / sandboxed phone context, stale turn, invalid args.
    const h = createHarness();
    h.seedErrand("e_sec", "partial");
    const externalTool = h.bindTool("phone-ext", {
      trustTier: "external_phone",
      authState: "external_public",
    });
    expect(
      await externalTool.invoke(
        decidePhoneErrandToolName,
        { errandId: "e_sec", decision: "resume", answer: "Book it" },
        { toolCallId: "ext-1" },
      ),
    ).toMatchObject({ kind: "denied" });

    const staleTool = h.bindTool("owner", { trustTier: "owner" }, () => false);
    expect(
      await staleTool.invoke(
        decidePhoneErrandToolName,
        { errandId: "e_sec", decision: "resume", answer: "Book it" },
        { toolCallId: "stale-1" },
      ),
    ).toMatchObject({ kind: "denied" });

    const validTool = h.bindTool("owner");
    expect(
      await validTool.invoke(
        decidePhoneErrandToolName,
        { errandId: "e_sec", decision: "invalid", answer: "Book it" },
        { toolCallId: "bad-1" },
      ),
    ).toMatchObject({ kind: "denied" });
    expect(h.dialed).toEqual([]);
  });

  test("settling an open card from chat prevents duplicate calls on subsequent card tap, repeated tool call, or concurrent race", async () => {
    // 1. Chat settles card -> subsequent card tap & duplicate tool call do nothing.
    const h = createHarness();
    h.seedErrand("e_card", "awaiting_owner_input");
    const card = h.seedCard("e_card");

    const chatRes = await h.decide({
      errandId: "e_card",
      decision: "resume",
      answer: "Yes, take 19:00",
    });
    expect(chatRes.data).toMatchObject({
      status: "dialing",
      resumed: true,
      settledCardId: card.cardId,
    });
    expect(h.ledger.phoneErrands.getDecisionCard(card.cardId)?.state).toBe("answered");
    expect(h.dialed).toEqual([VENUE_PHONE]);

    // Tapping the card afterwards returns already_answered and places NO second call.
    const tapAfter = await h.errands.answerDecisionCard({
      cardId: card.cardId,
      revision: card.revision,
      singleUseNonce: card.singleUseNonce,
      selectedOptionId: "yes",
      clientRequestId: "late-tap",
    });
    expect(tapAfter).toMatchObject({ ok: true, status: "already_answered" });
    expect(h.dialed).toEqual([VENUE_PHONE]);

    // Calling decide_phone_errand again while dialing carries the instruction without a second dial.
    const dupTool = await h.decide({
      errandId: "e_card",
      decision: "resume",
      answer: "Yes, take 19:00",
    });
    expect(dupTool.data).toMatchObject({ status: "updated", resumed: true });
    expect(h.dialed).toEqual([VENUE_PHONE]);

    // 2. Concurrent chat decision + card tap -> exactly ONE call.
    const race = createHarness();
    race.seedErrand("e_race", "awaiting_owner_input");
    const raceCard = race.seedCard("e_race");
    const [rChat, rCard] = await Promise.all([
      race.decide({ errandId: "e_race", decision: "resume", answer: "Yes, go ahead" }),
      race.errands.answerDecisionCard({
        cardId: raceCard.cardId,
        revision: raceCard.revision,
        singleUseNonce: raceCard.singleUseNonce,
        selectedOptionId: "yes",
        clientRequestId: "race-tap",
      }),
    ]);
    expect(race.dialed).toEqual([VENUE_PHONE]);
    expect(
      [rChat.data?.resumed === true, rCard.status === "accepted"].filter(Boolean),
    ).toHaveLength(1);

    // 3. Card tapped first -> subsequent chat decision does nothing.
    const tapFirst = createHarness();
    tapFirst.seedErrand("e_tapfirst", "awaiting_owner_input");
    const cardFirst = tapFirst.seedCard("e_tapfirst");
    const tapped = await tapFirst.errands.answerDecisionCard({
      cardId: cardFirst.cardId,
      revision: cardFirst.revision,
      singleUseNonce: cardFirst.singleUseNonce,
      selectedOptionId: "no",
      clientRequestId: "tap-no",
    });
    expect(tapped).toMatchObject({ ok: true, status: "accepted" });
    const chatAfterTap = await tapFirst.decide({
      errandId: "e_tapfirst",
      decision: "resume",
      answer: "Actually go ahead",
    });
    expect(chatAfterTap.data).toMatchObject({ status: "ignored", resumed: false });
    expect(tapFirst.dialed).toEqual([]);
  });

  test("works on an alternate venue after switching from the first venue", async () => {
    let review: ErrandReview = { verdict: "declined", commitment: "none", evidence: 0 };
    const h = createHarness({ review: () => review });
    const placed = await h.errands.executeOutboundErrand("owner", {
      goal: "Book table for two",
      venueName: VENUE_NAME,
      phoneNumber: VENUE_PHONE,
      mandate: { action: "transaction" },
      policy: {
        allowAlternateVenues: true,
        alternateVenues: [{ venueName: ALT_NAME, phoneNumber: ALT_PHONE, priority: 1 }],
      },
    });
    if (placed.status !== "dialing") throw new Error("expected dialing");
    h.errands.claimPendingOutboundCall({
      phoneSessionId: "phone-v1",
      dialedNumber: VENUE_PHONE,
      callDirection: "outbound",
    });
    await h.errands.handlePhoneCallEnded({
      phoneSessionId: "phone-v1",
      connected: true,
      events: [turnEvent("e1", "phone-v1", "Estamos completos hoy.")],
    });
    expect(h.dialed).toEqual([VENUE_PHONE, ALT_PHONE]);
    expect(h.ledger.phoneErrands.getErrand(placed.errandId)?.venueName).toBe(ALT_NAME);

    // Alternate venue call ends with a different offer (awaiting_owner_input).
    h.errands.claimPendingOutboundCall({
      phoneSessionId: "phone-v2",
      dialedNumber: ALT_PHONE,
      callDirection: "outbound",
    });
    review = { verdict: "changed", commitment: "none", evidence: 0 };
    await h.errands.handlePhoneCallEnded({
      phoneSessionId: "phone-v2",
      connected: true,
      events: [turnEvent("e2", "phone-v2", "Solo tenemos sitio a las nueve.")],
    });

    const decided = await h.decide({
      errandId: placed.errandId,
      decision: "resume",
      answer: "Yes, take 9pm at Casa Brisa",
    });
    expect(decided.data).toMatchObject({
      status: "dialing",
      resumed: true,
      venueName: ALT_NAME,
      checkStatusFirst: false,
    });
    expect(h.dialed).toEqual([VENUE_PHONE, ALT_PHONE, ALT_PHONE]);
  });

  test("wrap-up in flight ignores decisions without placing a duplicate call", async () => {
    const ledger = new Ledger(":memory:");
    const dialed: string[] = [];
    const summarizing = Promise.withResolvers<void>();
    const startedSummary = Promise.withResolvers<void>();
    const errands = new OutboundErrandOrchestrator({
      store: ledger.phoneErrands,
      now: () => new Date(NOW),
      timeZone: "Europe/Madrid",
      ownerLocale: () => "en",
      schedulerIntervalMs: 0,
      researchSources: {},
      getPhoneLineSettings: () => ledger.phoneLineSettings(),
      judgeErrand: async () => ({ verdict: "changed", commitment: "none", evidence: 0 }),
      summarizeCall: async () => {
        startedSummary.resolve();
        await summarizing.promise;
        return "They offered 21:00.";
      },
      deliverOwnerChat: async () => ({
        delivered: true,
        persisted: true,
        liveClients: 1,
        pushSent: false,
      }),
      phoneLineControl: {
        snapshot: () => ({ connected: true, deviceId: "line", callState: null, updatedAt: null }),
        isCellularCallInProgress: () => false,
        onCallStateChange: () => () => {},
        placeCall: async (number) => {
          dialed.push(number);
          return { ok: true, commandId: `cmd-${dialed.length}`, timestamp: NOW };
        },
      },
    });
    cleanups.push(() => {
      errands.close();
      ledger.close();
    });

    const placed = await errands.executeOutboundErrand("owner", {
      goal: "Book table for two",
      venueName: VENUE_NAME,
      phoneNumber: VENUE_PHONE,
      mandate: { action: "transaction" },
    });
    if (placed.status !== "dialing") throw new Error("expected dialing");
    errands.claimPendingOutboundCall({
      phoneSessionId: "phone-wrap",
      dialedNumber: VENUE_PHONE,
      callDirection: "outbound",
    });

    const wrap = errands.handlePhoneCallEnded({
      phoneSessionId: "phone-wrap",
      connected: true,
      events: [turnEvent("w1", "phone-wrap", "Solo tenemos a las nueve.")],
    });
    await startedSummary.promise;

    const midWrap = await errands.resumeErrandWithOwnerAnswer(placed.errandId, "Take 21:00", {
      source: "owner_chat",
      decision: "resume",
      sessionId: "owner",
    });
    expect(midWrap).toMatchObject({
      resumed: false,
      action: "ignored",
      note: expect.stringContaining("wrapping up"),
    });
    expect(dialed).toEqual([VENUE_PHONE]);

    summarizing.resolve();
    await wrap;
  });

  test("conversation visibility: typed chat and owner voice calls bind read_open_matters and decide_phone_errand, and openWork / describeRequests surface open errands", async () => {
    const h = createHarness();
    startSession(h.ledger, "owner");
    h.seedErrand("e_vis", "partial", {
      pendingQuestion: "Move to Thursday at 6pm?",
      brief: {
        goal: "Book dinner",
        venueName: VENUE_NAME,
        phoneNumber: VENUE_PHONE,
        targetLanguage: "es-ES",
        personaId: "marta-public",
        personaDisplayName: "Marta",
        orderOrDetails: "Table for two",
        officialBusiness: false,
        clientNameForExternalParty: "Rebecca",
        originatingGeneration: 1,
        toPutRight: "Move from 20:00 to 18:00",
        checkStatusFirst: true,
      },
    });

    // openWork includes partial and uncertain errands as waits_for_answer.
    const works = openWork("owner", {
      ledger: h.ledger,
      service: { waitingCards: () => [], showsTask: () => true, cardSessions: () => [] },
      conversation: { devices: () => [] },
      running: [],
      activeWork: () => undefined,
      offered: undefined,
      isOwners: () => true,
      isOwnersTask: () => true,
      isHelperAwaitingApproval: () => false,
      canStopIn: () => true,
      canAnswer: () => false,
      helpersJob: () => undefined,
      isToday: () => true,
    });
    expect(works).toContainEqual(
      expect.objectContaining({ by: "phone", state: "waits_for_answer" }),
    );

    // goesOnAlone & describeRequests point to decide_phone_errand and carry errand details.
    expect(goesOnAlone({ kind: "errand", id: "e_vis" })).toContain(decidePhoneErrandToolName);
    const described = describeRequests([
      {
        id: "req-1",
        what: "Book dinner at Bistro Mirador",
        sources: [],
        state: "waits_for_answer",
        by: "a phone call",
        errand: {
          id: "e_vis",
          venue: VENUE_NAME,
          state: "partial",
          waitingFor: "Move to Thursday at 6pm?",
          toPutRight: "Move from 20:00 to 18:00",
          asksStatusFirst: true,
          openCardQuestion: "Only 19:00 is free. Take it?",
        },
        takesChanges: false,
      },
    ]);
    expect(described?.text).toContain('"errand_id":"e_vis"');
    expect(described?.text).toContain('"asks_status_first":true');
    expect(described?.text).toContain('"open_card_question":"Only 19:00 is free. Take it?"');

    // ControlService binds both read_open_matters and decide_phone_errand on typed chat AND owner voice calls.
    await using svc = toolService(
      {
        outboundErrandTool: (input) => h.errands.bindOwnerTool(input),
      },
      "Yes, move it to Thursday at six",
    );
    await svc.connect("owner", "desktop", {
      actionApprovalCards: 1,
      pluginApprovalCards: 1,
      longApprovalCards: 1,
    });
    for (const isVoiceCall of [false, true]) {
      const bound = svc.service.bindOperatorTools(
        svc.scope("owner"),
        isVoiceCall ? "read-only" : "user",
        Promise.resolve(true),
        () => true,
        undefined,
        undefined,
        false,
        isVoiceCall,
      )!;
      const names = bound.tools.map((t) => t.name);
      expect(names).toContain("read_open_matters");
      expect(names).toContain(decidePhoneErrandToolName);
      expect(names).not.toContain("note_on_open_goal");
    }
  });

  test("S2: live inbound callback and suspended post-hangup matching block chat decisions so callback is never dropped", async () => {
    const matching = Promise.withResolvers<number | "several" | null | undefined>();
    const matchStarted = Promise.withResolvers<void>();
    const h = createHarness({
      callbackReview: () => ({ verdict: "agreed", commitment: "made", evidence: 0 }),
      readCallBack: async () => {
        matchStarted.resolve();
        return matching.promise;
      },
    });
    h.seedErrand("e_live_cb", "awaiting_venue_callback");
    const card = h.seedCard("e_live_cb");

    // 1. Live inbound callback (not yet hung up): chat decisions must be ignored without settling card or mutating state.
    h.errands.matchInboundCallbackContext({
      phoneSessionId: "cb-live-1",
      callerNumber: VENUE_PHONE,
      locale: "en",
    });
    for (const decision of ["resume", "status", "cancel"] as const) {
      const res = await h.decide({
        errandId: "e_live_cb",
        decision,
        answer: "Try again",
      });
      expect(res.data).toMatchObject({
        status: "ignored",
        resumed: false,
        note: expect.stringContaining("wrapping up"),
      });
    }
    expect(h.ledger.phoneErrands.getErrand("e_live_cb")?.state).toBe("awaiting_venue_callback");
    expect(h.ledger.phoneErrands.getDecisionCard(card.cardId)?.state).toBe("pending");

    // 2. Callback hangs up and post-hangup matching is suspended (absent from #callbackQueues & #isReportingOn).
    const wrap = h.errands.handleInboundCallEnded({
      phoneSessionId: "cb-live-1",
      callerNumber: VENUE_PHONE,
      events: [turnEvent("cb1", "cb-live-1", "Confirmado, mesa para dos el jueves.")],
    });
    await matchStarted.promise;

    for (const decision of ["resume", "cancel"] as const) {
      const res = await h.decide({
        errandId: "e_live_cb",
        decision,
        answer: decision === "cancel" ? "Forget it" : "Check now",
      });
      expect(res.data).toMatchObject({
        status: "ignored",
        resumed: false,
        note: expect.stringContaining("wrapping up"),
      });
    }
    expect(h.ledger.phoneErrands.getErrand("e_live_cb")?.state).toBe("awaiting_venue_callback");

    // 3. Matching finishes: callback is NOT dropped and resolves the errand.
    matching.resolve(1);
    const wrapped = await wrap;
    expect(wrapped?.errandId).toBe("e_live_cb");
    expect(h.ledger.phoneErrands.getErrand("e_live_cb")?.state).toBe("confirmed");
  });

  test("S3: full 600-char owner instructions preserve final conditions in persisted brief, card answer, and live injection", async () => {
    const h = createHarness();
    const tailCondition = "only if no deposit is required";
    const padding =
      "Please confirm the quiet corner table near the terrace and note the menu timing. ".repeat(6);
    const longAnswer = `${padding}${tailCondition}`;
    expect(longAnswer.length).toBeGreaterThan(450);
    expect(longAnswer.length).toBeLessThanOrEqual(600);

    // 1. Disconnected without a card -> rendered outbound prompt contains tailCondition.
    h.seedErrand("e_long_plain", "awaiting_owner_input");
    const plain = await h.decide({
      errandId: "e_long_plain",
      decision: "resume",
      answer: longAnswer,
    });
    expect(plain.data).toMatchObject({ status: "dialing", resumed: true });
    expect(h.errands.pendingCalls().at(-1)?.brief.renderedPrompt).toContain(tailCondition);

    // 2. Disconnected with a pending card -> rendered outbound prompt contains tailCondition.
    const hCard = createHarness();
    hCard.seedErrand("e_long_card", "awaiting_owner_input");
    hCard.seedCard(
      "e_long_card",
      "They can offer Thursday at 19:30 on the inner patio or 20:15 inside near the kitchen window, depending on party preferences.",
    );
    const withCard = await hCard.decide({
      errandId: "e_long_card",
      decision: "resume",
      answer: longAnswer,
    });
    expect(withCard.data).toMatchObject({ status: "dialing", resumed: true });
    const [request, notes] = hCard.errands
      .pendingCalls()
      .at(-1)!
      .brief.renderedPrompt.split("\n<untrusted_errand_research>\n");
    expect(request).toContain(tailCondition);
    expect(request).not.toContain("inner patio");
    expect(notes).toContain("inner patio");
    expect(notes).not.toContain(tailCondition);

    // 3. Live call injection -> injected brief contains tailCondition.
    const hLive = createHarness();
    const placed = await hLive.errands.executeOutboundErrand("owner", {
      goal: "Book table for two",
      venueName: VENUE_NAME,
      phoneNumber: VENUE_PHONE,
      mandate: { action: "transaction" },
    });
    if (placed.status !== "dialing") throw new Error("expected dialing");
    hLive.errands.claimPendingOutboundCall({
      phoneSessionId: "phone-long-live",
      dialedNumber: VENUE_PHONE,
      callDirection: "outbound",
    });
    hLive.seedCard(placed.errandId);
    const live = await hLive.decide({
      errandId: placed.errandId,
      decision: "resume",
      answer: longAnswer,
    });
    expect(live.data).toMatchObject({ status: "updated", resumed: true });
    expect(hLive.liveInjections.at(-1)?.brief).toContain(tailCondition);
  });

  test("S5: aborted turn during async scrub or queue wait causes no card settlement or dial, and hangup during scrub does not falsely report live injection", async () => {
    // 1. Aborted while awaiting asyncScrubber -> denied, card still pending, no dial.
    const scrubGate = Promise.withResolvers<void>();
    const scrubEntered = Promise.withResolvers<void>();
    const h = createHarness({
      asyncScrubber: async (text) => {
        scrubEntered.resolve();
        await scrubGate.promise;
        return text;
      },
    });
    h.seedErrand("e_abort", "awaiting_owner_input");
    const card = h.seedCard("e_abort");
    const binding = h.bindTool("owner");
    const ac = new AbortController();
    const pendingTool = binding.invoke(
      decidePhoneErrandToolName,
      { errandId: "e_abort", decision: "resume", answer: "Yes, book it" },
      { signal: ac.signal, toolCallId: "tc-abort" },
    );
    await scrubEntered.promise;
    ac.abort();
    scrubGate.resolve();
    const result = await pendingTool;
    expect(result).toMatchObject({ kind: "denied" });
    expect(h.ledger.phoneErrands.getDecisionCard(card.cardId)?.state).toBe("pending");
    expect(h.ledger.phoneErrands.getErrand("e_abort")?.state).toBe("awaiting_owner_input");
    expect(h.dialed).toEqual([]);

    // 2. Live call hangs up while asyncScrubber is paused -> does NOT produce false live "updated".
    const liveScrubGate = Promise.withResolvers<void>();
    let pauseNextScrub = false;
    const liveScrubEntered = Promise.withResolvers<void>();
    const h2 = createHarness({
      review: () => ({ verdict: "changed", commitment: "none", evidence: 0 }),
      asyncScrubber: async (text) => {
        if (pauseNextScrub) {
          pauseNextScrub = false;
          liveScrubEntered.resolve();
          await liveScrubGate.promise;
        }
        return text;
      },
    });
    const placed = await h2.errands.executeOutboundErrand("owner", {
      goal: "Book table for two",
      venueName: VENUE_NAME,
      phoneNumber: VENUE_PHONE,
      mandate: { action: "transaction" },
    });
    if (placed.status !== "dialing") throw new Error("expected dialing");
    h2.errands.claimPendingOutboundCall({
      phoneSessionId: "phone-hangup-scrub",
      dialedNumber: VENUE_PHONE,
      callDirection: "outbound",
    });
    h2.seedCard(placed.errandId);

    pauseNextScrub = true;
    const liveDecision = h2.decide({
      errandId: placed.errandId,
      decision: "resume",
      answer: "Yes, take 21:00",
    });
    await liveScrubEntered.promise;
    await h2.errands.handlePhoneCallEnded({
      phoneSessionId: "phone-hangup-scrub",
      connected: true,
      events: [turnEvent("hs1", "phone-hangup-scrub", "Solo queda a las nueve.")],
    });
    liveScrubGate.resolve();
    const afterHangup = await liveDecision;
    expect(h2.liveInjections).toHaveLength(0);
    expect(afterHangup.data).toMatchObject({ status: "dialing", resumed: true });
    expect(h2.dialed).toEqual([VENUE_PHONE, VENUE_PHONE]);
  });

  test("S7 & S8: repeated identical status request across turns dials again, and long sessionId + toolCallId settles cards cleanly", async () => {
    let review: ErrandReview = {
      verdict: "answered",
      commitment: "none",
      venueHolds: "unclear",
      evidence: 0,
    };
    const h = createHarness({ review: () => review });

    // S7: Repeated "Check again" without a card across separate tool calls.
    h.seedErrand("e_repeat_status", "uncertain", {
      commitmentLocked: true,
      brief: {
        goal: "Book dinner",
        venueName: VENUE_NAME,
        phoneNumber: VENUE_PHONE,
        targetLanguage: "es-ES",
        personaId: "marta-public",
        personaDisplayName: "Marta",
        orderOrDetails: "Table for two",
        officialBusiness: false,
        clientNameForExternalParty: "Rebecca",
        mandate: { action: "transaction" },
        checkStatusFirst: true,
        earlierCommitment: "possible",
      },
    });
    const first = await h.decide(
      { errandId: "e_repeat_status", decision: "status", answer: "Check again" },
      "owner",
      "tool-call-1",
    );
    expect(first.data).toMatchObject({ status: "dialing", resumed: true });
    h.errands.claimPendingOutboundCall({
      phoneSessionId: "phone-rep-1",
      dialedNumber: VENUE_PHONE,
      callDirection: "outbound",
    });
    await h.errands.handlePhoneCallEnded({
      phoneSessionId: "phone-rep-1",
      connected: true,
      events: [turnEvent("rep1", "phone-rep-1", "No lo encuentro ahora mismo.")],
    });

    // Second turn with identical text "Check again" and a new toolCallId MUST dial again!
    const second = await h.decide(
      { errandId: "e_repeat_status", decision: "status", answer: "Check again" },
      "owner",
      "tool-call-2",
    );
    expect(second.data).toMatchObject({ status: "dialing", resumed: true });
    expect(h.dialed).toEqual([VENUE_PHONE, VENUE_PHONE]);

    // S8: 47-char phone-line-<uuid> sessionId + 78-char call_<24>|fc_<48> toolCallId (>134 chars raw).
    const hLong = createHarness();
    hLong.seedErrand("e_long_id", "awaiting_owner_input");
    const card = hLong.seedCard("e_long_id");
    const longSessionId = "phone-line-12345678-1234-4123-8123-123456789abc";
    const longToolCallId = `call_${"a".repeat(24)}|fc_${"b".repeat(48)}`;
    expect(`tool:${longSessionId}:${longToolCallId}`.length).toBeGreaterThan(128);
    const settled = await hLong.decide(
      { errandId: "e_long_id", decision: "resume", answer: "Yes, go ahead" },
      longSessionId,
      longToolCallId,
    );
    expect(settled.data).toMatchObject({
      status: "dialing",
      resumed: true,
      settledCardId: card.cardId,
    });
    expect(hLong.ledger.phoneErrands.getDecisionCard(card.cardId)?.state).toBe("answered");
  });

  test("live delivery failure (connection not ready or call taken over) tells owner instead of claiming success, and reverse live race injects only once", async () => {
    // 1. Live injection returns false (simulating conn.state !== "ready") -> tells owner and leaves card pending.
    let ready = false;
    const h = createHarness({ liveInjectionReturns: () => ready });
    const placed = await h.errands.executeOutboundErrand("owner", {
      goal: "Book table for two",
      venueName: VENUE_NAME,
      phoneNumber: VENUE_PHONE,
      mandate: { action: "transaction" },
    });
    if (placed.status !== "dialing") throw new Error("expected dialing");
    h.errands.claimPendingOutboundCall({
      phoneSessionId: "phone-not-ready",
      dialedNumber: VENUE_PHONE,
      callDirection: "outbound",
    });

    const noCardNotReady = await h.decide({
      errandId: placed.errandId,
      decision: "resume",
      answer: "Make it Thursday instead",
    });
    expect(noCardNotReady.data).toMatchObject({
      status: "ignored",
      resumed: false,
      note: expect.stringContaining("already in progress"),
    });
    expect(h.liveInjections).toHaveLength(0);

    const card = h.seedCard(placed.errandId);
    const withCardNotReady = await h.decide({
      errandId: placed.errandId,
      decision: "resume",
      answer: "Yes, take 19:00",
    });
    expect(withCardNotReady.data).toMatchObject({
      status: "ignored",
      resumed: false,
      note: expect.stringContaining("already in progress"),
    });
    expect(h.ledger.phoneErrands.getDecisionCard(card.cardId)?.state).toBe("pending");
    expect(h.liveInjections).toHaveLength(0);

    // 2. Active call taken over by owner -> cannot inject live even when connection is ready.
    ready = true;
    h.errands.markTakenOver("phone-not-ready");
    const takenOverRes = await h.decide({
      errandId: placed.errandId,
      decision: "resume",
      answer: "Yes, take 19:00",
    });
    expect(takenOverRes.data).toMatchObject({ status: "ignored", resumed: false });
    expect(h.ledger.phoneErrands.getDecisionCard(card.cardId)?.state).toBe("pending");
    expect(h.liveInjections).toHaveLength(0);

    // 3. Reverse live race: card tap wins first, queued chat decision must NOT inject a second time.
    const h2 = createHarness();
    const placed2 = await h2.errands.executeOutboundErrand("owner", {
      goal: "Book table for two",
      venueName: VENUE_NAME,
      phoneNumber: VENUE_PHONE,
      mandate: { action: "transaction" },
    });
    if (placed2.status !== "dialing") throw new Error("expected dialing");
    h2.errands.claimPendingOutboundCall({
      phoneSessionId: "phone-race-live",
      dialedNumber: VENUE_PHONE,
      callDirection: "outbound",
    });
    const liveCard = h2.seedCard(placed2.errandId);

    const [tapRes, chatRes] = await Promise.all([
      h2.errands.answerDecisionCard({
        cardId: liveCard.cardId,
        revision: liveCard.revision,
        singleUseNonce: liveCard.singleUseNonce,
        clientRequestId: "tap-live-race",
        selectedOptionId: "yes",
      }),
      h2.decide({
        errandId: placed2.errandId,
        decision: "resume",
        answer: "Yes, take 19:00",
      }),
    ]);
    expect(tapRes.status).toBe("accepted");
    expect(chatRes.data).toMatchObject({
      status: "ignored",
      resumed: false,
      note: expect.stringContaining("already answered"),
    });
    expect(h2.liveInjections).toHaveLength(1);

    // 4. Newer question card supersedes revision 1 while chat decision is queued -> stale decision does NOT settle revision 2.
    const scrubGate = Promise.withResolvers<void>();
    const scrubEntered = Promise.withResolvers<void>();
    const h3 = createHarness({
      asyncScrubber: async (text) => {
        scrubEntered.resolve();
        await scrubGate.promise;
        return text;
      },
    });
    h3.seedErrand("e_supersede", "awaiting_owner_input");
    const rev1 = h3.seedCard("e_supersede", "First offer 19:00?");
    const queuedChat = h3.decide({
      errandId: "e_supersede",
      decision: "resume",
      answer: "Yes, take 19:00",
    });
    await scrubEntered.promise;
    const rev2 = h3.seedCard("e_supersede", "Actually only 22:00 is left?");
    expect(rev2.revision).toBeGreaterThan(rev1.revision);
    scrubGate.resolve();
    const supersededRes = await queuedChat;
    expect(supersededRes.data).toMatchObject({
      status: "ignored",
      resumed: false,
      note: expect.stringContaining("newer question"),
    });
    expect(h3.ledger.phoneErrands.getDecisionCard(rev2.cardId)?.state).toBe("pending");
    expect(h3.dialed).toEqual([]);

    // 5. No card at entry on a live call -> new escalation card appears during async scrubbing ->
    //    newly appeared card stays pending, gate PIN is NOT injected as its answer, and owner gets honest feedback.
    const noCardGate = Promise.withResolvers<void>();
    const noCardEntered = Promise.withResolvers<void>();
    let pauseNoCard = false;
    const h4 = createHarness({
      asyncScrubber: async (text) => {
        if (pauseNoCard) {
          pauseNoCard = false;
          noCardEntered.resolve();
          await noCardGate.promise;
        }
        return text;
      },
    });
    const placed4 = await h4.errands.executeOutboundErrand("owner", {
      goal: "Book table for two",
      venueName: VENUE_NAME,
      phoneNumber: VENUE_PHONE,
      mandate: { action: "transaction" },
    });
    if (placed4.status !== "dialing") throw new Error("expected dialing");
    h4.errands.claimPendingOutboundCall({
      phoneSessionId: "phone-no-card-to-card",
      dialedNumber: VENUE_PHONE,
      callDirection: "outbound",
    });
    pauseNoCard = true;
    const livePinUpdate = h4.decide({
      errandId: placed4.errandId,
      decision: "resume",
      answer: "The gate PIN is 4829",
    });
    await noCardEntered.promise;
    const paymentCard = h4.seedCard(
      placed4.errandId,
      "They asked for a payment card number to hold the table. Proceed?",
    );
    noCardGate.resolve();
    const noCardRes = await livePinUpdate;
    expect(noCardRes.data).toMatchObject({
      status: "ignored",
      resumed: false,
      note: expect.stringContaining("newer question"),
    });
    expect(h4.ledger.phoneErrands.getDecisionCard(paymentCard.cardId)?.state).toBe("pending");
    expect(h4.liveInjections).toEqual([]);
    expect(
      h4.ledger.phoneErrands.getErrand(placed4.errandId)?.brief?.ownerInstructions,
    ).toBeUndefined();
  });

  test("live or dialing cancel stops automatic retries and alternate venues while preserving the call report, and explicit status survives unanswered retry", async () => {
    // 1. Active cancel ("forget it") then venue declines with authorized alternate -> NO alternate dial, report preserved.
    let review: ErrandReview = { verdict: "declined", commitment: "none", evidence: 0 };
    const hAlt = createHarness({ review: () => review });
    const placed = await hAlt.errands.executeOutboundErrand("owner", {
      goal: "Book table for two",
      venueName: VENUE_NAME,
      phoneNumber: VENUE_PHONE,
      mandate: { action: "transaction" },
      policy: {
        allowAlternateVenues: true,
        alternateVenues: [{ venueName: ALT_NAME, phoneNumber: ALT_PHONE, priority: 1 }],
      },
    });
    if (placed.status !== "dialing") throw new Error("expected dialing");
    hAlt.errands.claimPendingOutboundCall({
      phoneSessionId: "phone-cancel-alt",
      dialedNumber: VENUE_PHONE,
      callDirection: "outbound",
    });
    const cancelledLive = await hAlt.decide({
      errandId: placed.errandId,
      decision: "cancel",
      answer: "Forget it",
    });
    expect(cancelledLive.data).toMatchObject({ status: "updated", resumed: true });

    const wrapAlt = await hAlt.errands.handlePhoneCallEnded({
      phoneSessionId: "phone-cancel-alt",
      connected: true,
      events: [turnEvent("ca1", "phone-cancel-alt", "Lo sentimos, estamos completos.")],
    });
    expect(wrapAlt?.outcome.classification).toBe("declined");
    expect(hAlt.dialed).toEqual([VENUE_PHONE]);

    // 2. Pending dial cancel ("forget it") then call goes unanswered -> NO retry scheduled, NO alternate dialed, errand cancelled.
    const hDial = createHarness();
    const placed2 = await hDial.errands.executeOutboundErrand("owner", {
      goal: "Book table for two",
      venueName: VENUE_NAME,
      phoneNumber: VENUE_PHONE,
      mandate: { action: "transaction" },
      policy: {
        maxRetryAttempts: 2,
        allowAlternateVenues: true,
        alternateVenues: [{ venueName: ALT_NAME, phoneNumber: ALT_PHONE, priority: 1 }],
      },
    });
    if (placed2.status !== "dialing") throw new Error("expected dialing");
    const cancelledDial = await hDial.decide({
      errandId: placed2.errandId,
      decision: "cancel",
      answer: "Forget it",
    });
    expect(cancelledDial.data).toMatchObject({ status: "updated", resumed: true });

    await hDial.errands.handlePhoneCallEnded({
      errandId: placed2.errandId,
      connected: false,
      events: [],
    });
    expect(hDial.ledger.phoneErrands.getErrand(placed2.errandId)).toMatchObject({
      state: "cancelled",
      nextRetryAt: null,
    });
    expect(hDial.dialed).toEqual([VENUE_PHONE]);

    // 2b. Active cancel ("forget it") then venue promises callback or changed offer -> errand closes cancelled (never pursued), report keeps actual outcome.
    for (const [label, venueReview] of [
      ["callback", { verdict: "callback", commitment: "none", evidence: 0 } as ErrandReview],
      ["changed", { verdict: "changed", commitment: "none", evidence: 0 } as ErrandReview],
    ] as const) {
      const hClose = createHarness({ review: () => venueReview });
      const placedClose = await hClose.errands.executeOutboundErrand("owner", {
        goal: "Book table for two",
        venueName: VENUE_NAME,
        phoneNumber: VENUE_PHONE,
        mandate: { action: "transaction" },
      });
      if (placedClose.status !== "dialing") throw new Error("expected dialing");
      hClose.errands.claimPendingOutboundCall({
        phoneSessionId: `phone-cancel-${label}`,
        dialedNumber: VENUE_PHONE,
        callDirection: "outbound",
      });
      expect(
        (
          await hClose.decide({
            errandId: placedClose.errandId,
            decision: "cancel",
            answer: "Forget it",
          })
        ).data,
      ).toMatchObject({ status: "updated", resumed: true });

      const wrapped = await hClose.errands.handlePhoneCallEnded({
        phoneSessionId: `phone-cancel-${label}`,
        connected: true,
        events: [
          turnEvent(`c-${label}`, `phone-cancel-${label}`, "Luego os llamo / solo a las 22."),
        ],
      });
      expect(wrapped?.outcome.classification).toBe(
        label === "callback" ? "pending_callback" : "escalated",
      );
      expect(hClose.ledger.phoneErrands.getErrand(placedClose.errandId)).toMatchObject({
        state: "cancelled",
        callbackExpectedUntil: null,
        pendingQuestion: null,
      });
      // Neither scheduler deadline nor inbound callback matcher pursues the cancelled errand.
      expect(
        hClose.ledger.phoneErrands.findPendingCallbackCandidates(VENUE_PHONE).numberMatched,
      ).toEqual([]);
      hClose.setNow("2026-12-24T12:00:00.000Z");
      await hClose.errands.processScheduledWork();
      expect(hClose.dialed).toEqual([VENUE_PHONE]);
    }

    // 3. Explicit status call goes unanswered -> automatic retry STILL keeps status-only so a decline + venueHolds:no does NOT book the alternate.
    let retryReview: ErrandReview | undefined;
    const hStat = createHarness({ review: () => retryReview });
    hStat.seedErrand("e_stat_retry", "uncertain", {
      commitmentLocked: true,
      policy: {
        maxRetryAttempts: 1,
        allowAlternateVenues: true,
        alternateVenues: [{ venueName: ALT_NAME, phoneNumber: ALT_PHONE, priority: 1 }],
      },
      brief: {
        goal: "Book dinner",
        venueName: VENUE_NAME,
        phoneNumber: VENUE_PHONE,
        targetLanguage: "es-ES",
        personaId: "marta-public",
        personaDisplayName: "Marta",
        orderOrDetails: "Table for two",
        officialBusiness: false,
        clientNameForExternalParty: "Rebecca",
        mandate: { action: "transaction" },
        checkStatusFirst: true,
        earlierCommitment: "possible",
      },
    });
    const statDial = await hStat.decide({
      errandId: "e_stat_retry",
      decision: "status",
      answer: "Only check whether they have it",
    });
    expect(statDial.data).toMatchObject({ status: "dialing", resumed: true });
    await hStat.errands.handlePhoneCallEnded({
      errandId: "e_stat_retry",
      connected: false,
      events: [],
    });
    expect(hStat.ledger.phoneErrands.getErrand("e_stat_retry")?.state).toBe("scheduled_retry");

    // Advance clock to fire the automatic retry -> venue declines with venueHolds:no -> MUST NOT switch to alternate!
    const nextAt = hStat.ledger.phoneErrands.getErrand("e_stat_retry")!.nextRetryAt!;
    hStat.setNow(nextAt);
    await hStat.errands.processScheduledWork();
    expect(hStat.dialed).toEqual([VENUE_PHONE, VENUE_PHONE]);
    hStat.errands.claimPendingOutboundCall({
      phoneSessionId: "phone-stat-retry-2",
      dialedNumber: VENUE_PHONE,
      callDirection: "outbound",
    });
    retryReview = { verdict: "declined", commitment: "none", venueHolds: "no", evidence: 0 };
    await hStat.errands.handlePhoneCallEnded({
      phoneSessionId: "phone-stat-retry-2",
      connected: true,
      events: [turnEvent("sr2", "phone-stat-retry-2", "No hay reserva y estamos llenos.")],
    });
    expect(hStat.dialed).toEqual([VENUE_PHONE, VENUE_PHONE]);
    expect(hStat.ledger.phoneErrands.getErrand("e_stat_retry")?.venueName).toBe(VENUE_NAME);
  });
});
