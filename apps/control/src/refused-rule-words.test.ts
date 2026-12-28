/**
 * What a request is told beside a standing rule after a change of it was refused, on the real
 * runtime, ledger and threads with a scripted model. Whether the words take the rule back is for the
 * model to judge, so here they are only given, whatever they say.
 */
import { expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enrollPhone, useBrainDaemon } from "./brain-driver-daemon.ts";
import { Ledger } from "./ledger.ts";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { excludeTask, reset } from "./main-conversation-fixture.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import type { StandingInstructionStore } from "./standing-instructions.ts";
import { deleteHistory, startTypedWork, type Step } from "./typed-work-fixture.ts";

useBrainDaemon();

const RULE = "Ask which grind before every coffee order.";
const DROP = "Forget about the grind, just order the beans.";
const HANDSET = "handset";
const list: Step = ["list_standing_instructions"];

type Told = { text: string; ownerSaidSince?: { at: string; words: string }[]; aboutThat?: string };
/** The rules as the model got them with a request. */
const rulesIn = (request: { text: string } | undefined): Told[] => {
  const all = (JSON.parse(request!.text) as { role: string; content: unknown }[])
    .map(({ content }) => (typeof content === "string" ? content : JSON.stringify(content)))
    .join("\n");
  const lines = all.slice(all.indexOf("Current owner standing instructions.")).split("\n");
  return JSON.parse(lines[1]!) as Told[];
};
const wordsIn = (request: { text: string } | undefined) =>
  rulesIn(request).flatMap(({ ownerSaidSince = [] }) => ownerSaidSince.map(({ words }) => words));

async function start(options: Parameters<typeof startTypedWork>[0] = {}) {
  const realtime = new FakePhoneRealtime();
  const work = await startTypedWork({
    openAiRealtime: realtime,
    judgeRuleChange: async () => false,
    ...options,
  });
  enrollPhone(work.ledger, HANDSET);
  const rules = () => work.ledger.standingInstructions;
  rules().change({ action: "add", text: RULE }, "assistant");
  const target = () => {
    const { id, revision } = rules().list()[0]!;
    return { id, revision };
  };
  /** She takes the owner's words for a wish to remove the rule, or to have it say something else. */
  const wants = (text?: string): Step[] => [
    list,
    () =>
      text
        ? ["update_standing_instruction", { ...target(), text }]
        : ["delete_standing_instruction", target()],
    { says: "Fine." },
  ];
  const [mac, phone] = [await work.owner("mac"), await work.owner("phone", HANDSET)];
  let asked = 0;
  /** What the next request on a device is told of the rules. */
  const next = async (device = phone) => {
    const [request] = await device.say(`next-${(asked += 1)}`, "Order coffee.", [], []);
    return request;
  };
  return Object.assign(work, { realtime, mac, phone, rules, target, wants, next });
}

const SAID: [what: string, words: string][] = [
  ["drop it", DROP],
  ["drop it, in Spanish", "Lo de la molienda ya no hace falta, pide el café y punto."],
  ["drop it and take that back", "No more grind questions. No, wait, do keep asking me that."],
  [
    "drop it and take that back, in Spanish",
    "Quita lo de la molienda. Bueno, no, mejor sigue preguntando.",
  ],
  ["speak of something else", "Leave out the grinder shop today, I'll go there myself."],
  [
    "speak of something else, in Spanish",
    "Hoy sáltate la tienda del molinillo, ya paso yo mañana.",
  ],
];
test.each(SAID)(
  "where they %s, the next request on another device has the words, and the rule stays",
  async (_, words) => {
    const { mac, wants, next, rules, ledger, stored } = await start();
    const requests = await mac.say("refused", words, [], wants());
    expect(requests.at(-1)!.text).toContain("can stand beside it there");
    expect(rules().list()).toMatchObject([{ text: RULE, revision: 1 }]);
    const [rule, ...others] = rulesIn(await next());
    expect(others).toEqual([]);
    expect(rule).toMatchObject({
      text: RULE,
      ownerSaidSince: [{ words }],
      aboutThat: expect.stringContaining("The check can be wrong."),
    });
    // Only the place of the words is kept, and no thread stores what stands beside its rules.
    const kept = ledger.database.query("SELECT * FROM standing_instruction_refusals").all();
    expect(kept).toHaveLength(1);
    expect(JSON.stringify(kept)).not.toContain(words);
    expect(stored()).not.toContain("ownerSaidSince");
  },
);

test("they are there after a restart, and those of a refused correction too", async () => {
  const work = await start();
  await work.mac.say("refused", "Only for espresso, really.", [], work.wants("Ask for espresso."));
  await work.restart();
  const phone = await work.owner("phone", HANDSET);
  expect(wordsIn(await work.next(phone))).toEqual(["Only for espresso, really."]);
});

test("a request that tries again has its words there once, and later ones come after them", async () => {
  const { mac, wants, next } = await start();
  await mac.say("refused", DROP, [], [...wants().slice(0, 2), ...wants()]);
  await mac.say("again", "I mean it, no grind.", [], wants());
  expect(wordsIn(await next())).toEqual([DROP, "I mean it, no grind."]);
});

test("a new rule that is refused leaves nothing, and she is told so", async () => {
  const { mac, next, ledger } = await start();
  const requests = await mac.say(
    "refused",
    "Nora always wants oat milk.",
    [],
    [list, ["add_standing_instruction", { text: "Use oat milk." }], { says: "Fine." }],
  );
  expect(requests.at(-1)!.text).toContain("none of what was said here");
  expect(wordsIn(await next())).toEqual([]);
  expect(ledger.database.query("SELECT * FROM standing_instruction_refusals").all()).toEqual([]);
});

type Target = ReturnType<Awaited<ReturnType<typeof start>>["target"]>;
test.each<[string, (rules: StandingInstructionStore, target: Target) => unknown]>([
  [
    "the owner changes the rule in Settings",
    (rules, target) => rules.change({ action: "update", ...target, text: "Ask once." }, "owner"),
  ],
  [
    "she changes it at their words",
    (rules, target) =>
      rules.change({ action: "update", ...target, text: "Ask once." }, "assistant"),
  ],
  ["it is removed", (rules, target) => rules.change({ action: "delete", ...target }, "assistant")],
  [
    "she saves that it stays as it is",
    (rules, target) => rules.change({ action: "update", ...target, text: RULE }, "assistant"),
  ],
])("the words are gone once %s", async (_, ends) => {
  const { mac, wants, next, rules, target, ledger } = await start();
  await mac.say("refused", DROP, [], wants());
  ends(rules(), target());
  expect(wordsIn(await next())).toEqual([]);
  expect(ledger.database.query("SELECT * FROM standing_instruction_refusals").all()).toEqual([]);
});

test("the rule she saved unchanged at the owner's words needs no check for that", async () => {
  const { mac, wants, next, rules } = await start();
  await mac.say("refused", DROP, [], wants());
  const requests = await mac.say("stays", "Keep asking after all.", [], wants(RULE));
  expect(requests.at(-1)!.text).toContain("alreadySaved");
  expect(rules().list()).toMatchObject([{ text: RULE, revision: 1 }]);
  expect(wordsIn(await next())).toEqual([]);
});

test("a change of another rule leaves them there", async () => {
  const { mac, wants, next, rules } = await start();
  await mac.say("refused", DROP, [], wants());
  rules().change({ action: "add", text: "Use metric." }, "owner");
  expect(rulesIn(await next())).toMatchObject([
    { text: RULE, ownerSaidSince: [{ words: DROP }] },
    { text: "Use metric." },
  ]);
});

test("a Reset where they were said takes them back from everywhere", async () => {
  const { mac, wants, next, ledger, phone, rules } = await start();
  await mac.say("refused", DROP, [], wants());
  expect(wordsIn(await next())).toEqual([DROP]);
  const reads = () =>
    ledger.database
      .query(
        "SELECT session_id AS reader, pointer_id AS words FROM leg_reads WHERE source_session_id = 'mac'",
      )
      .all();
  // Apart from what its prompt told it of the other device.
  const { sequence } = rules().refused[0]!.words[0]!;
  expect(reads()).toContainEqual({ reader: "phone", words: `said:mac:${sequence}` });
  reset(ledger, "mac");
  expect(reads()).toEqual([]);
  const after = await next(phone);
  expect(wordsIn(after)).toEqual([]);
  expect(after!.text).not.toContain(DROP);
});

test("deleting that conversation deletes where they were", async () => {
  const work = await start();
  const { mac, wants, next, ledger } = work;
  await mac.say("refused", DROP, [], wants());
  await deleteHistory(work, { sessionId: "mac", socket: mac.socket });
  expect(ledger.database.query("SELECT * FROM standing_instruction_refusals").all()).toEqual([]);
  expect(wordsIn(await next())).toEqual([]);
});

test("words that may not be told on are not told here either", async () => {
  const { mac, wants, next, ledger } = await start();
  await mac.say("refused", DROP, [], wants());
  excludeTask(ledger, "mac", "task-refused");
  expect(wordsIn(await next())).toEqual([]);
});

test("without all of their parts there are none of them", async () => {
  const { mac, wants, next, rules, target } = await start();
  await mac.say("refused", DROP, [], wants());
  const words = [
    { sessionId: "mac", eventId: "accepted:refused" },
    { sessionId: "mac", eventId: "voice:rtc_lost:user:0" },
  ];
  rules().refuse(target().id, words);
  expect(rules().refused).toEqual([]);
  expect(wordsIn(await next())).toEqual([]);
});

test("a request that names a turn twice has it once, and is not taken for complete without a record", async () => {
  const { mac, wants, next, rules, target } = await start();
  await mac.say("refused", DROP, [], wants());
  const word = { sessionId: "mac", eventId: "accepted:refused" };
  rules().refuse(target().id, [word, word]);
  expect(wordsIn(await next())).toEqual([DROP]);
  const unrecorded = { sessionId: "mac", eventId: "" };
  rules().refuse(target().id, [word, unrecorded, unrecorded]);
  expect(rules().refused).toEqual([]);
  expect(wordsIn(await next())).toEqual([]);
});

test("two requests refused at the same moment stay two, also once the words of one are deleted", async () => {
  setSystemTime(new Date());
  try {
    const work = await start();
    const { mac, phone, wants, next, ledger } = work;
    await mac.say("first", DROP, [], wants());
    await phone.say("second", "No grind on the phone either.", [], wants());
    expect(
      ledger.database.query("SELECT DISTINCT at FROM standing_instruction_refusals").all(),
    ).toHaveLength(1);
    expect(wordsIn(await next())).toEqual([DROP, "No grind on the phone either."]);
    await deleteHistory(work, { sessionId: "mac", socket: mac.socket });
    expect(
      ledger.database.query("SELECT event_id FROM standing_instruction_refusals").all(),
    ).toEqual([{ event_id: "accepted:second" }]);
    expect(wordsIn(await next())).toEqual(["No grind on the phone either."]);
  } finally {
    setSystemTime();
  }
});

test("what they said on a call is there in its parts, and goes with a Reset too", async () => {
  const { mac, next, rules, target, ledger, runtime, phone } = await start();
  await openCall(runtime, "mac", mac.socket.epoch);
  const parts = ["About the grind.", "I do that myself these days."];
  for (const [index, text] of parts.entries())
    await runtime.recordVoiceTurn({
      voiceSessionId: "mac",
      providerSessionId: "rtc_mac",
      role: "user",
      text,
      sources: [],
      startMs: index * 1_000,
    });
  const turns = ledger.database
    .query<{ eventId: string; sequence: number }, []>(
      "SELECT event_id AS eventId, sequence FROM session_events WHERE event_type = 'UserTurnFinal' ORDER BY sequence",
    )
    .all();
  rules().refuse(
    target().id,
    turns.map(({ eventId }) => ({ sessionId: "mac", eventId })),
  );
  // The thread of the same session does not have the words of its calls, so it reads them as well.
  for (const [reader, device] of [
    ["phone", phone],
    ["mac", mac],
  ] as const) {
    expect(wordsIn(await next(device))).toEqual(parts);
    const [first, last] = [turns[0]!.sequence, turns.at(-1)!.sequence];
    expect(
      ledger.database.query("SELECT pointer_id FROM leg_reads WHERE session_id = ?").all(reader),
    ).toContainEqual({ pointer_id: `said:mac:${first}-${last}` });
  }
  reset(ledger, "mac");
  expect(wordsIn(await next(phone))).toEqual([]);
});

test("a device that is told nothing of others has only its own", async () => {
  const { mac, phone, wants, next } = await start({ liveContextEnabled: false });
  await mac.say("refused", DROP, [], wants());
  await phone.say("own", "No grind on the phone either.", [], wants());
  expect(wordsIn(await next(phone))).toEqual(["No grind on the phone either."]);
  expect(wordsIn(await next(mac))).toEqual([DROP]);
});

test("a long message is cut openly, with the way to the rest", async () => {
  const { mac, wants, next } = await start();
  const long = `${DROP} ${"The beans were good. ".repeat(800)}`.trim();
  await mac.say("refused", long, [], wants());
  const [words] = wordsIn(await next());
  expect(words!.length).toBeLessThan(long.length);
  expect(words).toMatch(/^Forget about the grind.*… \(\d+ more characters\. peek_context opens/su);
});

test("a call and somebody on the phone line are not given them", async () => {
  const { mac, phone, wants, runtime, realtime } = await start();
  await mac.say("refused", DROP, [], wants());
  await openCall(runtime, "phone", phone.socket.epoch);
  const told = realtime.created.at(-1)!.persona.effectiveLiveInstructions;
  expect(told).toContain(RULE);
  expect(told).not.toContain("ownerSaidSince");
});

test("a ledger of schema 94 is upgraded, with its rules and where their words are", () => {
  const dir = mkdtempSync(join(tmpdir(), "refused-"));
  const file = join(dir, "ledger.sqlite");
  let ledger = new Ledger(file);
  try {
    ledger.startSessionConnection("mac", "openai", "desktop");
    const words = [{ sessionId: "mac", eventId: "accepted:first" }];
    ledger.standingInstructions.change(
      { action: "add", text: RULE },
      "assistant",
      undefined,
      words,
    );
    ledger.standingInstructions.change({ action: "add", text: "Use metric." }, "owner");
    ledger.database.exec(`
      DROP TRIGGER standing_instruction_refusals_deleted;
      DROP TABLE standing_instruction_refusals; PRAGMA user_version = 94`);
    const all = () =>
      ["instructions", "instruction_changes", "instruction_words"].map((name) =>
        ledger.database.query(`SELECT * FROM standing_${name}`).all(),
      );
    const schema = () =>
      ledger.database.query("SELECT type, name, sql FROM sqlite_master ORDER BY name").all();
    const before = { rows: all(), schema: schema() };
    ledger.close();

    ledger = new Ledger(file);
    expect(ledger.database.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(all()).toEqual(before.rows);
    expect(schema().filter((one) => !(one as { name: string }).name.includes("refusals"))).toEqual(
      before.schema,
    );
    const [rule] = ledger.standingInstructions.list();
    ledger.standingInstructions.refuse(rule!.id, words);
    expect(
      ledger.database.query("SELECT event_id FROM standing_instruction_refusals").all(),
    ).toEqual([{ event_id: "accepted:first" }]);
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
