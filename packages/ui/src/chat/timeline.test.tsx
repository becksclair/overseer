import { readFileSync } from "node:fs";
import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AudioChip, formatAudioTime, middleTruncateAttachmentName } from "./audio-chip.tsx";
import { ChatMarkdown } from "./markdown.tsx";
import { groupRows } from "./model.ts";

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
const {
  CompactionDivider,
  formatMessageTimestamp,
  Message,
  mountChatTimeline,
  splitCompactionText,
} = await import("./timeline.tsx");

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

test("user message renders actions and timestamp below the bubble rather than inside it", () => {
  const html = renderToStaticMarkup(
    <Message
      row={{
        id: "u1",
        role: "user",
        text: "> Quoted line\n\nYeah, lets do that.",
        createdAt: "2026-11-27T19:04:00.000Z",
      }}
      options={{}}
      copy
      timestamps
      entering={false}
      actionsVisible={false}
      onRevealActions={() => {}}
      onDismissActions={() => {}}
    />,
  );
  const bubbleEnd = html.indexOf("</div><footer");
  const footerIndex = html.indexOf('<footer class="chat-message-meta">');
  expect(html).toContain('class="chat-bubble"');
  expect(bubbleEnd).toBeGreaterThan(-1);
  expect(footerIndex).toBeGreaterThan(bubbleEnd);
  // On user messages, timestamp precedes the copy button like T3 Code.
  expect(html.indexOf("<time", footerIndex)).toBeLessThan(html.indexOf("<button", footerIndex));
  expect(html).not.toContain('tabindex="0"');

  // When copy is disabled, the timestamp itself becomes keyboard-focusable so Tab can still reveal it.
  const timestampOnlyHtml = renderToStaticMarkup(
    <Message
      row={{
        id: "u2",
        role: "user",
        text: "Hello",
        createdAt: "2026-11-27T19:04:00.000Z",
      }}
      options={{}}
      copy={false}
      timestamps
      entering={false}
      actionsVisible={false}
      onRevealActions={() => {}}
      onDismissActions={() => {}}
    />,
  );
  expect(timestampOnlyHtml).toContain('tabindex="0"');
});

test("assistant messages use the configured assistant name", () => {
  const html = renderToStaticMarkup(
    <Message
      row={{ id: "a1", role: "assistant", text: "Hola." }}
      options={{ assistantName: "Marta" }}
      copy
      timestamps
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

test("day-aware message timestamps format today, yesterday, and older dates", () => {
  const now = new Date(2026, 10, 28, 13, 0, 0);
  const today = new Date(2026, 10, 28, 9, 15, 0);
  const yesterday = new Date(2026, 10, 27, 19, 4, 0);
  const older = new Date(2026, 10, 20, 8, 30, 0);

  expect(formatMessageTimestamp(today, now)).not.toContain("yesterday");
  expect(formatMessageTimestamp(yesterday, now)).toMatch(/^yesterday at /);
  expect(formatMessageTimestamp(older, now)).not.toContain("yesterday");
  expect(formatMessageTimestamp(older, now)).toMatch(/20/);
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
