/**
 * What the Brain reads in its own chat where a rule was saved that was removed or changed since, with
 * the real runtime, ledger and thread, and a scripted model.
 */
import { expect, test } from "bun:test";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { startTypedWork, type Step } from "./typed-work-fixture.ts";

useBrainDaemon();

const SLICED = "Ask for sliced bread.";
const PAPER = "Ask for paper bags.";
const MATTE = "Print on matte paper.";
const ORDER = "Three things from now on: sliced bread, paper bags and matte paper.";
const save = (...texts: string[]): Step[] => [
  ["list_standing_instructions"],
  ...texts.map((text): Step => ["add_standing_instruction", { text }]),
  { says: "Kept." },
];
const NOTE = "[System update: This note is from the daemon, not from the owner. ";
const SAVED = "standing rules were saved from what was said here.";

async function start(chatLane = false) {
  const work = await startTypedWork({ judgeRuleChange: async () => true }, { isOn: chatLane });
  const mac = await work.owner("mac");
  /** In Settings. */
  const change = (text: string, now?: string) => {
    const { standingInstructions } = work.ledger;
    const { id, revision } = standingInstructions.list().find((rule) => rule.text === text)!;
    standingInstructions.change(
      now ? { action: "update", id, revision, text: now } : { action: "delete", id, revision },
      "owner",
    );
  };
  /**
   * The owner's words, her replies and the notes, in the order in which the model got them with its
   * last request. The times are left out.
   */
  const read = () =>
    (JSON.parse(work.requests.at(-1)!.text) as { role: string; content: unknown }[]).flatMap(
      ({ role, content }) => {
        const text = String((Array.isArray(content) ? content[0]?.text : content) ?? "");
        if (text.startsWith(NOTE))
          return text.slice(NOTE.length, -1).replace(/later: [^.]*\d\d:\d\d[^.]*\./gu, "later.");
        return ["user", "assistant"].includes(role) && text ? text : [];
      },
    );
  /** What stands at the order once the next request is made. */
  const lineAfter = async (id: string) => {
    await mac.say(id, "How is the weather?", [], [{ says: "Dry." }]);
    return read().find((text) => text.includes(" saved from what was said here."));
  };
  return Object.assign(work, { mac, change, read, lineAfter });
}

test("an order in the chat says which of its rules still hold, there and at the answer to it", async () => {
  const work = await start();
  const { mac, change, read } = work;
  await mac.say("order", ORDER, [], save(SLICED, PAPER, MATTE));
  await mac.say("before", "How is the weather?", [], [{ says: "Dry." }]);
  const plain = [ORDER, "Kept.", "How is the weather?"];
  expect(read()).toEqual(plain);
  change(SLICED);
  change(PAPER);
  const line = `3 ${SAVED} 2 of them no longer hold, as they were removed later. Still in force from it: “${MATTE}”`;
  const expected = [ORDER, line, "Kept.", line, "How is the weather?", "Dry."];
  await mac.say("after", "Order two loaves.", [], [{ says: "Done." }]);
  expect(read()).toEqual([...expected, "Order two loaves."]);
  // The thread keeps neither the line nor what it was made from.
  expect(work.stored()).not.toContain(SAVED);

  await work.restart();
  const again = await work.owner("mac");
  await again.say("restarted", "And one roll.", [], [{ says: "Done." }]);
  expect(read()).toEqual([...expected, "Order two loaves.", "Done.", "And one roll."]);
});

test.each<[string, (change: Awaited<ReturnType<typeof start>>["change"]) => void, string]>([
  [
    "all of them were removed",
    (change) => [SLICED, PAPER, MATTE].forEach((text) => change(text)),
    "All of them no longer hold, as they were removed later. None is still in force from it.",
  ],
  [
    "one was changed",
    (change) => change(PAPER, "Ask for cloth bags."),
    `1 of them was changed later. Still in force from it, as it stands now: “${SLICED}”; “Ask for cloth bags.”; “${MATTE}”`,
  ],
  [
    "one was changed and one removed",
    (change) => (change(PAPER, "Ask for cloth bags."), change(SLICED)),
    `1 of them no longer holds, as it was removed later. 1 of them was changed later. Still in force from it, as it stands now: “Ask for cloth bags.”; “${MATTE}”`,
  ],
])("the line is right where %s", async (_, changes, expected) => {
  const { mac, change, lineAfter } = await start();
  await mac.say("order", ORDER, [], save(SLICED, PAPER, MATTE));
  changes(change);
  expect(await lineAfter("after")).toBe(`3 ${SAVED} ${expected}`);
});

test("a rule that was removed and saved again holds from the later words alone", async () => {
  const { mac, change, read } = await start();
  await mac.say("first", "Sliced bread from now on.", [], save(SLICED));
  change(SLICED);
  await mac.say("second", "Sliced bread after all.", [], save(SLICED));
  await mac.say("after", "Order two loaves.", [], [{ says: "Done." }]);
  const line =
    "1 standing rule was saved from what was said here. It no longer holds, as it was removed later. None is still in force from it.";
  expect(read()).toEqual([
    "Sliced bread from now on.",
    line,
    "Kept.",
    line,
    "Sliced bread after all.",
    "Kept.",
    "Order two loaves.",
  ]);
});

/** Has the first rule rest on the words of a later message as well. */
const restOn = (ledger: Awaited<ReturnType<typeof start>>["ledger"], id: string) =>
  ledger.database.run(
    `INSERT INTO standing_instruction_words (rule_id, session_id, event_id, at)
     SELECT words.rule_id, event.session_id, event.event_id, words.at
     FROM standing_instruction_words words, session_events event WHERE event.command_id = ? LIMIT 1`,
    [id],
  );

test("there is no line where words from elsewhere had a part in one of the rules", async () => {
  const { mac, change, lineAfter, ledger, owner } = await start();
  await mac.say("order", ORDER, [], save(SLICED, PAPER, MATTE));
  change(SLICED);
  expect(await lineAfter("known")).toContain(SAVED);
  const other = await owner("other");
  await other.say("aside", "The bread as well.", [], [{ says: "Yes." }]);
  restOn(ledger, "aside");
  expect(await lineAfter("unknown")).toBeUndefined();
});

test("a rule from two messages is told once, at the later one", async () => {
  const { mac, change, read, ledger } = await start();
  await mac.say("order", "Sliced bread from now on.", [], save(SLICED));
  await mac.say("aside", "For the café too.", [], [{ says: "Yes." }]);
  restOn(ledger, "aside");
  change(SLICED);
  await mac.say("after", "Order two loaves.", [], [{ says: "Done." }]);
  const line = expect.stringContaining("It no longer holds");
  expect(read()).toEqual([
    "Sliced bread from now on.",
    "Kept.",
    "For the café too.",
    line,
    "Yes.",
    line,
    "Order two loaves.",
  ]);
});

test("the thread that the chat has of its own reads the line too", async () => {
  const { mac, change, lineAfter } = await start(true);
  await mac.say("order", ORDER, [], save(SLICED, PAPER, MATTE));
  change(MATTE);
  expect(await lineAfter("after")).toBe(
    `3 ${SAVED} 1 of them no longer holds, as it was removed later. Still in force from it: “${SLICED}”; “${PAPER}”`,
  );
});
