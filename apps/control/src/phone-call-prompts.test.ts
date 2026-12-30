import { isPublicPersona, type PersonaSnapshot, personaCallLanguage } from "@overseer/personas";
import { withSpokenCodes } from "@overseer/provider-openai";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { callClock } from "./call-clock.ts";
import {
  EXTERNAL_PUBLIC_BASE_ALLOWED_TOOL_NAMES,
  OUTBOUND_OWNER_ESCALATION_TOOL_NAME,
} from "./external-phone-policy.ts";
import { brainForegroundPrompt } from "./operator-drivers.ts";
import { matchPendingCallbackToolName } from "./outbound-errand.ts";
import { type Call, openPhoneCall, personas, TIME_ZONE } from "./phone-call-prompts-fixture.ts";
import {
  buildExternalPublicPhoneInstructions,
  type buildPhoneCallContextBlock,
  loadSkyphoneSkills,
} from "./phone-call-prompt.ts";
import { answerIn, PHONE_WORK } from "./phone-call-rules.ts";
import { ownerQuestionGuidance } from "./phone-escalation-tool.ts";
import { HEARD_IN_PUBLIC } from "./source-facts.ts";
import { VOICE_SPEAKS_WITH_THEM } from "./voice-note.ts";

type Facts = Omit<Parameters<typeof buildPhoneCallContextBlock>[0], "locale">;

beforeAll(() => void setSystemTime(new Date("2026-12-30T12:00:00Z")));
afterAll(() => void setSystemTime());

const skyphoneSkills = await loadSkyphoneSkills();
const speakers = personas.all().filter(isPublicPersona);

/** What the voice takes on a call with these facts. */
function told(persona: PersonaSnapshot, facts: Facts) {
  const phoneLine = { kateSurname: "", martaSurname: "" };
  const line = { ...facts, timeZone: TIME_ZONE };
  const { instructions } = buildExternalPublicPhoneInstructions({
    persona,
    phoneLine,
    skyphoneSkills,
    ...line,
  });
  return instructions;
}

/** Stands for what the call is about, which both read. */
const BRIEF = "<brief>";
const RINGS_IN = {
  callDirection: "inbound",
  allowOwnerEscalation: false,
  courierCheckAvailable: true,
} as const;
const PLACED = {
  callDirection: "outbound",
  allowOwnerEscalation: true,
  outboundBrief: BRIEF,
} as const;
type Piece = Exclude<keyof typeof PHONE_WORK, "role">;
/**
 * Written by hand and kept so: which call has which facts, what the work is told on it besides its
 * role, and what the owner asked for. The voices take turns, as nothing here may depend on them, and
 * nobody has prepared anything for Lola.
 */
const CASES: [Call, string, Facts, Piece[], string[]][] = [
  ["incoming", "kate-public", RINGS_IN, ["incoming", "reported", "time"], []],
  ["withheld", "lola-public", { ...RINGS_IN, isWithheld: true }, ["incoming", "time"], []],
  [
    "callback",
    "renata-public",
    { ...RINGS_IN, inboundCallbackHint: BRIEF },
    ["incoming", "reported", "callback", "time"],
    [
      "Ritirare la lampada L-20 da martedì, oppure venerdì.",
      "Lavare a secco il cappotto C-7, fino a 30 euro.",
    ],
  ],
  [
    "errand",
    "marta-public",
    PLACED,
    ["placed", "time"],
    ["Reserva una mesa para dos el viernes a las ocho."],
  ],
  [
    "goal",
    "renata-public",
    { ...PLACED, goalCall: true },
    ["placed"],
    ["Prenota un tavolo per due venerdì alle otto."],
  ],
  [
    "information",
    "kate-public",
    PLACED,
    ["placed", "time"],
    ["Ask what the set menu on Friday costs for two."],
  ],
];

/** What stands where the brief goes, if all the rest is as it should be. */
function briefIn(actual: string, expected: string): string {
  const [before = "", after = ""] = expected.split(BRIEF);
  const hasBrief = expected.includes(BRIEF);
  const brief = hasBrief ? actual.slice(before.length, actual.length - after.length) : "";
  expect(actual).toBe(`${before}${brief}${after}`);
  return brief;
}

const calls = new Map<Call, ReturnType<typeof openPhoneCall>>();
/** Each call is opened once, for the test that comes to it first. */
function callOf(kind: Call) {
  const [, id, , , asked] = CASES.find(([each]) => each === kind)!;
  const call = calls.get(kind) ?? openPhoneCall(kind, id, asked);
  calls.set(kind, call);
  return call;
}

test.each(CASES)(
  "%s: both are told what this call takes and no more",
  async (kind, id, facts, pieces, asked) => {
    const persona = personas.get(id);
    const language = personaCallLanguage(persona);
    const call = await callOf(kind);

    const { role, time, ...fixed } = PHONE_WORK;
    const work = [
      role,
      ...pieces.map((piece) => (piece === "time" ? time(false) : fixed[piece])),
      `It is now: ${callClock(new Date(), TIME_ZONE)}. Count "tomorrow" or "Friday" from there. The time zone is only for you.`,
      ...(asked.length ? [BRIEF] : []),
    ].join("\n\n");
    const options = { trustTier: "external_phone", externalPhoneContext: work } as const;
    const brief = briefIn(
      call.work,
      brainForegroundPrompt(persona, undefined, true, true, false, options),
    );
    for (const goal of asked) expect(brief).toContain(goal);
    expect(briefIn(call.voice, told(persona, facts))).toBe(withSpokenCodes(brief, language));

    const asksOwner = facts.allowOwnerEscalation ? [ownerQuestionGuidance("en")] : [];
    const note = [...asksOwner, HEARD_IN_PUBLIC, answerIn(language), VOICE_SPEAKS_WITH_THEM];
    expect(call.note).toBe(note.join("\n\n"));
  },
);

/**
 * Whether the wording says what is meant, no test can tell. This one sees that it is no longer what
 * somebody last read. After a change read it for the voice and for the work, the three languages
 * side by side, and then put in the new value. What the work is given is in it as it left the
 * runtime, with the brief that the voice has too.
 */
test("the wording is what was last read, and one for each language", async () => {
  const otherTools = { ...RINGS_IN, courierCheckAvailable: false, canSaveToCalendar: true };
  const facts = [otherTools, ...CASES.map(([, , each]) => each)];
  const nobody = { live: "-", operator: "-" };
  const rules = speakers.map((persona) => [
    ...facts.map((each) => told({ ...persona, raw: nobody }, each)),
    brainForegroundPrompt(persona, undefined, true, true, false, { trustTier: "external_phone" }),
  ]);
  const languages = new Set(speakers.map(personaCallLanguage));
  expect(new Set(rules.map((each) => each.join()))).toHaveProperty("size", languages.size);

  const given = await Promise.all(CASES.map(([kind]) => callOf(kind)));
  // What only calls have. The rest is in the chat too and has its words from there.
  const ofCalls = new Set<string>([
    ...EXTERNAL_PUBLIC_BASE_ALLOWED_TOOL_NAMES,
    OUTBOUND_OWNER_ESCALATION_TOOL_NAME,
    matchPendingCallbackToolName,
  ]);
  const tools = given.flatMap((call) => call.tools.filter(({ name }) => ofCalls.has(name)));
  expect(new Set(tools.map(({ name }) => name))).toHaveProperty("size", 6);

  const wording = new Set([
    ...rules.flat(),
    PHONE_WORK.time(true),
    ...given.flatMap(({ work, note }) => [work, note]),
    ...tools.map(({ name, description }) => `${name}: ${description}`),
  ]);
  const text = [...wording]
    .toSorted()
    .join("\n")
    .replace(/\d+:\d\d/gu, "<time>");
  expect(createHash("sha256").update(text).digest("hex").slice(0, 16)).toBe("db17f512da1a0446");
});
