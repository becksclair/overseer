import { afterEach, expect, jest, mock, setSystemTime, spyOn, test } from "bun:test";
import type { PhoneInboxItem, PhoneInboxSnapshot } from "@overseer/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { OutsideCallCard } from "./chat/call.tsx";
import {
  groupRows,
  withCallCards,
  withTimeDividers,
  type IdentifiedRow,
  type OutsideCall,
} from "./chat/model.ts";
import { find, findables, termsOf } from "./chat/search.tsx";
import { outsideCalls, showOutsideCalls } from "./outside-calls.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 10, 28, 9, minute)).toISOString();
const NOW = Date.parse(at(30));

const said = (role: "caller" | "assistant", minute: number, text: string) => ({
  id: `said ${minute}`,
  role,
  text,
  createdAt: at(minute),
});
const item = (more: Partial<PhoneInboxItem> = {}): PhoneInboxItem => ({
  itemId: "item-1",
  kind: "call_summary",
  priority: "normal",
  state: "unread",
  errandId: "errand-1",
  callSessionId: "phone-1",
  sessionId: "owner-1",
  title: "Taller Norte — confirmed",
  summary: "Ready at six, 52 euros.",
  lockScreenSummary: "Phone errand confirmed",
  scrubbedTranscript: [
    said("caller", 10, "Taller Norte, good morning."),
    said("assistant", 11, "Is the bicycle of Marisol ready?"),
    said("caller", 13, "At **six**. [Prices](https://example.org)"),
  ],
  actions: [],
  deepLink: "overseer://phone-inbox/item-1",
  createdAt: at(14),
  updatedAt: at(14),
  expiresAt: at(60),
  dedupeKey: "item-1",
  ...more,
});
const snapshot = (...items: PhoneInboxItem[]): PhoneInboxSnapshot => ({
  items,
  pendingDecisions: [],
  unreadCount: 0,
  updatedAt: at(14),
  recordCalls: false,
});
const calls = (...items: PhoneInboxItem[]) =>
  outsideCalls(snapshot(...items), (id) => id === "owner-1", NOW);
const row = (id: string, minute: number, text = id): IdentifiedRow => ({
  id,
  role: "assistant",
  text,
  createdAt: at(minute),
});
const card = (call: OutsideCall, told = false) =>
  renderToStaticMarkup(<OutsideCallCard call={call} told={told} onOpen={() => {}} />);

const callback = (id: string, minute: number, more: Partial<PhoneInboxItem> = {}) =>
  item({
    kind: "callback_update",
    itemId: id,
    callSessionId: id,
    createdAt: at(minute),
    ...more,
  });
const told = (call: OutsideCall, turn: string) => {
  const message = row(`owner-msg:turn:errand-${turn}`, 25);
  return withCallCards([message], [], [call]).some((entry) => "told" in entry && entry.told);
};
const work = (id: string, minute: number): IdentifiedRow => ({
  ...row(id, minute),
  role: "activity",
  taskId: "t",
});
const passed = (minutes: number) => jest.advanceTimersByTime(minutes * 60_000);

afterEach(() => {
  jest.useRealTimers();
  setSystemTime();
});

test("a call with someone else is told from its inbox item: who, when, how long, and what was said", () => {
  const [call] = calls(item());
  expect(call).toMatchObject({
    callId: "item-1",
    title: "Taller Norte — confirmed",
    startedAt: at(10),
    endedAt: at(13),
  });
  expect(call!.turns.map(({ speaker, text }) => `${speaker}: ${text}`)).toEqual([
    "Caller: Taller Norte, good morning.",
    "Assistant: Is the bicycle of Marisol ready?",
    "Caller: At **six**. [Prices](https://example.org)",
  ]);
  expect(card(call!)).toContain("3:00");
  // Nobody answered, so there is a time but no length.
  const [unanswered] = calls(item({ scrubbedTranscript: [] }));
  expect(unanswered).toMatchObject({ startedAt: at(14), endedAt: at(14), turns: [] });
  expect(card(unanswered!)).not.toContain(" · ");
});

test("only calls of the open conversation that the inbox still has get a card", () => {
  const none: Partial<PhoneInboxItem>[] = [
    { sessionId: "owner-2" },
    { sessionId: undefined },
    { callSessionId: undefined },
    { scrubbedTranscript: undefined },
    { state: "expired" },
    { expiresAt: at(30) },
  ];
  for (const more of none) expect(calls(item(more))).toEqual([]);
  expect(outsideCalls(snapshot(item({ sessionId: undefined })), () => true, NOW)).toEqual([]);
  // A question that ended the call for now is one, too. The same kind without a call is not.
  expect(calls(item({ kind: "owner_decision" }))).toHaveLength(1);
});

test("the outcome is on the card unless a message in the chat tells it", () => {
  const [call] = calls(item({ openItems: ["Who collects it?", "52 euros"] }));
  const place = (...rows: IdentifiedRow[]) =>
    withCallCards(rows, [], [call!]).map((entry) =>
      "role" in entry ? entry.id : entry.kind === "outside-call" && entry.told ? "told" : "card",
    );
  const message = "owner-msg:turn:errand-summary:errand-1:phone-1";
  expect(place(row("before", 5), row("after", 15))).toEqual(["before", "card", "after"]);
  expect(place(row("before", 5), row(message, 15))).toEqual(["before", "told", message]);

  expect(card(call!)).toContain("Ready at six, 52 euros.\nStill open: Who collects it?</p>");
  expect(card(call!, true)).toContain("Taller Norte — confirmed");
  expect(card(call!, true)).not.toContain("Ready at six");
  expect(card(call!, true)).not.toContain("Who collects it?");
});

test("only a message that names the call tells its outcome", () => {
  const [first] = calls(callback("first", 14));
  expect(told(first!, "callback:errand-1:first")).toBe(true);
  // It settled the errand after another call, whose item can be gone.
  expect(told(first!, "callback:errand-1:resolved")).toBe(false);
  expect(told(first!, "summary:errand-1:first")).toBe(false);
  expect(told(calls(item({ errandId: undefined }))[0]!, "summary:errand-1:phone-1")).toBe(false);
});

test("the report of a call without an errand is not repeated on its card", () => {
  const dedupeKey = "caller-message:call:1";
  const report = item({ errandId: undefined, dedupeKey });
  const [call] = calls(report);
  const shown = withCallCards([row(`owner-msg:turn:${dedupeKey}`, 25)], [], [call!]);
  expect(shown.flatMap((entry) => ("told" in entry ? entry.told : []))).toEqual([true]);
  expect(card(call!, true)).not.toContain(report.summary);
  // A conversation that does not have the message still says what came of the call.
  const [alone] = withCallCards([], [], [call!]);
  expect(alone).toMatchObject({ told: false });
  expect(card(call!)).toContain(report.summary);
});

test("a call that nobody answered stands right before the message about it", () => {
  const known = calls(
    item({ itemId: "silent", scrubbedTranscript: [], createdAt: at(16) }),
    item({ itemId: "other", callSessionId: "phone-2", scrubbedTranscript: [], createdAt: at(17) }),
  );
  const ids = (...rows: IdentifiedRow[]) => withCallCards(rows, [], known).map(({ id }) => id);
  const message = row("owner-msg:turn:errand-summary:errand-1:phone-1", 15);
  expect(ids(row("before", 14), message, row("after", 18))).toEqual([
    "before",
    "call:silent",
    message.id,
    "call:other",
    "after",
  ]);
  // Without the message, the time of its report is the only one there is.
  expect(ids(row("before", 14), row("after", 18))).toEqual([
    "before",
    "call:silent",
    "call:other",
    "after",
  ]);
});

test("the card divides work and time like any other call", () => {
  const entries = withTimeDividers(withCallCards([work("a", 5), work("b", 15)], [], calls(item())));
  expect(groupRows(entries).map(({ kind }) => kind)).toEqual([
    "time",
    "work",
    "outside-call",
    "work",
  ]);
  const last = withCallCards([work("a", 5)], [], calls(item()));
  expect(groupRows(last).map(({ kind }) => kind)).toEqual(["work", "outside-call"]);
});

test("a search finds what was said there as it was said, and the outcome once", () => {
  const known = calls(item());
  const message = row("owner-msg:turn:errand-summary:errand-1:phone-1", 15, "Ready at six.");
  const places = (query: string, rows: IdentifiedRow[] = []) =>
    find(findables(rows, [], known), termsOf(query)).map(({ id, call, inTranscript }) =>
      inTranscript ? `${id} of ${call!.callId}` : id,
    );
  expect(places("marisol")).toEqual(["said 11 of item-1"]);
  expect(places("**six**")).toEqual(["said 13 of item-1"]);
  expect(places("ready six")).toEqual(["call:item-1"]);
  expect(places("ready six", [message])).toEqual([message.id]);
});

test("the cards go with the snapshot, and at the end of an item without a newer one", () => {
  jest.useFakeTimers();
  setSystemTime(NOW);
  const show = mock((_calls: readonly OutsideCall[]) => {});
  const shown = () => show.mock.lastCall![0].map(({ callId }) => callId);
  let sessionId: string | undefined = "owner-1";
  const update = showOutsideCalls((id) => id === sessionId, show);

  const later = item({ itemId: "item-2", expiresAt: at(90) });
  update(snapshot(item(), later, item({ itemId: "far", expiresAt: "2099-01-01T00:00:00.000Z" })));
  expect(shown()).toEqual(["item-1", "item-2", "far"]);
  passed(30);
  expect(shown()).toEqual(["item-2", "far"]);
  update(snapshot(later));
  expect(shown()).toEqual(["item-2"]);
  passed(30);
  expect(shown()).toEqual([]);

  update(snapshot(item({ expiresAt: at(300) })));
  expect(shown()).toEqual(["item-1"]);
  // This device may no longer see the inbox, and nothing comes back later.
  update(null);
  expect(shown()).toEqual([]);
  const times = show.mock.calls.length;
  passed(600);
  expect(show).toHaveBeenCalledTimes(times);

  // A timer that is too long for the browser would fire at once, again and again.
  const timers = spyOn(globalThis, "setTimeout");
  update(snapshot(item({ expiresAt: "2099-01-01T00:00:00.000Z" })));
  expect(timers.mock.lastCall![1]).toBe(2 ** 31 - 1);
  timers.mockRestore();

  sessionId = "owner-2";
  update(snapshot(item({ expiresAt: "2099-01-01T00:00:00.000Z" })));
  expect(shown()).toEqual([]);
});
