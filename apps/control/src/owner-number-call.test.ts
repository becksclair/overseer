import { expect, onTestFinished, test } from "bun:test";
import { personaContracts } from "@overseer/personas";
import { REDACTED_PASSPHRASE_MARKER } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { captured, connect, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { makeSettings, phoneLine } from "./outbound-errand-fixture.ts";
import { OutboundErrandOrchestrator } from "./outbound-errand.ts";
import {
  dayWith,
  line,
  lineSession,
  passphrase,
  RULE,
  saveRule,
  setup,
} from "./owner-line-fixture.ts";
import type { PhoneLineControlBridge } from "./phone-line-control.ts";
import { choosePersona, openCall, putPhoneLineSettings } from "./phone-runtime-fixture.ts";

useBrainDaemon();

const STRANGER = "+12025550177";

type Setup = NonNullable<Parameters<typeof setup>[0]>;
type OnLine = Awaited<ReturnType<typeof setup>>;

const ring = (options: Setup = {}) => setup({ asks: false, ...options });
const reports = ({ ledger }: OnLine) =>
  ledger.database.query("SELECT 1 FROM incoming_calls").all().length;
/** The same line rings again, in place of the call before it. */
async function ringAgain(at: OnLine, callerNumber: string | null, sessionId = lineSession) {
  const call = { ...line, callerNumber };
  const phone = await connect(at.work.runtime.port!, sessionId, {
    type: sessionId === lineSession ? "resume" : "start",
    owner: "desktop",
    ...call,
  });
  onTestFinished(() => phone.close());
  await openCall(at.work.runtime, sessionId, phone.epoch, call);
}

test.each([
  ["en", "sky", "marta"],
  ["es-ES", "marta", "sky"],
  ["it-IT", "renata", "sky"],
] as const)(
  "from the owner's number, the call starts as theirs in the persona of their chat (%s)",
  async (language, persona, other) => {
    const { extra } = dayWith("Choir rehearsal");
    const at = await ring({
      personaId: persona,
      extra,
      // The session of the line starts with whatever is the default by then.
      before: async (work) => {
        choosePersona(work.ledger, other);
        await saveRule(work, RULE);
      },
    });
    const { calls, work, ledger, say, phone } = at;
    expect(work.runtime.sessionAuthState(lineSession)).toBe("owner_unlocked");
    expect(work.runtime.sessionTrustTier(lineSession)).toBe("owner");

    const { displayName, raw } = ledger.personaPackage(persona);
    const [started] = calls.created;
    expect(started!.persona).toMatchObject({ assistantName: displayName, language });
    const told = started!.persona!.effectiveLiveInstructions;
    if (language === "it-IT") {
      expect(told).toContain("[TI CHIAMA BEX]");
      expect(started!.persona!.voice).toBe("voice_6b3305bc96b48191b9e3161f76fea45b");
    }
    for (const own of [raw.live, RULE, "Choir rehearsal"]) expect(told).toContain(own);
    // Told that she always speaks her own language, she translated for nobody.
    expect(told).toContain(personaContracts(language).languages);
    expect(told).not.toMatch(
      /\b(?:always|only|siempre|solo|sempre)(?: \S+){0,2} (?:english|español|castellano|italiano)\b/iu,
    );
    // The day goes by the zone of the owner, and not by the one of this computer.
    expect(told).toContain("Kiritimati");
    expect(told).not.toContain("owner_locked");

    expect(phone.messages.filter(({ type }) => type === "phone_auth_unlocked")).toEqual([]);
    expect(reports(at)).toBe(0);
    await say("The spare key hangs by the boat house.");
    expect(ledger.replay(lineSession, 0).events.map(({ payload }) => payload)).toContainEqual(
      expect.objectContaining({ text: "The spare key hangs by the boat house." }),
    );
  },
);

test("what the owner says from their number is theirs, for their work and for memory", async () => {
  const at = await ring();
  await at.ask("Which day is the ferry?", []);
  await until(() => at.finished() === 1);
  const [job] = outcomes(at.ledger, lineSession);
  expect(job).toBeDefined();
  expect(captured(at.ledger, lineSession)).not.toEqual([]);
  expect(at.ledger.isCallersThread(lineSession)).toBe(false);
});

test.each([
  ["another number", STRANGER],
  ["a hidden number", null],
])("%s is a caller as before", async (_who, from) => {
  const { extra } = dayWith("Choir rehearsal");
  const at = await ring({ extra, before: (work) => saveRule(work, RULE) });
  const privateWords = "The spare key hangs by the boat house.";
  await at.say(privateWords);
  await at.hang();
  await ringAgain(at, from, "stranger");
  const { runtime } = at.work;
  expect(runtime.sessionAuthState("stranger")).toBe("external_public");
  expect(runtime.sessionTrustTier("stranger")).toBe("external_phone");
  const told = JSON.stringify(at.calls.created.at(-1));
  expect(told).toContain(RULE);
  expect(told).not.toContain("Choir rehearsal");
  expect(told).not.toContain(privateWords);
  expect(reports(at)).toBe(1);
});

test("the owner can still ring as a stranger", async () => {
  const at = await ring();
  await putPhoneLineSettings(at.work.runtime, { ownerNumberTestBypass: true });
  await ringAgain(at, line.callerNumber, "roleplay");
  expect(at.work.runtime.sessionAuthState("roleplay")).toBe("external_public");
});

test.each([
  ["", {}],
  [", also after the direction", { callDirection: "inbound" }],
])("a number that only comes with the call opens the line as well%s", async (_after, start) => {
  const { extra } = dayWith("Choir rehearsal");
  const at = await ring({ extra });
  const { runtime } = at.work;
  const phone = await connect(runtime.port!, "late", {
    type: "start",
    owner: "desktop",
    sessionChannel: "phone_call",
    ...start,
  });
  onTestFinished(() => phone.close());
  expect(runtime.sessionAuthState("late")).toBe("external_public");
  await openCall(runtime, "late", phone.epoch, line);
  expect(runtime.sessionAuthState("late")).toBe("owner_unlocked");
  const told = at.calls.created.at(-1)!.persona!.effectiveLiveInstructions;
  expect(told).toContain("Choir rehearsal");
  expect(told).toContain("Kiritimati");
});

test("a call that comes back after its media broke off is still theirs", async () => {
  const { extra } = dayWith("Choir rehearsal");
  const at = await ring({ extra, before: (work) => saveRule(work, RULE) });
  await openCall(at.work.runtime, lineSession, at.phone.epoch, line);
  expect(at.calls.created).toHaveLength(2);
  expect(at.work.runtime.sessionAuthState(lineSession)).toBe("owner_unlocked");
  const told = JSON.stringify(at.calls.created[1]);
  for (const own of [RULE, "Choir rehearsal"]) expect(told).toContain(own);
  expect(reports(at)).toBe(0);
});

test("after a restart in the middle of a call, the next one is the owner's again", async () => {
  const at = await ring();
  await at.work.restart();
  await ringAgain(at, line.callerNumber, "after");
  expect(at.work.runtime.sessionAuthState("after")).toBe("owner_unlocked");
  expect(reports(at)).toBe(0);
});

test.each([
  ["another number after the owner's", line.callerNumber, STRANGER, "external_public"],
  ["a hidden number after the owner's", line.callerNumber, null, "external_public"],
  ["the owner's number after another", STRANGER, line.callerNumber, "owner_unlocked"],
] as const)("two calls in a row on one session: %s", async (_which, first, second, state) => {
  const at = await ring({ from: first });
  at.calls.endLine(lineSession);
  await ringAgain(at, second);
  expect(at.work.runtime.sessionAuthState(lineSession)).toBe(state);
});

/** What the phone sends for a hidden number: a call that comes in, and no number at all. */
const HIDDEN = { sessionChannel: "phone_call", callDirection: "inbound" } as const;

async function openLine(at: OnLine, start: object, call: object, sessionId = lineSession) {
  const { runtime } = at.work;
  const phone = await connect(runtime.port!, sessionId, { owner: "desktop", ...start });
  onTestFinished(() => phone.close());
  await openCall(runtime, sessionId, phone.epoch, call);
  return runtime.sessionAuthState(sessionId);
}
const resumeLine = (at: OnLine, start: object, call: object) =>
  openLine(at, { type: "resume", ...start }, call);

test.each([
  ["nobody gives a number", HIDDEN, HIDDEN, "external_public"],
  ["the session is resumed with the owner's", line, HIDDEN, "owner_unlocked"],
  ["the call comes with the owner's", HIDDEN, line, "owner_unlocked"],
  [
    "the session is resumed with another's",
    { ...line, callerNumber: STRANGER },
    HIDDEN,
    "external_public",
  ],
] as const)(
  "a number counts for one call: after the owner's, %s",
  async (_what, start, call, state) => {
    const at = await ring();
    at.calls.endLine(lineSession);
    expect(await resumeLine(at, start, call)).toBe(state);
  },
);

test("a number that was given again during a call goes with that call too", async () => {
  const at = await ring();
  expect(await resumeLine(at, line, HIDDEN)).toBe("owner_unlocked");
  at.calls.endLine(lineSession);
  expect(await resumeLine(at, HIDDEN, HIDDEN)).toBe("external_public");
});

test("a number that comes up during somebody's call does not make it the owner's", async () => {
  const at = await ring();
  const { runtime } = at.work;
  const resume = { type: "resume", ...line };
  expect(await openLine(at, { type: "start", ...HIDDEN }, HIDDEN, "hidden")).toBe(
    "external_public",
  );
  expect(await openLine(at, resume, line, "hidden")).toBe("external_public");
  expect(runtime.sessionTrustTier("hidden")).toBe("external_phone");
});

test("the switch counts from the next call, either way", async () => {
  const at = await ring();
  const { runtime } = at.work;
  await putPhoneLineSettings(runtime, { askOwnerPassphrase: true, ownerPassphrase: passphrase });
  expect(runtime.sessionAuthState(lineSession)).toBe("owner_unlocked");

  at.calls.endLine(lineSession);
  await ringAgain(at, line.callerNumber);
  expect(runtime.sessionAuthState(lineSession)).toBe("owner_locked");
  await putPhoneLineSettings(runtime, { askOwnerPassphrase: false });
  expect(runtime.sessionAuthState(lineSession)).toBe("owner_locked");

  at.calls.endLine(lineSession);
  await ringAgain(at, line.callerNumber);
  expect(runtime.sessionAuthState(lineSession)).toBe("owner_unlocked");
});

test("a saved passphrase is not asked for, and stays out of the record if it is said", async () => {
  const at = await ring({
    before: ({ runtime }) => putPhoneLineSettings(runtime, { ownerPassphrase: passphrase }),
  });
  await putPhoneLineSettings(at.work.runtime, { ownerPassphrase: passphrase });
  await ringAgain(at, line.callerNumber, "saved");
  const { runtime } = at.work;
  expect(runtime.sessionAuthState("saved")).toBe("owner_unlocked");
  const gate = runtime.phoneTrustGate("saved")!;
  expect(gate.verificationCue).toBeUndefined();
  expect(gate.issueEnrolledDeviceUnlockChallenge("pocket")).toBeUndefined();
  expect(await gate.handleCallerUtterance(passphrase)).toMatchObject({
    outcome: "already_unlocked",
    sanitizedText: REDACTED_PASSPHRASE_MARKER,
  });
});

test("when Overseer rings its own line from the owner's phone, nobody there is the owner", async () => {
  let sentFrom = "pocket";
  const bridge = {
    ...phoneLine,
    placeCall: async (_number, options) => {
      options?.onSent?.(sentFrom);
      return { ok: true, commandId: "dial", timestamp: new Date().toISOString() };
    },
  } as PhoneLineControlBridge;
  let errands!: OutboundErrandOrchestrator;
  const at = await ring({
    extra: (ledger) => {
      errands = new OutboundErrandOrchestrator({
        phoneLineControl: bridge,
        store: ledger.phoneErrands,
        researchSources: {},
        getPhoneLineSettings: () => makeSettings({ ownerPhoneNumbers: [line.callerNumber] }),
        asyncScrubber: async (text) => text,
        ownerLocale: () => "en",
        schedulerIntervalMs: 0,
      });
      onTestFinished(() => errands.close());
      return { phoneLineControl: bridge, outboundErrands: errands };
    },
  });
  const { runtime } = at.work;
  await at.hang();
  const dial = (venueName: string, phoneNumber: string) =>
    errands.executeOutboundErrand("chat", {
      venueName,
      goal: "Ask whether the ferry sails",
      mandate: { action: "information", requested: ["etaOrTime"] },
      phoneNumber,
      targetLanguage: "en",
      policy: { maxRetryAttempts: 0 },
    });

  expect(await dial("The line itself", "+12025550160")).toMatchObject({ status: "dialing" });
  await ringAgain(at, line.callerNumber, "own");
  expect(runtime.sessionAuthState("own")).toBe("external_public");
  const told = JSON.stringify(at.calls.created.at(-1));
  expect(told).not.toContain("owner_locked");
  const turn = { providerSessionId: "rtc_own", role: "user" as const, startMs: 1000 };
  runtime.recordVoiceTurn({ ...turn, voiceSessionId: "own", text: "Yes, book it.", sources: [] });
  await until(() => at.ledger.hasEvent("voice:rtc_own:user:1000"));
  await runtime.handleOpenAiFunctionCall({
    voiceSessionId: "own",
    providerSessionId: "rtc_own",
    providerCallId: "book",
    name: "delegate_to_operator",
    instruction: "Book it.",
    said: [turn],
  });
  expect(at.ledger.isCallersThread("own")).toBe(true);
  expect(captured(at.ledger, "own")).toEqual([]);

  // The other end of that call, and then an errand with somebody else that is well under way.
  const other = await connect(runtime.port!, "errand", { type: "start", owner: "desktop" });
  onTestFinished(() => other.close());
  await openCall(runtime, "errand", other.epoch, {
    ...line,
    callerNumber: "+12025550160",
    callDirection: "outbound",
  });
  await ringAgain(at, line.callerNumber, "later");
  expect(runtime.sessionAuthState("later")).toBe("owner_unlocked");

  sentFrom = "line";
  expect(await dial("A museum", "+12025550161")).toMatchObject({ status: "dialing" });
  await ringAgain(at, line.callerNumber, "beside");
  expect(runtime.sessionAuthState("beside")).toBe("owner_unlocked");
});
