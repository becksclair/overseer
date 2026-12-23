import { readFileSync } from "node:fs";
import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AudioChip, formatAudioTime, middleTruncateAttachmentName } from "./audio-chip.tsx";
import { ChatMarkdown } from "./markdown.tsx";
import { groupRows, withTimeDividers, type FeedEntry, type IdentifiedRow } from "./model.ts";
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
  // The action sits beside the bubble, never inside it.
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
      : [entry.id, entry.callStarted && "call", entry.newDay && "day"].filter(Boolean).join(" "),
  );

test("dividers mark new days and silences of three hours or more", () => {
  const rows = [
    say("a", local(28, 9)),
    say("b", local(28, 11, 59)),
    say("c", local(28, 14, 59)),
    say("untimed"),
    say("d", local(29, 0, 1)),
  ];
  expect(shape(withTimeDividers(rows, [], today))).toEqual([
    "a",
    "b",
    "time:c",
    "c",
    "untimed",
    "time:d day",
    "d",
  ]);
  // A first message from an earlier day says which day it was.
  expect(shape(withTimeDividers([say("old", local(20, 9))], [], today))).toEqual([
    "time:old day",
    "old",
  ]);
});

test("only recorded calls draw a call start, placed by time", () => {
  const history = [say("before", local(28, 9)), say("after", local(28, 9, 10))];
  expect(shape(withTimeDividers(history, [], today))).toEqual(["before", "after"]);
  const calls = [
    { id: "second", startedAt: local(28, 9, 20) },
    { id: "first", startedAt: local(28, 9, 5) },
    { id: "broken", startedAt: "not a time" },
  ];
  expect(shape(withTimeDividers(history, calls, today))).toEqual([
    "before",
    "call:first call",
    "after",
    "call:second call",
  ]);
  // A live row without a timestamp is ordered by when the timeline received it.
  const live = [{ ...say("note"), seenAt: Date.parse(local(28, 9, 6)) }];
  expect(shape(withTimeDividers(live, [calls[1]!], today))).toEqual(["call:first call", "note"]);
  // The call divider stands in for the gap it follows.
  expect(
    shape(withTimeDividers(history, [{ id: "late", startedAt: local(28, 20) }], today)),
  ).toEqual(["before", "after", "call:late call"]);
});

test("a row updated hours later keeps its first place in time", () => {
  const rows = [
    say("a", local(28, 9)),
    { ...say("work", local(28, 18)), firstCreatedAt: local(28, 9, 1) },
    say("b", local(28, 9, 2)),
  ];
  expect(shape(withTimeDividers(rows, [], today))).toEqual(["a", "work", "b"]);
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
    withTimeDividers([work("w1", local(28, 9)), work("w2", local(28, 13))], [], today),
  );
  expect(split.map((item) => item.kind)).toEqual(["work", "time", "work"]);
  const joined = groupRows(
    withTimeDividers([agent("s1", local(28, 9)), agent("s2", local(28, 13))], [], today),
  );
  expect(joined.map((item) => item.kind)).toEqual(["agents"]);
});

test("divider labels name the call, the day and the time", () => {
  const at = new Date(2026, 10, 28, 19, 8).getTime();
  const time = new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const base = { kind: "time" as const, id: "d", at };
  const now = new Date(2026, 10, 28);
  expect(formatDividerLabel({ ...base, callStarted: true, newDay: false }, now)).toBe(
    `Call started · ${time}`,
  );
  expect(formatDividerLabel({ ...base, callStarted: false, newDay: false }, now)).toBe(time);
  expect(formatDividerLabel({ ...base, callStarted: false, newDay: true }, now)).toContain("28");
  expect(
    formatDividerLabel({ ...base, callStarted: false, newDay: true }, new Date(2027, 0, 2)),
  ).toContain("2026");
});

test("the timeline records call starts once, forgets them on clear and yields to the stage", async () => {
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

  handle.recordCallStart({ id: "call-1", startedAt: new Date().toISOString() });
  handle.recordCallStart({ id: "call-1", startedAt: new Date().toISOString() });
  expect((await html()).match(/aria-label="Call started/g)).toHaveLength(1);

  handle.setThinking("Searching");
  expect(await html()).toContain('class="chat-thinking"');
  handle.setThinking("Searching", { onStage: true });
  expect(await html()).not.toContain("chat-thinking");
  handle.setThinking("Searching");
  expect(await html()).toContain('class="chat-thinking"');

  handle.clear("Start a call.");
  const cleared = await html();
  expect(cleared).not.toContain("Call started");
  expect(cleared).toContain("Start a call.");
  handle.destroy();
});

test("the preview follows each chat appearance switch", () => {
  const on = renderToStaticMarkup(
    <ChatSample preferences={{ copy: true, timestamps: true, thinking: true }} />,
  );
  expect(on).toContain("Call started");
  expect(on).toContain("Copy sample message");
  expect(on).toContain("chat-thinking");
  const off = renderToStaticMarkup(
    <ChatSample preferences={{ copy: false, timestamps: false, thinking: false }} />,
  );
  expect(off).not.toContain("Call started");
  expect(off).not.toContain("<button");
  // Animation off keeps the status in place.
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
