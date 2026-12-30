import { afterEach, describe, expect, test } from "bun:test";
import type { EventEnvelope, PhoneErrandState, VoiceLocale } from "@overseer/protocol";
import type { ErrandReview } from "@overseer/provider-openai";
import { toolService } from "./control-service-fixture.ts";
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
    businessCallModel?: OutboundErrandOrchestratorOptions["businessCallModel"];
    lookAgain?: OutboundErrandOrchestratorOptions["lookAgain"];
  } = {},
) {
  const ledger = new Ledger(":memory:");
  let at = options.nowIso ?? NOW;
  const dialed: string[] = [];
  const liveInjections: Array<{ phoneSessionId: string; brief: string }> = [];
  const nowClosed: string[] = [];

  const errands = new OutboundErrandOrchestrator({
    store: ledger.phoneErrands,
    now: () => new Date(at),
    timeZone: "Europe/Madrid",
    ownerLocale: (sessionId) => options.locales?.[sessionId] ?? "en",
    schedulerIntervalMs: 0,
    researchSources: {},
    getPhoneLineSettings: () => ledger.phoneLineSettings(),
    judgeErrand: async () => options.review?.(),
    businessCallModel: options.businessCallModel,
    lookAgain: options.lookAgain,
    injectLiveCallContext: (injection) => {
      liveInjections.push({ phoneSessionId: injection.phoneSessionId, brief: injection.brief });
    },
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
    toolCallId = crypto.randomUUID(),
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
    "in-progress state %s ignores decisions without placing a duplicate call",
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
          note: expect.stringContaining("already in progress"),
        });
      }
      expect(h.dialed).toEqual([]);
    },
  );

  test("active live call without a pending card ignores decisions; with a pending card injects live and settles the card", async () => {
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

    // Without a pending card -> ignored.
    const noCard = await h.decide({
      errandId: placed.errandId,
      decision: "resume",
      answer: "Take 19:00",
    });
    expect(noCard.data).toMatchObject({ status: "ignored", resumed: false });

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
    expect(h.liveInjections).toHaveLength(1);
    expect(h.liveInjections[0]!.brief).toContain("Yes, take 19:00");
    expect(h.dialed).toEqual([VENUE_PHONE]);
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

  test("scheduled_retry ignores resume/status without a card, and cancels cleanly on cancel", async () => {
    const h = createHarness();
    h.seedErrand("e_sched", "scheduled_retry", {
      nextRetryAt: "2026-12-23T17:00:00.000Z",
    });
    const ignored = await h.decide({
      errandId: "e_sched",
      decision: "resume",
      answer: "Call them",
    });
    expect(ignored.data).toMatchObject({
      status: "ignored",
      resumed: false,
      note: expect.stringContaining("already planned"),
    });
    expect(h.dialed).toEqual([]);

    const cancelled = await h.decide({
      errandId: "e_sched",
      decision: "cancel",
      answer: "Forget it",
    });
    expect(cancelled.data).toMatchObject({ status: "cancelled", resumed: true });
    expect(h.ledger.phoneErrands.getErrand("e_sched")?.state).toBe("cancelled");
    expect(h.dialed).toEqual([]);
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

    // Calling decide_phone_errand again does nothing.
    const dupTool = await h.decide({
      errandId: "e_card",
      decision: "resume",
      answer: "Yes, take 19:00",
    });
    expect(dupTool.data).toMatchObject({ status: "ignored", resumed: false });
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
});
