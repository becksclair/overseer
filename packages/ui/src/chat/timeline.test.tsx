import { readFileSync } from "node:fs";
import { expect, mock, test } from "bun:test";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  eventEnvelopeSchema,
  type EventEnvelope,
  type SessionCall,
  type SessionRequest,
  type VoiceLocale,
} from "@overseer/protocol";
import { createChatProjection } from "../chat-events.ts";
import { elementTree, mountComponent } from "../component-fixture.ts";
import { AudioChip, formatAudioTime, middleTruncateAttachmentName } from "./audio-chip.tsx";
import { AnswerList, CallCard } from "./call.tsx";
import { AnswerOpening, ChatMarkdown } from "./markdown.tsx";
import {
  callTranscript,
  groupRows,
  standsOpen,
  withCallCards,
  withTimeDividers,
  type CallCard as CallCardEntry,
  type CallRequest,
  type CallResult,
  type FeedEntry,
  type IdentifiedRow,
} from "./model.ts";
import { formatDividerLabel, OpenElsewhere } from "./parts.tsx";
import { ChatSample } from "./preferences.tsx";
import type { MessageReader } from "./read-aloud.ts";

const renderedElements: unknown[] = [];
mock.module("react-dom/client", () => ({
  createRoot() {
    return {
      render(element: unknown) {
        renderedElements.push(element);
      },
      unmount() {},
    };
  },
}));
const { CompactionDivider, Message, mountChatTimeline, splitCompactionText } =
  await import("./timeline.tsx");

const workAt = (place: string) => (state: "queued" | "approval", text: string) => ({
  taskId: text,
  state,
  place,
  text,
});

test("work elsewhere names its place, and all that waits its turn there shares one card", () => {
  const mac = workAt("on Studio Mac");
  const html = renderToStaticMarkup(
    <OpenElsewhere
      work={[
        mac("queued", "One"),
        mac("approval", "Pay?"),
        mac("queued", "Two"),
        workAt("on your iPad")("queued", "Alone"),
        mac("queued", "Three"),
        mac("approval", "Send?"),
      ]}
    />,
  );
  const cards = html
    .split("<li")
    .slice(1)
    .map((card) => card.replace(/^[^>]*>/, "").split(/<[^>]+>/))
    .map((parts) => parts.filter(Boolean).join("|"));
  expect(cards).toEqual([
    "Waiting their turn on Studio Mac|One|Two|and 1 more",
    "Waiting for your approval on Studio Mac|Pay?",
    "Waiting its turn on your iPad|Alone",
    "Waiting for your approval on Studio Mac|Send?",
  ]);
  expect(html).not.toContain("<button");
});

test("a compaction row stands alone and renders as a labelled divider with split detail", () => {
  const row = { id: "c1", role: "compaction" as const, text: "Context compacted 91% → 34%" };
  expect(groupRows([row])).toEqual([{ kind: "row", row }]);
  expect(splitCompactionText(row.text)).toEqual({
    title: "Context compacted",
    detail: "91% → 34%",
  });
  expect(splitCompactionText("Context compacted")).toEqual({ title: "Context compacted" });

  const html = renderToStaticMarkup(<CompactionDivider row={row} />);
  expect(html).toContain('role="separator"');
  expect(html).toContain('aria-label="Context compacted 91% → 34%"');
  expect(html).toContain("chat-compaction-rule");
  expect(html).toContain("chat-compaction-title");
  expect(html).toContain("chat-compaction-detail");
  expect(html).toContain("Context compacted");
  expect(html).toContain("91% → 34%");
});

test("a message shows no speaker or time, and keeps its speaker and copy action", () => {
  const row = {
    id: "u1",
    role: "user" as const,
    text: "> Quoted line\n\nYeah, lets do that.",
    createdAt: "2026-11-27T19:04:00.000Z",
  };
  const message = (copy: boolean, timed = false) =>
    renderToStaticMarkup(
      <Message
        row={row}
        options={{}}
        copy={copy}
        timed={timed}
        entering={false}
        onMenu={() => {}}
      />,
    );
  const html = message(true);
  expect(html).toContain('aria-label="You"');
  expect(html).not.toContain("<time");
  expect(html).not.toContain(">You<");
  expect(html).toContain('data-meta="true"');
  expect(html).toContain('</div></div><div class="chat-message-meta"><button');
  expect(message(false)).not.toContain("Copy message");
  expect(message(false)).not.toContain("data-meta");
  expect(message(false)).toContain('aria-label="Message actions"');
  expect(message(false, true)).toContain('<time dateTime="2026-11-27T19:04:00.000Z"');
  expect(message(false, true)).toContain('data-meta="true"');
});

test("a translation stands under its own message, in its language and formatted like it", () => {
  const translation = {
    id: "1",
    rowId: "a1",
    translator: { id: "renata", name: "Renata", language: "it-IT" },
    text: "**Ciao**, [qui](https://example.org)",
    isWhole: false,
  };
  const reader = { translation: () => translation, subscribe: () => () => {} };
  const message = (id: string, language?: VoiceLocale) =>
    renderToStaticMarkup(
      <Message
        row={{ id, role: "assistant", verbatim: true, text: "Hello" }}
        options={{}}
        copy={false}
        entering={false}
        reader={{ ...reader, language: () => language } as unknown as MessageReader}
        reveal={() => {}}
        onMenu={() => {}}
      />,
    );
  const html = message("a1");
  expect(html).toContain(">Hello</div>");
  expect(html).toContain('aria-label="Italian · Renata" aria-busy="true"');
  expect(html).toContain('<div lang="it-IT" aria-live="polite">');
  expect(html).toContain("Ciao");
  // Only all of it is worth a copy.
  expect(html).not.toContain("Copy translation");
  translation.isWhole = true;
  expect(message("a1")).toContain("Copy translation");
  expect(message("a1", "es-ES")).toContain("Italiano · Renata");
  expect(message("a2")).not.toContain("chat-translation");
});

test("assistant messages use the configured assistant name", () => {
  const html = renderToStaticMarkup(
    <Message
      row={{ id: "a1", role: "assistant", text: "Hola." }}
      options={{ assistantName: "Marta" }}
      copy
      entering={false}
      onMenu={() => {}}
    />,
  );
  expect(html).toContain('aria-label="Marta"');
});

test("words from a call with someone else name their speaker and are never formatted", () => {
  const html = renderToStaticMarkup(
    <Message
      row={{
        id: "o1",
        role: "assistant",
        verbatim: true,
        speaker: "Caller",
        text: "**Free**, [see here](https://example.org) <img src=x>",
      }}
      options={{ assistantName: "Kate" }}
      copy={false}
      entering={false}
      onMenu={() => {}}
    />,
  );
  expect(html).toContain('aria-label="Caller"');
  expect(html).toContain(">Caller</div>");
  expect(html).toContain("**Free**, [see here](https://example.org) &lt;img src=x&gt;");
});

test("mountChatTimeline updates the assistant author label live without remounting", async () => {
  const container = {
    textContent: "",
    classList: { add() {}, remove() {} },
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    getBoundingClientRect: () => ({ top: 0, bottom: 400 }),
    clientHeight: 0,
    scrollHeight: 0,
    scrollTop: 0,
  } as unknown as HTMLElement;
  renderedElements.length = 0;
  const handle = mountChatTimeline(container);
  expect(handle.setAssistantName).toBeTypeOf("function");
  await Promise.resolve();
  const renderedName = () =>
    (renderedElements.at(-1) as { props?: { options?: { assistantName?: string } } })?.props
      ?.options?.assistantName;
  expect(renderedName()).toBeUndefined();

  handle.setAssistantName("Marta");
  await Promise.resolve();
  expect(renderedName()).toBe("Marta");

  handle.setAssistantName("Overseer");
  await Promise.resolve();
  expect(renderedName()).toBe("Overseer");
  handle.destroy();
});

const local = (day: number, hour: number, minute = 0) =>
  new Date(2026, 10, day, hour, minute).toISOString();
const say = (id: string, createdAt?: string): IdentifiedRow => ({
  id,
  role: "user",
  text: id,
  createdAt,
});
const shape = (entries: FeedEntry[]) =>
  entries.map((entry) =>
    "role" in entry
      ? entry.id
      : entry.kind === "time" && entry.newDay
        ? `${entry.id} day`
        : entry.id,
  );

test("dividers mark new days and silences of three hours or more", () => {
  const rows = [
    say("a", local(28, 9)),
    say("b", local(28, 11, 59)),
    say("c", local(28, 14, 59)),
    say("untimed"),
    say("d", local(29, 0, 1)),
  ];
  expect(shape(withTimeDividers(rows))).toEqual([
    "time:a day",
    "a",
    "b",
    "time:c",
    "c",
    "untimed",
    "time:d day",
    "d",
  ]);
});

const call = (
  callId: string,
  startedAt: string,
  extra: Partial<SessionCall> = {},
): SessionCall => ({
  callId,
  legs: [callId],
  startedAt,
  endedAt: local(28, 9, 30),
  brief: { state: "none" },
  ...extra,
});
const spoken = (id: string, voiceLeg: string, createdAt: string): IdentifiedRow => ({
  ...say(id, createdAt),
  voiceLeg,
});

test("a call is one card in place of its spoken turns, and everything else stays", () => {
  const rows: IdentifiedRow[] = [
    say("before", local(28, 9)),
    spoken("hello", "leg-1", local(28, 9, 11)),
    say("typed during", local(28, 9, 12)),
    { id: "result", role: "assistant", text: "", createdAt: local(28, 9, 13), assets: [] },
    { id: "error", role: "error", text: "Failed", createdAt: local(28, 9, 14) },
    spoken("after reconnecting", "leg-2", local(28, 9, 20)),
    say("after", local(28, 9, 40)),
  ];
  const reconnected = call("call", local(28, 9, 10), { legs: ["leg-1", "leg-2"] });
  expect(shape(withCallCards(rows, [reconnected]))).toEqual([
    "before",
    "call:call",
    "typed during",
    "result",
    "error",
    "after",
  ]);
  expect(callTranscript(rows, reconnected).map((row) => row.id)).toEqual([
    "hello",
    "typed during",
    "result",
    "error",
    "after reconnecting",
  ]);
  const live = callTranscript(rows, { ...reconnected, endedAt: null });
  expect(live.at(-1)?.id).toBe("after");
  // What reached the chat from another device at that time was not part of the call.
  const other = rows.with(3, { ...rows[3]!, sessionId: "mac" });
  expect(callTranscript(other, reconnected, "phone").map(({ id }) => id)).not.toContain("result");
});

type StoredEvent = readonly [id: string, type: EventEnvelope["type"], payload: unknown];
/** The rows of stored events, as every client makes them. Each event is a minute later. */
function stored(...events: StoredEvent[]) {
  const feed = createChatProjection();
  const rows = new Map<string, IdentifiedRow>();
  for (const [index, [eventId, type, payload]] of events.entries())
    for (const row of feed.rows(
      eventEnvelopeSchema.parse({
        protocolVersion: 1,
        provider: "openai",
        sessionId: "session",
        taskId: eventId.split(" ")[0],
        connectionEpoch: 1,
        source: "operator",
        ingestionPolicy: "eligible",
        sequence: index + 1,
        createdAt: local(28, 9, 11 + index),
        eventId,
        type,
        payload,
      }),
    ))
      rows.set(row.id!, { ...row, id: row.id! });
  return [...rows.values()];
}
const starts = (task: string) => [`${task} starts`, "TaskAccepted", { title: task }] as const;
const step = (task: string) => [`${task} step`, "TaskProgress", { message: "Reading" }] as const;
const answers = (task: string, text = task) =>
  [`${task} answer`, "AssistantTurnFinal", { turnId: task, text }] as const;
const ends = (task: string, summary = task) =>
  [`${task} ends`, "TaskCompleted", { summary }] as const;
const requestOf = (id: string, change: Partial<SessionRequest> = {}): SessionRequest => ({
  id,
  state: "done",
  results: [],
  made: [],
  lookedAt: [],
  ...change,
});
/** A call with a request for each of these answers, named by its events. She told them all. */
const given = (...events: string[][]) =>
  call("call", local(28, 9, 10), {
    requests: events.map((eventIds, index) =>
      requestOf(`request ${index}`, {
        isTold: true,
        results: [{ at: local(28, 9, 11), by: "answer", isTold: true, eventIds }],
      }),
    ),
  });
/** What the verdict on the call says of every answer. */
function heard(known: SessionCall, isTold?: boolean): SessionCall {
  const told = structuredClone(known);
  for (const request of told.requests!)
    for (const one of [request, ...request.results]) one.isTold = isTold;
  return told;
}
/** What the chat shows, and the rows of each answer in the card. */
const placed = (messages: readonly IdentifiedRow[], known: SessionCall) => {
  const entries = withCallCards(messages, [known]);
  const inCard = entries
    .flatMap((entry) => ("requests" in entry ? entry.requests : []))
    .map(({ results }) => results.filter(({ isHere }) => isHere));
  return {
    chat: shape(entries).filter((id) => id !== "call:call"),
    card: inCard.flatMap((results) =>
      results.length ? [results.flatMap(({ rows }) => rows.map(({ id }) => id))] : [],
    ),
  };
};

test("an answer she told is a row of its card, with its work, and a message until that is known", () => {
  const all = [starts("ferry"), step("ferry"), answers("ferry"), ends("ferry")] as const;
  const ids = ["ferry step", "ferry answer"];
  const known = given(["ferry answer", "ferry ends"]);

  // The chat shows it while it runs, until the brief is written, and with an older daemon.
  expect(placed(stored(...all.slice(0, 2)), given()).chat).toEqual(ids.slice(0, 1));
  expect(placed(stored(...all), given())).toEqual({ chat: ids, card: [] });
  expect(placed(stored(...all), call("call", local(28, 9, 10))).chat).toEqual(ids);
  expect(placed(stored(...all), known)).toEqual({ chat: [], card: [["ferry answer"]] });

  // The transcript has all of it, also if the record of the call ends too early.
  const early = { ...known, endedAt: local(28, 9, 10) };
  expect(callTranscript(stored(...all), early).map(({ id }) => id)).toEqual(ids);
});

test("when the brief comes, an answer she never told stays where it was", () => {
  const rows = stored(
    starts("ferry"),
    answers("ferry"),
    ends("ferry"),
    starts("hotel"),
    answers("hotel"),
    ends("hotel"),
  );
  const during = placed(rows, given());
  expect(during.card).toEqual([]);
  expect(placed(rows, given(["ferry answer", "ferry ends"]))).toEqual({
    chat: during.chat.filter((id) => id.startsWith("hotel")),
    card: [["ferry answer"]],
  });
});

test("what an answer has beside its words stays in the chat with the work around it", () => {
  const chart = { id: "chart", title: "Chart", kind: "image", mime: "image/png" };
  const known = given(["trip answer", "trip ends"]);
  for (const kept of [
    ["trip chart", "TaskDisplay", { text: "By month", assets: [chart] }],
    ["trip approval", "TaskApprovalRequired", { approvalId: "a", prompt: "Book it?", scopes: [] }],
    ["trip aside", "AssistantTurnFinal", { turnId: "aside", text: "The site is slow." }],
  ] as const) {
    const trip = stored(starts("trip"), kept, answers("trip"), ends("trip"));
    expect(placed(trip, known)).toEqual({
      chat: [kept[0]],
      card: [["trip answer"]],
    });
  }
});

test("an answer in parts is one row, and an ending that repeats them stands for all", () => {
  const second = [
    "plan more",
    "AssistantTurnFinal",
    { turnId: "more", text: "Then lunch." },
  ] as const;
  const events = ["plan answer", "plan more", "plan ends"];
  const parts = [starts("plan"), answers("plan", "First the tram."), second] as const;
  const joined = stored(...parts, ends("plan", "First the tram.\n\nThen lunch."));
  expect(placed(joined, given(events))).toEqual({ chat: [], card: [events.slice(0, 2)] });
  const longer = stored(...parts, ends("plan", "First the tram.\n\nThen lunch.\n\nThat is all."));
  expect(placed(longer, given(events))).toEqual({ chat: [], card: [["plan ends"]] });
});

test("a task that failed, was cancelled or runs again under the same ID shows its state", () => {
  const known = given(["ferry answer", "ferry ends"]);
  const failed = [
    "ferry fails",
    "TaskFailed",
    { code: "x", message: "No.", retryable: true },
  ] as const;
  const cancelled = ["ferry stops", "TaskCancelled", {}] as const;
  for (const end of [failed, cancelled]) {
    const rows = stored(starts("ferry"), answers("ferry"), end);
    expect(placed(rows, given()).chat).toEqual(["ferry answer", end[0]]);
  }
  const again = stored(
    ["ferry first", "TaskAccepted", { title: "ferry" }],
    failed,
    starts("ferry"),
    answers("ferry"),
    ends("ferry"),
    ["ferry again", "TaskAccepted", { title: "ferry" }],
    step("ferry"),
  );
  expect(placed(again, known).chat).toEqual(["ferry fails", "ferry step"]);

  // A subagent that still works after the answer is work that still goes on.
  const child = { id: "child", title: "Fares", provider: "p", model: "m", status: "running" };
  const working = stored(starts("ferry"), answers("ferry"), ends("ferry"));
  const agent = {
    ...working.at(-1)!,
    endsTask: undefined,
    isMark: undefined,
    id: "child",
    subagent: child as IdentifiedRow["subagent"],
  };
  const running = placed(working.toSpliced(0, 0, agent), known);
  expect(running.chat).toEqual(["child"]);
  const over = placed(working.toSpliced(0, 0, { ...agent, parentEnded: true }), known);
  expect(over.chat).toEqual([]);
});

test("spoken turns stay in the chat until their call is known", () => {
  const rows = [
    spoken("known", "leg-1", local(28, 9, 11)),
    spoken("other", "leg-9", local(28, 9, 12)),
  ];
  expect(shape(withCallCards(rows, []))).toEqual(["known", "other"]);
  const known = call("leg-1", local(28, 9, 10));
  expect(shape(withCallCards(rows, [known]))).toEqual(["call:leg-1", "other"]);
  expect(callTranscript(rows, known).map((row) => row.id)).toEqual(["known"]);
});

test("cards are placed by time, also between and after rows without a time", () => {
  const calls = [call("second", local(28, 9, 20)), call("first", local(28, 9, 5))];
  const history = [say("before", local(28, 9)), say("after", local(28, 9, 10))];
  expect(shape(withCallCards(history, calls))).toEqual([
    "before",
    "call:first",
    "after",
    "call:second",
  ]);
  const note = { ...say("note"), seenAt: Date.parse(local(28, 9, 6)) };
  expect(shape(withCallCards([note], [calls[1]!]))).toEqual(["call:first", "note"]);
});

test("a silence is measured from the end of a call, and a card divides grouped work", () => {
  const long = call("long", local(28, 9), { endedAt: local(28, 13) });
  const entries = withTimeDividers(withCallCards([say("next", local(28, 14))], [long]));
  expect(shape(entries)).toEqual(["time:call:long day", "call:long", "next"]);
  const split = groupRows(
    withCallCards(
      [work("w1", local(28, 9)), work("w2", local(28, 9, 20))],
      [call("between", local(28, 9, 10))],
    ),
  );
  expect(split.map((item) => item.kind)).toEqual(["work", "call", "work"]);
});

const cameAt = (minute: number, rows: IdentifiedRow[]) =>
  rows.map((row) =>
    Object.assign(row, { createdAt: local(28, 9, minute), firstCreatedAt: undefined }),
  );
const typedAt = (minute: number) => ({ ...say("typed"), createdAt: local(28, 9, minute) });

test("an answer nobody heard is in the card, unless they had gone on in the chat before it came", () => {
  const known = {
    ...heard(given(["ferry answer", "ferry ends"]), false),
    endedAt: local(28, 9, 15),
  };
  const ferry = stored(starts("ferry"), answers("ferry"), ends("ferry"));

  expect(placed(cameAt(12, ferry), known)).toEqual({ chat: [], card: [["ferry answer"]] });
  // It came after the call, and nothing else did.
  expect(placed(cameAt(20, ferry), known)).toEqual({ chat: [], card: [["ferry answer"]] });
  // What they typed during the call does not matter, and what they typed after it does.
  expect(placed([typedAt(13), ...cameAt(20, ferry)], known).chat).toEqual(["typed"]);
  const later = placed([typedAt(18), ...cameAt(20, ferry)], known);
  expect(later).toEqual({ chat: ["typed", "ferry answer"], card: [] });
  // The card has the request all the same, and leads to the answer instead of repeating it.
  const [card] = withCallCards([typedAt(18), ...cameAt(20, ferry)], [known]) as [CallCardEntry];
  expect(card).toMatchObject({ requests: [{ results: [{ by: "answer", isHere: false }] }] });
  expect(card.requests.some(standsOpen)).toBe(false);

  // In two messages, of which one came before they went on. An answer is all in one place.
  const parts = stored(
    starts("ferry"),
    answers("ferry", "At ten."),
    ends("ferry", "And back at six."),
  );
  const between = [...cameAt(16, parts.slice(0, -1)), typedAt(18), ...cameAt(20, parts.slice(-1))];
  expect(placed(between, known)).toEqual({
    chat: ["ferry answer", "typed", "ferry ends"],
    card: [],
  });
});

test("a row updated hours later keeps its first place in time", () => {
  const rows = [
    say("a", local(28, 9)),
    { ...say("work", local(28, 18)), firstCreatedAt: local(28, 9, 1) },
    say("b", local(28, 9, 2)),
  ];
  expect(shape(withTimeDividers(rows))).toEqual(["time:a day", "a", "work", "b"]);
});

const work = (id: string, createdAt: string): IdentifiedRow => ({
  id,
  role: "activity",
  text: id,
  taskId: "t",
  createdAt,
});
const agent = (id: string, createdAt: string): IdentifiedRow => ({
  ...work(id, createdAt),
  subagent: { id, title: id, status: "running" },
});

test("a divider splits grouped work, and never dangles after a joined subagent card", () => {
  const split = groupRows(withTimeDividers([work("w1", local(28, 9)), work("w2", local(28, 13))]));
  expect(split.map((item) => item.kind)).toEqual(["time", "work", "time", "work"]);
  const joined = groupRows(
    withTimeDividers([agent("s1", local(28, 9)), agent("s2", local(28, 13))]),
  );
  expect(joined.map((item) => item.kind)).toEqual(["time", "agents"]);
});

test("a heading names the day in the language of the owner", () => {
  const at = new Date(2026, 10, 28, 19, 5).getTime();
  const label = (now: Date, language: string, newDay = true) =>
    formatDividerLabel({ at, newDay }, now, language);
  expect(label(new Date(2026, 10, 28, 23, 59), "en-GB")).toBe("Today · 19:05");
  expect(label(new Date(2026, 10, 29, 0, 1), "en-GB")).toBe("Yesterday · 19:05");
  expect(label(new Date(2026, 10, 29, 0, 1), "de")).toBe("Gestern · 19:05");
  expect(label(new Date(2026, 10, 30), "en-GB")).toBe("Sat 28 Nov · 19:05");
  expect(label(new Date(2027, 0, 2), "en-GB")).toBe("Sat, 28 Nov 2026 · 19:05");
  expect(label(new Date(2026, 10, 30), "en-GB", false)).toBe("19:05");
});

const inFeed = {
  requests: [],
  renderRow: (row: IdentifiedRow) => <p key={row.id}>{row.text}</p>,
  onShow() {},
  onResized() {},
  onShifted() {},
};
const markup = (value: SessionCall, onRetry?: () => Promise<void>) =>
  renderToStaticMarkup(<CallCard {...inFeed} call={value} onOpen={() => {}} onRetry={onRetry} />);
const retry = async () => {};

test("a call card shows its time, then its brief, and offers a retry when it failed", async () => {
  const at = new Date(2026, 10, 28, 9).toISOString();
  const ended = call("c1", at, { endedAt: new Date(2026, 10, 28, 9, 12, 5).toISOString() });

  const live = markup({ ...ended, endedAt: null, brief: { state: "missing" } }, retry);
  expect(live).toContain("On call");
  expect(live).toContain("data-live");
  expect(live).not.toContain("Try again");

  expect(markup(ended)).toContain("12:05");
  expect(markup(ended)).not.toContain("chat-call-note");
  expect(markup({ ...ended, brief: { state: "writing" } })).toContain("Writing the brief…");
  expect(markup({ ...ended, brief: { state: "missing" } }, retry)).toContain("Try again");
  expect(markup({ ...ended, brief: { state: "missing" } })).not.toContain("Try again");
  const text = "Quedasteis en llamar a Nuria el jueves.\nFalta el presupuesto.";
  expect(markup({ ...ended, brief: { state: "ready", text } })).toContain(text);

  const asked: string[] = [];
  const opened: string[] = [];
  const missing: SessionCall = { ...ended, brief: { state: "missing" } };
  const card = mountComponent(
    CallCard,
    {
      ...inFeed,
      call: missing,
      onOpen: (callId) => opened.push(callId),
      onRetry: async (callId) => {
        asked.push(callId);
        if (asked.length === 1) throw new Error("offline");
      },
    },
    { effects: true, nested: true },
  );
  card.fire("chat-call-open", "onClick");
  expect(opened).toEqual(["c1"]);
  card.fire("chat-call-retry", "onClick");
  expect(card.element("chat-call-retry").props.disabled).toBe(true);
  await card.settle();
  card.render();
  expect(card.markup()).toContain("Could not ask for the brief.");
  expect(card.element("chat-call-retry").props.disabled).toBe(false);
  card.fire("chat-call-retry", "onClick");
  await card.settle();
  card.render();
  expect(card.element("chat-call-retry").props.disabled).toBe(true);
  card.setProps({ call: { ...missing } });
  card.render();
  expect(card.element("chat-call-retry").props.disabled).toBe(false);
  expect(asked).toEqual(["c1", "c1"]);
});

type Follower = Record<"follow" | "settle" | "jump", () => void> & {
  shift: (by: number) => void;
  pinned: () => boolean;
};
const withAnswer = (id: string, change: Partial<CallRequest> = {}): CallRequest => ({
  ...requestOf(id),
  words: `What of ${id}?`,
  isTold: true,
  results: [answerOf(id)],
  ...change,
});
const answerOf = (id: string, change: Partial<CallResult> = {}): CallResult => ({
  at: local(28, 9, 11),
  by: "answer",
  isTold: true,
  isHere: true,
  eventIds: [`answer ${id}`],
  rows: [{ ...say(`answer ${id}`), role: "assistant" }],
  ...change,
});
const foundBy = (text: string): CallResult => ({
  at: local(28, 9, 20),
  by: "helper",
  text,
  isHere: true,
  rows: [{ id: text, role: "assistant", text }],
});
const requestsOf = (count: number) =>
  Array.from({ length: count }, (_, index) => withAnswer(`${index}`));

test("a card shows the first answers and says how many there are", () => {
  const known = call("c1", local(28, 9));
  const card = mountComponent(CallCard, {
    ...inFeed,
    call: known,
    requests: requestsOf(4),
    onOpen() {},
  });
  const questions = () => card.markup().match(/What of \d/g);
  expect(questions()).toHaveLength(4);
  expect(card.hasElement("chat-call-all")).toBe(false);
  // One more arriving on a live call leaves the rows that are there where they are.
  card.setProps({ requests: requestsOf(5) });
  expect(questions()).toHaveLength(4);
  expect(card.markup()).toContain("Show all 5");
  card.setProps({ requests: requestsOf(9) });
  expect(card.markup()).toContain("Show all 9");
  card.fire("chat-call-all", "onClick");
  expect(questions()).toHaveLength(9);
  expect(card.hasElement("chat-call-all")).toBe(false);
});

test("an answer opens in place, and says that it did", () => {
  const resized = mock();
  const card = mountComponent(
    CallCard,
    {
      ...inFeed,
      call: call("c1", local(28, 9)),
      requests: requestsOf(1),
      onOpen() {},
      onResized: resized,
    },
    { nested: true },
  );
  const row = () => card.elements("chat-call-answers")[0]!.props.children[0][0].props.children[0];
  expect(card.hasElement("chat-call-answer")).toBe(false);
  expect(row().props["aria-expanded"]).toBe(false);
  card.fire(row(), "onClick");
  expect(row().props["aria-expanded"]).toBe(true);
  expect(card.markup()).toContain("answer 0</p>");
  expect(resized).toHaveBeenCalledTimes(1);
  card.fire(row(), "onClick");
  expect(card.hasElement("chat-call-answer")).toBe(false);
});

/** The markup of a card with the ferry on it. */
const ferryCard = (change: Partial<CallRequest>) => {
  const request = withAnswer("ferry", change);
  return renderToStaticMarkup(
    <CallCard {...inFeed} call={call("c1", local(28, 9))} requests={[request]} onOpen={() => {}} />,
  );
};

test("what nothing shows that they heard stands open, and being told only folds it", () => {
  const inChat = [answerOf("ferry", { isTold: false, isHere: false })];
  for (const [change, isOpen] of [
    [{ isTold: false }, true],
    [{ isTold: true }, false],
    // Until the call was read, the chat has the answer.
    [{ isTold: undefined, results: inChat }, false],
    [{ isTold: false, results: inChat }, false],
    [{ isTold: false, state: "stopped" }, false],
  ] as const) {
    expect(ferryCard(change)).toContain("What of ferry?");
    expect(ferryCard(change)).toContain(`aria-expanded="${isOpen}"`);
  }
  const text = "The first one is full.";
  // The chat does not show what a helper found, so nothing but the card has it.
  const both = ferryCard({ isTold: false, results: [...inChat, foundBy(text)] });
  expect(both).toContain(`<p>${text}</p>`);
  expect(both).not.toContain("answer ferry");
});

test("what came of a card is what the row begins with, and it is not called a find", () => {
  const text = "The message to Nora was not sent, because you declined it.";
  const results = [answerOf("ferry"), { ...foundBy(text), isRecord: true as const }];
  const folded = ferryCard({ isTold: true, words: undefined, results });
  expect(folded).toContain(text);
  expect(folded).not.toContain("answer ferry");
});

test.each(["before", "after"])("what came of a card stands open %s the answer as well", (when) => {
  const text = "The message to Nora was not sent, because you declined it.";
  const record = { ...foundBy(text), isRecord: true as const };
  const results = when === "before" ? [record, answerOf("ferry")] : [answerOf("ferry"), record];
  const found = foundBy("Nora is at home.");
  const [open, folded] = ferryCard({ isTold: false, results: [found, ...results] }).split(
    "<details",
  );
  for (const one of [text, "answer ferry"]) expect(open).toContain(`<p>${one}</p>`);
  expect(open).toContain("On record · ");
  expect(open).not.toContain("Found by a helper");
  expect(folded).toContain("Earlier (1)");
  expect(folded).toContain("Nora is at home.");
});

test("an answer that was never told is not among the earlier ones", () => {
  const results = [
    answerOf("table", { isTold: false }),
    foundBy("A smaller one is free."),
    answerOf("ferry"),
  ];
  const [open, folded] = ferryCard({ isTold: false, results }).split("<details");
  for (const text of ["answer table", "answer ferry"]) expect(open).toContain(`<p>${text}</p>`);
  expect(folded).toContain("Earlier (1)");
  expect(folded).toContain("A smaller one is free.");
});

test("an answer that the chat has is not repeated by the card, which leads to it", () => {
  const shown = mock();
  const card = mountComponent(
    CallCard,
    {
      ...inFeed,
      call: call("c1", local(28, 9)),
      requests: [withAnswer("ferry", { results: [answerOf("ferry", { isHere: false })] })],
      onOpen() {},
      onShow: shown,
    },
    { nested: true },
  );
  const row = () => card.elements("chat-call-answers")[0]!.props.children[0][0].props.children[0];
  expect(card.markup()).not.toContain("answer ferry");
  card.fire(row(), "onClick");
  expect(card.markup()).not.toContain("answer ferry");
  card.fire("chat-call-jump", "onClick");
  expect(shown.mock.calls).toEqual([["answer ferry"]]);
});

test("all of a long request can be read, also when nothing came of it", () => {
  const words = "Ask the garden centre whether they have any of the small ferns left";
  const observe = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  } as never;
  try {
    const request = { ...withAnswer("ferns", { state: "failed", results: [] }), words: "Ferns" };
    const card = mountComponent(
      CallCard,
      { ...inFeed, call: call("c1", local(28, 9)), requests: [request], onOpen() {} },
      { nested: true, effects: true },
    );
    expect(card.markup()).not.toContain("aria-expanded");
    // Only the browser knows that there is no room for them.
    card.element("chat-call-asked").props.ref.current = { scrollWidth: 600, clientWidth: 200 };
    card.setProps({ requests: [{ ...request, words }] });
    card.render();
    expect(card.markup()).toContain('aria-expanded="false"');
    const row = card.elements("chat-call-answers")[0]!.props.children[0][0].props.children[0];
    card.fire(row, "onClick");
    expect(card.markup()).toContain('aria-expanded="true"');
    expect(card.markup()).toContain(words);
    expect(card.hasElement("chat-call-answer")).toBe(false);
  } finally {
    globalThis.ResizeObserver = observe;
  }
});

test("what stands open, goes on or failed is listed however many requests there are", () => {
  const change: Record<number, Partial<CallRequest>> = {
    5: { state: "failed", results: [] },
    6: { state: "waiting" },
    7: { isTold: false },
  };
  const requests = requestsOf(9).map((request, index) => Object.assign(request, change[index]));
  const card = mountComponent(CallCard, {
    ...inFeed,
    call: call("c1", local(28, 9)),
    requests,
    onOpen() {},
  });
  expect(Array.from(card.markup().matchAll(/What of \d/g), String)).toEqual(
    [0, 1, 2, 3, 5, 6, 7].map((one) => `What of ${one}`),
  );
  expect(card.markup()).toContain("Show all 9");
});

test("a request says how it stands, and what it left as that is now", () => {
  const request = withAnswer("ferns", {
    isTold: false,
    results: [foundBy("Two ferns."), answerOf("ferns")],
    made: [
      { kind: "reminder", stands: true, text: "Water the ferns", dueAt: local(28, 17, 30) },
      { kind: "draft", stands: false, plugin: "mail" },
    ],
    lookedAt: [
      { place: "notes", state: "read" },
      { place: "mail", state: "unread" },
    ],
  });
  const shown = (change: Partial<CallRequest>) =>
    renderToStaticMarkup(
      <CallCard
        {...inFeed}
        call={call("c1", local(28, 9))}
        requests={[{ ...request, ...change }]}
        onOpen={() => {}}
      />,
    );
  const card = shown({});
  expect(card).toContain("Water the ferns");
  expect(card).toMatch(/5:30|17:30/);
  expect(card).toContain("no longer there");
  expect(card).toContain("Earlier (1)");
  expect(card).toContain("Looked in notes. Could not read mail.");
  // An earlier result is below the last one, and none is left out.
  expect(card.indexOf("Two ferns.")).toBeGreaterThan(card.indexOf("answer ferns"));

  for (const [state, words] of [
    ["working", "Working on it"],
    ["waiting", "Waits for you"],
    ["failed", "Did not work"],
    ["stopped", "Stopped"],
  ] as const)
    expect(shown({ state })).toContain(words);
  const waiting = shown({ state: "waiting", asks: "Which fern?", isTold: true });
  expect(waiting).toContain('aria-expanded="true"');
  expect(waiting).toContain("Which fern?");
  // There is nothing to open yet.
  const begun = { state: "working", results: [], made: [], lookedAt: [] } as const;
  expect(shown({ ...begun, results: [], made: [], lookedAt: [] })).not.toContain("aria-expanded");
});

test("a search opens the answer it led to, also one that was not listed yet", () => {
  const card = mountComponent<ComponentProps<typeof CallCard>>(CallCard, {
    ...inFeed,
    call: call("c1", local(28, 9)),
    requests: requestsOf(6),
    onOpen() {},
  });
  expect(card.hasElement("chat-call-all")).toBe(true);

  card.setProps({ found: { id: "answer 5", terms: ["five"] } });
  card.render();
  expect(card.hasElement("chat-call-all")).toBe(false);
  const marked = () =>
    [...elementTree(card.element("chat-call"))].flatMap(({ props: { request, found } }) =>
      request && found ? [request.id] : [],
    );
  expect(marked()).toEqual(["5"]);
  expect(card.element("chat-call").props["data-found"]).toBeUndefined();

  // The brief is the card itself.
  card.setProps({ found: { id: "call:c1", terms: ["trip"] } });
  expect(card.element("chat-call").props["data-found"]).toBe(true);
  expect(marked()).toEqual([]);
});

const opening = (text: string) => renderToStaticMarkup(<AnswerOpening text={text} />);

test("a closed answer begins with its first words, and shows a sign for links anywhere in it", () => {
  const plain = opening("## The **tile** museum\n\nIt opens at `ten`.");
  expect(plain).toContain(">The tile museum</span>");
  expect(plain).not.toContain("ten");
  expect(plain).not.toContain("Has links");
  for (const link of ["[its page](https://example.org)", "https://example.org/hours"]) {
    const linked = opening(`It opens at ten.\n\nSee ${link}.`);
    expect(linked).toContain(">It opens at ten.</span>");
    // It is inside a button, so it only says that there are links.
    expect(linked).toContain("Has links");
    expect(linked).not.toContain("<a");
  }
});

test("a window that gets smaller stays at the end, and only the reader leaves it", async () => {
  const listeners = new Set<() => void>();
  const container = {
    textContent: "",
    classList: { add() {}, remove() {} },
    addEventListener: (type: string, listener: () => void) =>
      type === "scroll" && listeners.add(listener),
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0, bottom: 400 }),
    clientHeight: 400,
    scrollHeight: 1_000,
    scrollTop: 0,
  };
  const scrolled = () => listeners.forEach((listener) => listener());
  renderedElements.length = 0;
  const handle = mountChatTimeline(container as unknown as HTMLElement);
  await Promise.resolve();
  const { follower } = (renderedElements.at(-1) as React.ReactElement<{ follower: Follower }>)
    .props;
  follower.follow();
  expect(container.scrollTop).toBe(600);

  // The browser tells about that move only once the window is smaller again.
  container.clientHeight = 300;
  scrolled();
  expect(follower.pinned()).toBe(true);
  follower.follow();
  expect(container.scrollTop).toBe(700);

  container.scrollTop = 500;
  scrolled();
  expect(follower.pinned()).toBe(false);
  container.scrollTop = 700;
  scrolled();
  expect(follower.pinned()).toBe(true);
  handle.destroy();
});

test("what is in view is only the newest message if none was left out below it", async () => {
  // Every message that is laid out is in view, and the end of the chat is far below.
  const children: object[] = [];
  const container = {
    textContent: "",
    classList: { add() {}, remove() {} },
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => ({ children }),
    getBoundingClientRect: () => ({ top: 0, bottom: 400 }),
    clientHeight: 400,
    scrollHeight: 100_000,
    scrollTop: 0,
  };
  const computed = globalThis.getComputedStyle;
  globalThis.getComputedStyle = (() => ({ scrollPaddingBottom: "0px" })) as never;
  try {
    renderedElements.length = 0;
    const handle = mountChatTimeline(container as unknown as HTMLElement);
    const add = async (from: number, to: number) => {
      const rows = Array.from({ length: to - from }, (_, index) => ({
        id: `row-${from + index}`,
        role: "user" as const,
        text: `Message ${from + index}`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, from + index)).toISOString(),
      }));
      handle.addHistory(rows, [], Number.NEGATIVE_INFINITY);
      await Promise.resolve();
      const html = renderToStaticMarkup(renderedElements.at(-1) as React.ReactElement);
      const laidOut = html.match(/Message \d+/g) ?? [];
      const row = { getBoundingClientRect: () => ({ top: 100, bottom: 200, height: 100 }) };
      children.splice(0, Infinity, {}, ...laidOut.map(() => row));
      return laidOut.at(-1);
    };
    await add(0, 10);
    const { follower } = (renderedElements.at(-1) as React.ReactElement<{ follower: Follower }>)
      .props;
    follower.settle();
    expect(follower.pinned()).toBe(false);
    expect(await add(10, 20)).toBe("Message 19");
    expect(handle.isRead()).toBe(true);

    // More came than the chat lays out for somebody who reads further up.
    expect(await add(20, 300)).not.toBe("Message 299");
    expect(handle.isRead()).toBe(false);
    handle.destroy();
  } finally {
    globalThis.getComputedStyle = computed;
  }
});

test("opening an answer keeps it in place, and closing it follows the chat again", async () => {
  const container = {
    textContent: "",
    classList: { add() {}, remove() {} },
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    getBoundingClientRect: () => ({ top: 0, bottom: 400 }),
    clientHeight: 400,
    scrollHeight: 1_000,
    scrollTop: 600,
  };
  renderedElements.length = 0;
  const handle = mountChatTimeline(container as unknown as HTMLElement);
  await Promise.resolve();
  const { follower } = (renderedElements.at(-1) as React.ReactElement<{ follower: Follower }>)
    .props;
  follower.follow();
  expect(container.scrollTop).toBe(600);

  container.scrollHeight = 1_300;
  follower.settle();
  follower.follow();
  expect(container.scrollTop).toBe(600);
  // The brief appears above the open answer.
  container.scrollHeight = 1_340;
  follower.shift(40);
  follower.follow();
  expect(container.scrollTop).toBe(640);

  container.scrollHeight = 1_040;
  follower.settle();
  // At the end the view stays by itself, also when the note above gives way to nothing.
  container.scrollHeight = 1_000;
  follower.shift(-40);
  follower.follow();
  expect(container.scrollTop).toBe(600);

  // Just short of the end the open answer keeps its place as well, also where the browser had
  // already moved the view along, until something new arrives.
  for (const [browser, own] of [
    [0, 40],
    [40, 0],
  ] as const) {
    container.scrollTop = 580;
    follower.settle();
    container.scrollHeight = 1_040;
    container.scrollTop += browser;
    follower.shift(own);
    follower.follow();
    follower.follow();
    expect(container.scrollTop).toBe(620);
    expect(follower.pinned()).toBe(true);
    container.scrollHeight = 1_100;
    follower.follow();
    expect(container.scrollTop).toBe(700);
    container.scrollHeight = 1_000;
  }

  // A message that comes along with the brief waits below, and following goes on from there.
  container.scrollTop = 600;
  follower.settle();
  container.scrollHeight = 1_180;
  follower.shift(40);
  follower.settle();
  follower.follow();
  expect(container.scrollTop).toBe(640);
  expect(follower.pinned()).toBe(true);
  container.scrollHeight = 1_300;
  follower.follow();
  expect(container.scrollTop).toBe(900);

  // The same when what is above the answer got shorter.
  container.scrollHeight = 1_310;
  follower.shift(-40);
  follower.settle();
  container.scrollHeight = 1_400;
  follower.follow();
  expect(container.scrollTop).toBe(1_000);
  container.scrollHeight = 1_300;
  container.scrollTop = 900;
  follower.settle();

  // A status line that goes and returns ends at the same height, but it is new again.
  follower.shift(0);
  container.scrollHeight = 1_270;
  container.scrollTop = 870;
  follower.settle();
  follower.follow();
  container.scrollHeight = 1_300;
  follower.follow();
  expect(container.scrollTop).toBe(900);

  // Scrolling away from the place that was kept still leaves the end.
  container.scrollHeight = 1_500;
  follower.shift(0);
  container.scrollTop = 700;
  follower.settle();
  expect(follower.pinned()).toBe(false);
  container.scrollTop = 1_100;
  follower.settle();
  container.scrollHeight = 1_000;
  container.scrollTop = 600;
  follower.settle();

  // The button to the latest message leads to the end all the same.
  container.scrollTop = 580;
  follower.settle();
  follower.shift(0);
  follower.jump();
  expect(container.scrollTop).toBe(600);
  handle.destroy();
});

test("the reader's answer moves along by as much as it moved on the screen", () => {
  let place = { card: 100, list: 144 };
  let isRead = true;
  const at = (key: "card" | "list") => ({ getBoundingClientRect: () => ({ top: place[key] }) });
  const list = { ...at("list"), parentElement: at("card"), matches: () => isRead };
  const before = call("c1", local(28, 9));
  const after = { ...before };
  /** What the view is told when the card changes like this. */
  const shifted = (next: typeof place, previous: SessionCall = before) => {
    const onShifted = mock();
    const props = { call: after, list: { current: list as never }, onShifted, children: null };
    const component = new AnswerList(props);
    place = { card: 100, list: 144 };
    const seen = component.getSnapshotBeforeUpdate({ ...props, call: previous });
    place = next;
    component.componentDidUpdate(props, null, seen);
    return onShifted.mock.calls;
  };

  expect(shifted({ card: 100, list: 184 })).toEqual([[40]]);
  // The browser kept the answers in place, and the view still has to know.
  expect(shifted({ card: 60, list: 144 })).toEqual([[0]]);
  // Something above the card changed, which is not the card's to put right.
  expect(shifted({ card: 20.1, list: 64.1 })).toEqual([]);
  expect(shifted({ card: 100, list: 184 }, after)).toEqual([]);
  isRead = false;
  expect(shifted({ card: 100, list: 184 })).toEqual([]);
});

test("the timeline keeps one card per call, forgets it on clear and yields to the stage", async () => {
  const container = {
    textContent: "",
    classList: { add() {}, remove() {} },
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    getBoundingClientRect: () => ({ top: 0, bottom: 400 }),
    clientHeight: 0,
    scrollHeight: 0,
    scrollTop: 0,
  } as unknown as HTMLElement;
  renderedElements.length = 0;
  const handle = mountChatTimeline(container);
  const html = async () => {
    await Promise.resolve();
    return renderToStaticMarkup(renderedElements.at(-1) as React.ReactElement);
  };

  const started = call("call-1", new Date().toISOString(), { endedAt: null });
  handle.setCall(started);
  expect(await html()).toContain("On call");
  expect(handle.awaitingCall()).toBe(true);
  // With the daemon gone, hanging up here still ends the card.
  handle.endLiveCalls();
  expect(await html()).not.toContain("On call");
  expect(handle.awaitingCall()).toBe(false);
  handle.setCall({ ...started, endedAt: new Date().toISOString(), brief: { state: "writing" } });
  const ended = await html();
  expect(ended.match(/class="chat-call"/g)).toHaveLength(1);
  expect(ended).toContain("Writing the brief…");
  expect(handle.awaitingCall()).toBe(true);
  expect(ended).not.toContain("On call");
  // A lost connection never leaves the card writing.
  handle.stopAwaitingBriefs();
  expect(await html()).not.toContain("Writing the brief…");
  expect(handle.awaitingCall()).toBe(false);
  handle.setCall({ ...started, callId: "call-2" });
  handle.endLiveCalls({ briefDue: true });
  expect(await html()).toContain("Writing the brief…");

  handle.setThinking("Searching");
  expect(await html()).toContain('class="chat-thinking"');
  handle.setThinking("Searching", { onStage: true });
  expect(await html()).not.toContain("chat-thinking");
  handle.setThinking("Searching");
  expect(await html()).toContain('class="chat-thinking"');

  handle.clear("Start a call.");
  const cleared = await html();
  expect(cleared).not.toContain("chat-call");
  expect(cleared).toContain("Start a call.");
  handle.destroy();
});

test("a failed typed request can be sent again, until it was or is on its way", async () => {
  const container = {
    textContent: "",
    classList: { add() {}, remove() {} },
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    getBoundingClientRect: () => ({ top: 0, bottom: 400 }),
    clientHeight: 0,
    scrollHeight: 0,
    scrollTop: 0,
  } as unknown as HTMLElement;
  renderedElements.length = 0;
  const handle = mountChatTimeline(container, { onSendAgain: () => {} });
  const html = async () => {
    await Promise.resolve();
    return renderToStaticMarkup(renderedElements.at(-1) as React.ReactElement);
  };
  const typed = { role: "user" as const, typed: true as const, text: "Order the blue kettle" };
  const failed = { role: "error" as const, text: "No signal" };

  handle.append({ ...typed, id: "asked", taskId: "one" });
  handle.append({ ...failed, id: "failed", taskId: "one", sendAgain: "safe" });
  expect(await html()).toContain("Send again</button>");
  expect(await html()).not.toContain("may already have been done");
  handle.sendingAgain(new Set(["one"]));
  expect(await html()).not.toContain("Send again");
  handle.sendingAgain(new Set());
  expect(await html()).toContain("Send again</button>");

  // The request that repeats it, sent from this device or another.
  handle.append({ ...typed, id: "again", taskId: "two", repeats: "one" });
  expect(await html()).not.toContain("Send again");
  handle.append({ ...failed, id: "failed-again", taskId: "two", sendAgain: "check-first" });
  expect(await html()).toContain("may already have been done");
  expect(await html()).toContain("Send again anyway</button>");
  handle.destroy();
});

test("the button sends the request again", () => {
  const sent: unknown[] = [];
  const again = { taskId: "one", text: "Order the blue kettle", checkFirst: false };
  const message = mountComponent(Message.type, {
    row: { id: "failed", role: "error" as const, text: "No signal" },
    again,
    options: { onSendAgain: (request: unknown) => sent.push(request) },
    copy: false,
    entering: false,
    onMenu: () => {},
  });
  const button = [...elementTree(message.element("chat-send-again"))].find(
    ({ type }) => type === "button",
  )!;
  message.fire(button, "onClick");
  expect(sent).toEqual([again]);
});

test("the preview follows each chat appearance switch", () => {
  const on = renderToStaticMarkup(
    <ChatSample preferences={{ copy: true, timestamps: true, thinking: true }} />,
  );
  expect(on).toContain("chat-divider");
  expect(on).toContain("Copy sample message");
  expect(on).toContain("chat-thinking");
  const off = renderToStaticMarkup(
    <ChatSample preferences={{ copy: false, timestamps: false, thinking: false }} />,
  );
  expect(off).not.toContain("chat-divider");
  expect(off).not.toContain("<button");
  expect(off).toContain("chat-thinking");
});

test("inline audio chip renders compact T3-style controls, truncation, and failure state", () => {
  expect(formatAudioTime(0)).toBe("0:00");
  expect(formatAudioTime(47)).toBe("0:47");
  expect(formatAudioTime(190)).toBe("3:10");
  expect(middleTruncateAttachmentName("recording.m4a")).toBe("recording.m4a");
  expect(
    middleTruncateAttachmentName("very-long-voice-recording-from-morning-standup-2026.m4a").length,
  ).toBe(36);
  expect(
    middleTruncateAttachmentName("very-long-voice-recording-from-morning-standup-2026.m4a"),
  ).toEndWith(".m4a");

  const loadingHtml = renderToStaticMarkup(
    <AudioChip name="recording.m4a" src="https://example.org/recording.m4a" />,
  );
  expect(loadingHtml).toContain("chat-audio-chip");
  expect(loadingHtml).toContain("chat-audio-progress");
  expect(loadingHtml).toContain("recording.m4a");
  expect(loadingHtml).toContain("...");
  expect(loadingHtml).toContain("<audio");
  expect(loadingHtml).not.toContain("controls=");

  const failedHtml = renderToStaticMarkup(<AudioChip name="recording.m4a" failed />);
  expect(failedHtml).toContain('data-state="failed"');
  expect(failedHtml).toContain("Unavailable");
  expect(failedHtml).not.toContain("<audio");
});

test("markdown audio links render inline with AudioChip instead of a full-width player box", () => {
  const html = renderToStaticMarkup(
    <ChatMarkdown
      row={{
        role: "assistant",
        text: "- Mary:\n  [recording.m4a](overseer-asset:a1)\n- Joe:\n  [clip.m4a](https://example.org/clip.m4a)",
        assets: [{ id: "a1", title: "recording.m4a", kind: "audio" }],
      }}
      options={{ resolveAssetUrl: (id) => `https://example.org/${id}.m4a` }}
    />,
  );
  expect(html.match(/chat-audio-chip/g)).toHaveLength(2);
  expect(html).not.toContain("chat-player");
});

test("compaction divider omits separator dot and renders T3 inline delta", () => {
  const html = renderToStaticMarkup(
    <CompactionDivider
      row={{ id: "c2", role: "compaction", text: "Context compacted 91% → 34%" }}
    />,
  );
  expect(html).toContain('<span class="chat-compaction-detail">91% → 34%</span>');
});

test("CSS cascade keeps reduced-motion overrides after animated Android controls and scopes keyboard focus-visible", () => {
  const timelineCss = readFileSync(new URL("./timeline.css", import.meta.url), "utf8");
  expect(timelineCss).toContain(".chat-message-meta:has(:focus-visible)");
  expect(timelineCss).not.toContain(".chat-message-meta:focus-within");
  expect(timelineCss).toContain(".chat-work[open]:not([data-single]) > ul");
  expect(timelineCss).toContain(".chat-row--user .chat-prose > blockquote:first-child");

  const androidCss = readFileSync(
    new URL("../../../../apps/android/src/ambient-app.css", import.meta.url),
    "utf8",
  );
  const jumpRule = androidCss.indexOf("#jump-latest:not([hidden]) {");
  const reduceRule = androidCss.lastIndexOf("@media (prefers-reduced-motion: reduce)");
  expect(jumpRule).toBeGreaterThan(-1);
  expect(reduceRule).toBeGreaterThan(jumpRule);
});
