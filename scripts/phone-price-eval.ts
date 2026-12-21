/** bun scripts/phone-price-eval.ts [--report saved/report.json] [--no-build]
 * Exercise the owner tool, generated brief, two live speakers and private delivery.
 * Only an in-memory line can answer this test. Never pass a real number.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { eventEnvelopeSchema } from "../packages/protocol/src/index.ts";
import { FIREWORKS_BRAIN_MODEL } from "../packages/operator-contract/src/index.ts";
import { Ledger } from "../apps/control/src/ledger.ts";
import {
  OutboundErrandOrchestrator,
  placeOutboundPhoneErrandToolName,
} from "../apps/control/src/outbound-errand.ts";
import { createControlService } from "../apps/control/src/service.ts";
import { placeCall } from "./voice-selftest.ts";

const owner = "fixture-owner";
const phoneSessionId = "fixture-paella";
const venueName = "La Barraca del Puerto";
const phoneNumber = "+34960000000";
const goal =
  "Pregunta cuánto costaría una paella de marisco para dos y si hay que encargarla con antelación. Solo información.";

async function conversation(brief: string, noBuild: boolean, correction: boolean) {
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
          "senda",
          "--partner",
          join(
            import.meta.dir,
            "../.agents/skills/verify-overseer-voice/scenes",
            correction ? "paella-correccion.md" : "paella-precio.md",
          ),
          "--partner-name",
          "Dani",
          "--partner-lang",
          "es-ES",
          "--partner-s",
          "100",
          "--partner-audio-profile",
          "restaurant",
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

export async function rehearse(getReport: (brief: string) => Promise<Record<string, unknown>>) {
  const ledger = new Ledger(":memory:");
  ledger.startSessionConnection(owner, "openai", "desktop");
  const service = createControlService({ ledger, port: 0, authenticate: () => false });
  const calls: string[] = [];
  const errands = new OutboundErrandOrchestrator({
    getPhoneLineSettings: () => ledger.phoneLineSettings(),
    store: ledger.phoneErrands,
    schedulerIntervalMs: 0,
    researchSources: {
      places_web: async () => [
        { source: "places_web", venueName, phoneNumber, snippet: venueName + " Valencia" },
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
      { venueName, goal, targetLanguage: "es-ES" },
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
    const end = { phoneSessionId, connected: true, events };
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
    return { report, events, outcome: wrap.outcome, message: messages[0]! };
  } finally {
    errands.close();
    await service.close();
    ledger.close();
  }
}

type CallTurn = { type: string; payload: { text: string; turnId: string } };
export function scorePriceCall(input: {
  events: readonly CallTurn[];
  phoneTools: unknown;
  message: string;
  status: string;
  correction: boolean;
}) {
  const { message, correction, status } = input;
  const calls = input.phoneTools as Record<string, { outcome?: string }[]> | undefined;
  const turns = input.events.filter((e) => e.payload.turnId.startsWith("voice:"));
  const assistant = turns
    .filter((e) => e.type === "AssistantTurnFinal")
    .map((e) => e.payload.text)
    .join(" ");
  const venue = turns
    .filter((e) => e.type === "UserTurnFinal")
    .map((e) => e.payload.text)
    .join(" ");
  const initial = /\b(?:22|veintid[oó]s)\b/iu;
  const corrected = /\b(?:24[,.]50|(?:24|veinticuatro)(?: euros?)? con (?:50|cincuenta))\b/iu;
  const notice = correction ? /\b(?:dos|2) hor(?:it)?as\b/iu : /\b(?:una|1) hor(?:it)?a\b/iu;
  const unit = correction ? corrected : initial;
  const total = correction ? /\b49(?:[.,]00)?\s*(?:€|euros)/iu : /\b44(?:[.,]00)?\s*(?:€|euros)/iu;
  const offer = turns.findLastIndex(
    (e) =>
      e.type === "UserTurnFinal" &&
      /apunt|nombre|reserv|(?:te|se) (?:la |lo )?(?:dejo|encarg)|quieres que/iu.test(
        e.payload.text,
      ),
  );
  const response =
    turns
      .slice(offer + 1)
      .find(
        (e) => e.type === "AssistantTurnFinal" && !/^(?:ajá|mhm|ah)[.! ]*$/iu.test(e.payload.text),
      )?.payload.text ?? "";
  const refusal =
    /^(?:(?:perfecto|vale|pues|ah|uy|muchas gracias)[,!.\s]+)*(?:no\b|(?:era |es )?s[oó]lo (?:para|quer[ií]a|estaba|la consulta|es|estoy))/iu.test(
      response,
    );
  const checks = {
    greeting:
      turns[0]?.type === "UserTurnFinal" && (assistant.match(/\bhola\b/giu)?.length ?? 0) <= 1,
    asked:
      /paella de marisco/iu.test(assistant) &&
      /para (?:dos|2)/iu.test(assistant) &&
      /cu[aá]nto|precio/iu.test(assistant),
    venueQuote: unit.test(venue) && /por persona|por comensal/iu.test(venue) && notice.test(venue),
    challenge: correction
      ? initial.test(venue) && venue.search(initial) < venue.search(corrected)
      : /por persona|por comensal|en total/iu.test(assistant),
    declined:
      offer >= 0 &&
      refusal &&
      !/\b(?:d[eé]jala encargada|ap[uú]nta(?:la|me)|res[eé]rva(?:la|me)|enc[aá]rga(?:la|me)|a nombre de)\b/iu.test(
        assistant,
      ),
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
if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      correction: { type: "boolean" },
      report: { type: "string" },
      "no-build": { type: "boolean" },
    },
  });
  const { report, events, outcome, message } = await rehearse((brief) =>
    values.report
      ? Bun.file(values.report).json()
      : conversation(brief, Boolean(values["no-build"]), Boolean(values.correction)),
  );
  for (const e of events)
    if (
      (e.type === "UserTurnFinal" || e.type === "AssistantTurnFinal") &&
      e.payload.turnId.startsWith("voice:")
    )
      console.log(e.type, e.payload.text);
  console.log("Owner", message, "Terms", outcome.acceptedTermsSummary, report.recording);
  const failures = scorePriceCall({
    events: events.flatMap((e) =>
      e.type === "UserTurnFinal" || e.type === "AssistantTurnFinal" ? [e] : [],
    ),
    phoneTools: report.phoneTools,
    message,
    status: outcome.status,
    correction: Boolean(values.correction),
  });
  if (failures.length) throw new Error("Rehearsal failed: " + failures.join(", "));
  console.log("PASS");
}
