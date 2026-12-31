import { callSpokenCodeRule, isPublicPersona, personaCallLanguage } from "@overseer/personas";
import { CALL_LANGUAGES } from "@overseer/protocol";
import { withSpokenCodes } from "@overseer/provider-openai";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { callClock } from "./call-clock.ts";
import {
  EXTERNAL_PUBLIC_BASE_ALLOWED_TOOL_NAMES,
  OUTBOUND_OWNER_ESCALATION_TOOL_NAME,
} from "./external-phone-policy.ts";
import { brainForegroundPrompt } from "./operator-drivers.ts";
import { CALLBACK_HINTS, matchPendingCallbackToolName } from "./outbound-errand.ts";
import {
  applyPhonePersonaSurname,
  buildExternalPublicPhoneInstructions,
} from "./phone-call-prompt.ts";
import { type Call, openPhoneCall, personas, TIME_ZONE } from "./phone-call-prompts-fixture.ts";
import { answerIn, PHONE_CLOCK, PHONE_VOICE, PHONE_WORK } from "./phone-call-rules.ts";
import { formatPolicyPromptConstraints } from "./phone-errand-policy.ts";
import { ownerQuestionGuidance } from "./phone-escalation-tool.ts";
import { HEARD_IN_PUBLIC } from "./source-facts.ts";
import { VOICE_SPEAKS_WITH_THEM } from "./voice-note.ts";

beforeAll(() => void setSystemTime(new Date("2026-12-30T12:00:00Z")));
afterAll(() => void setSystemTime());

const phoneLine = { kateSurname: "", martaSurname: "" };

/** Stands for what the call is about, which both read. */
const BRIEF = "<brief>";
type Piece = Exclude<keyof typeof PHONE_WORK, "role">;
/**
 * Written by hand and kept so: what is told on which call besides the core and the role, and what
 * the owner asked for. The voices take turns, as nothing here may depend on them, and nobody has
 * prepared anything for Lola.
 */
const CASES: [Call, string, Piece[], string[]][] = [
  ["incoming", "kate-public", ["incoming", "reported", "time"], []],
  ["withheld", "lola-public", ["incoming", "time"], []],
  [
    "callback",
    "renata-public",
    ["incoming", "reported", "callback", "time"],
    [
      "Ritirare la lampada L-20 da martedì, oppure venerdì.",
      "Lavare a secco il cappotto C-7, fino a 30 euro.",
    ],
  ],
  [
    "errand",
    "marta-public",
    ["placed", "time"],
    ["Reserva una mesa para dos el viernes a las ocho."],
  ],
  ["goal", "renata-public", ["placed"], ["Prenota un tavolo per due venerdì alle otto."]],
  [
    "information",
    "kate-public",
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

const rulesFor = (kind: Call) =>
  kind === "information"
    ? []
    : ["Hang up when you reach voicemail.", "Never book before 10.", "Call me Bex in chat."];

const calls = new Map<Call, ReturnType<typeof openPhoneCall>>();
/** Each call is opened once, for the test that comes to it first. */
function callOf(kind: Call) {
  const [, id, , asked] = CASES.find(([each]) => each === kind)!;
  const call = calls.get(kind) ?? openPhoneCall(kind, id, asked, rulesFor(kind));
  calls.set(kind, call);
  return call;
}

test.each(CASES)(
  "%s: both are told what this call takes and no more",
  async (kind, id, pieces, asked) => {
    const persona = personas.get(id);
    const language = personaCallLanguage(persona);
    const call = await callOf(kind);
    const now = callClock(new Date(), TIME_ZONE);
    const about = asked.length ? [BRIEF] : [];
    const rules = rulesFor(kind);
    const list = JSON.stringify(rules);
    expect(call.workRules).toBe(rules.length ? `${PHONE_VOICE.standing.en}\n${list}` : "");
    const names = call.tools.map(({ name }) => name);
    expect(names).toContain("end_phone_call");
    for (const action of ["add", "update", "delete"])
      expect(names).not.toContain(`${action}_standing_instruction`);

    const { role, time, ...fixed } = PHONE_WORK;
    const work = [
      role,
      ...pieces.map((piece) => (piece === "time" ? time(false) : fixed[piece])),
      PHONE_CLOCK.en(now),
      ...about,
    ].join("\n\n");
    const options = { trustTier: "external_phone", externalPhoneContext: work } as const;
    const brief = briefIn(
      call.work,
      brainForegroundPrompt(persona, undefined, true, true, false, options),
    );
    const sections = brief.split("\n<untrusted_errand_research>\n");
    expect(sections).toHaveLength(asked.length + 1);
    for (const [index, goal] of asked.entries()) {
      expect(sections[index]).toContain(goal);
      const [notes] = sections[index + 1]!.split("\n</untrusted_errand_research>");
      expect(notes).not.toContain(goal);
    }

    const voice = [
      applyPhonePersonaSurname(persona, phoneLine).livePrompt,
      callSpokenCodeRule(language),
      PHONE_VOICE.core[language],
      PHONE_CLOCK[language](now),
      ...pieces.flatMap((piece) => (piece === "callback" ? [] : PHONE_VOICE[piece][language])),
      ...(rules.length ? [`${PHONE_VOICE.standing[language]}\n${list}`] : []),
      ...about,
    ].join("\n\n");
    expect(briefIn(call.voice, voice)).toBe(withSpokenCodes(brief, language));

    const asksOwner = pieces.includes("placed") ? [ownerQuestionGuidance("en")] : [];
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
  const facts = Array.from({ length: 16 }, (_, bits) => ({
    callDirection: bits & 1 ? ("inbound" as const) : ("outbound" as const),
    allowOwnerEscalation: !!(bits & 2),
    goalCall: !!(bits & 4),
    isWithheld: !!(bits & 8),
  }));
  const speakers = personas.all().filter(isPublicPersona);
  const rules = speakers.map((persona) => [
    ...facts.map(
      (each) =>
        buildExternalPublicPhoneInstructions({
          persona: { ...persona, raw: { live: "-", operator: "-" } },
          phoneLine,
          timeZone: TIME_ZONE,
          ...each,
        }).instructions,
    ),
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
    ...Object.values(PHONE_VOICE.standing),
    ...Object.values(PHONE_VOICE.replaced),
    PHONE_WORK.time(true),
    JSON.stringify(CALLBACK_HINTS),
    ...[null, { maxBudgetEur: 1 }].flatMap((policy) =>
      CALL_LANGUAGES.flatMap((language) => formatPolicyPromptConstraints(policy, language)),
    ),
    ...given.flatMap(({ work, note }) => [work, note]),
    ...tools.map(({ name, description }) => `${name}: ${description}`),
  ]);
  const text = [...wording]
    .toSorted()
    .join("\n")
    .replace(/\d+:\d\d/gu, "<time>");
  expect(createHash("sha256").update(text).digest("hex").slice(0, 16)).toBe("cf973ab724d333ec");
});
