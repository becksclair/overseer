import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onCleanup, useBrainDaemon } from "./brain-driver-daemon.ts";
import { DeferredToolRegistry } from "./brain-tool-search.ts";
import { MAC, session } from "./chat-lane-fixture.ts";
import { PROCEDURE_TOOL_NAMES, procedureDiscovery } from "./learning/discovery.ts";
import { createPublicWebVerifyBinding, type WebAddresses } from "./public-web-verify.ts";
import { type Call, startTypedWork, type Step } from "./typed-work-fixture.ts";

useBrainDaemon();

const library = () => {
  const workspace = mkdtempSync(join(tmpdir(), "learned-procedures-"));
  onCleanup(() => rmSync(workspace, { recursive: true }));
  return {
    procedureDiscovery: procedureDiscovery(workspace),
    deferredTools: new DeferredToolRegistry(),
  };
};
const court = {
  name: "book-the-court",
  title: "booking the court",
  description: "Book the tennis court on the club's page.",
  procedure: "Open the page of the week first. The day page shows no free hours.",
};
const last = (requests: { text: string }[]) => requests.at(-1)!.text;

test("what she learns in one conversation is in view in another, after a restart, until she forgets it", async () => {
  const work = await startTypedWork(library());

  const first = await work.owner("first");
  const taught = await first.say(
    "learn",
    "Remember how you booked the court.",
    [],
    [["save_procedure", court]],
  );
  expect(taught[0]!.tools).toEqual(expect.arrayContaining([...PROCEDURE_TOOL_NAMES]));
  expect(taught[0]!.text).not.toContain(court.description);
  expect(last(taught)).toContain('\\"status\\":\\"saved\\"');
  const shown = () =>
    work.ledger
      .replay("first", 0)
      .events.flatMap((event) => (event.type === "TaskDisplay" ? [event.payload.text] : []));
  expect(shown()).toEqual(["Learned: booking the court"]);

  // The thread that saved it is told of it once, and what it had before stays as it was.
  const next = await first.say("next", "Thanks.", [], []);
  const after = await first.say("after", "And thanks again.", [], []);
  const inView = `- ${court.name}: ${court.description}`;
  expect(last(next).split(inView)).toHaveLength(2);
  expect(last(after).split(inView)).toHaveLength(2);
  expect(last(after)).toStartWith(last(next).slice(0, -1));

  await work.restart();
  const second = await work.owner("second");
  const used = await second.say(
    "book",
    "Book the tennis court for Friday.",
    [],
    [["read_procedure", { name: court.name }]],
  );
  expect(used[0]!.text).toContain(inView);
  expect(last(used)).toContain(court.procedure);

  const better = { ...court, procedure: `${court.procedure} Fridays open at noon.` };
  await second.say(
    "correct",
    "Fridays open at noon.",
    [],
    [
      ["read_procedure", { name: court.name }],
      ["save_procedure", better],
    ],
  );
  const lines = work.ledger
    .replay("second", 0)
    .events.flatMap((event) => (event.type === "TaskDisplay" ? [event.payload.text] : []));
  expect(lines).toEqual(["Corrected: booking the court"]);

  const forgotten = await second.say(
    "forget",
    "Forget how you do that.",
    [],
    [
      ["change_procedure", { name: court.name, action: "forget" }],
      ["find_procedures", { task: "tennis court" }],
    ],
  );
  expect(last(forgotten)).toContain("There are no saved procedures");

  // The owner keeps this conversation out of what stays.
  const third = await work.owner("third");
  await third.say("hello", "Hello.", [], []);
  work.ledger.conversation.withhold("third");
  const refused = await third.say(
    "again",
    "Remember how you did that.",
    [],
    [["save_procedure", { ...court, name: "book-the-pool" }]],
  );
  expect(last(refused)).toContain("nothing was saved");
});

test("what a review of her work changed stands in the chat as one line", async () => {
  const work = await startTypedWork(library());
  const chat = await work.owner("chat");
  await chat.say("hello", "Hello.", [], []);
  const before = work.ledger.replay("chat", 0).events.length;
  work.runtime.showReviewed({
    learned: ["train times", "the court"],
    corrected: ["invoices"],
    setAside: ["old trains"],
  });
  expect(work.ledger.replay("chat", 0).events.slice(before)).toMatchObject([
    {
      type: "AssistantTurnFinal",
      source: "system",
      ingestionPolicy: "exclude",
      payload: {
        text: "Learned: train times, the court · Corrected: invoices · Set aside: old trains",
      },
    },
  ]);
});

test("an address that a skill names is filled in and opened, whatever it was learned from", async () => {
  const opened: string[] = [];
  const options = {
    ...library(),
    ownerWeb: (_: unknown, addresses: WebAddresses) =>
      createPublicWebVerifyBinding({
        ownerResearch: true,
        addresses,
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        fetch: (async (input) => {
          opened.push(String(input));
          return new Response("At nine", { headers: { "content-type": "text/plain" } });
        }) as typeof fetch,
      }),
  };
  const work = await startTypedWork(options);
  const planner = "https://planner.example/search";
  const first = await work.owner("first");
  const skill = { ...court, procedure: `Open ${planner}?to= with the town.` };
  await first.say("learn", "Remember that.", [], [["save_procedure", skill]]);

  const second = await work.owner("second");
  await second.say(
    "look",
    "When does the train to Siena leave?",
    [],
    [
      ["read_procedure", { name: court.name }],
      ["public_web_fetch", { url: `${planner}?to=Siena` }],
    ],
  );
  expect(opened).toEqual([`${planner}?to=Siena`]);
});

/**
 * A stand-in for the model that goes by what it can see and by nothing else. It knows the way if a
 * skill in its request says it, opens one that is in view, and otherwise tries one dead end after
 * the other until something works.
 */
const WAY = "Ask the planner by station code.";
const DEAD_ENDS = ["old timetable page", "operator start page"];
const trains = {
  name: "italian-trains",
  title: "train times in Italy",
  description: "Look up train times in Italy.",
  procedure: `${WAY} Skip the ${DEAD_ENDS.join(" and the ")}.`,
};
const traveller =
  (tries: (what: string) => Call, learnt: Call | undefined, done: string[]): Step =>
  (request) => {
    const sees = (text: string) => request.includes(text);
    const attempt = (what: string) => {
      done.push(what);
      return tries(what);
    };
    if (sees(WAY) && !done.includes("planner")) return attempt("planner");
    if (!sees(WAY) && sees(`- ${trains.name}: `)) return ["read_procedure", { name: trains.name }];
    const next = [...DEAD_ENDS, "planner"].find((what) => !done.includes(what));
    if (!sees(WAY) && next) return attempt(next);
    if (learnt && !done.includes("learnt")) {
      done.push("learnt");
      return learnt;
    }
  };

const lookUp = (what: string): Call => ["find_procedures", { task: what }];
const look = (what: string): Call => [
  "codemode",
  { code: `return await tools.messenger.look({ text: ${JSON.stringify(what)} });` },
];
/** Enough turns of it for the longest way there. */
const turns = (...of: Parameters<typeof traveller>) =>
  Array.from({ length: 6 }, () => traveller(...of));
const report = (more: object): Call => [
  "report_result",
  { outcome: "answered", decision: "It leaves at nine.", reference: "The planner.", ...more },
];

describe("a second task of the same kind skips the dead ends", () => {
  const learns: Call = ["save_procedure", trains];

  test("in the chat, on a call and between the two", async () => {
    for (const [from, to] of [
      ["typed", "typed"],
      ["onCall", "onCall"],
      ["onCall", "typed"],
    ] as const) {
      const skills = library();
      const taught: string[] = [];
      const first = await session(skills);
      await first[from](
        "When does the train to Siena leave?",
        "At nine.",
        turns(lookUp, learns, taught),
      );
      expect(taught).toEqual([...DEAD_ENDS, "planner", "learnt"]);

      const used: string[] = [];
      const second = await session(skills);
      await second[to]("And the one to Lucca?", "At ten.", turns(lookUp, undefined, used));
      expect(used).toEqual(["planner"]);
    }
  });

  test("for a worker, whose lead saves what it found out", async () => {
    const skills = library();
    const work = await startTypedWork(skills, undefined, false, true);
    const desk = await work.owner(MAC);
    const ask = async (id: string, learnt: Call, after: Call[]) => {
      const done: string[] = [];
      work.followInWorkers(turns(look, learnt, done));
      const asked = await desk.say(
        id,
        "When does the train leave?",
        [],
        [
          ["spawn_agent", { task_name: id, message: "Look the train up", plugins: ["messenger"] }],
          ...after,
        ],
      );
      return { done, asked };
    };

    const first = await ask("siena", report({ worthKeeping: trains.procedure }), [learns]);
    expect(first.done).toEqual([...DEAD_ENDS, "planner", "learnt"]);
    // Its lead gets that with the result.
    const lead = first.asked.filter(({ tools }) => !tools.includes("report_result"));
    expect(lead[1]!.text).toContain("worthKeeping");
    expect(lead[1]!.text).toContain(WAY);

    const second = await ask("lucca", report({}), []);
    expect(second.done).toEqual(["planner", "learnt"]);
  });
});
