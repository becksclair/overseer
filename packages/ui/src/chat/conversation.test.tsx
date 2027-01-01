import { beforeEach, expect, test } from "bun:test";
import {
  type EventEnvelope,
  eventCardId,
  parseEditableMarkdownTable,
  type SessionCall,
  voiceTurnId,
} from "@overseer/protocol";
import { ownClock } from "@overseer/test-support/clock";
import { recordRoots } from "../component-fixture.ts";
import type { TableEdits } from "../table-edits.ts";
import type { Saved } from "./history.ts";
import { createFakeConversation, refusal } from "./conversation-fixture.ts";
import { entriesSince, isMessage, readable, withCallCards, type WorkElsewhere } from "./model.ts";
import { createConversation, type ConversationOptions, type Reach } from "./conversation.ts";

const roots = recordRoots();
const { mountChatTimeline } = await import("./timeline.tsx");
ownClock();

/** What the owner reads: messages and calls, then what waits elsewhere, then what the chat says. */
const lines = (): string[] => {
  const { rows, calls, since, elsewhere, notice, empty } = roots.lastElement().props;
  const entries = entriesSince(withCallCards(rows, calls), since);
  const said = entries.flatMap((entry) =>
    !("role" in entry) ? entry.id : isMessage(entry) ? entry.text : [],
  );
  const waits = (elsewhere as WorkElsewhere[]).map(
    ({ state, place, text }) => `${state} ${place}: ${text}`,
  );
  const all = [...said, ...waits];
  return [...all, ...(notice ? [notice] : empty && !all.length ? [empty] : [])];
};

function setup({
  daemon = createFakeConversation({ leg: { sessionId: "phone" } }),
  page: readPage = (request) => daemon.page(request),
  updates = (after) => daemon.updates(after),
  ...overrides
}: {
  daemon?: ReturnType<typeof createFakeConversation>;
  page?: ConversationOptions["page"];
  updates?: ConversationOptions["updates"];
  readingSince?: () => number | undefined;
} = {}) {
  const container = {
    textContent: "",
    classList: { add() {}, remove() {} },
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    getBoundingClientRect: () => ({ top: 0, bottom: 0 }),
    clientHeight: 0,
    scrollHeight: 0,
    scrollTop: 0,
  } as unknown as HTMLElement;
  const lostTables: string[][] = [];
  const retried: [string, string | undefined][] = [];
  const timeline = mountChatTimeline(container, {
    elsewhere: (sessionId) => conversation.elsewhere(sessionId),
    onLostTable: (...table) => lostTables.push(table),
    onRetryBrief: async (callId, sessionId) => void retried.push([callId, sessionId]),
  });
  const network = { isUp: true };
  const reach = <T,>(answer: () => Promise<T>) =>
    network.isUp ? answer() : Promise.reject(new Error("offline"));
  const missed: string[] = [];
  const reaches: Reach[] = [];
  const newest: Parameters<NonNullable<ConversationOptions["onNewest"]>>[] = [];
  const received = new Map<string, number>();
  const conversation = createConversation({
    timeline: { ...timeline, ...overrides },
    page: (request) => reach(() => readPage(request)),
    updates: (after) => reach(() => updates(after)),
    onNewest: (...page) => newest.push(page),
    onReceived: (sessionId, sequence) => received.set(sessionId, sequence),
    onMissed: ({ type }) => missed.push(type),
    onReach: (next) => void (next !== reaches.at(-1) && reaches.push(next)),
  });
  return {
    daemon,
    timeline,
    conversation,
    network,
    newest,
    received,
    retried,
    missed,
    reaches,
    lostTables,
  };
}
const calm = () => Bun.sleep(50);
beforeEach(() => roots.reset());

const callAt = (at: number, extra: Partial<SessionCall> = {}): SessionCall => ({
  callId: "call",
  legs: ["voice"],
  startedAt: new Date(at).toISOString(),
  endedAt: new Date(at + 60_000).toISOString(),
  brief: { state: "missing" },
  ...extra,
});

test("the chat opens on the newest page and goes back through every leg by time", async () => {
  const { daemon, conversation, newest } = setup();
  for (let day = 1; day <= 60; day++)
    daemon.ask(day % 2 ? "phone" : "mac", `Ask ${day}`, `Say ${day}`);
  const all = Array.from({ length: 60 }, (_, day) => [`Ask ${day + 1}`, `Say ${day + 1}`]).flat();
  await conversation.open();
  await calm();
  expect(lines().at(-1)).toBe("Say 60");
  expect(lines()).toEqual(all.slice(-lines().length));
  expect(lines().length).toBeGreaterThan(70);
  expect(newest).toHaveLength(1);
  expect(newest[0]![0]).toMatchObject({ sessionId: "phone", afterSequence: 90 });
  expect(newest[0]![1].every(({ sessionId }) => sessionId === "phone")).toBe(true);

  expect(await conversation.older(false)).toBe(true);
  await calm();
  expect(lines()).toEqual(all.slice(-lines().length));
  expect(await conversation.older(false)).toBe(false);
  expect(daemon.requests).toEqual(["page 40", "older 40"]);
});

test("a job that began long ago shows its beginning only once the chat goes back that far", async () => {
  const { daemon, conversation } = setup();
  daemon.ask("mac", "Long job");
  for (let day = 1; day <= 45; day++) daemon.ask("phone", `Ask ${day}`, `Say ${day}`);
  daemon.add(
    "mac",
    "AssistantTurnFinal",
    { turnId: "t", text: "Done at last" },
    { taskId: "Long job" },
  );
  daemon.add("mac", "TaskCompleted", {}, { taskId: "Long job" });
  await conversation.open();
  await calm();
  expect(lines().at(-1)).toBe("Done at last");
  expect(lines()).not.toContain("Long job");
  await conversation.older(false);
  await calm();
  expect(lines().slice(0, 3)).toEqual(["Long job", "Ask 1", "Say 1"]);
  expect(lines().filter((line) => line === "Done at last")).toHaveLength(1);
});

test("messages of all legs arrive live, and those of a break are asked for", async () => {
  const { daemon, conversation, network, received } = setup();
  daemon.listen((message) => network.isUp && conversation.message(message));
  daemon.ask("phone", "First", "One");
  await conversation.open();
  await conversation.connected("phone");
  daemon.ask("mac", "From the Mac", "Two");
  for (const event of daemon.ask("phone", "From here", "Three")) conversation.event(event);
  await calm();
  const live = ["First", "One", "From the Mac", "Two", "From here", "Three"];
  expect(lines()).toEqual(live);

  conversation.lost();
  network.isUp = false;
  daemon.setUpdatesAtOnce(2);
  daemon.ask("mac", "While away", "Four");
  const missed = daemon.ask("phone", "Replayed", "Five");
  network.isUp = true;
  const caughtUp = conversation.connected("phone");
  // The connection is back before the answer about the break, and has news already.
  for (const event of missed) conversation.event(event);
  daemon.ask("mac", "Right after", "Six");
  await caughtUp;
  await calm();
  expect(lines()).toEqual([
    ...live,
    "While away",
    "Four",
    "Replayed",
    "Five",
    "Right after",
    "Six",
  ]);
  expect(received.get("mac")).toBe(daemon.lastSequence("mac"));
});

test("what was deleted goes, and the reader stays where they were", async () => {
  let readingSince: number | undefined;
  const { daemon, conversation, newest } = setup({ readingSince: () => readingSince });
  daemon.listen(conversation.message);
  for (let day = 1; day <= 100; day++)
    daemon.ask(day % 2 ? "phone" : "mac", `Ask ${day}`, `Say ${day}`);
  await conversation.open();
  await conversation.connected("phone");
  await conversation.older(false);
  readingSince = Date.parse("2026-12-01T09:00:00Z") + 100 * 60_000;
  daemon.delete("mac");
  await calm();
  expect(lines()).toContain("Ask 31");
  expect(lines().at(-1)).toBe("Say 99");
  expect(lines().filter((line) => /^Ask \d*[02468]$/u.test(line))).toEqual([]);
  expect(newest).toHaveLength(2);
});

test("what arrived right before its part was deleted does not come back", async () => {
  const { daemon, conversation, received } = setup();
  daemon.listen(conversation.message);
  daemon.ask("phone", "First", "One");
  daemon.ask("phone-2", "Second", "Two");
  await conversation.open();
  // Both messages arrive before the chat has caught up, so they wait.
  const connecting = conversation.connected("phone");
  daemon.ask("watch", "From the watch");
  daemon.delete("watch");
  for (const event of daemon.ask("phone", "From here")) conversation.event(event);
  await connecting;
  daemon.leg = { sessionId: "phone-2" };
  daemon.delete("phone");
  conversation.lost();
  received.clear();
  await conversation.next();
  await conversation.connected("phone-2");
  await calm();
  expect(lines()).toEqual(["Second", "Two"]);
  expect(Array.from(received.keys())).toEqual(["phone-2"]);
});

test("what the daemon took back does not come back with what waited for a full read", async () => {
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  let answer!: () => void;
  let isSlow = false;
  const { conversation } = setup({
    daemon,
    async page(request) {
      const page = await daemon.page(request);
      if (isSlow) await new Promise<void>((resolve) => (answer = resolve));
      return page;
    },
  });
  daemon.listen(conversation.message);
  daemon.ask("phone", "First", "One");
  daemon.ask("phone-2", "Second", "Two");
  await conversation.open();
  await conversation.connected("phone");
  // The daemon goes on with another leg already, so the page says nothing about this one.
  daemon.leg = { sessionId: "phone-2" };
  isSlow = true;
  daemon.delete("nobody");
  await calm();
  for (const event of daemon.ask("phone", "Taken back here")) conversation.event(event);
  daemon.ask("watch", "Taken back elsewhere");
  daemon.takeBack("Taken back here");
  isSlow = false;
  daemon.takeBack("Taken back elsewhere");
  answer();
  await calm();
  expect(lines()).toEqual(["First", "One", "Second", "Two"]);
});

test("a message that arrives while the chat is read anew is not lost", async () => {
  const { daemon, conversation } = setup();
  daemon.listen(conversation.message);
  daemon.ask("phone", "First", "One");
  daemon.ask("watch", "Gone");
  await conversation.open();
  await conversation.connected("phone");
  daemon.delete("watch");
  for (const event of daemon.ask("phone", "Meanwhile", "Two")) conversation.event(event);
  daemon.ask("mac", "Also meanwhile", "Three");
  await calm();
  expect(lines()).toEqual(["First", "One", "Meanwhile", "Two", "Also meanwhile", "Three"]);
});

test("without a connection the chat says so, never looks empty, and comes back by itself", async () => {
  const { daemon, conversation, network } = setup();
  daemon.ask("phone", "First", "One");
  network.isUp = false;
  const opened = conversation.open();
  await Promise.resolve();
  expect(lines()).toEqual(["Loading your conversation…"]);
  await calm();
  expect(lines().at(-1)).toBe("Offline. Messages will send when you reconnect.");
  network.isUp = true;
  conversation.retry();
  await opened;
  await conversation.connected("phone");
  await calm();
  expect(lines()).toEqual(["First", "One"]);

  // A short break says nothing.
  conversation.lost();
  await Bun.sleep(1_000);
  expect(lines()).toEqual(["First", "One"]);
  await Bun.sleep(4_000);
  expect(lines().at(-1)).toStartWith("Offline.");
  await conversation.connected("phone");
  await calm();
  expect(lines()).toEqual(["First", "One"]);
});

test("work of another device says where it waits, until it is over", async () => {
  const { daemon, conversation } = setup();
  daemon.listen(conversation.message);
  daemon.device({ sessionId: "mac", kind: "desktop", name: "Studio" });
  daemon.device({ sessionId: "watch", kind: "watch" });
  daemon.ask("mac", "Book the ferry");
  for (let day = 1; day <= 45; day++) daemon.ask("phone", `Ask ${day}`, `Say ${day}`);
  await conversation.open();
  await conversation.connected("phone");
  await calm();
  expect(lines().slice(-1)).toEqual(["working on Studio: Book the ferry"]);
  const approval = { approvalId: "a", prompt: "Pay 12 euros?" };
  daemon.add("mac", "TaskApprovalRequired", approval, { taskId: "Book the ferry" });
  daemon.ask("watch", "Set a timer");
  daemon.ask("tablet", "Read this");
  await calm();
  expect(lines().slice(-3)).toEqual([
    "approval on Studio: Pay 12 euros?",
    "working on your watch: Set a timer",
    "working on another device: Read this",
  ]);
  daemon.add("mac", "TaskProgress", { message: "Paying" }, { taskId: "Book the ferry" });
  daemon.add("watch", "TaskCompleted", {}, { taskId: "Set a timer" });
  daemon.add("tablet", "TaskCancelled", {}, { taskId: "Read this" });
  await calm();
  expect(lines().slice(-1)).toEqual(["working on Studio: Book the ferry"]);
});

/** Every row, also those of work that are no messages. */
const everyRow = () => readable(roots.lastElement().props.rows).map(({ text }) => text);

test.each(["phone", "mac"])(
  "events of apps on the %s leave nothing unless she has something to say, live and read anew",
  async (leg) => {
    const { daemon, conversation } = setup();
    daemon.listen(conversation.message);
    daemon.ask("phone", "Hello", "Hi");
    await conversation.open();
    await conversation.connected("phone");
    const add = (type: EventEnvelope["type"], payload: unknown, taskId: string, extra = {}) => {
      const event = daemon.add(leg, type, payload, { taskId, ...extra });
      if (leg === "phone") conversation.event(event);
    };
    const begins = (taskId: string) => {
      const wake = { from: "WhatsApp", text: taskId };
      add("TaskAccepted", { title: `An event: ${taskId}`, queued: true, wake }, taskId);
      add("TaskProgress", { message: "Sent to Brain", started: true }, taskId);
      add("TaskProgress", { message: "read_mail", itemId: "call" }, taskId);
    };
    const before = everyRow();

    begins("Quiet");
    await calm();
    expect([everyRow(), lines()]).toEqual([before, before]);
    add("TaskCompleted", { isSilent: true }, "Quiet");
    begins("Lunch");
    // What they write meanwhile is not between the event and what she says to it.
    for (const event of daemon.ask("phone", "And?", "Nothing yet")) conversation.event(event);
    add("AssistantTurnFinal", { turnId: "said", text: "Ilo asks about lunch." }, "Lunch");
    add("TaskCompleted", {}, "Lunch");
    begins("Nora");
    add("TaskProgress", { message: "Waits" }, "Nora", { eventId: eventCardId("nora") });
    add("TaskCompleted", { isSilent: true }, "Nora");
    await calm();
    const messages = ["And?", "Nothing yet", "Lunch", "Ilo asks about lunch.", "Nora"];
    const live = everyRow();
    expect(live).toEqual([...before, ...messages]);

    const again = setup({ daemon });
    await again.conversation.open();
    await calm();
    expect(everyRow()).toEqual(live);
  },
);

test("work is on this device only if that is certain, and not because of a name", async () => {
  const { daemon, conversation } = setup();
  daemon.listen(conversation.message);
  for (const sessionId of ["phone", "phone-2", "same-name"])
    daemon.device({ sessionId, kind: "phone", name: "Pixel" });
  daemon.ask("phone", "Mine");
  daemon.ask("same-name", "Of the other Pixel");
  await conversation.open();
  await conversation.connected("phone");
  // Going on with another leg leaves work in the one before.
  daemon.leg = { sessionId: "phone-2" };
  conversation.lost();
  await conversation.next();
  await conversation.connected("phone-2");
  await calm();
  expect(lines().slice(-2)).toEqual([
    "working on this device: Mine",
    "working on Pixel: Of the other Pixel",
  ]);
});

test("tells who talks in each leg, also once an older daemon that did not is replaced", async () => {
  const { daemon, conversation } = setup();
  daemon.device({ sessionId: "phone", name: "Pixel" });
  daemon.ask("phone", "List", "Here");
  await conversation.open();
  expect(conversation.personaOf("phone")).toBeUndefined();
  daemon.device({ sessionId: "phone", name: "Pixel", personaId: "renata" });
  conversation.lost();
  daemon.ask("phone", "More", "Here");
  await conversation.connected("phone");
  await calm();
  expect(conversation.personaOf("phone")).toBe("renata");
});

test("a table can be edited only in the leg its request was made in", async () => {
  const { daemon, timeline, conversation } = setup();
  daemon.device({ sessionId: "mac", name: "Studio" });
  daemon.device({ sessionId: "phone", name: "Pixel" });
  daemon.device({ sessionId: "earlier", name: "Pixel" });
  daemon.ask("mac", "Plan", "Here");
  daemon.ask("phone", "List", "Here");
  daemon.ask("earlier", "Old", "Here");
  await conversation.open();
  expect(conversation.elsewhere("mac")).toBe("on Studio");
  expect(conversation.elsewhere("phone")).toBeUndefined();
  expect(conversation.elsewhere("earlier")).toBeUndefined();
  expect(conversation.elsewhere("unknown")).toBe("on another device");
  await calm();
  const { writesTo } = roots.lastElement().props.options;
  expect(["phone", "mac", "earlier"].map(writesTo)).toEqual([true, false, false]);
  timeline.destroy();
});

test("an edited table stays over reading anew, and comes back once its message or leg is gone", async () => {
  const { daemon, conversation, lostTables } = setup();
  daemon.listen(conversation.message);
  daemon.ask("phone", "Plan", "Here");
  daemon.ask("watch", "Other", "There");
  await conversation.open();
  await conversation.connected("phone");
  await calm();
  const { rows, options } = roots.lastElement().props;
  const { id: rowId, createdAt } = (rows as { id: string; text: string; createdAt: string }[]).find(
    ({ text }) => text === "Here",
  )!;
  const edits = options.tableEdits as TableEdits;
  const place = { key: `${rowId}:0`, rowId, sessionId: "phone", at: Date.parse(createdAt) };
  const draft = parseEditableMarkdownTable("| Day |\n| --- |\n| Mon |")!;
  edits.edit(place, draft);
  daemon.delete("watch");
  await calm();
  expect(lines()).toEqual(["Plan", "Here"]);
  expect(edits.get(place.key)?.draft).toEqual(draft);

  daemon.leg = { sessionId: "phone-2" };
  daemon.delete("phone");
  await calm();
  expect(edits.get(place.key)).toBeUndefined();
  expect(lostTables).toEqual([[expect.stringContaining("| Mon |"), expect.any(String)]]);
});

test("a call shows on its own page, once, and its brief is asked for in its own leg", async () => {
  const { daemon, conversation, retried, timeline } = setup();
  const old = callAt(daemon.clock);
  daemon.call("mac", old);
  daemon.clock += 60_000;
  for (let day = 1; day <= 45; day++) daemon.ask("phone", `Ask ${day}`, `Say ${day}`);
  await conversation.open();
  await conversation.connected("phone");
  // A connection sends every call of its leg, also those the chat has not loaded.
  conversation.call({ sessionId: "mac", call: old });
  await calm();
  expect(timeline.hasCall("call")).toBe(false);
  const next = callAt(daemon.clock + 60_000, { callId: "next", endedAt: null });
  conversation.call({ sessionId: "phone", call: next });
  conversation.call({ sessionId: "phone", call: { ...next, legs: ["voice", "again"] } });
  await conversation.older(false);
  await calm();
  expect(timeline.hasCall("call")).toBe(true);
  expect(lines().filter((line) => line.startsWith("call:"))).toHaveLength(2);
  const { options } = roots.lastElement().props;
  await options.onRetryBrief("call");
  expect(retried).toEqual([["call", "mac"]]);
  // Hanging up here ends the call of this device alone.
  conversation.call({ sessionId: "mac", call: { ...next, callId: "theirs" } });
  timeline.endLiveCalls();
  await calm();
  const calls: SessionCall[] = roots.lastElement().props.calls;
  expect(calls.filter(({ endedAt }) => !endedAt).map(({ callId }) => callId)).toEqual(["theirs"]);
});

test("the leg to go on with is asked for again, with what the chat already has of it", async () => {
  const { daemon, conversation } = setup();
  daemon.ask("phone", "First", "One");
  expect(await conversation.next()).toMatchObject({ sessionId: "phone", afterSequence: 3 });
  await conversation.connected("phone");
  conversation.lost();
  daemon.leg = { sessionId: "fresh", mode: "start" };
  daemon.ask("mac", "Elsewhere", "Two");
  expect(await conversation.next()).toMatchObject({
    sessionId: "fresh",
    mode: "start",
    afterSequence: 0,
  });
  await calm();
  expect(lines()).toEqual(["First", "One", "Elsewhere", "Two"]);
});

test("the open work of the leg includes what arrived while the newest page was read", async () => {
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  const { conversation, newest } = setup({
    daemon,
    page: async (request) => {
      const page = await daemon.page(request);
      if (newest.length === 1)
        conversation.event(daemon.add("phone", "TaskCompleted", {}, { taskId: "Job" }));
      return page;
    },
  });
  daemon.ask("phone", "Job");
  await conversation.open();
  await conversation.connected("phone");
  conversation.message({ type: "conversation.reload" });
  await calm();
  expect(newest.map(([, events]) => events.map(({ type }) => type))).toEqual([
    ["TaskAccepted"],
    ["TaskAccepted", "TaskCompleted"],
  ]);
});

test("another leg with history brings its open work, a new one has none", async () => {
  const { daemon, conversation, newest } = setup();
  daemon.ask("phone", "Here", "Yes");
  daemon.ask("phone-2", "Still going");
  await conversation.open();

  daemon.leg = { sessionId: "phone-2" };
  expect(await conversation.next()).toMatchObject({ sessionId: "phone-2", afterSequence: 1 });
  await calm();
  expect(newest).toHaveLength(2);
  expect(newest[1]![1].map(({ taskId }) => taskId)).toEqual(["Still going"]);

  daemon.add("phone-2", "TaskCompleted", {}, { taskId: "Still going" });
  daemon.leg = { sessionId: "phone-3", mode: "start" };
  expect(await conversation.next()).toMatchObject({ sessionId: "phone-3", afterSequence: 0 });
  expect(newest).toHaveLength(2);
  await calm();
  expect(lines()).toEqual(["Here", "Yes", "Still going"]);
});

test("a connected device gets the open work of its own leg until it connects to the next one", async () => {
  const { daemon, conversation, newest } = setup();
  daemon.ask("phone", "Old work");
  daemon.ask("phone-2", "New work");
  await conversation.open();
  await conversation.connected("phone");
  const told = () => newest.map(([leg, events]) => [leg.sessionId, events[0]?.taskId]);

  daemon.leg = { sessionId: "phone-2" };
  conversation.message({ type: "conversation.reload" });
  await calm();
  expect(told()).toEqual([
    ["phone", "Old work"],
    ["phone-2", "Old work"],
  ]);
  await conversation.next();
  expect(newest).toHaveLength(2);
  await conversation.connected("phone-2");
  expect(told()[2]).toEqual(["phone-2", "New work"]);
});

test("going on does not wait for the whole page, and misses nothing", async () => {
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  const whole = Promise.withResolvers<void>();
  const { conversation } = setup({
    daemon,
    page: async (request) => {
      const page = await daemon.page(request);
      if (request.limit > 1) await whole.promise;
      return page;
    },
  });
  daemon.ask("phone", "Before");
  // The answer to this question has only what is said so far.
  void conversation.open();
  daemon.ask("phone", "Between", "Yes");
  expect(await conversation.next()).toMatchObject({ sessionId: "phone", afterSequence: 4 });
  const connecting = conversation.connected("phone");
  for (const event of daemon.ask("phone", "On the connection")) conversation.event(event);
  whole.resolve();
  await connecting;
  await calm();
  expect(lines()).toEqual(["Before", "Between", "Yes", "On the connection"]);
  expect(conversation.hasRequest("Between")).toBe(true);
  expect(conversation.hasRequest("Never sent")).toBe(false);
});

test("what the connection brought while the chat was read anew stays when it breaks", async () => {
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  let whole = Promise.resolve();
  const { conversation } = setup({
    daemon,
    page: async (request) => {
      const page = await daemon.page(request);
      await whole;
      return page;
    },
  });
  daemon.ask("phone", "First", "One");
  await conversation.open();
  await conversation.connected("phone");
  const held = Promise.withResolvers<void>();
  whole = held.promise;
  conversation.message({ type: "conversation.reload" });
  for (const event of daemon.ask("phone", "Second", "Two")) conversation.event(event);
  conversation.lost();
  held.resolve();
  await calm();
  await conversation.connected("phone");
  await calm();
  expect(lines()).toEqual(["First", "One", "Second", "Two"]);
});

test("an app that was in the background does not say that it is offline before it could connect", async () => {
  const { daemon, conversation, network } = setup();
  daemon.ask("phone", "First", "One");
  await conversation.open();
  await conversation.connected("phone");
  const offline = "Offline. Messages will send when you reconnect.";

  conversation.lost();
  await Bun.sleep(5_000);
  expect(lines().at(-1)).toBe(offline);
  conversation.away();
  await calm();
  expect(lines().at(-1)).toBe("One");
  await Bun.sleep(60_000);
  expect(lines().at(-1)).toBe("One");
  conversation.back();
  await Bun.sleep(1_000);
  await conversation.connected("phone");
  await Bun.sleep(5_000);
  expect(lines().at(-1)).toBe("One");

  conversation.away();
  conversation.lost();
  network.isUp = false;
  conversation.back();
  await Bun.sleep(1_000);
  expect(lines().at(-1)).toBe("One");
  await Bun.sleep(5_000);
  expect(lines().at(-1)).toBe(offline);
});

test("a device that rests says why, stays current when asked, and still says when it is offline", async () => {
  const { daemon, conversation, network } = setup();
  const why = "In use on your other computer.";
  daemon.ask("phone", "First", "One");
  await conversation.open();
  await conversation.connected("phone");
  conversation.lost();
  conversation.rest(why);
  await Bun.sleep(5_000);
  expect(lines()).toEqual(["First", "One", why]);

  daemon.ask("phone", "Said there", "Two");
  await conversation.next();
  await calm();
  expect(lines()).toEqual(["First", "One", "Said there", "Two", why]);

  network.isUp = false;
  await expect(conversation.next()).rejects.toThrow("offline");
  await calm();
  expect(lines().at(-1)).toBe("Offline. Messages will send when you reconnect.");
  network.isUp = true;
  await conversation.next();
  await calm();
  expect(lines().at(-1)).toBe(why);

  conversation.away();
  await calm();
  expect(lines().at(-1)).toBe("Two");
  conversation.back();
  await calm();
  expect(lines().at(-1)).toBe(why);
  await Bun.sleep(5_000);
  expect(lines().at(-1)).toBe(why);
  await conversation.connected("phone");
  await calm();
  expect(lines().at(-1)).toBe("Two");
});

test("what a notification is about is found, also far back, and said to be gone", async () => {
  const { daemon, conversation, network } = setup();
  const [asked] = daemon.ask("mac", "Long ago", "One");
  const place = { sessionId: "mac", at: Date.parse(asked!.createdAt), sequence: asked!.sequence };
  for (let day = 1; day <= 150; day++) daemon.ask("phone", `Ask ${day}`, `Say ${day}`);
  await conversation.open();
  await calm();
  network.isUp = false;
  expect(await conversation.find(place)).toBe("unreachable");
  network.isUp = true;
  expect(await conversation.find(place)).toBe("shown");
  // Its end is not shown, but its answer is.
  expect(await conversation.find({ ...place, sequence: asked!.sequence + 2 })).toBe("shown");
  expect(await conversation.find({ ...place, sessionId: "deleted" })).toBe("gone");
});

test("a device that was signed out keeps nothing, also not what was still on its way", async () => {
  const { daemon, conversation } = setup();
  daemon.ask("phone", "Secret", "One");
  const opened = conversation.open();
  conversation.clear("Connect this device");
  await opened;
  await calm();
  expect(lines()).toEqual(["Connect this device"]);
});

test("the connection goes on after what the chat shows, not after what the daemon has", async () => {
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  daemon.ask("phone", "First", "One");
  const { conversation } = setup({
    daemon,
    page: async (request) => {
      // The chat has caught up by now, and this comes before the question for the leg is answered.
      if (request.limit === 1) {
        await calm();
        daemon.ask("phone", "Between", "Two");
      }
      return daemon.page(request);
    },
  });
  await conversation.open();
  await conversation.connected("phone");
  conversation.lost();
  const { afterSequence } = await conversation.next();
  expect(afterSequence).toBe(3);
  void conversation.connected("phone");
  for (const event of daemon.eventsOf("phone", afterSequence)) conversation.event(event);
  await calm();
  expect(lines()).toEqual(["First", "One", "Between", "Two"]);
});

test("the app hears of its own work that ended while it was away", async () => {
  const { daemon, conversation, missed } = setup();
  daemon.ask("phone", "Job");
  await conversation.open();
  await conversation.connected("phone");
  conversation.lost();
  daemon.add("phone", "TaskCompleted", {}, { taskId: "Job" });
  daemon.ask("mac", "Elsewhere", "Done");
  // Going on did not wait for it. The connection sends it again, which changes nothing.
  expect(await conversation.next()).toMatchObject({ afterSequence: 1 });
  await calm();
  expect(missed).toEqual(["TaskCompleted"]);
  await conversation.connected("phone");
  for (const event of daemon.ask("phone", "On the connection")) conversation.event(event);
  await calm();
  expect(missed).toEqual(["TaskCompleted"]);
});

const shownCall = (callId = "call"): SessionCall =>
  roots.lastElement().props.calls.find((call: SessionCall) => call.callId === callId);

test("an answer that was on its way does not put a call back to what it was", async () => {
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  daemon.ask("phone", "Old", "Yes");
  const running = callAt(daemon.clock + 60_000, { endedAt: null });
  const ended = callAt(daemon.clock + 60_000, { brief: { state: "ready", text: "All booked" } });
  daemon.call("mac", running);
  for (let day = 1; day <= 45; day++) daemon.ask("phone", `Ask ${day}`, `Say ${day}`);
  let slow = Promise.resolve();
  const { conversation, network } = setup({
    daemon,
    page: async (request) => {
      const page = await daemon.page(request);
      await slow;
      return page;
    },
  });
  daemon.listen((message) => network.isUp && conversation.message(message));
  await conversation.open();
  await conversation.connected("phone");
  await calm();
  expect(shownCall()).toBeUndefined();

  // An older page that was asked for before the call ended.
  let answer = Promise.withResolvers<void>();
  slow = answer.promise;
  const older = conversation.older(false);
  await calm();
  daemon.call("mac", ended);
  answer.resolve();
  await older;
  await calm();
  expect(shownCall()).toMatchObject({ endedAt: ended.endedAt, brief: { state: "ready" } });

  // The newest one, for a chat that is read anew.
  answer = Promise.withResolvers<void>();
  slow = answer.promise;
  const next = callAt(daemon.clock + 60_000, { callId: "next", endedAt: null });
  daemon.call("mac", next);
  conversation.message({ type: "conversation.reload" });
  await calm();
  daemon.call("mac", { ...next, endedAt: new Date(daemon.clock + 90_000).toISOString() });
  answer.resolve();
  await calm();
  expect(shownCall("next").endedAt).not.toBeNull();
});

test("a call state that waited for the updates does not replace the newer one in them", async () => {
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  daemon.ask("phone", "First", "One");
  const { conversation } = setup({ daemon });
  await conversation.open();
  const running = callAt(daemon.clock, { endedAt: null });
  daemon.call("mac", running);
  daemon.call("mac", callAt(daemon.clock));
  const caughtUp = conversation.connected("phone");
  conversation.message({ type: "conversation.call", sessionId: "mac", call: running });
  await caughtUp;
  await calm();
  expect(shownCall().endedAt).not.toBeNull();
});

test("a call that began many requests ago has its card as soon as something is said on it", async () => {
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  const running = callAt(daemon.clock, { endedAt: null });
  daemon.call("mac", running);
  daemon.clock += 60_000;
  const say = (turn: string, text: string) =>
    daemon.add(
      "mac",
      "AssistantTurnFinal",
      { turnId: turn, text },
      { eventId: voiceTurnId("voice", "assistant", daemon.clock), source: "openai" },
    );
  say("t1", "Shall I read it?");
  for (let day = 1; day <= 45; day++) daemon.ask("phone", `Ask ${day}`, `Say ${day}`);
  const { conversation } = setup({ daemon });
  daemon.listen(conversation.message);
  await conversation.open();
  await conversation.connected("phone");
  await calm();
  expect(lines()).not.toContain("call:call");
  const asked = daemon.requests.length;
  say("t2", "Still there?");
  await calm();
  say("t3", "Hello?");
  await calm();
  expect(lines().filter((line) => line === "call:call")).toHaveLength(1);
  // What is said on a call is in its card.
  expect(lines()).not.toContain("Still there?");
  expect(lines()).not.toContain("Hello?");
  expect(daemon.requests.slice(asked)).toEqual(["page 40"]);
  // Reading anew forgets the card, and the call goes on.
  for (let day = 1; day <= 45; day++) daemon.ask("phone", `Then ${day}`, `So ${day}`);
  conversation.message({ type: "conversation.reload" });
  await calm();
  say("t4", "And now?");
  await calm();
  expect(lines()).toContain("call:call");
  expect(lines()).not.toContain("And now?");
  daemon.call("mac", callAt(Date.parse(running.startedAt), { endedAt: new Date().toISOString() }));
  await calm();
  expect(shownCall().endedAt).not.toBeNull();
});

test("a position that no longer holds is no outage: the chat is read again from the newest page", async () => {
  let readingSince: number | undefined;
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  for (let day = 1; day <= 150; day++)
    daemon.ask(day % 2 ? "phone" : "mac", `Ask ${day}`, `Say ${day}`);
  const positions: (string | undefined)[] = [];
  const { conversation, reaches } = setup({
    daemon,
    readingSince: () => readingSince,
    page: (request) => {
      positions.push(request.before);
      return daemon.page(request);
    },
  });
  await conversation.open();
  await conversation.connected("phone");
  await conversation.older(false);
  readingSince = Date.parse("2026-12-01T09:00:00Z") + 230 * 60_000;
  // Nothing has told this device yet.
  daemon.delete("mac");
  expect(await conversation.older(false)).toBe(false);
  await calm();
  expect(lines()).toContain("Ask 77");
  expect(lines().at(-1)).toBe("Say 149");
  expect(roots.lastElement().props.older).not.toBe("failed");
  expect(new Set(positions.filter(Boolean)).size).toBe(positions.filter(Boolean).length);

  // Also between two pages of one reading, and while something is searched for.
  daemon.requests.length = 0;
  readingSince = undefined;
  conversation.message({ type: "conversation.reload" });
  await calm();
  daemon.delete("nobody");
  expect(await conversation.find({ sessionId: "phone", at: 0, sequence: 1 })).toBe("shown");
  expect(lines()).toContain("Ask 1");
  expect(reaches).toEqual(["fine"]);
});

test("a daemon that refuses every position is not asked over and over", async () => {
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  for (let day = 1; day <= 60; day++) daemon.ask("phone", `Ask ${day}`, `Say ${day}`);
  const { conversation } = setup({
    daemon,
    page: async (request) => {
      const page = await daemon.page(request);
      if (request.before) throw refusal(409);
      return page;
    },
  });
  await conversation.open();
  await conversation.older(false);
  await calm();
  expect(roots.lastElement().props.older).toBe("more");
  await conversation.older(false);
  await calm();
  expect(roots.lastElement().props.older).toBe("failed");
  expect(daemon.requests).toEqual(["page 40", "older 40", "page 40", "older 40"]);
  // Trying again begins with a new position.
  await conversation.older(false);
  await calm();
  expect(roots.lastElement().props.older).toBe("more");
  expect(daemon.requests.slice(4)).toEqual(["page 40"]);
  expect(await conversation.find({ sessionId: "phone", at: 0, sequence: 1 })).toBe("unreachable");
});

for (const [name, refuse] of [
  ["that everything has to be read anew", async () => ({ state: "reload" as const })],
  ["that the position is gone", () => Promise.reject(refusal(409))],
] as const)
  test(`a daemon that always answers ${name} is asked less and less`, async () => {
    const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
    daemon.ask("phone", "First", "One");
    let refuses = true;
    const { conversation, reaches } = setup({
      daemon,
      updates: (after) => (refuses ? refuse() : daemon.updates(after)),
    });
    const reads = () => daemon.requests.filter((request) => request === "page 40").length;
    await conversation.open();
    void conversation.connected("phone");
    await calm();
    // The first refusal can be a deletion, so the chat is read again at once.
    expect(reads()).toBe(2);
    await Bun.sleep(10_000);
    expect(reads()).toBeLessThan(7);
    expect(lines()).toEqual(["First", "One"]);
    expect(reaches).toEqual(["fine"]);

    refuses = false;
    await Bun.sleep(31_000);
    const before = reads();
    refuses = true;
    conversation.lost();
    void conversation.connected("phone");
    await calm();
    // It worked in between, so this is a first refusal again.
    expect(reads()).toBe(before + 1);
  });

test("something that is deleted between two pages of one reading begins it again", async () => {
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  for (let day = 1; day <= 60; day++) daemon.ask("phone", `Ask ${day}`, `Say ${day}`);
  let deletions = 1;
  const { conversation, reaches } = setup({
    daemon,
    readingSince: () => Date.parse("2026-12-01T09:00:00Z"),
    page: async (request) => {
      if (request.before && deletions-- > 0) daemon.delete("nobody");
      return daemon.page(request);
    },
  });
  await conversation.open();
  await calm();
  expect(lines()[0]).toBe("Ask 1");
  expect(lines()).toHaveLength(120);
  expect(daemon.requests).toEqual(["page 40", "older 100", "page 40", "older 100"]);
  expect(reaches).toEqual(["fine"]);
});

test("a daemon that is too old is asked to be updated, and the chat goes on by itself after that", async () => {
  let isOld = true;
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  daemon.ask("phone", "First", "One");
  const { conversation, reaches } = setup({
    daemon,
    page: async (request) => {
      if (isOld) throw refusal(404);
      return daemon.page(request);
    },
  });
  void conversation.open();
  await calm();
  expect(lines()).toHaveLength(1);
  expect(lines()[0]).toContain("needs an update");
  await expect(Promise.race([conversation.next(), calm().then(() => "waits")])).resolves.toBe(
    "waits",
  );
  isOld = false;
  await Bun.sleep(31_000);
  expect(lines().slice(0, 2)).toEqual(["First", "One"]);
  expect(reaches.slice(0, 3)).toEqual(["fine", "outdated", "fine"]);
});

test("nobody waits for an answer from before the device was signed out", async () => {
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  daemon.ask("phone", "First", "One");
  let isStuck = false;
  const { conversation } = setup({
    daemon,
    page: (request) => (isStuck ? new Promise(() => {}) : daemon.page(request)),
  });
  await conversation.open();
  isStuck = true;
  const next = conversation.next();
  conversation.clear();
  await expect(next).rejects.toThrow("signed out");
  isStuck = false;
  expect(await conversation.next()).toMatchObject({ sessionId: "phone" });
});

test("an answer from before the device was signed out says nothing about the next one", async () => {
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  let answerLate!: () => void;
  let isFirst = true;
  const { conversation, reaches } = setup({
    daemon,
    page: () => {
      if (!isFirst) return Promise.reject(new Error("offline"));
      isFirst = false;
      return new Promise((_, reject) => (answerLate = () => reject(refusal(404))));
    },
  });
  void conversation.open();
  await calm();
  conversation.clear();
  void conversation.open();
  await calm();
  answerLate();
  await Bun.sleep(5_000);
  expect(reaches).toEqual(["fine", "offline"]);
});

test("a message that was reported late is found by its place in its leg", async () => {
  const { daemon, conversation } = setup();
  const [asked] = daemon.ask("mac", "Long ago", "One");
  for (let day = 1; day <= 150; day++) daemon.ask("phone", `Ask ${day}`, `Say ${day}`);
  await conversation.open();
  await calm();
  const { sequence } = asked!;
  // The time is that of the notification.
  expect(await conversation.find({ sessionId: "mac", at: daemon.clock, sequence })).toBe("shown");
  expect(lines()).toContain("Long ago");
  expect(await conversation.find({ sessionId: "deleted", at: daemon.clock, sequence })).toBe(
    "gone",
  );
});

test("what arrived during a failed reading does not come back as open work", async () => {
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  daemon.ask("phone", "First", "One");
  let answer: (() => Promise<void>) | undefined;
  const { conversation, newest } = setup({
    daemon,
    async page(request) {
      await answer?.();
      return daemon.page(request);
    },
  });
  await conversation.open();
  await conversation.connected("phone");
  answer = async () => {
    answer = undefined;
    conversation.event(daemon.ask("phone", "Job")[0]!);
    conversation.lost();
    daemon.add("phone", "TaskCompleted", {}, { taskId: "Job" });
    for (let day = 1; day <= 41; day++) daemon.ask("mac", `Ask ${day}`, `Say ${day}`);
    throw refusal(503);
  };
  conversation.message({ type: "conversation.reload" });
  await Bun.sleep(3_000);
  expect(newest).toHaveLength(2);
  expect(newest[1]![1]).toEqual([]);
});

test("the app is told which events the chat has already", async () => {
  const { daemon, conversation } = setup();
  const [asked] = daemon.ask("phone", "First", "One");
  await conversation.open();
  await conversation.connected("phone");
  expect(conversation.event(asked!)).toBe(false);
  expect(conversation.event(daemon.ask("phone", "Second")[0]!)).toBe(true);
});

test("a leg is not asked for any more once nobody waits for it", async () => {
  let asked = 0;
  const { conversation } = setup({
    page: async ({ limit }) => {
      if (limit === 1) asked += 1;
      throw refusal(503);
    },
  });
  void conversation.open();
  const waiting = new AbortController();
  const next = conversation.next(waiting.signal);
  await Bun.sleep(10_000);
  expect(asked).toBeGreaterThan(2);
  waiting.abort(new Error("Too late"));
  const before = asked;
  await expect(next).rejects.toThrow("Too late");
  await Bun.sleep(100_000);
  expect(asked).toBe(before);
});

test("nor when the answer that came too late leaves open which one it is", async () => {
  const daemon = createFakeConversation({ leg: { sessionId: "phone" } });
  const answers: (() => void)[] = [];
  const { conversation } = setup({
    daemon,
    page: async (request) => {
      const page = await daemon.page(request);
      if (request.limit !== 1) return page;
      const isAnswered = new Promise<void>((resolve) => answers.push(resolve));
      if (answers.length <= 2) await isAnswered;
      return page;
    },
  });
  await conversation.open();
  const first = conversation.next();
  await Bun.sleep(1);
  daemon.leg = { sessionId: "fresh" };
  const waiting = new AbortController();
  const second = conversation.next(waiting.signal);
  await Bun.sleep(1);
  waiting.abort(new Error("Too late"));
  // The questions were open at the same time, and their answers differ.
  answers[0]!();
  expect(await first).toMatchObject({ sessionId: "phone" });
  answers[1]!();
  await expect(second).rejects.toThrow("Too late");
  expect(answers).toHaveLength(2);
});

test("an objective opens the original question across pages, never a later update in its place", async () => {
  const { daemon, conversation, timeline } = setup();
  const [, question] = daemon.ask("phone", "Lamp", "Refund or credit?");
  for (let n = 0; n < 45; n++) daemon.ask("phone", `Ask ${n}`, `Reply ${n}`);
  const [, update] = daemon.ask("phone", "Deadline", "Next Friday");
  question!.objectives = update!.objectives = [{ id: "lamp", title: "Lamp return" }];
  await conversation.open();
  await calm();
  expect(lines()).not.toContain("Refund or credit?");
  expect(timeline.objectiveMessage("lamp")).toBe(update!.eventId);
  const jump = await conversation.findObjective("lamp", question!.eventId);
  expect(typeof jump).toBe("function");
  if (typeof jump === "function") jump();
  await calm();
  expect(roots.lastElement().props.found.id).toBe(question!.eventId);
  expect(await conversation.findObjective("lamp", "deleted")).toBe("gone");
  const fallback = await conversation.findObjective("lamp");
  if (typeof fallback === "function") fallback();
  await calm();
  expect(roots.lastElement().props.found.id).toBe(update!.eventId);
  timeline.destroy();
});

test("an open request is known before the page that shows its question", async () => {
  const { daemon, conversation, network } = setup();
  daemon.ask("phone", "Refund");
  const question = daemon.add(
    "phone",
    "AssistantTurnFinal",
    { turnId: "choice", text: "Credit or refund?" },
    { taskId: "Refund", objectives: [{ id: "lamp", title: "Lamp return" }] },
  );
  for (let n = 0; n < 60; n++) daemon.ask("mac", `Ask ${n}`, `Reply ${n}`);
  await conversation.open();
  await calm();
  expect(lines()).not.toContain("Credit or refund?");
  network.isUp = false;
  expect(await conversation.findObjective("lamp", question.eventId)).toBe("unreachable");
  network.isUp = true;
  const jump = await conversation.findObjective("lamp", question.eventId);
  expect(typeof jump === "function" && jump()).toBe(true);
  await calm();
  expect(lines()).toContain("Credit or refund?");
  expect(roots.lastElement().props.found.id).toBe(question.eventId);
  conversation.clear();
  expect(typeof jump === "function" && jump()).toBe(false);
});

function localHistory() {
  const saved = new Map<string, Map<string, Saved>>();
  return {
    async read(owner: string) {
      return Array.from(saved.get(owner)?.values() ?? []);
    },
    async write(owner: string, replace: boolean, changes: Map<string, Saved>) {
      const records = replace ? new Map() : (saved.get(owner) ?? new Map());
      for (const [key, record] of changes) records.set(key, structuredClone(record));
      saved.set(owner, records);
    },
    async clear() {
      saved.clear();
    },
  };
}

test("a cold offline chat has older pages and live changes, without replaying work or receipts", async () => {
  const store = localHistory();
  const { conversation, daemon } = setup();
  await conversation.restore("phone", store);
  for (let i = 0; i < 80; i++) daemon.ask("mac", `Ask ${i}`, `Say ${i}`);
  await conversation.open();
  await conversation.connected("phone");
  await conversation.older(true);
  for (const event of daemon.ask("phone", "On the socket", "Here")) conversation.event(event);
  await calm();
  const all = lines();
  expect(all[0]).toBe("Ask 0");
  expect(all.at(-1)).toBe("Here");

  const cold = setup({ daemon });
  cold.network.isUp = false;
  const opening = cold.conversation.open();
  await cold.conversation.restore("phone", store);
  await calm();
  expect(lines().slice(0, -1)).toEqual(all);
  expect(lines().at(-1)).toBe("Offline. Messages will send when you reconnect.");
  expect(cold.received.size).toBe(0);
  expect(cold.newest).toHaveLength(0);
  expect(cold.conversation.named()).toBeUndefined();
  expect(cold.conversation.hasRequest("On the socket")).toBe(false);

  daemon.takeBack("Ask 4");
  for (let i = 80; i < 150; i++) daemon.ask("mac", `Ask ${i}`, `Say ${i}`);
  cold.network.isUp = true;
  cold.conversation.retry();
  await opening;
  await cold.conversation.connected("phone");
  await calm();
  expect(lines()).toEqual([
    ...all.filter((line) => line !== "Ask 4" && line !== "Say 4"),
    ...Array.from({ length: 70 }, (_, i) => [`Ask ${80 + i}`, `Say ${80 + i}`]).flat(),
  ]);
  const again = setup();
  await again.conversation.restore("phone", store);
  await calm();
  expect(lines()).not.toContain("Ask 4");
  expect(lines()).toContain("Say 149");
  await again.conversation.clear();
  expect(await store.read("phone")).toEqual([]);
});

test("a late offline read cannot replace a live page or undo sign-out", async () => {
  const store = localHistory();
  const first = setup();
  await first.conversation.restore("phone", store);
  first.daemon.ask("phone", "Old", "Gone");
  await first.conversation.open();
  await calm();
  const saved = await store.read("phone");
  expect(saved.length).toBeGreaterThan(0);
  const other = setup();
  await other.conversation.restore("another phone", store);
  await calm();
  expect(lines()).not.toContain("Gone");
  for (const clear of [false, true]) {
    const { conversation, daemon } = setup();
    const held = Promise.withResolvers<Saved[]>();
    const reading = conversation.restore("phone", { ...store, read: () => held.promise });
    daemon.ask("phone", "New", "Current");
    if (clear) await conversation.clear();
    else await conversation.open();
    held.resolve(saved);
    await reading;
    await calm();
    expect(lines()).not.toContain("Gone");
    if (!clear) expect(lines()).toContain("Current");
  }
});

test("the newest page can confirm an older cached page without downloading it again", async () => {
  const store = localHistory();
  const first = setup();
  const { daemon } = first;
  for (let i = 0; i < 120; i++) daemon.ask("phone", `Check ${i}`, `Done ${i}`);
  await first.conversation.restore("phone", store);
  await first.conversation.open();
  await first.conversation.older(true);
  await calm();
  daemon.requests.length = 0;
  daemon.ask("phone", "New", "Current");

  const second = setup({ daemon });
  await second.conversation.restore("phone", store);
  await second.conversation.open();
  await second.conversation.older(false);
  await calm();
  expect(lines()[0]).toBe("Check 0");
  expect(lines().at(-1)).toBe("Current");
  expect(daemon.requests).toEqual(["page 40", "updates", "older 40"]);

  second.network.isUp = false;
  second.conversation.message({ type: "conversation.reload" });
  await calm();
  const afterReset = setup();
  await afterReset.conversation.restore("phone", store);
  await calm();
  expect(lines()).not.toContain("Check 0");
  expect(lines()).not.toContain("Current");
  await second.conversation.clear();
});
