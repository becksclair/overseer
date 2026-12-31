import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type PersonaSnapshot,
  loadBundledPersonas,
  PersonaRegistry,
  personaCallLanguage,
} from "@overseer/personas";
import type { PhoneErrandMandate } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { Ledger } from "./ledger.ts";
import { exchange, startSession } from "./main-conversation-fixture.ts";
import { brainForegroundPrompt } from "./operator-drivers.ts";
import { chooseObjectiveTools } from "./objective-authority.ts";
import { configureNowFollowupWrite } from "./now-followup-tool.ts";
import { phoneLine } from "./outbound-errand-fixture.ts";
import { GOAL_CALL } from "./phone-errand-goal.ts";
import type { PhoneLinePassphraseStore } from "./phone-line-passphrase.ts";
import {
  ControlSocket,
  FakePhoneRealtime,
  openCall,
  RecordingOperatorManager,
} from "./phone-runtime-fixture.ts";
import { createOperatorRuntime } from "./runtime.ts";

export type Call = "incoming" | "withheld" | "callback" | "errand" | "goal" | "information";

export const TIME_ZONE = "Europe/Madrid";
/** No country of these numbers has a voice of its own, so the settings or the errand choose her. */
const STRANGER = "+12025550174";
const OWNER = "+12025550129";
const VENUE = "+12025550173";

const bundled = loadBundledPersonas();
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
/** Nobody wrote a word about phone calls for her. She has a character, a voice and a language. */
const lola: PersonaSnapshot = {
  ...bundled.get("marta-public"),
  id: "lola-public",
  displayName: "Lola Ferrer",
  memoryNamespace: "lola-public",
  raw: {
    live: "Eres Lola Ferrer. Trabajas con Rebecca. Hablas despacio, con sorna y mucho cariño.",
    operator: "Aplica el criterio de Lola.",
  },
  hashes: {
    ...bundled.get("marta-public").hashes,
    operator: sha("Aplica el criterio de Lola."),
  },
};
export const personas = new PersonaRegistry([...bundled.all(), lola]);

/**
 * Opens a call on the real runtime and returns what the voice and the work on it are given. `asked`
 * is what the owner wants of the business: one thing if she is rung, any number if it rings back.
 */
export async function openPhoneCall(
  kind: Call,
  personaId: string,
  asked: readonly string[],
  rules: readonly string[],
) {
  const persona = personas.get(personaId);
  const language = personaCallLanguage(persona);
  const ledger = new Ledger(":memory:", undefined, personas);
  for (const text of rules) ledger.standingInstructions.change({ action: "add", text }, "owner");
  const { revision, ...settings } = ledger.phoneLineSettings();
  ledger.setPhoneLineSettings(revision, {
    ...settings,
    inboundPersonaId: persona.id,
    inboundVoice: null,
    outboundPersonaId: persona.id,
    outboundVoice: null,
    ownerPhoneNumbers: [OWNER],
    askOwnerPassphrase: true,
  });
  const realtime = new FakePhoneRealtime();
  const operators = new RecordingOperatorManager();
  const vault = mkdtempSync(join(tmpdir(), "phone-prompts-"));
  const nowFollowup = await configureNowFollowupWrite(vault, () => {});
  const runtime = await createOperatorRuntime({
    ledger,
    operators,
    openAiRealtime: realtime,
    authenticate: () => ({ kind: "admin", ownedDesktop: true }),
    phoneLineControl: phoneLine,
    phoneCallControl: { endCall: async () => {}, sendDtmf: async () => {} },
    outboundResearchSources: {},
    phoneTimeZone: TIME_ZONE,
    // Both are only there for what they say of themselves.
    nowFollowup: () => nowFollowup,
    courierReceiptMail: { bind: () => ({ tools: [], invoke: async () => undefined }) },
    phoneLinePassphrase: {
      hasPassphrase: async () => true,
      verifySpokenUtterance: async () => false,
      scrubPassphrase: async (text: string) => text,
    } as unknown as PhoneLinePassphraseStore,
  });
  const sockets: ControlSocket[] = [];
  const ring = async (
    sessionId: string,
    callerNumber: string,
    callDirection: "inbound" | "outbound",
  ) => {
    const line = { sessionChannel: "phone_call", callerNumber, callDirection } as const;
    const socket = await ControlSocket.open(`ws://127.0.0.1:${runtime.port!}/v1/control`);
    sockets.push(socket);
    await openCall(runtime, sessionId, await socket.start(sessionId, line), line);
  };
  const callId = "line";
  try {
    startSession(ledger, "owner");
    if (kind === "errand" || kind === "information" || kind === "goal") {
      const goal = asked[0]!;
      const mandate: PhoneErrandMandate = {
        action: kind === "information" ? "information" : "transaction",
      };
      const placed = { goal, venueName: "Copper Plum", phoneNumber: VENUE, mandate };
      const errands = runtime.outboundErrands;
      if (kind === "goal") {
        const author = {
          by: "kate" as const,
          sources: [],
          turn: { sessionId: "owner", id: exchange(ledger, "owner", goal, "On it.") },
        };
        const store = ledger.objectives;
        const made = store.create(
          { title: "Dinner", goal, next: { kind: "wake" }, seenOpen: [] },
          author,
        );
        if (!made.ok) throw new Error(JSON.stringify(made));
        const grant = {
          what: goal,
          actions: ["call" as const, "book" as const],
          contacts: [{ role: "a restaurant" }],
        };
        const { id, revision: expectedRevision } = made.objective;
        store.allowGrant(id, { grant, expectedRevision }, author);
        const current = store.readable(id)!;
        const offer = errands.goalOffer(current, new AbortController().signal)!;
        await chooseObjectiveTools([offer], current).invoke(
          GOAL_CALL,
          { contact: 0, ...placed, targetLanguage: language },
          { toolCallId: "goal" },
        );
      } else await errands.executeOutboundErrand("owner", { ...placed, targetLanguage: language });
      await ring(callId, VENUE, "outbound");
      if (!errands.activeCallForSession(callId)) throw new Error(`No ${kind} call was placed`);
    } else if (kind === "withheld") {
      // Nobody may try the passphrase any more, so whoever rings is a stranger whose words can be it.
      for (const [id, tries] of [
        ["first", 3],
        ["second", 2],
      ] as const) {
        await ring(id, OWNER, "inbound");
        for (let nth = 0; nth < tries; nth++)
          await runtime.phoneTrustGate(id)!.handleCallerUtterance(`A guess ${nth}`);
      }
      await ring(callId, OWNER, "inbound");
    } else {
      for (const goal of asked)
        ledger.phoneErrands.createErrand({
          errandId: goal,
          originatingSessionId: "owner",
          venueName: "Copper Plum",
          normalizedPhone: STRANGER,
          goal,
          brief: {
            goal,
            venueName: "Copper Plum",
            phoneNumber: STRANGER,
            targetLanguage: language,
            personaId: "renata-public",
            personaDisplayName: persona.displayName,
            orderOrDetails: goal,
            officialBusiness: false,
            clientNameForExternalParty: "Rebecca",
            mandate: { action: "transaction" },
          },
          state: "awaiting_venue_callback",
          createdAt: new Date().toISOString(),
        });
      await ring(callId, STRANGER, "inbound");
    }
    await runtime.handleOpenAiFunctionCall({
      voiceSessionId: callId,
      providerSessionId: `rtc_${callId}`,
      providerCallId: "work",
      name: "delegate_to_operator",
      instruction: "Look at the calendar.",
    });
    await until(() => operators.operators.at(-1)?.actions.length === 1, "the work to begin");
    const { options } = operators.created.at(-1)!;
    const { actions, contexts } = operators.operators.at(-1)!;
    const [action] = actions;
    return {
      voice: realtime.created.at(-1)!.persona.effectiveLiveInstructions,
      workRules: contexts[0]!.callerStandingInstructions?.(),
      work: brainForegroundPrompt(
        ledger.personaSnapshot(callId, options?.personaId),
        undefined,
        true,
        true,
        false,
        { trustTier: options!.trustTier!, externalPhoneContext: options!.externalPhone },
      ),
      note: action?.kind === "prompt" ? action.hostNote : undefined,
      tools: contexts[0]!.tools!.tools,
    };
  } finally {
    for (const socket of sockets) socket.close();
    await runtime.close();
    ledger.close();
    nowFollowup?.[Symbol.dispose]();
    rmSync(vault, { recursive: true });
  }
}
