import { readFileSync } from "node:fs";
import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionCall } from "@overseer/protocol";
import { mountComponent } from "../component-fixture.ts";
import { AudioChip, formatAudioTime, middleTruncateAttachmentName } from "./audio-chip.tsx";
import { CallCard } from "./call.tsx";
import { ChatMarkdown } from "./markdown.tsx";
import {
  callTranscript,
  groupRows,
  withCallCards,
  withTimeDividers,
  type FeedEntry,
  type IdentifiedRow,
} from "./model.ts";
import { formatDividerLabel } from "./parts.tsx";
import { ChatSample } from "./preferences.tsx";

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
  const message = (copy: boolean) =>
    renderToStaticMarkup(
      <Message
        row={row}
        options={{}}
        copy={copy}
        entering={false}
        actionsVisible={false}
        onRevealActions={() => {}}
        onDismissActions={() => {}}
      />,
    );
  const html = message(true);
  expect(html).toContain('aria-label="You"');
  expect(html).not.toContain("<time");
  expect(html).not.toContain(">You<");
  expect(html).toContain('data-copyable="true"');
  expect(html).toContain('</div></div><div class="chat-message-meta"><button');
  expect(message(false)).not.toContain("<button");
  expect(message(false)).not.toContain("chat-message-meta");
});

test("assistant messages use the configured assistant name", () => {
  const html = renderToStaticMarkup(
    <Message
      row={{ id: "a1", role: "assistant", text: "Hola." }}
      options={{ assistantName: "Marta" }}
      copy
      entering={false}
      actionsVisible={false}
      onRevealActions={() => {}}
      onDismissActions={() => {}}
    />,
  );
  expect(html).toContain('aria-label="Marta"');
});

test("mountChatTimeline updates the assistant author label live without remounting", async () => {
  const container = {
    textContent: "",
    classList: { add() {}, remove() {} },
    addEventListener() {},
    removeEventListener() {},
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
const today = new Date(2026, 10, 28, 23, 0);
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
  expect(shape(withTimeDividers(rows, today))).toEqual([
    "a",
    "b",
    "time:c",
    "c",
    "untimed",
    "time:d day",
    "d",
  ]);
  expect(shape(withTimeDividers([say("old", local(20, 9))], today))).toEqual([
    "time:old day",
    "old",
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
  const entries = withTimeDividers(withCallCards([say("next", local(28, 14))], [long]), today);
  expect(shape(entries)).toEqual(["call:long", "next"]);
  const split = groupRows(
    withCallCards(
      [work("w1", local(28, 9)), work("w2", local(28, 9, 20))],
      [call("between", local(28, 9, 10))],
    ),
  );
  expect(split.map((item) => item.kind)).toEqual(["work", "call", "work"]);
});

test("a row updated hours later keeps its first place in time", () => {
  const rows = [
    say("a", local(28, 9)),
    { ...say("work", local(28, 18)), firstCreatedAt: local(28, 9, 1) },
    say("b", local(28, 9, 2)),
  ];
  expect(shape(withTimeDividers(rows, today))).toEqual(["a", "work", "b"]);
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
  const split = groupRows(
    withTimeDividers([work("w1", local(28, 9)), work("w2", local(28, 13))], today),
  );
  expect(split.map((item) => item.kind)).toEqual(["work", "time", "work"]);
  const joined = groupRows(
    withTimeDividers([agent("s1", local(28, 9)), agent("s2", local(28, 13))], today),
  );
  expect(joined.map((item) => item.kind)).toEqual(["agents"]);
});

test("divider labels name the day and the time", () => {
  const at = new Date(2026, 10, 28, 19, 8).getTime();
  const time = new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const base = { kind: "time" as const, id: "d", at };
  const now = new Date(2026, 10, 28);
  expect(formatDividerLabel({ ...base, newDay: false }, now)).toBe(time);
  expect(formatDividerLabel({ ...base, newDay: true }, now)).toContain("28");
  expect(formatDividerLabel({ ...base, newDay: true }, new Date(2027, 0, 2))).toContain("2026");
});

const markup = (value: SessionCall, onRetry?: () => Promise<void>) =>
  renderToStaticMarkup(<CallCard call={value} onOpen={() => {}} onRetry={onRetry} />);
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
      call: missing,
      onOpen: (callId) => opened.push(callId),
      onRetry: async (callId) => {
        asked.push(callId);
        if (asked.length === 1) throw new Error("offline");
      },
    },
    { effects: true },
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

test("the timeline keeps one card per call, forgets it on clear and yields to the stage", async () => {
  const container = {
    textContent: "",
    classList: { add() {}, remove() {} },
    addEventListener() {},
    removeEventListener() {},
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
