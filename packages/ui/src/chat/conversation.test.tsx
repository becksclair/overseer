import { beforeEach, expect, test } from "bun:test";
import type { SessionCall } from "@overseer/protocol";
import { ownClock } from "@overseer/test-support/clock";
import { recordRoots } from "../component-fixture.ts";
import { createFakeConversation } from "./conversation-fixture.ts";
import { entriesSince, isMessage, withCallCards, type WorkElsewhere } from "./model.ts";
import { createConversation, type ConversationOptions } from "./conversation.ts";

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
  ...overrides
}: {
  daemon?: ReturnType<typeof createFakeConversation>;
  page?: ConversationOptions["page"];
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
  const retried: [string, string | undefined][] = [];
  const timeline = mountChatTimeline(container, {
    elsewhere: (sessionId) => conversation.elsewhere(sessionId),
    onRetryBrief: async (callId, sessionId) => void retried.push([callId, sessionId]),
  });
  const network = { isUp: true };
  const reach = <T,>(answer: () => Promise<T>) =>
    network.isUp ? answer() : Promise.reject(new Error("offline"));
  const newest: Parameters<NonNullable<ConversationOptions["onNewest"]>>[] = [];
  const received = new Map<string, number>();
  const conversation = createConversation({
    timeline: { ...timeline, ...overrides },
    page: (request) => reach(() => readPage(request)),
    updates: (after) => reach(() => daemon.updates(after)),
    onNewest: (...page) => newest.push(page),
    onReceived: (...event) => received.set(...event),
  });
  return { daemon, timeline, conversation, network, newest, received, retried };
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
  expect(lines().join()).toContain("Your conversation is safe");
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

test("a table can be edited only where its request was made", async () => {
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
  timeline.destroy();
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
  const offline = "Offline. New messages appear as soon as the connection is back.";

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
  expect(lines().at(-1)).toBe("Offline. New messages appear as soon as the connection is back.");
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
