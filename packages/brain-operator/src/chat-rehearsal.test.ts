import { afterEach, beforeEach, expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { chatRehearsal, filler, HOUR, MINUTE, type Step } from "./testing/chat-rehearsal.ts";
import { NEWEST, PHONE, twoDays } from "./testing/two-days.ts";

let clock: ReturnType<typeof stoppedClock>;
let chat: Awaited<ReturnType<typeof chatRehearsal>>;
beforeEach(async () => {
  clock = stoppedClock();
  chat = await chatRehearsal(clock);
});
afterEach(async () => {
  if (process.env.SHOW) show();
  await chat.stop();
  clock[Symbol.dispose]();
});

/** What each request took: `SHOW=1 bun test packages/brain-operator/src/chat-rehearsal.test.ts`. */
function show() {
  const start = chat.requests[0]!.at;
  const rows = chat.requests.map(({ definitions, definitionTokens, ...request }) => ({
    hour: ((request.at - start) / HOUR).toFixed(2),
    asked: request.asked.slice(0, 34),
    read: request.read,
    write: request.write,
    total: request.total,
    tools: definitions.length,
    ofThem: definitionTokens,
  }));
  console.table(rows);
  const sum = (of: "read" | "write") => rows.reduce((all, row) => all + row[of], 0);
  console.log({ read: sum("read"), write: sum("write") }, chat.compactions);
}

/** What holds for every request, whatever happens in the chat. */
function expectNothingWasted() {
  expect(chat.begun).toBe(chat.kinds().filter((kind) => kind === "prepared").length);
  for (const [index, request] of chat.requests.entries()) {
    const before = chat.requests[index - 1];
    const isWarm = !!before && request.at - before.at < 5 * MINUTE;
    // All that was sent within five minutes is read from the cache, and only what is new is written.
    // An update can bring more tools than Anthropic looks back over, so that it finds only what the
    // owner's last message was sent with.
    if (isWarm) {
      const isUpdated = request.definitions.length - before.definitions.length > 20;
      const found = isUpdated ? chat.requests.find(({ asked }) => asked === before.asked) : before;
      expect(request.read).toBe(found!.total);
    } else {
      expect(request.read).toBe(0);
      const names = request.definitions.map(({ name }) => name);
      expect(names).toEqual([...new Set(names)]);
    }
    // Claude can call the tools of the request as they are now, and no other.
    expect([...request.available.keys()].toSorted()).toEqual(Object.keys(request.tools).toSorted());
    for (const [name, { version }] of Object.entries(request.tools))
      expect(request.available.get(name)).toContain(`"${version}. `);
  }
}

const last = () => chat.requests.at(-1)!;
const read = (pages: number): Step[] => [
  { calls: Array.from({ length: pages }, () => ({ name: "web_fetch", returns: 15_000 })) },
  { says: filler(800, `read ${pages}`) },
];

test("two days with six updates are sent without a tool that is no more", async () => {
  await twoDays(chat);
  await chat.away(14 * HOUR);
  await chat.say("Good morning!");
  await chat.away(MINUTE);
  await chat.say("What is the gate code?");

  expectNothingWasted();
  // Without the old tools there is no need for a summary, and every word is still there.
  expect(chat.compactions).toEqual([]);
  expect(last().sent).toContain("They changed the gate, the code is 5802 now.");
  expect(last().total).toBeLessThan(70_000);
});

test("a long day is condensed while the owner is away, and goes on from there", async () => {
  chat.use(NEWEST);
  await chat.say("The gate code is 4417.");
  for (let job = 0; job < 5; job++) {
    await chat.say(`Read these pages for me, part ${job}.`, ...read(5));
    await chat.away(MINUTE);
  }
  await chat.say("The spare key is with Mira.");
  const evening = last();
  chat.summarize("The gate code is 4417, and pages were read.");
  await chat.away(3 * HOUR, "a summary");
  const summary = last();
  expect(summary).toMatchObject({ asked: "summary", read: evening.total });

  await chat.say("I am back.");
  expect(chat.compactions).toHaveLength(1);
  expect(last().total).toBeLessThan(evening.total - 50_000);
  expect(last().sent).toContain("The gate code is 4417, and pages were read.");
  expect(last().sent).not.toContain("The gate code is 4417.");
  expect(last().sent).toContain("The spare key is with Mira.");

  // It goes on from the cache, also after a restart, and with tools that come and go.
  await chat.away(MINUTE);
  await chat.restart();
  await chat.say(
    "Save them to my phone.",
    { calls: [{ name: "tool_search", returns: 400, brings: PHONE }] },
    { calls: [{ name: "save_to_phone", returns: 300 }] },
    { says: "Done." },
  );
  await chat.away(2 * MINUTE);
  await chat.say("Thank you.");
  expectNothingWasted();

  // Hours later there is little to condense, and nothing is.
  await chat.away(5 * HOUR);
  await chat.say("Good evening.");
  expectNothingWasted();
  expect(chat.compactions).toHaveLength(1);
});

const older = (version: string) =>
  Object.fromEntries(Object.entries(NEWEST).map(([name, { size }]) => [name, { size, version }]));

test("updates in the middle of a chat and while the owner is away cost no summary", async () => {
  chat.use(older("Older"));
  await chat.say("The gate code is 4417.");
  for (let page = 0; page < 15; page++) await chat.say(`Read page ${page}.`, ...read(1));
  await chat.restart();
  chat.use(older("Old"));
  for (let page = 15; page < 20; page++) await chat.say(`Read page ${page}.`, ...read(1));
  chat.summarize("The gate code is 4417.");
  await chat.away(20 * MINUTE, "a summary");
  await chat.restart();
  chat.use(NEWEST);
  await chat.away(4 * HOUR);
  await chat.say("I am back.");

  expect(chat.compactions).toHaveLength(1);
  expect(last().definitions).toHaveLength(Object.keys(NEWEST).length);
  expectNothingWasted();
});

test("tools that return after two messages without any leave the cache as it was", async () => {
  chat.use(NEWEST);
  await chat.say("The gate code is 4417.");
  chat.use({});
  await chat.say("Only listen.");
  await chat.away(12 * MINUTE);
  await chat.say("Listen again.");
  await chat.restart();
  chat.use(NEWEST);
  await chat.say("What is the gate code?");
  await chat.say("Thank you.");
  expectNothingWasted();
});

test("a chat of which little would go is not condensed", async () => {
  chat.use(NEWEST);
  for (let page = 0; page < 18; page++) await chat.say(`Read page ${page}.`, ...read(1));
  await chat.away(3 * HOUR);
  await chat.say("I am back.");

  expect(chat.kinds()).not.toContain("prepared");
  expect(last().sent).toContain("Read page 0.");
  expectNothingWasted();
});
