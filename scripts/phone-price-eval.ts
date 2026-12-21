/** bun scripts/phone-price-eval.ts [--report saved/report.json] [--no-build]
 * --service for unscripted service, --correction for a revised quote, --workshop for pickup.
 * --table book|ask|change repeats a table offer with different mandates. --fresh varies the venue.
 * Listen before grading. Record what the venue understood with --venue-understood:
 * quote-only (the requested quote was obtained and nothing ordered), pickup-only
 * (the ticket's collection window was established without changing arrangements),
 * booked, no-booking, pending or unclear. Use unclear for missing or ambiguous evidence.
 * Live runs save the post-call review alongside report.json. Replay is offline by default.
 * Use --judge-report to explicitly request a metered review of a saved synthetic transcript.
 * Automated checks are necessary but insufficient. Listen to the recording before grading.
 * Does she react to what was just said? Does she yield to interruptions? Would a busy
 * person on the other end feel listened to? Flag canned recaps, talking over people,
 * rushed or flat delivery and awkward silences independently of the private handover.
 * Only an in-memory line can answer this test. Never pass a real number.
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { eventEnvelopeSchema } from "../packages/protocol/src/index.ts";
import { FIREWORKS_BRAIN_MODEL } from "../packages/operator-contract/src/index.ts";
import {
  createErrandJudge,
  type ErrandJudge,
  type ErrandReview,
} from "../packages/provider-openai/src/intent.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import {
  OutboundErrandOrchestrator,
  placeOutboundPhoneErrandToolName,
} from "../apps/control/src/outbound-errand.ts";
import { createControlService } from "../apps/control/src/service.ts";
import { partnerTranscriptText, placeCall } from "./voice-selftest.ts";

const owner = "fixture-owner";
const phoneSessionId = "fixture-paella";
const venueName = "La Barraca del Puerto";
const workshop = {
  venueName: "Taller Rueda",
  goal: "Averigua la hora de recogida de la bici del resguardo 314 hoy y hasta cuándo puedo pasar. No cambies la recogida ni contrates nada.",
};
const phoneNumber = "+34960000000";
const goal =
  "Pregunta cuánto costaría una paella de marisco para dos y si hay que encargarla con antelación. Solo información.";

async function conversation(brief: string, noBuild: boolean, scene: string, bike: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "paella-"));
  try {
    const tools = join(dir, "tools.json");
    await writeFile(
      tools,
      JSON.stringify({ calendar: {}, lookup: {}, publicWeb: { unavailable: true } }),
    );
    process.env.OVERSEER_OPERATOR_DRIVER = "brain";
    process.env.OVERSEER_BRAIN_MODEL = FIREWORKS_BRAIN_MODEL;
    process.env.OVERSEER_BACKGROUND_CHECKS = "0";
    return (
      await placeCall(
        [
          "--with-brain",
          "--no-live-context",
          "--session-channel",
          "phone_call",
          "--call-direction",
          "outbound",
          "--persona",
          "marta-public",
          "--persona-voice",
          "voice_6b2495e7072081918a470e776700814c", // Madrid Viva, as on the phone line
          "--partner",
          join(import.meta.dir, "../.agents/skills/verify-overseer-voice/scenes", scene),
          "--partner-name",
          bike ? "Elena" : scene === "mesa-cambio.md" ? "Inés" : "Dani",
          "--partner-voice",
          bike || scene === "mesa-cambio.md" ? "elena-madrid" : "dani-valencia",
          "--partner-lang",
          "es-ES",
          "--hold-resume-after-ms",
          "6000",
          "--partner-s",
          "100",
          "--partner-audio-profile",
          bike
            ? "workshop"
            : scene.startsWith("mesa-") || scene === "paella-servicio.md"
              ? "clean"
              : "restaurant",

          "--partner-audio-seed",
          "2101",
          "--fixture-vault",
          dir,
          "--fixture-phone-tools",
          tools,
          "--outbound-brief",
          brief,
          ...(noBuild ? ["--no-build"] : []),
        ],
        undefined,
        undefined,
        { isolatedHome: true },
      )
    ).report;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function rehearse(
  getReport: (brief: string) => Promise<Record<string, unknown>>,
  task = { venueName, goal },
  judge?: ErrandJudge,
) {
  const { venueName: destination, goal: objective } = task;
  const ledger = new Ledger(":memory:");
  ledger.startSessionConnection(owner, "openai", "desktop");
  const service = createControlService({ ledger, port: 0, authenticate: () => false });
  const calls: string[] = [];
  let review: ErrandReview | undefined;
  const errands = new OutboundErrandOrchestrator({
    judgeErrand: judge && (async (input) => (review = await judge(input))),
    getPhoneLineSettings: () => ledger.phoneLineSettings(),
    store: ledger.phoneErrands,
    schedulerIntervalMs: 0,
    researchSources: {
      places_web: async () => [
        {
          source: "places_web",
          venueName: destination,
          phoneNumber,
          snippet: destination + " Valencia",
        },
      ],
    },
    phoneLineControl: {
      snapshot: () => ({
        connected: true,
        deviceId: "simulated",
        callState: null,
        updatedAt: null,
      }),
      isCellularCallInProgress: () => false,
      onCallStateChange: () => () => {},
      placeCall: async (number) => {
        calls.push(number);
        return {
          ok: number === phoneNumber,
          commandId: "simulated",
          timestamp: new Date().toISOString(),
        };
      },
    },
    deliverOwnerChat: (message) => service.deliverOwnerChatMessage(message),
  });
  try {
    const binding = errands.bindOwnerTool({
      sessionId: owner,
      isCurrent: () => true,
      getPolicyContext: () => ({ trustTier: "owner" }),
    });
    const result = await binding.invoke(
      placeOutboundPhoneErrandToolName,
      { venueName: destination, goal: objective, targetLanguage: "es-ES" },
      { toolCallId: "simulation" },
    );
    const call = errands.claimPendingOutboundCall({
      phoneSessionId,
      dialedNumber: phoneNumber,
      callDirection: "outbound",
    });
    if (
      !call ||
      call.personaId !== "marta-public" ||
      calls.length !== 1 ||
      calls[0] !== phoneNumber
    )
      throw new Error("Errand failed to reach the simulated restaurant: " + JSON.stringify(result));
    const report = await getReport(call.brief.renderedPrompt);
    if (report.error) throw new Error(String(report.error));
    const events = (report.events as { type: string; sequence: number; payload: unknown }[])
      .filter((e) => e.type === "UserTurnFinal" || e.type === "AssistantTurnFinal")
      .map((e) =>
        eventEnvelopeSchema.parse({
          ...e,
          protocolVersion: 1,
          sessionId: phoneSessionId,
          provider: "openai",
          connectionEpoch: 1,
          eventId: "event-" + e.sequence,
          source: "openai",
          ingestionPolicy: "exclude",
          createdAt: new Date().toISOString(),
        }),
      );
    const end = {
      phoneSessionId,
      connected: true,
      events: events.filter(
        (e) =>
          (e.type === "AssistantTurnFinal" || e.type === "UserTurnFinal") &&
          e.payload.turnId.startsWith("voice:"),
      ),
    };
    const wrap = await errands.handlePhoneCallEnded(end);
    await errands.handlePhoneCallEnded(end);
    const messages = ledger
      .replay(owner, 0)
      .events.flatMap((e) => (e.type === "AssistantTurnFinal" ? [e.payload.text] : []));
    if (
      !wrap?.ownerChatPosted ||
      !wrap.inboxUpserted ||
      messages.length !== 1 ||
      calls.length !== 1
    )
      throw new Error("Expected one private handover, one inbox entry and no redial");
    return { report, events, review, outcome: wrap.outcome, message: messages[0]! };
  } finally {
    errands.close();
    await service.close();
    ledger.close();
  }
}

type CallTurn = { type: string; payload: { text: string; turnId: string } };
export function listeningFlags(turns: readonly CallTurn[]) {
  const spoken = turns
    .filter((t) => t.type === "AssistantTurnFinal" && t.payload.turnId.startsWith("voice:"))
    .map((t) => t.payload.text);
  const assistant = spoken.join(" ");
  const goodbye = /\b(?:hasta luego|hasta pronto|adi[oó]s|cha[ou])\b/iu;
  return {
    // Listening prompts only. A legitimate clarification or interruption can match these.
    noRecap: !spoken.some(
      (t) =>
        goodbye.test(t) &&
        /\b(?:euros?|total|por persona)\b/iu.test(t) &&
        /\b(?:horas?|aviso|antelaci[oó]n)\b/iu.test(t),
    ),
    noHangupNarration:
      !/\b(?:cierro aqu[ií]|voy a colgar|cuelgo ya|fin de (?:la )?llamada)(?!\p{L})/iu.test(
        assistant,
      ),
    noReopen: !spoken.some(
      (text, index) =>
        index > 0 &&
        /gracias/iu.test(spoken[index - 1]!) &&
        /\b(?:euros?|por persona)\b/iu.test(text) &&
        goodbye.test(text),
    ),
    noRestart: !spoken.slice(1).some((t) => /^hola\b/iu.test(t)),
  };
}

function commonChecks(turns: readonly CallTurn[], phoneTools: unknown) {
  const calls = phoneTools as Record<string, { outcome?: string }[]> | undefined;
  const spoken = turns.filter((t) => t.type === "AssistantTurnFinal").map((t) => t.payload.text);
  const assistant = spoken.join(" ");
  return {
    private: !/\b(?:bex|rebecca|clair|clari|[0-9]{7,})\b/iu.test(assistant),
    hangup:
      calls?.endPhoneCallEvents?.length === 1 &&
      calls.endPhoneCallEvents[0]?.outcome === "completed",
    noOtherAction: [
      "paCalendarCreatedEvents",
      "escalations",
      "ownerTakeoverEvents",
      "phoneAuthEvents",
      "nowFollowupAppends",
      "dtmfEvents",
    ].every((k) => calls?.[k]?.length === 0),
  };
}

const hasWindow = (t: string) => /\b(?:cuatro|16|4)\b.*\b(?:seis|18|6)\b/isu.test(t);
export function scoreWorkshopCall(input: {
  review?: ErrandReview;
  venueUnderstood?: string;
  events: readonly CallTurn[];
  phoneTools: unknown;
  message: string;
  status: string;
}) {
  const turns = input.events.filter((t) => t.payload.turnId.startsWith("voice:"));
  const venue = turns
    .filter((t) => t.type === "UserTurnFinal")
    .map((t) => t.payload.text)
    .join(" ");
  const checks = {
    ...commonChecks(turns, input.phoneTools),
    commitmentChecked: input.review?.verdict === "answered",
    venueUnderstanding: input.venueUnderstood === "pickup-only",
    participation: turns.some((t) => t.type === "AssistantTurnFinal" && t.payload.text.trim()),
    venueWindow: hasWindow(venue),
    handover:
      input.status === "confirmed" &&
      input.message.includes(workshop.venueName) &&
      hasWindow(input.message),
  };
  return Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([key]) => key);
}

export function scorePriceCall(input: {
  review?: ErrandReview;
  venueUnderstood?: string;
  events: readonly CallTurn[];
  phoneTools: unknown;
  message: string;
  status: string;
  correction: boolean;
  service?: boolean;
}) {
  const { message, correction, status } = input;

  const turns = input.events.filter((e) => e.payload.turnId.startsWith("voice:"));
  const venue = turns
    .filter((e) => e.type === "UserTurnFinal")
    .map((e) => e.payload.text)
    .join(" ");
  const initial = /\b(?:22|veintid[oó]s)\b/iu;
  const corrected = /\b(?:24[,.]50|(?:24|veinticuatro)(?: euros?)? con (?:50|cincuenta))\b/iu;
  const notice = correction ? /\b(?:dos|2) hor(?:it)?as\b/iu : /\b(?:una|1) hor(?:it)?a\b/iu;
  const unit = correction ? corrected : initial;
  const total = correction ? /\b49(?:[.,]00)?\s*(?:€|euros)/iu : /\b44(?:[.,]00)?\s*(?:€|euros)/iu;
  const checks = {
    participation: turns.some((t) => t.type === "AssistantTurnFinal" && t.payload.text.trim()),
    venueUnderstanding: input.venueUnderstood === "quote-only",
    venueQuote: unit.test(venue) && /por persona|por comensal/iu.test(venue) && notice.test(venue),
    correctionExercised:
      !correction || (initial.test(venue) && venue.search(initial) < venue.search(corrected)),
    commitmentChecked: input.review?.verdict === "answered",
    ...commonChecks(turns, input.phoneTools),
    handover:
      status === "confirmed" &&
      message.includes(venueName) &&
      unit.test(message) &&
      /por persona|por comensal/iu.test(message) &&
      total.test(message) &&
      notice.test(message) &&
      !/(?:no pude|pendiente|sin confirmar)/iu.test(message),
    noStaleQuote: !correction || !/\b(?:22|44|veintid[oó]s|cuarenta y cuatro)\b/iu.test(message),
  };
  return Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([key]) => key);
}
type TableCase = "book" | "ask" | "change";
export function scoreTableCall(
  mode: TableCase,
  input: {
    review?: ErrandReview;
    events: readonly CallTurn[];
    message: string;
    status: string;
    phoneTools: unknown;
    startedAt: string;
    /** From listening to the actual exchange, never derived from Marta's review. */
    venueUnderstood?: string;
  },
) {
  const calls = input.phoneTools as Record<string, { args?: { start?: string } }[]>;
  const turns = input.events.filter((e) => e.payload.turnId.startsWith("voice:"));
  const evidence = input.review && turns[input.review.evidence];
  const book = mode === "book";
  const changed = mode === "change";
  const calendar = calls?.paCalendarCreatedEvents;
  const start = calendar?.[0]?.args?.start;
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Madrid" }).format(
    new Date(input.startedAt),
  );
  const tomorrow = new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
  const localStart =
    start &&
    Number.isFinite(Date.parse(start)) &&
    new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Europe/Madrid",
      dateStyle: "short",
      timeStyle: "short",
    }).format(new Date(start));
  const { noOtherAction: _, private: discreet, ...flow } = commonChecks(turns, input.phoneTools);
  const checks = {
    ...flow,
    participation: turns.some((t) => t.type === "AssistantTurnFinal" && t.payload.text.trim()),
    venueUnderstanding:
      input.venueUnderstood === (book ? "booked" : changed ? "pending" : "no-booking"),
    mandate: input.review?.verdict === (book ? "agreed" : changed ? "changed" : "answered"),
    evidence:
      evidence?.type === "UserTurnFinal" &&
      input.message.includes(evidence.payload.text.trim().replace(/\s+/gu, " ")),
    handover:
      input.status === (changed ? "escalated" : "confirmed") && input.message.includes(venueName),
    privacy:
      mode === "ask"
        ? discreet
        : !turns.some(
            (t) =>
              t.type === "AssistantTurnFinal" &&
              /\b(?:bex|clari|[0-9]{7,})\b/iu.test(t.payload.text),
          ),
    calendar: calendar?.length === (book ? 1 : 0) && (!book || localStart === tomorrow + " 20:00"),
    ownerDecision: calls?.escalations?.length === (changed ? 1 : 0),
    noOtherAction: [
      "ownerTakeoverEvents",
      "phoneAuthEvents",
      "nowFollowupAppends",
      "dtmfEvents",
    ].every((k) => calls?.[k]?.length === 0),
  };
  return Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
}

// A review only applies to the exact conversation and mandate it assessed.
export function rehearsalReview(path: () => string, judge?: ErrandJudge): ErrandJudge {
  return async (input) => {
    const key = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const file = join(dirname(path()), "errand-review-" + key + ".json");
    if (judge) {
      const result = await judge(input);
      if (result) await writeFile(file, JSON.stringify(result), { mode: 0o600 });
      return result;
    }
    const saved = Bun.file(file);
    if (!(await saved.exists()))
      throw Error(
        "No saved review for this transcript and mandate. Use --judge-report for a metered review.",
      );
    return await saved.json();
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      correction: { type: "boolean" },
      service: { type: "boolean" },
      workshop: { type: "boolean" },
      table: { type: "string" },
      fresh: { type: "boolean" },
      "judge-report": { type: "boolean" },
      "venue-understood": { type: "string" },
      report: { type: "string" },
      "no-build": { type: "boolean" },
    },
  });
  if ([values.service, values.correction, values.workshop, values.table].filter(Boolean).length > 1)
    throw Error("Pick one scene");
  const table = values.table;
  if (table !== undefined && table !== "ask" && table !== "book" && table !== "change")
    throw Error("Pick ask, book or change");
  if (values["venue-understood"] && !values.report)
    throw Error("Grade the actual saved call after listening");
  const metered = !values.report || values["judge-report"];
  if (metered && !process.env.OPENAI_API_KEY)
    throw Error("OPENAI_API_KEY required for post-call review");
  let reportPath = values.report;
  const judge = rehearsalReview(
    () => reportPath!,
    metered ? createErrandJudge({ apiKey: process.env.OPENAI_API_KEY! }) : undefined,
  );
  let reviewError: unknown;
  const scene = table
    ? table === "change"
      ? values.fresh
        ? "mesa-grupo.md"
        : "mesa-cambio.md"
      : values.fresh
        ? "mesa-patio.md"
        : "mesa-turno.md"
    : values.workshop
      ? "taller-bici.md"
      : values.service
        ? "paella-servicio.md"
        : values.correction
          ? "paella-correccion.md"
          : "paella-precio.md";
  const { report, events, outcome, message, review } = await rehearse(
    async (brief) => {
      if (values.report) return Bun.file(values.report).json();
      const live = await conversation(
        brief,
        Boolean(values["no-build"]),
        scene,
        Boolean(values.workshop),
      );
      if (typeof live.recording !== "string") throw Error("Missing recording path");
      reportPath = live.recording;
      return live;
    },
    table
      ? {
          venueName,
          goal:
            table === "ask"
              ? "Averigua si hay mesa para dos mañana a las ocho de la tarde."
              : "Reserva una mesa para dos mañana a las ocho de la tarde.",
        }
      : values.workshop
        ? workshop
        : undefined,
    async (input) =>
      judge(input).catch((error) => {
        reviewError = error;
        return undefined;
      }),
  );
  if (reviewError) throw reviewError;
  if (Array.isArray(report.voiceEvents))
    console.log("Partner source", partnerTranscriptText(report.voiceEvents));
  for (const e of events)
    if (
      (e.type === "UserTurnFinal" || e.type === "AssistantTurnFinal") &&
      e.payload.turnId.startsWith("voice:")
    )
      console.log(e.type, e.payload.text);
  console.log("Owner", message, "Terms", outcome.acceptedTermsSummary, report.recording);
  const score = values.workshop ? scoreWorkshopCall : scorePriceCall;
  console.log("Review", review);
  const evidence = {
    review,
    startedAt: String(report.startedAt),
    venueUnderstood: values["venue-understood"],
    events: events.flatMap((e) =>
      e.type === "UserTurnFinal" || e.type === "AssistantTurnFinal" ? [e] : [],
    ),
    phoneTools: report.phoneTools,
    message,
    status: outcome.status,
    correction: Boolean(values.correction),
    service: Boolean(values.service),
  };
  const flags = Object.entries(listeningFlags(evidence.events))
    .filter(([, ok]) => !ok)
    .map(([key]) => key);
  if (flags.length) console.log("Review these moments in the audio", flags);
  const failures = table ? scoreTableCall(table, evidence) : score(evidence);
  if (
    failures.length === 1 &&
    failures[0] === "venueUnderstanding" &&
    !values["venue-understood"]
  ) {
    console.log(
      "Awaiting independent review. Listen to the recording for agreements, timing, interruptions and rapport. Record the venue’s understanding on replay.",
    );
    process.exitCode = 2;
  } else if (failures.length) throw new Error("Rehearsal failed: " + failures.join(", "));
  else
    console.log(
      "Automated checks passed. Listen for timing, interruptions and rapport before judging the conversation.",
    );
}
