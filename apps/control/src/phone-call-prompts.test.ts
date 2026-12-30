import { type PersonaSnapshot, personaCallLanguage } from "@overseer/personas";
import type { CallLanguageCatalog } from "@overseer/protocol";
import { withSpokenCodes } from "@overseer/provider-openai";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { brainForegroundPrompt } from "./operator-drivers.ts";
import { type Call, openPhoneCall, personas, TIME_ZONE } from "./phone-call-prompts-fixture.ts";
import {
  buildExternalPublicPhoneInstructions,
  buildPhoneCallContextBlock,
  formatSkyphoneSkillsPrompt,
  loadSkyphoneSkills,
} from "./phone-call-prompt.ts";
import { ownerQuestionGuidance } from "./phone-escalation-tool.ts";
import { HEARD_IN_PUBLIC } from "./source-facts.ts";
import { VOICE_SPEAKS_WITH_THEM } from "./voice-note.ts";

type Facts = Omit<Parameters<typeof buildPhoneCallContextBlock>[0], "locale" | "isForVoice">;

beforeAll(() => void setSystemTime(new Date("2026-12-30T12:00:00Z")));
afterAll(() => void setSystemTime());

const skyphoneSkills = await loadSkyphoneSkills();
const SPEAKS: CallLanguageCatalog<string> = {
  en: "kate-public",
  "es-ES": "marta-public",
  "it-IT": "renata-public",
};

/** What a call with these facts takes. Of the persona only her character and her language count. */
function told({ raw, ...persona }: Pick<PersonaSnapshot, "raw" | "language">, facts: Facts) {
  const locale = personaCallLanguage(persona);
  const speaker = { ...personas.get(SPEAKS[locale]), raw };
  const phoneLine = { kateSurname: "", martaSurname: "" };
  const line = { ...facts, timeZone: TIME_ZONE };
  const { instructions } = buildExternalPublicPhoneInstructions({
    persona: speaker,
    phoneLine,
    skyphoneSkills,
    ...line,
  });
  const extraGuidance = [
    buildPhoneCallContextBlock({ locale, ...line }),
    formatSkyphoneSkillsPrompt(skyphoneSkills),
  ].join("\n\n");
  return { voice: instructions, work: { operatorPromptOverride: raw.operator, extraGuidance } };
}

/** Stands for what the call is about, which both read. */
const BRIEF = "<brief>";
const RINGS_IN = { callDirection: "inbound", allowOwnerEscalation: false } as const;
const PLACED = {
  callDirection: "outbound",
  allowOwnerEscalation: true,
  outboundBrief: BRIEF,
} as const;
/**
 * Written by hand and kept so: which call has which facts, and what the owner asked for on it. The
 * voices take turns, as nothing here may depend on them, and nobody has prepared anything for Lola.
 */
const CASES: [Call, string, Facts, string[]][] = [
  ["incoming", "kate-public", RINGS_IN, []],
  ["withheld", "lola-public", { ...RINGS_IN, isWithheld: true }, []],
  [
    "callback",
    "renata-public",
    { ...RINGS_IN, inboundCallbackHint: BRIEF },
    [
      "Ritirare la lampada L-20 da martedì, oppure venerdì.",
      "Lavare a secco il cappotto C-7, fino a 30 euro.",
    ],
  ],
  ["errand", "marta-public", PLACED, ["Reserva una mesa para dos el viernes a las ocho."]],
  [
    "goal",
    "renata-public",
    { ...PLACED, goalCall: true },
    ["Prenota un tavolo per due venerdì alle otto."],
  ],
  ["information", "kate-public", PLACED, ["Ask what the set menu on Friday costs for two."]],
];

/** What stands where the brief goes, if all the rest is as it should be. */
function briefIn(actual: string, expected: string): string {
  const [before = "", after = ""] = expected.split(BRIEF);
  const hasBrief = expected.includes(BRIEF);
  const brief = hasBrief ? actual.slice(before.length, actual.length - after.length) : "";
  expect(actual).toBe(`${before}${brief}${after}`);
  return brief;
}

test.each(CASES)("%s: both are told what this call takes and no more", async (...row) => {
  const [kind, id, facts, asked] = row;
  const persona = personas.get(id);
  const call = await openPhoneCall(kind, id, asked);
  const expected = told(persona, facts);

  const work = brainForegroundPrompt(persona, undefined, true, true, false, {
    trustTier: "external_phone",
    externalPhoneContext: expected.work,
  });
  const brief = briefIn(call.work, work);
  for (const goal of asked) expect(brief).toContain(goal);
  const spoken = withSpokenCodes(brief, personaCallLanguage(persona));
  expect(briefIn(call.voice, expected.voice)).toBe(spoken);

  const asksOwner = facts.allowOwnerEscalation ? [ownerQuestionGuidance("en")] : [];
  const note = [...asksOwner, HEARD_IN_PUBLIC, VOICE_SPEAKS_WITH_THEM];
  expect(call.note).toBe(note.join("\n\n"));
});

/**
 * Whether the wording says what is meant, no test can tell. This one sees that it is no longer what
 * somebody last read. After a change read it for the voice and for the work, the three languages
 * side by side, and then put in the new value.
 */
test("the wording is what was last read in every language", async () => {
  const withTools = { ...RINGS_IN, courierCheckAvailable: true, canSaveToCalendar: true };
  const rules = Object.values(SPEAKS).flatMap((id) => {
    const { language } = personas.get(id);
    const nobody = { language, raw: { live: "-", operator: "-" } };
    return [withTools, ...CASES.map(([, , facts]) => facts)].map((facts) => told(nobody, facts));
  });
  const calls = [
    await openPhoneCall("callback", "renata-public", ["Ritirare la lampada."]),
    await openPhoneCall("errand", "kate-public", ["Book a table."]),
  ];
  const ofTheLine = /^(end_phone_call|send_dtmf|escalate_to_owner|match_pending_callback)$/u;
  const tools = calls.flatMap((call) =>
    call.tools.filter(({ name }) => ofTheLine.test(name)).map(({ description }) => description),
  );
  expect(tools).toHaveLength(6);

  const wording = JSON.stringify([rules, VOICE_SPEAKS_WITH_THEM, tools]);
  expect(createHash("sha256").update(wording).digest("hex").slice(0, 16)).toBe("0698f35cd590d5f2");
});
