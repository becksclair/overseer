import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
  REDACTED_PASSPHRASE_MARKER,
  type PhoneAuthState,
  type TrustTier,
} from "@overseer/protocol";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import type { FunctionCall } from "@overseer/provider-openai";
import type { AnalysisBrainFactory } from "./analysis-mode.ts";
import type { CameraSessions } from "./camera-sessions.ts";
import { clearRuntimeSecrets, sanitize as sanitizeDiagnostics } from "./diagnostic-sanitize.ts";
import { bindOwnerEscalationTool } from "./phone-escalation-tool.ts";
import { buildFallbackConstraints } from "./outbound-errand.ts";
import { settlesOn } from "./outbound-errand-fixture.ts";
import { Ledger } from "./ledger.ts";
import { WITHOUT_VOICE } from "./main-conversation-fixture.ts";
import { exchange, startSession } from "./main-conversation-fixture.ts";
import {
  appendNowFollowupToolName,
  configureNowFollowupWrite,
  NOW_FOLLOWUP_NOTE_PATH,
} from "./now-followup-tool.ts";
import {
  configureObsidianRead,
  obsidianFindNotesToolName,
  obsidianReadNoteToolName,
} from "./obsidian-read.ts";
import { PROCEDURE_DISCOVERY_PROMPT } from "./learning/discovery.ts";
import { OWN_NODE_REPL_GUIDANCE } from "./node-repl-worker.ts";
import {
  BRAIN_PROJECT_ID,
  brainForegroundPrompt,
  pluginDiscoveryPrompt,
} from "./operator-drivers.ts";
import {
  configurePersonalReferenceRead,
  PERSONAL_REFERENCE_NOTE_PATH,
  readPersonalReferenceToolName,
} from "./personal-reference-tool.ts";
import {
  createPersonalLookupSubagent,
  createPhoneSafeObsidianBinding,
  lookupPersonalContextToolName,
  type PersonalLookupRunner,
} from "./personal-lookup-subagent.ts";
import { AFTER_CALL_WITH_OTHERS } from "./phone-call-tools.ts";
import { paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";
import type { OwnerPhoneEscalation } from "./phone-escalation-tool.ts";
import { PhoneLinePassphraseStore } from "./phone-line-passphrase.ts";
import {
  createFixtureLookupRunner,
  createFixtureLookupSources,
  createFixturePhoneCalendarBinding,
  type PhoneToolsFixture,
} from "./phone-selftest-fixture.ts";
import { createPublicWebVerifyBinding, type WebAddresses } from "./public-web-verify.ts";
import { createOperatorRuntime, type OperatorRuntimeOptions } from "./runtime.ts";
import { bundledPortablePluginRoots } from "./portable-plugins.ts";
import {
  RecordingOperatorManager,
  ControlSocket,
  FakePhoneRealtime,
  openCall,
  toolDefinition,
  putPhoneLineSettings,
  settledTurn,
  toolNames,
  SKYPHONE_SKILLS,
} from "./phone-runtime-fixture.ts";
import { OPERATOR_MODEL } from "./runtime-fixture.ts";
import { until } from "@overseer/test-support";
import { inBothLanes } from "./test-support.ts";

const OWNER_NUMBER = "+34669910242";
const PUBLIC_CALLER_NUMBER = "+34600111222";
const PASSPHRASE = "Correct Horse Battery Staple 42";
const TEST_IBAN = "ES91 2100 0418 4502 0005 1332";
afterEach(() => {
  clearRuntimeSecrets();
});

type SessionInstructionUpdate = {
  voiceSessionId: string;
  content: string;
  options?: { assistantName?: string; language?: string };
};
type DialogueScrub = {
  voiceSessionId: string;
  startMs: number;
  scrubbedText: string;
};

class FakeRealtime extends FakePhoneRealtime {
  readonly instructions: SessionInstructionUpdate[] = [];
  readonly dialogueScrubs: DialogueScrub[] = [];

  updateSessionInstructions(
    voiceSessionId: string,
    content: string,
    options?: { assistantName?: string; language?: string },
  ): boolean {
    this.instructions.push({
      voiceSessionId,
      content,
      ...(options ? { options } : {}),
    });
    return true;
  }

  scrubDialogueTurn(voiceSessionId: string, startMs: number, scrubbedText: string): boolean {
    this.dialogueScrubs.push({ voiceSessionId, startMs, scrubbedText });
    return true;
  }
}

async function openPhoneSession(
  fixture: Awaited<ReturnType<typeof createWave1Fixture>>,
  sessionId: string,
  {
    type = "start",
    ...extra
  }: {
    type?: "start" | "resume";
    sessionChannel?: "standard" | "phone_call";
    callerNumber?: string | null;
    callDirection?: "inbound" | "outbound";
    outboundBrief?: string;
  } = {},
) {
  const socket = await ControlSocket.open(`ws://127.0.0.1:${fixture.runtime.port!}/v1/control`);
  socket.send({
    type,
    sessionId,
    provider: "openai",
    owner: "desktop",
    ...extra,
  });
  await until(
    () =>
      socket.messages.some(
        (message) => message.type === "session" && message.sessionId === sessionId,
      ),
    `session start ${sessionId}`,
  );
  const frame = socket.messages.find(
    (message) => message.type === "session" && message.sessionId === sessionId,
  )!;
  const connectionEpoch = frame.connectionEpoch;
  if (typeof connectionEpoch !== "number") {
    throw new Error(`Missing connection epoch for ${sessionId}`);
  }
  await openCall(fixture.runtime, sessionId, connectionEpoch, extra);
  return {
    socket,
    connectionEpoch,
    frame,
    providerSessionId: `rtc_${sessionId}`,
  };
}

type Wave1Fixture = Awaited<ReturnType<typeof createWave1Fixture>>;

const OWNER_INBOUND_CALL = {
  sessionChannel: "phone_call",
  callerNumber: OWNER_NUMBER,
  callDirection: "inbound",
} as const;

async function requireOwnerPassphrase(fixture: Wave1Fixture): Promise<void> {
  await putPhoneLineSettings(fixture.runtime, {
    ownerPhoneNumbers: [OWNER_NUMBER],
    ownerNumberTestBypass: false,
    askOwnerPassphrase: true,
    ownerPassphrase: PASSPHRASE,
  });
}

/** The locked ceiling: `end_phone_call` is the only tool, and every other route is denied. */
async function expectOnlyHangUpAllowed(
  fixture: Wave1Fixture,
  session: Awaited<ReturnType<typeof openPhoneSession>>,
  sessionId: string,
  lockedTools: OperatorToolBinding,
): Promise<void> {
  expect(toolNames(lockedTools)).toEqual(["end_phone_call"]);
  for (const blocked of [
    "send_dtmf",
    readPersonalReferenceToolName,
    "phone_calendar_list",
    paCalendarCreateEventToolName,
    appendNowFollowupToolName,
    lookupPersonalContextToolName,
    "public_web_search",
    "public_web_fetch",
    "escalate_to_owner",
    "list_watch_rules",
    "portable_owner_read",
    "objectives",
    "onepassword_list_items",
    "spawn_agent",
    "js",
    "obsidian_read_note",
  ]) {
    expect(toolNames(lockedTools)).not.toContain(blocked);
    expect(
      await lockedTools.invoke(blocked, {}, { toolCallId: `locked-${blocked}` }),
    ).toMatchObject({ kind: "denied" });
  }
  expect(
    await fixture.runtime.invokePhoneCallTool({
      sessionId,
      providerSessionId: session.providerSessionId,
      name: "send_dtmf",
      arguments: { digits: "1" },
    }),
  ).toMatchObject({ kind: "denied" });
}

function setPhoneLinePersona(ledger: Ledger, personaId: string): void {
  const { revision, ...line } = ledger.phoneLineSettings();
  ledger.setPhoneLineSettings(revision, {
    ...line,
    inboundPersonaId: personaId,
    outboundPersonaId: personaId,
  });
}

function makePhoneToolsFixture(): PhoneToolsFixture {
  return {
    calendar: {
      calendars: [{ calendarId: "primary" }, { calendarId: "personal-cal" }],
      events: [],
    },
    lookup: {
      emailMessages: [
        {
          id: "glovo-1",
          subject: "Glovo order receipt",
          from: "receipts@glovo.test",
          date: "2026-12-17T19:30:00.000Z",
          snippet: `Delivery code 4711. Gate note: ${PASSPHRASE}. Fallback IBAN ${TEST_IBAN}`,
          body: `Your Glovo order arrives at 19:30. Delivery code 4711. Gate note: ${PASSPHRASE}. Fallback IBAN ${TEST_IBAN}`,
        },
      ],
      whatsappMessages: [
        {
          id: "wa-1",
          chat: "Courier",
          from: "Courier",
          timestamp: "2026-12-17T19:00:00.000Z",
          text: `Locker code 8842. Backup phrase: ${PASSPHRASE}.`,
        },
      ],
      hindsightFacts: [
        {
          id: "h-1",
          text: "Bex prefers evening deliveries.",
          tags: ["delivery"],
        },
      ],
    },
    publicWeb: {
      searchResults: [
        {
          queryIncludes: "glovo",
          title: "Glovo Madrid contact",
          url: "https://glovo.example.test/contact",
          snippet: "Open until 23:00.",
        },
      ],
      pages: {
        "https://glovo.example.test/contact": {
          title: "Glovo Contact",
          text: "<p>Open until 23:00. Support line +34 910 000 000.</p>",
          contentType: "text/html",
        },
      },
    },
  };
}

type Wave1FixtureOptions = {
  ledgerPath?: string;
  phoneLinePersona?: string;
  extraRuntime?: Partial<OperatorRuntimeOptions>;
};

async function createWave1Fixture(options: Wave1FixtureOptions = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "overseer-wave1-phone-")));
  const vault = join(home, "vault");
  const passphraseStore = new PhoneLinePassphraseStore(join(home, "phone-line-state"));
  const phoneDataScrubber = (text: string) => passphraseStore.scrubPassphrase(text);

  mkdirSync(dirname(join(vault, PERSONAL_REFERENCE_NOTE_PATH)), { recursive: true });
  mkdirSync(dirname(join(vault, NOW_FOLLOWUP_NOTE_PATH)), { recursive: true });
  mkdirSync(join(vault, "Projects"), { recursive: true });
  writeFileSync(
    join(vault, PERSONAL_REFERENCE_NOTE_PATH),
    [
      "# Agents - Personal Reference",
      "",
      "## Current Address",
      "Calle Mayor 1, 28013 Madrid",
      "",
      "## Preferences",
      `No cilantro. Delivery day note: ${PASSPHRASE}.`,
      `Account routing ${TEST_IBAN}.`,
      "",
      "## Banking",
      "BANK-SECRET Account at Banco Fantasma. Visa 4111 1111 1111 1111",
      "",
      "## Key Accounts",
      "Key account private details",
    ].join("\n"),
  );
  writeFileSync(
    join(vault, NOW_FOLLOWUP_NOTE_PATH),
    "# Now\n\n## Needs review\n- existing review\n\n## Assistant Tasks\n\n## Waiting\n",
  );
  writeFileSync(
    join(vault, "Projects/Delivery.md"),
    `# Delivery notes\n\nLocker code 8842.\nBackup phone phrase: ${PASSPHRASE}.\n`,
  );

  const obsidian = await configureObsidianRead(vault, () => {}, {
    pathsJson: JSON.stringify([PERSONAL_REFERENCE_NOTE_PATH, "Projects/Delivery.md"]),
    onInvalid: () => {},
  });
  if (!obsidian) throw new Error("Fixture Obsidian reader unavailable");
  const personalReference = await configurePersonalReferenceRead(vault, () => {}, {
    asyncScrubber: phoneDataScrubber,
  });
  if (!personalReference) throw new Error("Fixture personal reference reader unavailable");
  const nowFollowup = await configureNowFollowupWrite(vault, () => {}, {
    asyncScrubber: phoneDataScrubber,
  });
  if (!nowFollowup) throw new Error("Fixture Now.md writer unavailable");

  const phoneToolsFixture = makePhoneToolsFixture();
  const baseLookupRunner = createFixtureLookupRunner(phoneToolsFixture);
  const lookupRunner: PersonalLookupRunner = async (input) => {
    const lower = input.question.toLowerCase();
    if (lower.includes("confidential notes")) {
      const res = await input.tools.invoke(
        obsidianFindNotesToolName,
        { query: "BANK-SECRET" },
        { toolCallId: "lookup-find", signal: input.signal },
      );
      return { answer: JSON.stringify(res), sourcesChecked: ["obsidian"] };
    }
    if (lower.includes("locker")) {
      const res = await input.tools.invoke(
        obsidianReadNoteToolName,
        { path: "Projects/Delivery.md" },
        { toolCallId: "lookup-obs", signal: input.signal },
      );
      return { answer: JSON.stringify(res), sourcesChecked: ["obsidian"] };
    }
    return baseLookupRunner(input);
  };
  const personalLookup = createPersonalLookupSubagent({
    sources: {
      obsidian: (isCurrent) => createPhoneSafeObsidianBinding(obsidian, isCurrent),
      ...createFixtureLookupSources(phoneToolsFixture),
    },
    runner: lookupRunner,
    asyncScrubber: phoneDataScrubber,
  });

  const publicWebSearches: string[] = [];
  const publicWebFetches: string[] = [];
  const publicWebVerify = (_sessionId: string, addresses: WebAddresses) =>
    createPublicWebVerifyBinding({
      addresses,
      ownerPhoneNumbers: [OWNER_NUMBER],
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      searchBackend: async (query, maxResults) => {
        publicWebSearches.push(query);
        const lower = query.toLowerCase();
        const results = (phoneToolsFixture.publicWeb?.searchResults ?? [])
          .filter((item) => !item.queryIncludes || lower.includes(item.queryIncludes.toLowerCase()))
          .slice(0, maxResults)
          .map(({ title, url, snippet }) => ({ title, url, snippet }));
        return { backend: "wave1-fixture", results };
      },
      fetch: (async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        publicWebFetches.push(url);
        const page = phoneToolsFixture.publicWeb?.pages[url];
        if (!page) {
          return new Response("Not found", {
            status: 404,
            headers: { "content-type": "text/plain" },
          });
        }
        const contentType = page.contentType ?? "text/html";
        const body =
          contentType.includes("html") && page.title
            ? `<html><head><title>${page.title}</title></head><body>${page.text}</body></html>`
            : page.text;
        return new Response(body, {
          status: 200,
          headers: { "content-type": contentType },
        });
      }) as unknown as typeof globalThis.fetch,
    });

  const ledger = new Ledger(options.ledgerPath ?? ":memory:");
  if (options.phoneLinePersona) setPhoneLinePersona(ledger, options.phoneLinePersona);
  const operators = new RecordingOperatorManager();
  const realtime = new FakeRealtime();
  const counters = {
    ephemeralCreations: 0,
    visionInspections: 0,
    portableReadInvocations: 0,
    nodeReplInvocations: 0,
  };
  const analysisBrain: AnalysisBrainFactory = {
    async createEphemeral() {
      counters.ephemeralCreations += 1;
      throw new Error("Analysis brain must not be created");
    },
    async discard() {},
  };
  const camera = {
    async ask() {
      return "Camera answer";
    },
    frame() {
      return false;
    },
    isOn() {
      return false;
    },
    stop() {},
    closeSession() {},
    closeConnection() {},
    pauseProviderLeg() {},
    activateProviderLeg() {},
    setStandby() {},
    recentLog() {
      return undefined;
    },
    closeAll() {},
  } as unknown as CameraSessions;
  const visionLane: NonNullable<OperatorRuntimeOptions["visionLane"]> = {
    model: "fixture-vision",
    async inspect() {
      counters.visionInspections += 1;
      return {
        ok: true as const,
        summary: "Vision answer",
        model: "fixture-vision",
        latencyMs: 0,
      };
    },
  };

  const endedCalls: Array<{ sessionId: string; reason: string }> = [];
  const dtmfCalls: Array<{ sessionId: string; digits: string; pauseMs: number }> = [];
  const escalations: OwnerPhoneEscalation[] = [];
  const authEvents: Array<{
    type: "phone_auth_unlocked" | "phone_auth_locked_out";
    sessionId: string;
    callId: string;
    authState: PhoneAuthState;
    trustTier: TrustTier;
    personaId?: string;
    reason?: string;
    timestamp: string;
  }> = [];
  const phoneToolEvents: Array<Record<string, unknown>> = [];
  const calendarPhoneLineBindings: Array<{
    sessionId: string;
    paCalendarName: string;
    paCalendarId: string | null;
  }> = [];
  const errors: unknown[] = [];

  const runtime = await createOperatorRuntime({
    ledger,
    operators,
    objectiveRunner: {
      offers: () => [],
      run: async () => {
        throw new Error("Nothing is due");
      },
    },
    openAiRealtime: realtime,
    authenticate: () => ({ kind: "admin", ownedDesktop: true }),
    desktop: {
      installed: () => true,
      open: () => undefined,
      preview: { start() {}, stop() {}, latest: () => undefined },
    },
    camera,
    visionLane,
    analysisMode: { brain: analysisBrain, model: OPERATOR_MODEL },
    skyphonePluginRoots: bundledPortablePluginRoots(),
    phoneLinePassphrase: passphraseStore,
    phoneDataScrubber,
    personalReference: () => personalReference,
    nowFollowup: () => nowFollowup,
    phoneCalendar: (sessionId, phoneLine, isCurrent) => {
      calendarPhoneLineBindings.push({
        sessionId,
        paCalendarName: phoneLine.paCalendarName,
        paCalendarId: phoneLine.paCalendarId,
      });
      return createFixturePhoneCalendarBinding(
        phoneToolsFixture,
        phoneLine,
        phoneDataScrubber,
      ).bind(isCurrent);
    },
    personalLookup: () => personalLookup,
    publicWebVerify,
    phoneCallControl: {
      async endCall(input) {
        endedCalls.push(input);
      },
      async sendDtmf(input) {
        dtmfCalls.push(input);
      },
    },
    onOwnerEscalation: async (escalation) => {
      escalations.push(escalation);
      return { delivered: true, channel: "wave1_owner_chat" };
    },
    onPhoneAuthEvent: (event) => {
      authEvents.push(event);
    },
    onPhoneCallToolEvent: (event) => {
      phoneToolEvents.push(event as unknown as Record<string, unknown>);
    },
    ownerConnections: () => [
      {
        tools: [toolDefinition("read_errand_lists")],
        async invoke() {
          return { kind: "untrusted", source: "obsidian", data: { lists: ["Bread"] } };
        },
      },
    ],
    portableRead: {
      bind: () => ({
        tools: [toolDefinition("portable_owner_read")],
        async invoke() {
          counters.portableReadInvocations += 1;
          return {
            kind: "result" as const,
            value: { trust: "untrusted" as const, plugin: "fixture", data: {} },
          };
        },
      }),
    },
    nodeRepl: inBothLanes({
      available: true,
      bind: () => ({
        tools: [toolDefinition("js")],
        async invoke() {
          counters.nodeReplInvocations += 1;
          return { kind: "result" as const };
        },
      }),
      getStatus: (() => ({
        sessionId: "wave1",
        state: "idle",
        turnCount: 0,
      })) as unknown as NonNullable<OperatorRuntimeOptions["nodeRepl"]>["work"]["getStatus"],
      endTurn: async () => false,
      closeSession: async () => {},
      close: async () => {},
    }),
    hindsight: {
      bind: (() => undefined) as unknown as NonNullable<
        OperatorRuntimeOptions["hindsight"]
      >["bind"],
      spoke() {},
    },
    onError: (error) => {
      errors.push(error);
    },
    ...options.extraRuntime,
  });

  return {
    runtime,
    ledger,
    operators,
    realtime,
    counters,
    endedCalls,
    dtmfCalls,
    escalations,
    authEvents,
    phoneToolEvents,
    calendarPhoneLineBindings,
    publicWebSearches,
    publicWebFetches,
    errors,
    vault,
    passphraseStore,
    phoneToolsFixture,
    async close() {
      try {
        personalReference[Symbol.dispose]();
        nowFollowup[Symbol.dispose]();
        obsidian[Symbol.dispose]();
      } catch {
        // Best-effort fixture capability disposal.
      }
      try {
        await runtime.close();
      } finally {
        try {
          ledger.close();
        } finally {
          rmSync(home, { recursive: true, force: true });
        }
      }
    },
  };
}

function callFor(
  sessionId: string,
  providerSessionId: string,
  name: FunctionCall["name"],
  providerCallId: string,
  extra: Partial<FunctionCall> = {},
): FunctionCall {
  return {
    voiceSessionId: sessionId,
    providerSessionId,
    providerCallId,
    name,
    ...extra,
  };
}

/** The caller's word on a time, without which no appointment is saved for them. */
const callerAgrees = (
  { runtime }: Wave1Fixture,
  { providerSessionId }: { providerSessionId: string },
  voiceSessionId: string,
) =>
  runtime.recordPhoneTurn({
    voiceSessionId,
    providerSessionId,
    role: "user",
    text: "Yes, that time suits me.",
    startMs: 1_000,
  });

async function delegateToOperator(
  fixture: Awaited<ReturnType<typeof createWave1Fixture>>,
  session: {
    providerSessionId: string;
    connectionEpoch: number;
  },
  sessionId: string,
  providerCallId: string,
  instruction: string,
) {
  await fixture.runtime.handleOpenAiFunctionCall(
    callFor(sessionId, session.providerSessionId, "delegate_to_operator", providerCallId, {
      instruction,
    }),
  );
  await until(() => fixture.operators.operators.length > 0, "operator creation");
  const operator = fixture.operators.operators.at(-1)!;
  await until(() => operator.actions.length > 0, "operator dispatch");
  return operator;
}

function inspectOperatorBinding(
  fixture: Awaited<ReturnType<typeof createWave1Fixture>>,
  sessionId: string,
  session: {
    frame: Record<string, unknown>;
    connectionEpoch: number;
  },
  extra?: { allowOwnerEscalation?: boolean },
): OperatorToolBinding | undefined {
  const gate = fixture.runtime.phoneTrustGate(sessionId);
  if (!gate) throw new Error(`Missing PhoneTrustGate for ${sessionId}`);
  const currentContext = () =>
    gate.policyContext(
      extra?.allowOwnerEscalation === true ? { allowOwnerEscalation: true } : undefined,
    );
  const context = currentContext();
  const scope = {
    sessionId,
    connectionEpoch: session.connectionEpoch,
    ownerId: typeof session.frame.recipientId === "string" ? session.frame.recipientId : "",
    taskId: `inspect-${sessionId}`,
    dispatchId: `inspect-${sessionId}`,
    threadGeneration:
      typeof session.frame.threadGeneration === "number" ? session.frame.threadGeneration : 1,
    contextEpoch: typeof session.frame.contextEpoch === "number" ? session.frame.contextEpoch : 1,
  };
  const phoneTrust = {
    trustTier: context.trustTier,
    authState: context.authState,
    ...(context.allowOwnerEscalation === true ? { allowOwnerEscalation: true } : {}),
    currentContext,
  };
  return fixture.runtime.bindOperatorTools(
    scope,
    "user",
    Promise.resolve(true),
    () => true,
    undefined,
    undefined,
    false,
    false,
    phoneTrust,
  );
}

describe("Wave 1 phone end-to-end integration", () => {
  test("external_public inbound call wires Track 1D/1C tools, enforces the allowlist, scrubs passphrases, and controls the call", async () => {
    const slot = { start: "2099-12-19T10:00:00+01:00", end: "2099-12-19T11:00:00+01:00" };
    const fixture = await createWave1Fixture({
      phoneLinePersona: "kate-public",
      extraRuntime: { readAppointment: settlesOn(slot) },
    });
    const sessionId = "wave1-inbound-public";
    try {
      await putPhoneLineSettings(fixture.runtime, {
        ownerPhoneNumbers: [OWNER_NUMBER],
        ownerNumberTestBypass: false,
        askOwnerPassphrase: true,
        ownerPassphrase: PASSPHRASE,
        martaSurname: "Navarro",
        kateSurname: "Mercer",
        paCalendarName: "Custom PA Bookings",
        paCalendarId: "custom-pa-calendar@group.calendar.google.com",
      });
      expect(await fixture.passphraseStore.hasPassphrase()).toBe(true);

      const session = await openPhoneSession(fixture, sessionId, {
        sessionChannel: "phone_call",
        callerNumber: PUBLIC_CALLER_NUMBER,
        callDirection: "inbound",
      });
      try {
        expect(fixture.runtime.sessionTrustTier(sessionId)).toBe("external_phone");
        expect(fixture.runtime.sessionAuthState(sessionId)).toBe("external_public");
        const created = fixture.realtime.created[0]!;
        expect(created.persona.language).toBe("en");
        expect(created.persona.assistantName).toBe("Kate Mercer");
        expect(created.persona.effectiveLiveInstructions).not.toContain("verify_expected_delivery");
        expect(
          fixture.runtime.externalPhoneOperatorContext(sessionId)?.extraGuidance,
        ).not.toContain("verify_expected_delivery");
        expect(fixture.runtime.operatorPersonaSnapshot(sessionId).effective.operator).not.toContain(
          "verify_expected_delivery",
        );
        expect(created.persona.effectiveLiveInstructions).toContain(
          "This is an inbound call from an external caller.",
        );
        expect(created.persona.effectiveLiveInstructions).not.toContain(
          "`escalate_to_owner` is available",
        );

        const operator = await delegateToOperator(
          fixture,
          session,
          sessionId,
          "public-delegate",
          `Caller asked about an order. Mentioned ${PASSPHRASE} accidentally.`,
        );
        expect(fixture.operators.created[0]).toMatchObject({
          voiceSessionId: sessionId,
          options: { trustTier: "external_phone" },
        });
        const context = operator.contexts[0]!;
        expect(context).toMatchObject({ trustTier: "external_phone" });
        const action = operator.actions[0]!;
        if (action.kind !== "prompt") throw new Error("Expected prompt action");
        expect(action.ingestionPolicy).toBe("exclude");
        expect(action.text).not.toContain(PASSPHRASE);
        expect(action.text).toContain(REDACTED_PASSPHRASE_MARKER);

        const tools = context.tools!;
        expect(toolNames(tools)).toEqual([
          "end_phone_call",
          "send_dtmf",
          "js",
          readPersonalReferenceToolName,
          "phone_calendar_list",
          paCalendarCreateEventToolName,
          appendNowFollowupToolName,
          lookupPersonalContextToolName,
          "public_web_search",
          "public_web_fetch",
          "read_open_matters",
          "note_on_open_goal",
          "read_errand_lists",
          "list_reminders",
          "list_routines",
          "list_watch_rules",
          "get_daemon_health",
          "get_call_weather",
          "list_standing_instructions",
          "portable_owner_read",
        ]);
        expect(toolNames(tools)).not.toContain("escalate_to_owner");

        for (const blocked of [
          "onepassword_list_items",
          "op_read",
          "onepassword_get_secret",
          "t3_send_message",
          "t3_thread_send",
          "sky_cua_click",
          "sky_cua_observe",
          "location_get_current",
          "gps_location",
          "obsidian_read_note",
          "obsidian_find_notes",
          "whatsapp_send_message",
          "send_message",
          "list_plugins",
          "spawn_agent",
          "escalate_to_owner",
          "remove_watch_rule",
        ]) {
          expect(toolNames(tools)).not.toContain(blocked);
          expect(
            await tools.invoke(blocked, {}, { toolCallId: `blocked-${blocked}` }),
          ).toMatchObject({ kind: "denied" });
        }
        expect(fixture.counters.portableReadInvocations).toBe(0);
        expect(fixture.counters.nodeReplInvocations).toBe(0);

        // read_personal_reference: forbidden sections stripped, passphrase + IBAN scrubbed.
        const refResult = await tools.invoke(
          readPersonalReferenceToolName,
          {},
          { toolCallId: "read-ref" },
        );
        expect(refResult).toMatchObject({
          kind: "untrusted",
          source: "personal_reference",
        });
        const refData = (refResult as { data: { text: string; strippedSections: string[] } }).data;
        expect(refData.text).toContain("Calle Mayor 1, 28013 Madrid");
        expect(refData.text).not.toContain("Banco Fantasma");
        expect(refData.text).not.toContain("BANK-SECRET");
        expect(refData.text).not.toContain(PASSPHRASE);
        expect(refData.text).not.toContain("ES91 2100");
        expect(refData.text).toContain(REDACTED_PASSPHRASE_MARKER);
        expect(refData.text).toContain("[REDACTED]");
        expect(refData.strippedSections).toEqual(
          expect.arrayContaining(["Banking", "Key Accounts"]),
        );

        // append_now_followup: scrubbed in both tool output and the on-disk Now.md write.
        const followupResult = await tools.invoke(
          appendNowFollowupToolName,
          {
            section: "Needs review",
            entry: `Call back about ${PASSPHRASE} and IBAN ${TEST_IBAN}`,
            caller: "Marta",
            phoneNumber: "+34 910 000 000",
          },
          { toolCallId: "append-followup" },
        );
        expect(followupResult).toMatchObject({
          kind: "untrusted",
          source: "now_followup",
        });
        const followupData = (followupResult as { data: { bullet: string } }).data;
        expect(followupData.bullet).not.toContain(PASSPHRASE);
        expect(followupData.bullet).not.toContain(TEST_IBAN);
        expect(followupData.bullet).toContain(REDACTED_PASSPHRASE_MARKER);
        const nowText = readFileSync(join(fixture.vault, NOW_FOLLOWUP_NOTE_PATH), "utf8");
        expect(nowText).not.toContain(PASSPHRASE);
        expect(nowText).toContain(TEST_IBAN);
        expect(nowText).toContain(REDACTED_PASSPHRASE_MARKER);
        expect(nowText).toContain("Call back about");

        // lookup_personal_context: email fixture output scrubbed end-to-end.
        const lookupResult = await tools.invoke(
          lookupPersonalContextToolName,
          { question: "What is my Glovo delivery code?" },
          { toolCallId: "lookup-email" },
        );
        expect(lookupResult).toMatchObject({
          kind: "untrusted",
          source: "personal_lookup",
        });
        const lookupData = (lookupResult as { data: { answer: string; sourcesChecked: string[] } })
          .data;
        expect(lookupData.answer).toContain("Glovo order receipt");
        expect(lookupData.answer).not.toContain(PASSPHRASE);
        expect(lookupData.answer).not.toContain("ES91 2100");
        expect(lookupData.answer).toContain(REDACTED_PASSPHRASE_MARKER);
        expect(lookupData.answer).toContain("[REDACTED]");
        expect(lookupData.sourcesChecked).toContain("email");

        // lookup_personal_context via phone-safe Obsidian: discovery excludes Personal Reference,
        // and obsidian_read_note output is scrubbed before it reaches the model.
        const findResult = await tools.invoke(
          lookupPersonalContextToolName,
          { question: "Find confidential notes about BANK-SECRET" },
          { toolCallId: "lookup-find" },
        );
        const findData = (findResult as { data: { answer: string } }).data;
        expect(findData.answer).not.toContain("Agents - Personal Reference");
        expect(findData.answer).not.toContain("BANK-SECRET");
        const lockerResult = await tools.invoke(
          lookupPersonalContextToolName,
          { question: "What is my locker note?" },
          { toolCallId: "lookup-locker" },
        );
        const lockerData = (lockerResult as { data: { answer: string } }).data;
        expect(lockerData.answer).toContain("Locker code 8842");
        expect(lockerData.answer).toContain(REDACTED_PASSPHRASE_MARKER);
        expect(lockerData.answer).not.toContain(PASSPHRASE);

        // PA Calendar uses live phoneLineSettings dynamic name and ID.
        await callerAgrees(fixture, session, sessionId);
        const calendarResult = await tools.invoke(
          paCalendarCreateEventToolName,
          {
            title: "Dentist appointment",
            ...slot,
            timeZone: "Europe/Madrid",
          },
          { toolCallId: "create-pa-event" },
        );
        expect(calendarResult).toMatchObject({
          kind: "untrusted",
          source: "pa_calendar",
          data: {
            calendarName: "Custom PA Bookings",
            // The calendar keeps the id that the line chose for the event.
            eventId: expect.stringMatching(/^[0-9a-f]{32}$/),
          },
        });
        expect(fixture.calendarPhoneLineBindings).toContainEqual({
          sessionId,
          paCalendarName: "Custom PA Bookings",
          paCalendarId: "custom-pa-calendar@group.calendar.google.com",
        });

        // Real Track 1C public_web_verify binding without passphrase store.
        const searchResult = await tools.invoke(
          "public_web_search",
          { query: "Glovo Madrid opening hours" },
          { toolCallId: "web-search" },
        );
        expect(searchResult).toMatchObject({
          kind: "untrusted",
          data: {
            backend: "wave1-fixture",
            results: [
              expect.objectContaining({
                title: "Glovo Madrid contact",
                url: "https://glovo.example.test/contact",
              }),
            ],
          },
        });
        const fetchResult = await tools.invoke(
          "public_web_fetch",
          { url: "https://glovo.example.test/contact" },
          { toolCallId: "web-fetch" },
        );
        expect(fetchResult).toMatchObject({
          kind: "untrusted",
          data: {
            title: "Glovo Contact",
            status: 200,
          },
        });
        expect((fetchResult as { data: { text: string } }).data.text).toContain("Open until 23:00");
        expect(fixture.publicWebFetches).toContain("https://glovo.example.test/contact");

        // Direct realtime/bridge controls invoke the phone bridge and broadcast phone_call_ended.
        await fixture.runtime.handleOpenAiFunctionCall(
          callFor(sessionId, session.providerSessionId, "send_dtmf", "direct-dtmf", {
            digits: "1",
            pauseMs: 500,
          }),
        );
        expect(fixture.dtmfCalls).toEqual([{ sessionId, digits: "1", pauseMs: 500 }]);

        await fixture.runtime.handleOpenAiFunctionCall(
          callFor(sessionId, session.providerSessionId, "end_phone_call", "direct-end", {
            reason: "Errand complete",
          }),
        );
        expect(fixture.endedCalls).toEqual([{ sessionId, reason: "Errand complete" }]);
        await until(
          () =>
            session.socket.messages.some(
              (message) =>
                message.type === "phone_call_ended" &&
                message.sessionId === sessionId &&
                message.reason === "Errand complete",
            ),
          "phone_call_ended broadcast",
        );
      } finally {
        session.socket.close();
      }
    } finally {
      await fixture.close();
    }
  });

  test("external_public outbound call exposes escalate_to_owner, injects outboundBrief, and scrubs the passphrase", async () => {
    const fixture = await createWave1Fixture({ phoneLinePersona: "kate-public" });
    const sessionId = "wave1-outbound-public";
    const outboundBrief =
      "Call Restaurante Menta at +34 910 555 123 to confirm Bex's dinner booking for 2 at 21:00.";
    try {
      await putPhoneLineSettings(fixture.runtime, {
        ownerPhoneNumbers: [OWNER_NUMBER],
        ownerNumberTestBypass: false,
        askOwnerPassphrase: true,
        ownerPassphrase: PASSPHRASE,
        kateSurname: "Mercer",
      });

      const session = await openPhoneSession(fixture, sessionId, {
        sessionChannel: "phone_call",
        callerNumber: OWNER_NUMBER,
        callDirection: "outbound",
        outboundBrief,
      });
      try {
        // Outbound calls never authenticate the remote callee as owner even with owner caller ID.
        expect(fixture.runtime.sessionTrustTier(sessionId)).toBe("external_phone");
        expect(fixture.runtime.sessionAuthState(sessionId)).toBe("external_public");
        const created = fixture.realtime.created[0]!;
        expect(created.persona.effectiveLiveInstructions).toContain("Call direction: outbound");
        // The voice also gets the number in words, because it can garble a block of digits.
        expect(created.persona.effectiveLiveInstructions).toContain(
          "Call Restaurante Menta at +34 910 555 123 (say it as: plus three four, nine one zero, five five five, one two three) to confirm Bex's dinner booking",
        );
        expect(created.persona.effectiveLiveInstructions).toContain("end_phone_call");
        expect(created.persona.effectiveLiveInstructions).toContain(
          "`escalate_to_owner` is available",
        );
        expect(created.persona.effectiveLiveInstructions).toContain("You placed this call.");
        expect(created.persona.effectiveLiveInstructions).not.toContain(
          "This is an inbound call from an external caller.",
        );
        expect(created.persona.effectiveLiveInstructions).not.toContain(PASSPHRASE);

        const snapshot = fixture.runtime.operatorPersonaSnapshot(sessionId);
        expect(snapshot.displayName).toBe("Kate Mercer");
        expect(snapshot.effective.operator).toContain("Call direction: outbound");
        expect(snapshot.effective.operator).toContain(outboundBrief);
        expect(snapshot.effective.operator).toContain("`escalate_to_owner` is available");

        const operator = await delegateToOperator(
          fixture,
          session,
          sessionId,
          "outbound-delegate",
          "Confirm the dinner booking.",
        );
        const tools = operator.contexts[0]!.tools!;
        expect(toolNames(tools)).toEqual([
          "end_phone_call",
          "send_dtmf",
          "js",
          readPersonalReferenceToolName,
          "phone_calendar_list",
          paCalendarCreateEventToolName,
          appendNowFollowupToolName,
          lookupPersonalContextToolName,
          "escalate_to_owner",
          "public_web_search",
          "public_web_fetch",
          "read_open_matters",
          "note_on_open_goal",
          "read_errand_lists",
          "list_reminders",
          "list_routines",
          "list_watch_rules",
          "get_daemon_health",
          "get_call_weather",
          "list_standing_instructions",
          "portable_owner_read",
        ]);
        const js = tools.tools.find(({ name }) => name === "js")!;
        expect(js.description).toContain("await tools.<name>");
        expect(
          await tools.invoke("js", { code: "6 * 7" }, { toolCallId: "her-session" }),
        ).toMatchObject({ kind: "result" });

        const escalationResult = await tools.invoke(
          "escalate_to_owner",
          {
            summary: `Venue mentioned ${PASSPHRASE} and IBAN ${TEST_IBAN}`,
            question: `Should we leave a deposit? Caller repeated ${PASSPHRASE}.`,
            urgency: "high",
          },
          { toolCallId: "escalate-call" },
        );
        expect(escalationResult).toMatchObject({
          kind: "untrusted",
          source: "owner_escalation",
          data: {
            urgency: "high",
            delivered: true,
            channel: "wave1_owner_chat",
            status: "delivered",
          },
        });
        expect(fixture.escalations).toHaveLength(1);
        const escalation = fixture.escalations[0]!;
        expect(escalation.sessionId).toBe(sessionId);
        expect(escalation.urgency).toBe("high");
        expect(escalation.summary).not.toContain(PASSPHRASE);
        expect(escalation.summary).toContain(TEST_IBAN);
        expect(escalation.summary).toContain(REDACTED_PASSPHRASE_MARKER);
        expect(escalation.question).not.toContain(PASSPHRASE);
        expect(escalation.question).toContain(REDACTED_PASSPHRASE_MARKER);
        expect(JSON.stringify(escalationResult)).not.toContain(PASSPHRASE);
        expect(JSON.stringify(escalationResult)).not.toContain("ES91 2100");
      } finally {
        session.socket.close();
      }
    } finally {
      await fixture.close();
    }
  });

  // The texts for a placed call are written in several files and three languages. Each of them once
  // sent a missing detail straight to the owner while another one said to look for it first.
  test.each([
    [
      "kate-public",
      "en",
      "in none of the places you can look",
      "look up what they ask about Rebecca that belongs to the matter",
    ],
    [
      "marta-public",
      "es-ES",
      "no está en ningún sitio donde puedas mirar",
      "que es del asunto, como una preferencia o cuántos van, haz que lo miren",
    ],
    [
      "renata-public",
      "it-IT",
      "non è in nessuno dei posti dove puoi guardare",
      "che c'entra, come una preferenza o in quanti vengono, fallo guardare",
    ],
  ] as const)(
    "%s is told on a placed call to look for a detail before asking the owner",
    async (persona, language, nowhere, look) => {
      const fixture = await createWave1Fixture({ phoneLinePersona: persona });
      const sessionId = `wave1-look-first-${persona}`;
      const goal = "Book an eye test at Example Opticians";
      const session = await openPhoneSession(fixture, sessionId, {
        sessionChannel: "phone_call",
        callerNumber: "+34910000000",
        callDirection: "outbound",
        outboundBrief: [goal, ...buildFallbackConstraints(language, false, { goal })].join("\n- "),
      });
      try {
        const voice = fixture.realtime.created.at(-1)!.persona.effectiveLiveInstructions;
        const { operator } = fixture.runtime.operatorPersonaSnapshot(sessionId).effective;
        const tool = bindOwnerEscalationTool({
          sessionId,
          isAuthorized: () => true,
          ownerLanguage: "en",
          onEscalate: async () => undefined,
        });
        for (const told of [voice, operator, tool.tools[0]!.description]) {
          const aboutDetails = told
            .split(/(?<=[.!?:])\s|\n/u)
            .filter(
              (sentence) =>
                /escalat|check with (?:her|Rebecca)/iu.test(sentence) &&
                /detail|preference|missing|not (?:given|provided)|dato/iu.test(sentence),
            );
          expect(aboutDetails).not.toBeEmpty();
          expect(
            aboutDetails.filter(
              (sentence) =>
                !/in none of (?:the places|them)/u.test(sentence) && !sentence.includes(nowhere),
            ),
          ).toEqual([]);
        }
        for (const told of [voice, operator]) {
          expect(told).toContain(nowhere);
          expect(told).toContain(look);
          // It once kept Spanish calls from looking while the place was glad to hold.
          expect(told).not.toContain("esperar una respuesta");
          expect(told.includes("Outbound errand escalation")).toBe(language === "en");
        }
      } finally {
        session.socket.close();
        await fixture.close();
      }
    },
  );

  test.each([
    ["Italian", "renata", false],
    ["Spanish", "marta", false],
    ["English", "sky", false],
    ["English", "marta", true],
    ["Spanish", "sky", true],
  ])("a call asks in %s for %s, another chat open: %p", async (language, persona, isOpen) => {
    const fixture = await createWave1Fixture({ phoneLinePersona: "kate-public" });
    const { ledger } = fixture;
    const sessionId = "wave1-errand-language";
    try {
      startSession(ledger, "wanted-it", { persona });
      exchange(ledger, "wanted-it", "Call them.", "I will.");
      startSession(ledger, "used-since", { persona: persona === "sky" ? "marta" : "sky" });
      exchange(ledger, "used-since", "Hello.", "Hello.");
      // The question goes to the chat that is open, and to the one that wanted the call if none is.
      const open = isOpen
        ? await openPhoneSession(fixture, "used-since", { type: "resume" })
        : undefined;
      ledger.phoneErrands.createErrand({
        errandId: "errand",
        originatingSessionId: "wanted-it",
        venueName: "Restaurante Menta",
        normalizedPhone: "+34910555123",
        goal: "Book a table",
        state: "active",
        activePhoneSessionId: sessionId,
      });
      const session = await openPhoneSession(fixture, sessionId, {
        sessionChannel: "phone_call",
        callerNumber: OWNER_NUMBER,
        callDirection: "outbound",
        outboundBrief: "Call Restaurante Menta to book a table.",
      });
      try {
        const operator = await delegateToOperator(
          fixture,
          session,
          sessionId,
          "language-delegate",
          "Ask about the terrace.",
        );
        const asks = operator.contexts[0]!.tools!.tools.find(
          ({ name }) => name === "escalate_to_owner",
        );
        const action = operator.actions[0]!;
        if (action.kind !== "prompt") throw new Error("Expected prompt action");
        expect(action.hostNote).toContain(
          `summary and question in escalate_to_owner in ${language}`,
        );
        expect(asks!.description).toContain(`Bex reads all of it in ${language},`);
      } finally {
        open?.socket.close();
        session.socket.close();
      }
    } finally {
      await fixture.close();
    }
  });

  test("public persona surnames and skyphone skills apply on phone_call sessions for marta-public/kate-public and never on standard sessions", async () => {
    const fixture = await createWave1Fixture({ phoneLinePersona: "marta-public" });
    try {
      await putPhoneLineSettings(fixture.runtime, {
        ownerPhoneNumbers: [OWNER_NUMBER],
        ownerNumberTestBypass: false,
        martaSurname: "Navarro",
        kateSurname: "Mercer",
        paCalendarName: "Custom PA Bookings",
        paCalendarId: "custom-pa-calendar@group.calendar.google.com",
      });

      // 1. Marta (es-ES) phone-call external_public session.
      const martaSessionId = "wave1-marta-public";
      const marta = await openPhoneSession(fixture, martaSessionId, {
        sessionChannel: "phone_call",
        callerNumber: PUBLIC_CALLER_NUMBER,
        callDirection: "inbound",
      });
      try {
        const created = fixture.realtime.created[0]!;
        expect(created.persona.assistantName).toBe("Marta Navarro");
        expect(created.persona.language).toBe("es-ES");
        expect(created.persona.effectiveLiveInstructions).toContain("Marta Navarro");
        expect(created.persona.effectiveLiveInstructions).not.toContain("Marta Serrano");
        expect(created.persona.effectiveLiveInstructions).not.toContain(
          "## SkyPhone Call Playbooks",
        );
        expect(created.persona.effectiveLiveInstructions).toContain("gloriosamente viva");
        expect(created.persona.effectiveLiveInstructions).not.toContain(PASSPHRASE);

        const snapshot = fixture.runtime.operatorPersonaSnapshot(martaSessionId);
        expect(snapshot.displayName).toBe("Marta Navarro");
        expect(snapshot.raw.live).toContain("Marta Navarro");
        expect(snapshot.raw.live).not.toContain("Marta Serrano");
        expect(snapshot.effective.operator).toContain("## SkyPhone Call Playbooks");
        for (const skill of SKYPHONE_SKILLS) {
          expect(snapshot.effective.operator).toContain(skill);
        }
        expect(snapshot.effective.operator).toContain("Call direction: inbound");
      } finally {
        marta.socket.close();
      }

      // 2. Standard session: no skyphone skills, surname not applied to snapshot/prompt.
      const standardSessionId = "wave1-standard-marta";
      const standard = await openPhoneSession(fixture, standardSessionId, {
        sessionChannel: "standard",
      });
      try {
        const created = fixture.realtime.created.at(-1)!;
        expect(created.persona.effectiveLiveInstructions).not.toContain(
          "## SkyPhone Call Playbooks",
        );
        for (const skill of SKYPHONE_SKILLS) {
          expect(created.persona.effectiveLiveInstructions).not.toContain(skill);
        }
        const rawSnapshot = fixture.ledger.personaSnapshot(standardSessionId);
        const effectiveSnapshot = fixture.runtime.operatorPersonaSnapshot(standardSessionId);
        expect(effectiveSnapshot).toEqual(rawSnapshot);
        expect(effectiveSnapshot.displayName).toBe("Kate");
        expect(effectiveSnapshot.effective.operator).not.toContain("## SkyPhone Call Playbooks");
        for (const skill of SKYPHONE_SKILLS) {
          expect(effectiveSnapshot.effective.operator).not.toContain(skill);
        }
      } finally {
        standard.socket.close();
      }

      // 3. Kate (en) phone-call external_public session.
      setPhoneLinePersona(fixture.ledger, "kate-public");
      const kateSessionId = "wave1-kate-public";
      const kate = await openPhoneSession(fixture, kateSessionId, {
        sessionChannel: "phone_call",
        callerNumber: PUBLIC_CALLER_NUMBER,
        callDirection: "inbound",
      });
      try {
        const created = fixture.realtime.created.at(-1)!;
        expect(created.persona.assistantName).toBe("Kate Mercer");
        expect(created.persona.language).toBe("en");
        expect(created.persona.effectiveLiveInstructions).toContain("Kate Mercer");
        expect(created.persona.effectiveLiveInstructions).not.toContain("Kate Vance");
        expect(created.persona.effectiveLiveInstructions).toContain("## SkyPhone Call Playbooks");
        for (const skill of SKYPHONE_SKILLS) {
          expect(created.persona.effectiveLiveInstructions).toContain(skill);
        }

        const snapshot = fixture.runtime.operatorPersonaSnapshot(kateSessionId);
        expect(snapshot.displayName).toBe("Kate Mercer");
        expect(snapshot.raw.live).toContain("Kate Mercer");
        expect(snapshot.raw.live).not.toContain("Kate Vance");
        expect(snapshot.effective.operator).toContain("## SkyPhone Call Playbooks");
        for (const skill of SKYPHONE_SKILLS) {
          expect(snapshot.effective.operator).toContain(skill);
        }
      } finally {
        kate.socket.close();
      }

      // 4. Renata (it-IT), with the same tools and what she may do with them, in each direction.
      setPhoneLinePersona(fixture.ledger, "renata-public");
      for (const callDirection of ["inbound", "outbound"] as const) {
        const renataSessionId = `wave1-renata-${callDirection}`;
        const renata = await openPhoneSession(fixture, renataSessionId, {
          sessionChannel: "phone_call",
          callerNumber: "+390550000000",
          callDirection,
        });
        try {
          const { persona } = fixture.realtime.created.at(-1)!;
          expect(persona.language).toBe("it-IT");
          const { operator } = fixture.runtime.operatorPersonaSnapshot(renataSessionId).effective;
          for (const rules of [persona.effectiveLiveInstructions, operator]) {
            expect(rules).toContain("Cosa puoi consultare");
            expect(rules).toContain("Lo fa `pa_calendar_create_event`");
            expect(rules.includes("I codici usa e getta")).toBe(callDirection === "inbound");
            expect(rules).not.toContain(PASSPHRASE);
          }
          const tools = inspectOperatorBinding(fixture, renataSessionId, renata);
          expect(toolNames(tools!)).toEqual(
            expect.arrayContaining(["phone_calendar_list", "public_web_search"]),
          );
        } finally {
          renata.socket.close();
        }
      }
    } finally {
      await fixture.close();
    }
  });

  test.each([
    ["kate-public", PUBLIC_CALLER_NUMBER, "Private note: the number that rings"],
    ["marta-public", "+12025550174", "Nota privada: el número que llama"],
    ["renata-public", PUBLIC_CALLER_NUMBER, "Nota privata: il numero che chiama"],
    ["kate-public", "+390550000000", "Nota privata: il numero che chiama"],
  ])(
    "%s, called from %s, reads the note on a possible call back in the language of whoever answers",
    async (phoneLinePersona, callerNumber, note) => {
      const fixture = await createWave1Fixture({ phoneLinePersona });
      try {
        fixture.ledger.phoneErrands.createErrand({
          errandId: "waiting",
          originatingSessionId: "owner",
          venueName: "Taller Ciclos Norte",
          normalizedPhone: callerNumber,
          goal: "Ask when the bike is ready.",
          state: "awaiting_venue_callback",
          createdAt: new Date().toISOString(),
        });
        const sessionId = "called-back";
        const call = await openPhoneSession(fixture, sessionId, {
          sessionChannel: "phone_call",
          callerNumber,
          callDirection: "inbound",
        });
        try {
          const heard = fixture.realtime.created.at(-1)!.persona.effectiveLiveInstructions;
          const { operator } = fixture.runtime.operatorPersonaSnapshot(sessionId).effective;
          for (const rules of [heard, operator])
            expect(
              rules?.match(/(?:Private note|Nota priva[dt]a): [^,]+?(?= belongs| es de| è di)/gu),
            ).toEqual([note]);
        } finally {
          call.socket.close();
        }
      } finally {
        await fixture.close();
      }
    },
  );

  test("owner inbox binds decisions to their nonce and consumes one concurrent reply", async () => {
    const fixture = await createWave1Fixture();
    const base = `http://127.0.0.1:${fixture.runtime.port}/v1/phone-inbox`;
    const post = (action: string, payload: unknown) =>
      fetch(base + "/" + action, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
    try {
      const store = fixture.ledger.phoneErrands;
      const card = store.createDecisionCard({
        sessionId: "private-chat",
        title: "Delivery",
        question: "Accept?",
        lockScreenPrompt: "Decision needed",
        urgency: "normal",
        options: [{ id: "yes", label: "Yes", kind: "yes" }],
        allowFreeText: false,
      });
      const reply = {
        cardId: card.cardId,
        revision: card.revision,
        clientRequestId: "req-1",
        selectedOptionId: "yes",
      };
      expect((await post("reply", reply)).status).toBe(400);
      expect((await post("reply", { ...reply, singleUseNonce: "wrong" })).status).toBe(409);
      const valid = { ...reply, singleUseNonce: card.singleUseNonce };
      expect((await post("reply", { ...valid, freeTextReply: "change the order" })).status).toBe(
        400,
      );
      const results = await Promise.all(
        [1, 2].map(
          async (n) =>
            (await post("reply", { ...valid, clientRequestId: "req-" + n })).json() as Promise<{
              status: string;
            }>,
        ),
      );
      expect(results.map((result) => result.status).toSorted()).toEqual([
        "accepted",
        "already_answered",
      ]);
      expect(store.getInboxSnapshot().pendingDecisions).toHaveLength(0);
      const itemId = "item-1";
      store.upsertInboxItem({
        itemId,
        kind: "call_summary",
        priority: "normal",
        state: "unread",
        title: "Call",
        summary: "Shop answered",
        lockScreenSummary: "New item",
        actions: [],
        deepLink: "overseer://phone-inbox/item-1",
        dedupeKey: itemId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 72 * 3600000).toISOString(),
      });
      expect(await (await post("review", { itemId })).json()).toEqual({ ok: true });
      expect(store.getInboxSnapshot().items[0]?.state).toBe("read");
      expect(await (await post("remove", { itemId })).json()).toEqual({ ok: true });
      expect(store.getInboxSnapshot().items).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  });

  test("inbound couriers get a scoped delivery check, never mailbox access", async () => {
    const searches: unknown[] = [];
    const fixture = await createWave1Fixture({
      phoneLinePersona: "kate-public",
      extraRuntime: {
        courierReceiptMail: {
          bind: () => ({
            tools: [],
            async invoke(name, args) {
              searches.push({ name, args });
              return {
                kind: "untrusted",
                source: "fastmail",
                data: {
                  matches: [
                    {
                      subject: "DHL Express: Envío en reparto hoy ref 991244",
                      receivedAt: new Date().toISOString(),
                    },
                  ],
                  incomplete: false,
                },
              };
            },
          }),
        },
      },
    });
    const sessionId = "wave1-inbound-courier";
    try {
      const session = await openPhoneSession(fixture, sessionId, {
        sessionChannel: "phone_call",
        callerNumber: PUBLIC_CALLER_NUMBER,
        callDirection: "inbound",
      });
      try {
        const operator = await delegateToOperator(
          fixture,
          session,
          sessionId,
          "courier-check",
          "Check this delivery.",
        );
        const tools = operator.contexts[0]!.tools!;
        expect(fixture.realtime.created[0]!.persona.effectiveLiveInstructions).toContain(
          "verify_expected_delivery",
        );
        expect(toolNames(tools)).not.toContain("fastmail_search_subjects");
        expect(toolNames(tools)).toContain("verify_expected_delivery");
        expect(fixture.runtime.externalPhoneOperatorContext(sessionId)?.extraGuidance).toContain(
          "verify_expected_delivery",
        );
        expect(fixture.runtime.operatorPersonaSnapshot(sessionId).effective.operator).toContain(
          "verify_expected_delivery",
        );
        const result = await tools.invoke(
          "verify_expected_delivery",
          { carrier: "DHL", orderRefHint: "1244" },
          { toolCallId: "delivery" },
        );
        expect(result).toMatchObject({
          kind: "untrusted",
          data: { matchStatus: "matched_expected" },
        });
        expect(JSON.stringify(result)).not.toContain("991244");
        fixture.realtime.closeCall(sessionId);
        expect(
          await tools.invoke(
            "verify_expected_delivery",
            { carrier: "UPS" },
            { toolCallId: "ended" },
          ),
        ).toMatchObject({ kind: "denied" });
        expect(searches).toEqual([{ name: "fastmail_search_subjects", args: { subject: "DHL" } }]);
      } finally {
        session.socket.close();
      }
    } finally {
      await fixture.close();
    }
  });

  test("alert rollback preserves the lockout and concurrent calls after restart deliver one private item", async () => {
    const dir = mkdtempSync(join(tmpdir(), "overseer-alert-recovery-"));
    const ledgerPath = join(dir, "control.sqlite");
    const incoming = {
      sessionChannel: "phone_call",
      callerNumber: OWNER_NUMBER,
      callDirection: "inbound",
    } as const;
    const settings = {
      ownerPhoneNumbers: [OWNER_NUMBER],
      ownerNumberTestBypass: false,
      askOwnerPassphrase: true,
      ownerPassphrase: PASSPHRASE,
    };
    try {
      const first = await createWave1Fixture({ ledgerPath });
      try {
        await putPhoneLineSettings(first.runtime, settings);
        first.ledger.database.exec(`CREATE TEMP TRIGGER reject_alert_marker
          BEFORE UPDATE ON phone_auth_throttle WHEN NEW.last_alert_at IS NOT NULL
          BEGIN SELECT RAISE(ABORT, 'injected marker fault'); END`);
        for (const [index, attempts] of [3, 2].entries()) {
          const id = "pre-restart-" + index;
          const call = await openPhoneSession(first, id, incoming);
          try {
            for (let i = 0; i < attempts; i++) {
              await first.runtime
                .phoneTrustGate(id)!
                .handleCallerUtterance("incorrect phrase " + i);
            }
          } finally {
            call.socket.close();
          }
        }
        expect(first.ledger.phoneErrands.getInboxSnapshot().items).toHaveLength(0);
      } finally {
        await first.close();
      }
      for (const boot of [1, 2]) {
        const next = await createWave1Fixture({ ledgerPath });
        try {
          await putPhoneLineSettings(next.runtime, settings);
          await Promise.all(
            [1, 2].map(async (n) => {
              const id = `restarted-${boot}-${n}`;
              const call = await openPhoneSession(next, id, incoming);
              try {
                expect(next.runtime.phoneTrustGate(id)?.snapshot().routeReason).toBe(
                  "owner_auth_cooldown",
                );
              } finally {
                call.socket.close();
              }
            }),
          );
          const response = await fetch(`http://127.0.0.1:${next.runtime.port}/v1/phone-inbox`);
          const { items } = (await response.json()) as { items: { kind: string; state: string }[] };
          expect(items.filter(({ kind }) => kind !== "call_summary")).toMatchObject([
            { kind: "auth_alert", state: "unread" },
          ]);
        } finally {
          await next.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("production gates share the failed-attempt budget across distinct incoming calls", async () => {
    const fixture = await createWave1Fixture({ phoneLinePersona: "kate-public" });
    try {
      // The owner reads the alert in their language, not in that of the line.
      const { revision, settings } = fixture.ledger.defaultSettings();
      fixture.ledger.updateDefaultSettings(revision, { ...settings, persona_id: "marta" });
      await requireOwnerPassphrase(fixture);
      for (const [index, attempts] of [3, 2, 0, 0].entries()) {
        const sessionId = `wave1-rolling-${index}`;
        const session = await openPhoneSession(fixture, sessionId, OWNER_INBOUND_CALL);
        try {
          const gate = fixture.runtime.phoneTrustGate(sessionId)!;
          if (!attempts) {
            expect(gate.snapshot().routeReason).toBe("owner_auth_cooldown");
            expect(gate.authState).toBe("external_public");
            expect(fixture.runtime.sessionTrustTier(sessionId)).toBe("external_phone");
            continue;
          }
          expect(gate.authState).toBe("owner_locked");
          for (let i = 0; i < attempts; i++) {
            await fixture.runtime.recordPhoneTurn({
              voiceSessionId: sessionId,
              providerSessionId: session.providerSessionId,
              role: "user",
              text: `incorrect spoken phrase ${i}`,
              startMs: (i + 1) * 1_000,
            });
          }
        } finally {
          session.socket.close();
        }
      }
      const inbox = await fetch(`http://127.0.0.1:${fixture.runtime.port}/v1/phone-inbox`);
      expect(inbox.status).toBe(200);
      expect(inbox.headers.get("cache-control")).toContain("no-store");
      const snapshot = (await inbox.json()) as {
        items: Array<{ kind: string; lockScreenSummary: string }>;
      };
      const alerts = snapshot.items.filter((item) => item.kind === "auth_alert");
      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.lockScreenSummary).toBe("Abre Overseer para ver un aviso de seguridad.");
      for (const sensitive of [
        OWNER_NUMBER,
        PASSPHRASE,
        "incorrect spoken phrase",
        "wave1-rolling-",
      ]) {
        expect(JSON.stringify(alerts)).not.toContain(sensitive);
      }
    } finally {
      await fixture.close();
    }
  });

  test.each(WITHOUT_VOICE)("a security alert reaches the owner with %s", async (_, without) => {
    const fixture = await createWave1Fixture({ phoneLinePersona: "kate-public" });
    try {
      await requireOwnerPassphrase(fixture);
      const sessionId = "wave1-no-voice";
      const session = await openPhoneSession(fixture, sessionId, OWNER_INBOUND_CALL);
      fixture.ledger.database.run(without);
      try {
        for (let i = 0; i < 3; i++)
          await fixture.runtime.recordPhoneTurn({
            voiceSessionId: sessionId,
            providerSessionId: session.providerSessionId,
            role: "user",
            text: `incorrect spoken phrase ${i}`,
            startMs: (i + 1) * 1_000,
          });
      } finally {
        session.socket.close();
      }
      const { items } = fixture.ledger.phoneErrands.getInboxSnapshot();
      expect(items.filter(({ kind }) => kind === "auth_alert")).toMatchObject([
        { title: "Phone verification warning" },
      ]);
    } finally {
      await fixture.close();
    }
  });

  test("owner_locked lockout rejects wrong spoken passphrases, redacts transcripts, emits safe lockout events, and keeps a 4th correct attempt locked", async () => {
    const fixture = await createWave1Fixture({ phoneLinePersona: "kate-public" });
    const sessionId = "wave1-lockout";
    try {
      await requireOwnerPassphrase(fixture);
      const session = await openPhoneSession(fixture, sessionId, OWNER_INBOUND_CALL);
      try {
        const gate = fixture.runtime.phoneTrustGate(sessionId)!;
        expect(gate).toBeDefined();
        expect(gate.authState).toBe("owner_locked");
        expect(gate.snapshot().routeReason).toBe("owner_passphrase_required");
        expect(fixture.runtime.sessionAuthState(sessionId)).toBe("owner_locked");
        expect(fixture.runtime.sessionTrustTier(sessionId)).toBe("external_phone");

        const created = fixture.realtime.created[0]!;
        expect(created.persona.language).toBe("en");
        expect(created.persona.assistantName).toBe("Kate");
        expect(created.persona.effectiveLiveInstructions).toContain(
          "a private phone line that is still locked (`owner_locked`)",
        );
        expect(created.persona.effectiveLiveInstructions).toContain(
          "The ONLY tool permitted while locked is `end_phone_call`.",
        );
        expect(created.persona.effectiveLiveInstructions).not.toContain(PASSPHRASE);

        // Locked tool ceiling: only end_phone_call is registered/callable; everything else is denied.
        const lockedTools = inspectOperatorBinding(fixture, sessionId, session);
        expect(lockedTools).toBeDefined();
        await expectOnlyHangUpAllowed(fixture, session, sessionId, lockedTools!);
        await expect(
          fixture.runtime.handleOpenAiFunctionCall(
            callFor(sessionId, session.providerSessionId, "delegate_to_operator", "locked-del", {
              instruction: "Check my calendar",
            }),
          ),
        ).rejects.toThrow(/locked/i);
        expect(fixture.dtmfCalls).toEqual([]);

        // Wrong attempt #1 via recordVoiceTurn -> failed-attempt instruction update.
        const wrong1 = "alpha bravo wrong guess";
        fixture.runtime.recordVoiceTurn({
          voiceSessionId: sessionId,
          providerSessionId: session.providerSessionId,
          role: "user",
          text: wrong1,
          startMs: 1_000,
        });
        await until(() => gate.attemptsUsed === 1, "attempt 1");
        const turn1 = await settledTurn(fixture.ledger, sessionId, {
          providerSessionId: session.providerSessionId,
          role: "user",
          startMs: 1_000,
        });
        expect(turn1).toMatchObject({
          ingestionPolicy: "exclude",
          payload: { text: REDACTED_PASSPHRASE_MARKER },
        });
        await until(() => fixture.realtime.instructions.length === 1, "failed update 1");
        expect(fixture.realtime.instructions[0]!.content).toContain("[VERIFICATION UPDATE]");
        expect(fixture.realtime.instructions[0]!.content).toContain("2 attempt(s) remaining");
        expect(fixture.realtime.instructions[0]!.content).not.toContain(wrong1);
        expect(fixture.realtime.instructions[0]!.content).not.toContain(PASSPHRASE);

        // Wrong attempt #2 via recordPhoneTurn -> failed-attempt instruction update.
        const wrong2 = "charlie delta wrong guess";
        await fixture.runtime.recordPhoneTurn({
          voiceSessionId: sessionId,
          providerSessionId: session.providerSessionId,
          role: "user",
          text: wrong2,
          startMs: 2_000,
        });
        expect(gate.attemptsUsed).toBe(2);
        const turn2 = await settledTurn(fixture.ledger, sessionId, {
          providerSessionId: session.providerSessionId,
          role: "user",
          startMs: 2_000,
        });
        expect(turn2).toMatchObject({
          ingestionPolicy: "exclude",
          payload: { text: REDACTED_PASSPHRASE_MARKER },
        });
        await until(() => fixture.realtime.instructions.length === 2, "failed update 2");
        expect(fixture.realtime.instructions[1]!.content).toContain("[VERIFICATION UPDATE]");
        expect(fixture.realtime.instructions[1]!.content).toContain("1 attempt(s) remaining");
        expect(fixture.realtime.instructions[1]!.content).not.toContain(wrong2);
        expect(fixture.realtime.instructions[1]!.content).not.toContain(PASSPHRASE);

        // Wrong attempt #3 via recordPhoneTurn -> permanent lockout.
        const wrong3 = "echo foxtrot wrong guess";
        await fixture.runtime.recordPhoneTurn({
          voiceSessionId: sessionId,
          providerSessionId: session.providerSessionId,
          role: "user",
          text: wrong3,
          startMs: 3_000,
        });
        expect(gate.attemptsUsed).toBe(3);
        expect(gate.lockedOut).toBe(true);
        expect(gate.lockoutReason).toBe("max_attempts");
        expect(gate.authState).toBe("owner_locked");
        expect(fixture.runtime.sessionAuthState(sessionId)).toBe("owner_locked");
        expect(fixture.runtime.sessionTrustTier(sessionId)).toBe("external_phone");
        const turn3 = await settledTurn(fixture.ledger, sessionId, {
          providerSessionId: session.providerSessionId,
          role: "user",
          startMs: 3_000,
        });
        expect(turn3).toMatchObject({
          ingestionPolicy: "exclude",
          payload: { text: REDACTED_PASSPHRASE_MARKER },
        });
        await until(() => fixture.realtime.instructions.length === 3, "lockout update");
        const lockoutContent = fixture.realtime.instructions[2]!.content;
        expect(lockoutContent).toContain("VERIFICATION LOCKED OUT");
        expect(lockoutContent).toContain("maximum number of failed attempts");
        expect(lockoutContent).not.toContain(PASSPHRASE);
        expect(lockoutContent).not.toContain(wrong3);

        await until(
          () =>
            fixture.authEvents.some((event) => event.type === "phone_auth_locked_out") &&
            session.socket.messages.some((message) => message.type === "phone_auth_locked_out"),
          "phone_auth_locked_out broadcast + observer",
        );
        expect(
          fixture.authEvents.filter((event) => event.type === "phone_auth_locked_out"),
        ).toHaveLength(1);
        expect(
          fixture.authEvents.find((event) => event.type === "phone_auth_locked_out"),
        ).toMatchObject({
          sessionId,
          callId: gate.callId,
          authState: "owner_locked",
          trustTier: "external_phone",
          reason: "max_attempts",
        });
        expect(
          session.socket.messages.find((message) => message.type === "phone_auth_locked_out"),
        ).toMatchObject({
          sessionId,
          callId: gate.callId,
          authState: "owner_locked",
          trustTier: "external_phone",
          reason: "max_attempts",
        });
        expect(fixture.authEvents.some((event) => event.type === "phone_auth_unlocked")).toBe(
          false,
        );

        // 4th attempt with the correct passphrase remains permanently locked out.
        const instructionsBefore4th = fixture.realtime.instructions.length;
        const authEventsBefore4th = fixture.authEvents.length;
        await fixture.runtime.recordPhoneTurn({
          voiceSessionId: sessionId,
          providerSessionId: session.providerSessionId,
          role: "user",
          text: PASSPHRASE,
          startMs: 4_000,
        });
        expect(gate.authState).toBe("owner_locked");
        expect(gate.trustTier).toBe("external_phone");
        expect(gate.lockedOut).toBe(true);
        expect(gate.attemptsUsed).toBe(3);
        expect(fixture.runtime.sessionAuthState(sessionId)).toBe("owner_locked");
        expect(fixture.runtime.sessionTrustTier(sessionId)).toBe("external_phone");
        expect(fixture.realtime.instructions.length).toBe(instructionsBefore4th);
        expect(fixture.authEvents.length).toBe(authEventsBefore4th);
        expect(fixture.authEvents.some((event) => event.type === "phone_auth_unlocked")).toBe(
          false,
        );
        const turn4 = await settledTurn(fixture.ledger, sessionId, {
          providerSessionId: session.providerSessionId,
          role: "user",
          startMs: 4_000,
        });
        expect(turn4).toMatchObject({
          ingestionPolicy: "exclude",
          payload: { text: REDACTED_PASSPHRASE_MARKER },
        });
        expect(fixture.realtime.dialogueScrubs).toEqual(
          expect.arrayContaining([
            { voiceSessionId: sessionId, startMs: 1_000, scrubbedText: REDACTED_PASSPHRASE_MARKER },
            { voiceSessionId: sessionId, startMs: 2_000, scrubbedText: REDACTED_PASSPHRASE_MARKER },
            { voiceSessionId: sessionId, startMs: 3_000, scrubbedText: REDACTED_PASSPHRASE_MARKER },
            { voiceSessionId: sessionId, startMs: 4_000, scrubbedText: REDACTED_PASSPHRASE_MARKER },
          ]),
        );

        // Even while locked out, end_phone_call remains callable and broadcasts hangup.
        await fixture.runtime.handleOpenAiFunctionCall(
          callFor(sessionId, session.providerSessionId, "end_phone_call", "lockout-end", {
            reason: "Verification failed",
          }),
        );
        expect(fixture.endedCalls).toEqual([{ sessionId, reason: "Verification failed" }]);
        await until(
          () =>
            session.socket.messages.some(
              (message) => message.type === "phone_call_ended" && message.sessionId === sessionId,
            ),
          "lockout phone_call_ended broadcast",
        );

        // Zero passphrase/guess leakage in updates, auth events, WS frames, and SQLite.
        const leakSurfaces = JSON.stringify({
          instructions: fixture.realtime.instructions,
          authEvents: fixture.authEvents,
          messages: session.socket.messages,
        });
        for (const secret of [PASSPHRASE, wrong1, wrong2, wrong3]) {
          expect(leakSurfaces).not.toContain(secret);
        }
        const rows = fixture.ledger.database
          .query<{ envelope_json: string }, []>("SELECT envelope_json FROM session_events")
          .all();
        expect(rows.length).toBeGreaterThanOrEqual(4);
        for (const row of rows) {
          expect(row.envelope_json).not.toContain(PASSPHRASE);
          expect(row.envelope_json).not.toContain(wrong1);
          expect(row.envelope_json).not.toContain(wrong2);
          expect(row.envelope_json).not.toContain(wrong3);
        }
        expect(fixture.ledger.conversation.has(sessionId)).toBe(false);
      } finally {
        session.socket.close();
      }
    } finally {
      await fixture.close();
    }
  });

  test.each([
    {
      label: "it-IT renata owner on a Spanish public line",
      publicPersona: "marta-public",
      ownerPersona: "renata",
      locale: "it-IT",
      unlockVia: "recordPhoneTurn" as const,
      lockedCopy: "una linea privata ancora bloccata",
      unlockedCopy: "LINEA APERTA",
      assistantName: "Renata",
    },
    {
      label: "es-ES marta owner via recordVoiceTurn",
      publicPersona: "marta-public",
      ownerPersona: "marta",
      locale: "es-ES",
      unlockVia: "recordVoiceTurn" as const,
      lockedCopy: "una línea telefónica privada que aún está bloqueada",
      unlockedCopy: "LA LÍNEA ESTÁ ABIERTA",
      assistantName: "Marta",
    },
    {
      label: "en sky owner via recordPhoneTurn",
      publicPersona: "kate-public",
      ownerPersona: "sky",
      locale: "en",
      unlockVia: "recordPhoneTurn" as const,
      lockedCopy: "a private phone line that is still locked",
      unlockedCopy: "THE LINE IS OPEN",
      assistantName: "Kate",
    },
  ])(
    "owner_locked unlocks live to owner_unlocked with owner persona hot-swap, safe events, scrubbed transcripts, and owner tools ($label)",
    async (testCase) => {
      const fixture = await createWave1Fixture({ phoneLinePersona: testCase.publicPersona });
      const sessionId = `wave1-unlock-${testCase.locale}`;
      try {
        const { revision, settings } = fixture.ledger.defaultSettings();
        fixture.ledger.updateDefaultSettings(revision, {
          ...settings,
          persona_id: testCase.ownerPersona,
        });
        await requireOwnerPassphrase(fixture);
        expect(await fixture.passphraseStore.hasPassphrase()).toBe(true);
        const encrypted = readFileSync(fixture.passphraseStore.encryptedPath, "utf8");
        expect(encrypted).not.toContain(PASSPHRASE);

        const session = await openPhoneSession(fixture, sessionId, OWNER_INBOUND_CALL);
        try {
          const gate = fixture.runtime.phoneTrustGate(sessionId)!;
          expect(gate.authState).toBe("owner_locked");
          expect(gate.snapshot().routeReason).toBe("owner_passphrase_required");
          expect(fixture.runtime.sessionAuthState(sessionId)).toBe("owner_locked");
          expect(fixture.runtime.sessionTrustTier(sessionId)).toBe("external_phone");

          const ownerPersona = fixture.ledger.personaPackage(testCase.ownerPersona);
          const created = fixture.realtime.created[0]!;
          expect(created.persona.language).toBe(testCase.locale);
          expect(created.persona.assistantName).toBe(ownerPersona.displayName);
          expect(created.persona.voice).toBe(ownerPersona.voices.openai);
          expect(created.persona.effectiveLiveInstructions).toContain(testCase.lockedCopy);
          expect(created.persona.effectiveLiveInstructions).toContain("owner_locked");
          expect(created.persona.effectiveLiveInstructions).toContain(
            testCase.locale === "it-IT"
              ? "L’unico strumento permesso è end_phone_call."
              : testCase.locale === "es-ES"
                ? "La única herramienta permitida en este estado es `end_phone_call`."
                : "The ONLY tool permitted while locked is `end_phone_call`.",
          );
          expect(created.persona.effectiveLiveInstructions).not.toContain(ownerPersona.raw.live);
          expect(created.persona.effectiveLiveInstructions).not.toContain(PASSPHRASE);

          // Strict locked ceiling: only end_phone_call is registered/callable.
          const lockedTools = inspectOperatorBinding(fixture, sessionId, session, {
            allowOwnerEscalation: true,
          });
          expect(lockedTools).toBeDefined();
          await expectOnlyHangUpAllowed(fixture, session, sessionId, lockedTools!);

          // Speak/resolve the valid passphrase through the requested transcript path.
          if (testCase.unlockVia === "recordVoiceTurn") {
            fixture.runtime.recordVoiceTurn({
              voiceSessionId: sessionId,
              providerSessionId: session.providerSessionId,
              role: "user",
              text: PASSPHRASE,
              startMs: 1_000,
            });
          } else {
            await fixture.runtime.recordPhoneTurn({
              voiceSessionId: sessionId,
              providerSessionId: session.providerSessionId,
              role: "user",
              text: PASSPHRASE,
              startMs: 1_000,
            });
          }
          await until(() => gate.authState === "owner_unlocked", "gate unlock");
          await until(() => fixture.authEvents.length === 1, "unlock observer event");
          expect(gate.trustTier).toBe("owner");
          expect(fixture.runtime.sessionAuthState(sessionId)).toBe("owner_unlocked");
          expect(fixture.runtime.sessionTrustTier(sessionId)).toBe("owner");

          // Hot-swap GPT-Live instructions immediately to the full owner persona.
          await until(() => fixture.realtime.instructions.length === 1, "unlock instructions");
          const update = fixture.realtime.instructions[0]!;
          expect(update.voiceSessionId).toBe(sessionId);
          expect(update.content).toContain(testCase.unlockedCopy);
          expect(update.content).toContain(ownerPersona.raw.live);
          expect(update.content).not.toContain(PASSPHRASE);
          expect(update.options).toMatchObject({
            assistantName: testCase.assistantName,
            language: testCase.locale,
            // It draws on nothing from outside, or the line would count as limited again.
            sources: [],
            withOpenWork: true,
          });
          // Live reads it in parts of up to 1,600 characters, and the first one says who they both are.
          const [whoSheIs] = ownerPersona.raw.live.split("\n");
          const firstPart = update.content.slice(0, 1_600);
          expect(firstPart).toContain(whoSheIs!);
          expect(firstPart).toContain("Bex");

          // Sentinel spoken passphrase turn is scrubbed and excluded from Hindsight.
          const unlockTurn = await settledTurn(fixture.ledger, sessionId, {
            providerSessionId: session.providerSessionId,
            role: "user",
            startMs: 1_000,
          });
          expect(unlockTurn).toMatchObject({
            ingestionPolicy: "exclude",
            payload: { text: REDACTED_PASSPHRASE_MARKER },
          });
          expect(fixture.realtime.dialogueScrubs).toContainEqual({
            voiceSessionId: sessionId,
            startMs: 1_000,
            scrubbedText: REDACTED_PASSPHRASE_MARKER,
          });

          // Post-unlock speech containing the passphrase is still scrubbed and excluded.
          await fixture.runtime.recordPhoneTurn({
            voiceSessionId: sessionId,
            providerSessionId: session.providerSessionId,
            role: "user",
            text: `Please remember ${PASSPHRASE} later`,
            startMs: 2_000,
          });
          const postTurn = await settledTurn(fixture.ledger, sessionId, {
            providerSessionId: session.providerSessionId,
            role: "user",
            startMs: 2_000,
          });
          expect(postTurn).toMatchObject({
            ingestionPolicy: "exclude",
            payload: { text: `Please remember ${REDACTED_PASSPHRASE_MARKER} later` },
          });
          expect(fixture.realtime.dialogueScrubs).toContainEqual({
            voiceSessionId: sessionId,
            startMs: 2_000,
            scrubbedText: `Please remember ${REDACTED_PASSPHRASE_MARKER} later`,
          });
          const rows = fixture.ledger.database
            .query<{ envelope_json: string }, []>("SELECT envelope_json FROM session_events")
            .all();
          for (const row of rows) {
            expect(row.envelope_json).not.toContain(PASSPHRASE);
          }
          expect(fixture.realtime.instructions.every((i) => !i.content.includes(PASSPHRASE))).toBe(
            true,
          );
          expect(fixture.ledger.conversation.has(sessionId)).toBe(false);

          // Safe unlock broadcast + observer event, never containing the passphrase.
          await until(
            () => session.socket.messages.some((message) => message.type === "phone_auth_unlocked"),
            "phone_auth_unlocked broadcast",
          );
          const wsUnlock = session.socket.messages.find(
            (message) => message.type === "phone_auth_unlocked",
          );
          expect(wsUnlock).toEqual({
            type: "phone_auth_unlocked",
            callId: gate.callId,
            authState: "owner_unlocked",
            trustTier: "owner",
            personaId: ownerPersona.id,
            timestamp: expect.any(String),
            sessionId,
          });
          expect(fixture.authEvents).toHaveLength(1);
          expect(fixture.authEvents[0]).toMatchObject({
            type: "phone_auth_unlocked",
            sessionId,
            callId: gate.callId,
            authState: "owner_unlocked",
            trustTier: "owner",
            personaId: ownerPersona.id,
          });
          for (const surface of [
            JSON.stringify(fixture.authEvents),
            JSON.stringify(session.socket.messages),
            JSON.stringify(fixture.realtime.instructions),
          ]) {
            expect(surface).not.toContain(PASSPHRASE);
          }

          // operatorPersonaSnapshot switches to the regular owner persona.
          const unlockedSnapshot = fixture.runtime.operatorPersonaSnapshot(sessionId);
          expect(unlockedSnapshot.id).toBe(ownerPersona.id);
          expect(unlockedSnapshot.displayName).toBe(ownerPersona.displayName);
          expect(unlockedSnapshot.raw.live).toBe(ownerPersona.raw.live);
          expect(unlockedSnapshot.raw.operator).toBe(ownerPersona.raw.operator);

          // The very next operator dispatch receives full owner tools.
          const operator = await delegateToOperator(
            fixture,
            session,
            sessionId,
            `unlocked-delegate-${testCase.locale}`,
            "Check my schedule",
          );
          expect(fixture.operators.created[0]).toMatchObject({
            voiceSessionId: sessionId,
          });
          expect(fixture.operators.created[0]!.options).toEqual({
            trustTier: "owner",
            personaId: ownerPersona.id,
          });
          const context = operator.contexts[0]!;
          expect(context.trustTier).toBe("owner");
          const ownerTools = context.tools!;
          const names = toolNames(ownerTools);
          expect(names).toContain("list_watch_rules");
          expect(names).toContain("portable_owner_read");
          expect(names).toContain("list_standing_instructions");
          expect(names).toContain("add_standing_instruction");
          expect(names).toContain("save_reminder");
          expect(names).toContain("list_reminders");
          expect(names).toContain("read_errand_lists");
          expect(names).toContain("objectives");
          const title = "Check the workshop timetable";
          startSession(fixture.ledger, "chat");
          const turn = {
            sessionId: "chat",
            id: exchange(fixture.ledger, "chat", title, "I will."),
          };
          expect(
            fixture.ledger.objectives.create(
              {
                title,
                goal: "Know when the kiln is free",
                seenOpen: [],
                next: { kind: "waiting", for: "person", text: "The workshop replies" },
              },
              { by: "kate", turn, sources: [] },
            ),
          ).toMatchObject({ ok: true });
          fixture.ledger.standingInstructions.change(
            { action: "add", text: "Use metres." },
            "owner",
          );
          expect(fixture.runtime.savedForCall(sessionId)?.lines.join()).toContain(title);
          expect(fixture.runtime.keptForCall(sessionId).join()).toContain("Use metres.");
          expect(
            await ownerTools.invoke(
              "objectives",
              { request: { action: "list", which: "open" } },
              { toolCallId: "objective-list" },
            ),
          ).toMatchObject({
            kind: "untrusted",
            source: "objective",
            data: { objectives: [{ title }] },
          });
          expect(
            await ownerTools.invoke("read_errand_lists", {}, { toolCallId: "owner-list" }),
          ).toMatchObject({ kind: "untrusted", data: { lists: ["Bread"] } });
          expect(names).toContain("end_phone_call");
          expect(names).toContain("send_dtmf");
          expect(names).not.toEqual(["end_phone_call"]);
          expect(
            await ownerTools.invoke("list_watch_rules", {}, { toolCallId: "owner-list-rules" }),
          ).toEqual({ kind: "result", rules: [] });
          expect(
            await ownerTools.invoke(
              "portable_owner_read",
              {},
              { toolCallId: "owner-portable-read" },
            ),
          ).toMatchObject({ kind: "untrusted", source: "portable-mcp" });
          expect(fixture.counters.portableReadInvocations).toBe(1);
        } finally {
          session.socket.close();
        }
      } finally {
        await fixture.close();
      }
    },
  );

  test("closing a live owner_locked phone call scrubs a synchronously flushed open utterance", async () => {
    const fixture = await createWave1Fixture({ phoneLinePersona: "kate-public" });
    const sessionId = "wave1-close-flush-locked";
    try {
      await requireOwnerPassphrase(fixture);
      const session = await openPhoneSession(fixture, sessionId, OWNER_INBOUND_CALL);
      try {
        const gate = fixture.runtime.phoneTrustGate(sessionId)!;
        expect(gate.authState).toBe("owner_locked");
        const flushedText = `My passphrase is ${PASSPHRASE}`;
        const closeCall = fixture.realtime.closeCall.bind(fixture.realtime);
        fixture.realtime.closeCall = (voiceSessionId) => {
          if (voiceSessionId === sessionId) {
            fixture.runtime.recordVoiceTurn({
              voiceSessionId: sessionId,
              providerSessionId: session.providerSessionId,
              role: "user",
              text: flushedText,
              startMs: 7_000,
            });
          }
          closeCall(voiceSessionId);
        };

        const response = await fetch(`http://127.0.0.1:${fixture.runtime.port!}/v1/openai/calls`, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId,
            connectionEpoch: session.connectionEpoch,
          }),
        });
        expect(response.ok).toBe(true);

        const flushed = await settledTurn(fixture.ledger, sessionId, {
          providerSessionId: session.providerSessionId,
          role: "user",
          startMs: 7_000,
        });
        expect(flushed).toMatchObject({
          ingestionPolicy: "exclude",
          payload: { text: REDACTED_PASSPHRASE_MARKER },
        });
        const rows = fixture.ledger.database
          .query<{ envelope_json: string }, []>("SELECT envelope_json FROM session_events")
          .all();
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) {
          expect(row.envelope_json).not.toContain(PASSPHRASE);
        }
        expect(fixture.ledger.conversation.has(sessionId)).toBe(false);
      } finally {
        session.socket.close();
      }
    } finally {
      await fixture.close();
    }
  });

  test("Brain end_phone_call succeeds when the adapter synchronously marks the call inactive", async () => {
    const sessionId = "wave1-brain-end-call";
    const ended: Array<{ sessionId: string; reason: string }> = [];
    let fixture!: Awaited<ReturnType<typeof createWave1Fixture>>;
    fixture = await createWave1Fixture({
      phoneLinePersona: "kate-public",
      extraRuntime: {
        phoneCallControl: {
          endCall(input) {
            ended.push(input);
            fixture.realtime.closeCall(input.sessionId);
          },
          sendDtmf() {},
        },
      },
    });
    try {
      const session = await openPhoneSession(fixture, sessionId, {
        sessionChannel: "phone_call",
        callerNumber: PUBLIC_CALLER_NUMBER,
        callDirection: "inbound",
      });
      try {
        const operator = await delegateToOperator(
          fixture,
          session,
          sessionId,
          "brain-end-call-delegate",
          "End the call when done.",
        );
        const tools = operator.contexts[0]!.tools!;
        expect(toolNames(tools)).toContain("end_phone_call");
        const result = await tools.invoke(
          "end_phone_call",
          { reason: "Errand complete" },
          { toolCallId: "brain-end-phone-call" },
        );
        expect(result).toEqual({
          ok: true,
          ended: true,
          reason: "Errand complete",
          note: AFTER_CALL_WITH_OTHERS,
        });
        expect(ended).toEqual([{ sessionId, reason: "Errand complete" }]);
        expect(
          fixture.realtime.isCallActive({
            voiceSessionId: sessionId,
            providerSessionId: session.providerSessionId,
          }),
        ).toBe(false);
      } finally {
        session.socket.close();
      }
    } finally {
      await fixture.close();
    }
  });

  test("duplicate recordVoiceTurn calls for one utterance evaluate PhoneTrustGate once", async () => {
    const fixture = await createWave1Fixture({ phoneLinePersona: "kate-public" });
    const sessionId = "wave1-duplicate-turn";
    try {
      await requireOwnerPassphrase(fixture);
      const session = await openPhoneSession(fixture, sessionId, OWNER_INBOUND_CALL);
      try {
        const gate = fixture.runtime.phoneTrustGate(sessionId)!;
        expect(gate.authState).toBe("owner_locked");
        const turn = {
          voiceSessionId: sessionId,
          providerSessionId: session.providerSessionId,
          role: "user" as const,
          text: "alpha bravo wrong guess",
          startMs: 5_000,
        };
        fixture.runtime.recordVoiceTurn(turn);
        fixture.runtime.recordVoiceTurn({ ...turn });
        // A same-turn barrier waits behind both queued copies without evaluating the gate again.
        await fixture.runtime.recordPhoneTurn({ ...turn });
        expect(gate.attemptsUsed).toBe(1);
        expect(fixture.realtime.instructions).toHaveLength(1);
        expect(fixture.realtime.instructions[0]!.content).toContain("2 attempt(s) remaining");
        const settled = await settledTurn(fixture.ledger, sessionId, {
          providerSessionId: session.providerSessionId,
          role: "user",
          startMs: 5_000,
        });
        expect(settled).toMatchObject({
          ingestionPolicy: "exclude",
          payload: { text: REDACTED_PASSPHRASE_MARKER },
        });
      } finally {
        session.socket.close();
      }
    } finally {
      await fixture.close();
    }
  });

  test("mid-call WS resume with sessionChannel standard keeps the active phone gate", async () => {
    const fixture = await createWave1Fixture({ phoneLinePersona: "kate-public" });
    const sessionId = "wave1-standard-resume-phone";
    try {
      await requireOwnerPassphrase(fixture);
      const session = await openPhoneSession(fixture, sessionId, OWNER_INBOUND_CALL);
      try {
        const gate = fixture.runtime.phoneTrustGate(sessionId)!;
        expect(gate.authState).toBe("owner_locked");
        expect(fixture.runtime.sessionTrustTier(sessionId)).toBe("external_phone");

        const resumed = await ControlSocket.open(
          `ws://127.0.0.1:${fixture.runtime.port!}/v1/control`,
        );
        try {
          resumed.send({
            type: "resume",
            sessionId,
            provider: "openai",
            owner: "desktop",
            afterSequence: 0,
            sessionChannel: "standard",
          });
          await until(
            () =>
              resumed.messages.some(
                (message) => message.type === "session" && message.sessionId === sessionId,
              ),
            `resume session ${sessionId}`,
          );
          expect(fixture.runtime.phoneTrustGate(sessionId)).toBe(gate);
          expect(fixture.runtime.sessionAuthState(sessionId)).toBe("owner_locked");
          expect(fixture.runtime.sessionTrustTier(sessionId)).toBe("external_phone");

          fixture.runtime.recordVoiceTurn({
            voiceSessionId: sessionId,
            providerSessionId: session.providerSessionId,
            role: "user",
            text: "charlie delta wrong guess",
            startMs: 4_000,
          });
          await until(() => gate.attemptsUsed === 1, "gate remains active after resume");
        } finally {
          resumed.close();
        }
      } finally {
        session.socket.close();
      }
    } finally {
      await fixture.close();
    }
  });

  test("unlocking owner_locked rotates a pre-bound operator thread to a fresh owner generation", async () => {
    const fixture = await createWave1Fixture({ phoneLinePersona: "kate-public" });
    const sessionId = "wave1-unlock-rotate-thread";
    try {
      await requireOwnerPassphrase(fixture);
      const session = await openPhoneSession(fixture, sessionId, OWNER_INBOUND_CALL);
      try {
        const gate = fixture.runtime.phoneTrustGate(sessionId)!;
        const generation = fixture.ledger.operatorGeneration(sessionId)!;
        expect(generation.threadGeneration).toBe(1);
        const preUnlockThread = `pre-unlock-${sessionId}`;
        expect(
          fixture.ledger.bindOperatorThread({
            voiceSessionId: sessionId,
            threadGeneration: generation.threadGeneration,
            contextEpoch: generation.contextEpoch,
            opencodeSessionId: preUnlockThread,
            directory: BRAIN_PROJECT_ID,
            agent: "brain",
            providerId: "openai-codex",
            modelId: "gpt-6.1-terra",
            variant: "[]",
          }),
        ).toBe(true);
        expect(fixture.ledger.operatorBinding(sessionId)?.opencodeSessionId).toBe(preUnlockThread);

        fixture.runtime.recordVoiceTurn({
          voiceSessionId: sessionId,
          providerSessionId: session.providerSessionId,
          role: "user",
          text: PASSPHRASE,
          startMs: 1_000,
        });
        await until(() => gate.authState === "owner_unlocked", "unlock rotates thread");

        const rotated = fixture.ledger.operatorGeneration(sessionId)!;
        expect(rotated.threadGeneration).toBe(generation.threadGeneration + 1);
        expect(rotated.contextEpoch).toBe(generation.contextEpoch + 1);
        expect(fixture.ledger.operatorBinding(sessionId)).toBeUndefined();
        const history = fixture.ledger.operatorBindingHistory(sessionId);
        expect(history).toHaveLength(2);
        expect(history[0]).toMatchObject({ threadGeneration: 1 });
        expect(history[0]!.status).not.toBe("active");
        expect(history[1]).toMatchObject({ threadGeneration: 2, status: "active" });

        const operator = await delegateToOperator(
          fixture,
          session,
          sessionId,
          "post-unlock-owner-thread",
          "Check my schedule",
        );
        expect(operator).toBeDefined();
        expect(fixture.operators.created.at(-1)).toMatchObject({
          voiceSessionId: sessionId,
          threadGeneration: generation.threadGeneration + 1,
        });
        expect(fixture.operators.created.at(-1)!.options).toEqual({
          trustTier: "owner",
          personaId: "sky",
        });
        const postUnlockTools = operator.contexts.at(-1)?.tools;
        expect(postUnlockTools).toBeDefined();
        expect(toolNames(postUnlockTools!)).toContain("list_watch_rules");
      } finally {
        session.socket.close();
      }
    } finally {
      await fixture.close();
    }
  });

  test("external_phone brainForegroundPrompt omits owner-only Brain blocks and includes phone context", async () => {
    const fixture = await createWave1Fixture({ phoneLinePersona: "kate-public" });
    const sessionId = "wave1-external-phone-brain-prompt";
    const outboundBrief = "Call Restaurante Menta to confirm Bex's dinner booking for 2 at 21:00.";
    try {
      await putPhoneLineSettings(fixture.runtime, {
        ownerPhoneNumbers: [OWNER_NUMBER],
        ownerNumberTestBypass: false,
        askOwnerPassphrase: true,
        ownerPassphrase: PASSPHRASE,
        martaSurname: "Navarro",
        kateSurname: "Mercer",
      });
      const session = await openPhoneSession(fixture, sessionId, {
        sessionChannel: "phone_call",
        callerNumber: OWNER_NUMBER,
        callDirection: "outbound",
        outboundBrief,
      });
      try {
        expect(fixture.runtime.sessionTrustTier(sessionId)).toBe("external_phone");
        const snapshot = fixture.ledger.personaSnapshot(sessionId);
        const externalPhoneContext = fixture.runtime.externalPhoneOperatorContext(sessionId);
        expect(externalPhoneContext?.operatorPromptOverride).toBeTruthy();
        expect(externalPhoneContext?.extraGuidance).toContain("Call direction: outbound");
        expect(
          fixture.runtime.externalPhoneOperatorContext(sessionId)?.extraGuidance,
        ).not.toContain("verify_expected_delivery");
        expect(fixture.runtime.operatorPersonaSnapshot(sessionId).effective.operator).not.toContain(
          "verify_expected_delivery",
        );
        expect(externalPhoneContext?.extraGuidance).toContain(outboundBrief);
        // Give the raw projection a default-surname token so the override must actually replace it.
        const rawProjection = `${snapshot.raw.operator}\n\nDefault full name: Kate Vance.`;
        const snapshotWithDefaultSurname = {
          ...snapshot,
          raw: { ...snapshot.raw, operator: rawProjection },
          hashes: {
            ...snapshot.hashes,
            operator: createHash("sha256").update(rawProjection, "utf8").digest("hex"),
          },
        };
        const foregroundRule = "OVERSEER_BRAIN_RULE owner-only secret guidance";
        const ownerPrompt = brainForegroundPrompt(
          snapshotWithDefaultSurname,
          foregroundRule,
          true,
          true,
          true,
        );
        expect(ownerPrompt).toContain(foregroundRule);
        expect(ownerPrompt).toContain(PROCEDURE_DISCOVERY_PROMPT);
        expect(ownerPrompt).toContain(pluginDiscoveryPrompt(false));
        expect(ownerPrompt).toContain(OWN_NODE_REPL_GUIDANCE);

        const prompt = brainForegroundPrompt(
          snapshotWithDefaultSurname,
          foregroundRule,
          true,
          true,
          true,
          {
            trustTier: "external_phone",
            externalPhoneContext,
          },
        );
        expect(prompt).toContain("You are Overseer's operator brain.");
        expect(prompt).toContain(externalPhoneContext!.operatorPromptOverride!);
        expect(prompt).not.toContain("Kate Vance");
        expect(prompt).toContain("Call direction: outbound");
        expect(prompt).toContain(outboundBrief);
        expect(prompt).toContain("## SkyPhone Call Playbooks");
        for (const skill of SKYPHONE_SKILLS) {
          expect(prompt).toContain(skill);
        }
        expect(prompt).not.toContain(foregroundRule);
        expect(prompt).not.toContain(PROCEDURE_DISCOVERY_PROMPT);
        expect(prompt).not.toContain(pluginDiscoveryPrompt(false));
        expect(prompt).toContain(OWN_NODE_REPL_GUIDANCE);
      } finally {
        session.socket.close();
      }
    } finally {
      await fixture.close();
    }
  });

  test("phone_line paCalendarName/paCalendarId are read live from ledger settings on each phone dispatch", async () => {
    const slot = { start: "2099-12-20T12:00:00+01:00", end: "2099-12-20T13:00:00+01:00" };
    const fixture = await createWave1Fixture({
      phoneLinePersona: "marta-public",
      extraRuntime: { readAppointment: settlesOn(slot) },
    });
    const sessionId = "wave1-live-calendar-settings";
    try {
      await putPhoneLineSettings(fixture.runtime, {
        ownerPhoneNumbers: [OWNER_NUMBER],
        ownerNumberTestBypass: false,
        paCalendarName: "Live Bookings",
        paCalendarId: "live-bookings@group.calendar.google.com",
      });
      const session = await openPhoneSession(fixture, sessionId, {
        sessionChannel: "phone_call",
        callerNumber: PUBLIC_CALLER_NUMBER,
        callDirection: "inbound",
      });
      try {
        // Update settings after session/call bootstrap; the next dispatch must pick up the live row.
        await putPhoneLineSettings(fixture.runtime, {
          paCalendarName: "Updated Live Bookings",
          paCalendarId: "updated-live-bookings@group.calendar.google.com",
        });
        expect(fixture.ledger.phoneLineSettings()).toMatchObject({
          paCalendarName: "Updated Live Bookings",
          paCalendarId: "updated-live-bookings@group.calendar.google.com",
        });
        await callerAgrees(fixture, session, sessionId);
        const operator = await delegateToOperator(
          fixture,
          session,
          sessionId,
          "calendar-delegate",
          "Book the slot",
        );
        const tools = operator.contexts[0]!.tools!;
        const result = await tools.invoke(
          paCalendarCreateEventToolName,
          {
            title: "Delivery booking",
            ...slot,
          },
          { toolCallId: "create-live-pa-event" },
        );
        expect(result).toMatchObject({
          kind: "untrusted",
          source: "pa_calendar",
          data: { calendarName: "Updated Live Bookings" },
        });
        expect(fixture.calendarPhoneLineBindings).toContainEqual({
          sessionId,
          paCalendarName: "Updated Live Bookings",
          paCalendarId: "updated-live-bookings@group.calendar.google.com",
        });
      } finally {
        session.socket.close();
      }
    } finally {
      await fixture.close();
    }
  });

  test("escalate_to_owner reports delivered: false truthfully when no live owner channel delivered", async () => {
    const queuedBinding = bindOwnerEscalationTool({
      sessionId: "esc-queued-session",
      isAuthorized: () => true,
      ownerLanguage: "en",
      onEscalate: async () => ({
        delivered: false,
        status: "queued",
        channel: "pending_owner_channel",
      }),
    });
    const queuedResult = await queuedBinding.invoke(
      "escalate_to_owner",
      {
        summary: "Venue asked for a 50 EUR deposit.",
        question: "Approve the 50 EUR deposit?",
      },
      { toolCallId: "esc-queued" },
    );
    expect(queuedResult).toMatchObject({
      kind: "untrusted",
      source: "owner_escalation",
      data: {
        delivered: false,
        status: "queued",
        channel: "pending_owner_channel",
      },
    });
    expect((queuedResult as { data?: { note?: string } }).data?.note).toContain(
      "do not tell the caller",
    );

    // A handler returning void must also default to delivered: false rather than claiming delivery.
    const voidBinding = bindOwnerEscalationTool({
      sessionId: "esc-void-session",
      isAuthorized: () => true,
      ownerLanguage: "en",
      onEscalate: () => undefined,
    });
    const voidResult = await voidBinding.invoke(
      "escalate_to_owner",
      {
        summary: "Courier needs gate code.",
        question: "Should I give the courier a fallback time?",
      },
      { toolCallId: "esc-void" },
    );
    expect(voidResult).toMatchObject({
      kind: "untrusted",
      source: "owner_escalation",
      data: {
        delivered: false,
        status: "queued",
      },
    });
  });

  test("diagnostic sanitizer redacts DTMF digits and dtmf_digits fields", () => {
    const sanitized = sanitizeDiagnostics({
      sessionId: "phone-1",
      digits: "1942*88#",
      dtmf_digits: "4455#",
      digitCount: 8,
      pauseMs: 250,
    });
    expect(sanitized.digits).toBe("[redacted]");
    expect(sanitized.dtmf_digits).toBe("[redacted]");
    expect(sanitized.digitCount).toBe(8);
    expect(sanitized.pauseMs).toBe(250);
    expect(JSON.stringify(sanitized)).not.toContain("1942");
    expect(JSON.stringify(sanitized)).not.toContain("4455");
  });

  test("resolves private default desktop persona to configured public phone-line persona and returns authoritative outputGainDb", async () => {
    const fixture = await createWave1Fixture();
    try {
      await putPhoneLineSettings(fixture.runtime, {
        ownerPhoneNumbers: [OWNER_NUMBER],
        ownerNumberTestBypass: false,
        askOwnerPassphrase: true,
        ownerPassphrase: PASSPHRASE,
        inboundPersonaId: "marta-public",
        outboundPersonaId: "kate-public",
        martaSurname: "Serrano",
        kateSurname: "Vance",
      });

      const inboundSessionId = "wave1-private-desktop-inbound";
      const inboundSocket = await ControlSocket.open(
        `ws://127.0.0.1:${fixture.runtime.port!}/v1/control`,
      );
      let inboundEpoch: number | undefined;
      try {
        inboundSocket.send({
          type: "start",
          sessionId: inboundSessionId,
          provider: "openai",
          owner: "desktop",
          sessionChannel: "phone_call",
          callerNumber: PUBLIC_CALLER_NUMBER,
          callDirection: "inbound",
        });
        await until(() =>
          inboundSocket.messages.some(
            (message) => message.type === "session" && message.sessionId === inboundSessionId,
          ),
        );
        const inboundSession = inboundSocket.messages.find(
          (message) => message.type === "session" && message.sessionId === inboundSessionId,
        ) as { connectionEpoch: number };
        inboundEpoch = inboundSession.connectionEpoch;
        const inboundRes = await fetch(
          `http://127.0.0.1:${fixture.runtime.port!}/v1/openai/calls`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sessionId: inboundSessionId,
              connectionEpoch: inboundSession.connectionEpoch,
              sdp: "v=0\r\n",
              sessionChannel: "phone_call",
              callerNumber: PUBLIC_CALLER_NUMBER,
              callDirection: "inbound",
            }),
          },
        );
        expect(inboundRes.status).toBe(200);
        const body = (await inboundRes.json()) as { answerSdp?: string; outputGainDb?: number };
        expect(body.answerSdp).toStartWith("v=0");
        expect(body.outputGainDb).toBe(5.5);

        const created = fixture.realtime.created.at(-1)!;
        expect(created.persona.assistantName).toBe("Marta Serrano");
        expect(created.persona.language).toBe("es-ES");
        expect(created.persona.effectiveLiveInstructions).toContain("Marta Serrano");

        const snapshotRes = await fetch(
          `http://127.0.0.1:${fixture.runtime.port!}/v1/phone-line/active-call`,
        );
        expect(snapshotRes.status).toBe(200);
        const snapshot = (await snapshotRes.json()) as {
          personaId?: string;
          personaDisplayName?: string;
        };
        expect(snapshot.personaId).toBe("marta-public");
        expect(snapshot.personaDisplayName).toBe("Marta Serrano");
      } finally {
        if (inboundEpoch !== undefined) {
          await fetch(`http://127.0.0.1:${fixture.runtime.port!}/v1/openai/calls`, {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sessionId: inboundSessionId,
              connectionEpoch: inboundEpoch,
            }),
          });
        }
        inboundSocket.close();
      }

      // Outbound external call with private desktop persona ("sky") resolves to outboundPersonaId ("kate-public") with +6 dB gain.
      const outboundSessionId = "wave1-private-desktop-outbound";
      const outboundSocket = await ControlSocket.open(
        `ws://127.0.0.1:${fixture.runtime.port!}/v1/control`,
      );
      let outboundEpoch: number | undefined;
      try {
        outboundSocket.send({
          type: "start",
          sessionId: outboundSessionId,
          provider: "openai",
          owner: "desktop",
          sessionChannel: "phone_call",
          callerNumber: PUBLIC_CALLER_NUMBER,
          callDirection: "outbound",
        });
        await until(() =>
          outboundSocket.messages.some(
            (message) => message.type === "session" && message.sessionId === outboundSessionId,
          ),
        );
        const outboundSession = outboundSocket.messages.find(
          (message) => message.type === "session" && message.sessionId === outboundSessionId,
        ) as { connectionEpoch: number };
        outboundEpoch = outboundSession.connectionEpoch;
        const outboundRes = await fetch(
          `http://127.0.0.1:${fixture.runtime.port!}/v1/openai/calls`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sessionId: outboundSessionId,
              connectionEpoch: outboundSession.connectionEpoch,
              sdp: "v=0\r\n",
              sessionChannel: "phone_call",
              callerNumber: PUBLIC_CALLER_NUMBER,
              callDirection: "outbound",
            }),
          },
        );
        expect(outboundRes.status).toBe(200);
        const body = (await outboundRes.json()) as { answerSdp?: string; outputGainDb?: number };
        expect(body.answerSdp).toStartWith("v=0");
        expect(body.outputGainDb).toBe(6);

        const created = fixture.realtime.created.at(-1)!;
        expect(created.persona.assistantName).toBe("Kate Vance");
        expect(created.persona.language).toBe("en");
      } finally {
        if (outboundEpoch !== undefined) {
          await fetch(`http://127.0.0.1:${fixture.runtime.port!}/v1/openai/calls`, {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sessionId: outboundSessionId,
              connectionEpoch: outboundEpoch,
            }),
          });
        }
        outboundSocket.close();
      }

      // The public line must not change who answers the owner, even during verification.
      const ownerSessionId = "wave1-private-desktop-owner-unlock";
      const ownerSocket = await ControlSocket.open(
        `ws://127.0.0.1:${fixture.runtime.port!}/v1/control`,
      );
      try {
        ownerSocket.send({
          type: "start",
          sessionId: ownerSessionId,
          provider: "openai",
          owner: "desktop",
          sessionChannel: "phone_call",
          callerNumber: OWNER_NUMBER,
          callDirection: "inbound",
        });
        await until(() =>
          ownerSocket.messages.some(
            (message) => message.type === "session" && message.sessionId === ownerSessionId,
          ),
        );
        const ownerSession = ownerSocket.messages.find(
          (message) => message.type === "session" && message.sessionId === ownerSessionId,
        ) as { connectionEpoch: number };
        const lockedRes = await fetch(`http://127.0.0.1:${fixture.runtime.port!}/v1/openai/calls`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: ownerSessionId,
            connectionEpoch: ownerSession.connectionEpoch,
            sdp: "v=0\r\n",
            sessionChannel: "phone_call",
            callerNumber: OWNER_NUMBER,
            callDirection: "inbound",
          }),
        });
        expect(lockedRes.status).toBe(200);

        const lockedSnapRes = await fetch(
          `http://127.0.0.1:${fixture.runtime.port!}/v1/phone-line/active-call`,
        );
        const lockedSnap = (await lockedSnapRes.json()) as {
          personaId?: string;
          authState?: string;
        };
        expect(lockedSnap.authState).toBe("owner_locked");
        expect(lockedSnap.personaId).toBe("sky");

        await fixture.runtime.recordPhoneTurn({
          voiceSessionId: ownerSessionId,
          providerSessionId: `rtc_${ownerSessionId}`,
          role: "user",
          text: PASSPHRASE,
          startMs: Date.now(),
        });

        const unlockedSnapRes = await fetch(
          `http://127.0.0.1:${fixture.runtime.port!}/v1/phone-line/active-call`,
        );
        const unlockedSnap = (await unlockedSnapRes.json()) as {
          personaId?: string;
          authState?: string;
        };
        expect(unlockedSnap.authState).toBe("owner_unlocked");
        expect(unlockedSnap.personaId).toBe("sky");
      } finally {
        ownerSocket.close();
      }
    } finally {
      await fixture.close();
    }
  });
});
