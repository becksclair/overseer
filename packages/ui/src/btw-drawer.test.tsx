import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { BtwDrawer, parseBtwCommand, type BtwDrawerExchange } from "./btw-drawer.tsx";

describe("parseBtwCommand", () => {
  test("extracts a trimmed non-empty side question", () => {
    expect(parseBtwCommand("/btw what changed?")).toBe("what changed?");
    expect(parseBtwCommand("  /btw   why did that happen?  ")).toBe("why did that happen?");
    expect(parseBtwCommand("/BTW Did it run?")).toBe("Did it run?");
    expect(parseBtwCommand("/btw line one\nline two")).toBe("line one\nline two");
  });

  test("ignores bare /btw and unrelated commands", () => {
    expect(parseBtwCommand("/btw")).toBeNull();
    expect(parseBtwCommand("  /btw   ")).toBeNull();
    expect(parseBtwCommand("/btwfoo test")).toBeNull();
    expect(parseBtwCommand("/look")).toBeNull();
    expect(parseBtwCommand("hello /btw")).toBeNull();
    expect(parseBtwCommand("")).toBeNull();
  });
});

const render = (exchange: BtwDrawerExchange | null) =>
  renderToStaticMarkup(
    <BtwDrawer exchange={exchange} onAsk={() => {}} onCancel={() => {}} onDismiss={() => {}} />,
  );

describe("BtwDrawer", () => {
  test("always shows the ephemeral badge and dismiss control", () => {
    const html = render({ status: "asking", question: "What changed?" });
    expect(html).toContain("Side question · not saved to chat or memory");
    expect(html).toContain('aria-label="Dismiss side question"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain("Ask another side question");
  });

  test("renders loading and cancel states while an answer is pending", () => {
    const loading = render({ status: "asking", question: "What changed?" });
    expect(loading).toContain('data-status="asking"');
    expect(loading).toContain("What changed?");
    expect(loading).toContain("Thinking…");
    expect(loading).toContain(">Cancel</button>");

    const cancelling = render({ status: "asking", question: "What changed?", cancelling: true });
    expect(cancelling).toContain("Cancelling…");
    expect(cancelling).not.toContain(">Cancel</button>");
  });

  test("renders the answer as escaped text, never raw HTML", () => {
    const html = render({
      status: "answered",
      question: "What changed?",
      answer: 'Only tests & <img src=x onerror=alert(1)> "passed".',
      durationMs: 12,
    });
    expect(html).toContain('data-status="answered"');
    expect(html).toContain(
      "Only tests &amp; &lt;img src=x onerror=alert(1)&gt; &quot;passed&quot;.",
    );
    expect(html).not.toContain("<img");
    expect(html).toContain('class="btw-drawer__answer"');
  });

  test("renders error and cancelled states safely", () => {
    const error = render({
      status: "error",
      question: "What?",
      reason: "Side question timed out.",
    });
    expect(error).toContain('data-status="error"');
    expect(error).toContain("Side question timed out.");
    expect(error).toContain('role="alert"');

    const cancelled = render({
      status: "cancelled",
      question: "What?",
      reason: "Side question was cancelled.",
    });
    expect(cancelled).toContain('data-status="cancelled"');
    expect(cancelled).toContain("Side question was cancelled.");
  });

  test("disables follow-up submission until text is entered and no ask is running", () => {
    const html = render({ status: "answered", question: "What?", answer: "Nothing." });
    expect(html).toContain('placeholder="Ask /btw…"');
    expect(html).toContain(">Ask</button>");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Ask<\/button>/);
  });
});

describe("btw-drawer.css theme checks", () => {
  test("uses shared light and dark theme tokens with styled native controls", async () => {
    const css = await Bun.file(new URL("./btw-drawer.css", import.meta.url)).text();
    const theme = await Bun.file(new URL("./theme.css", import.meta.url)).text();
    expect(css).toContain(".btw-drawer");
    expect(css).toContain("var(--t3-sheet-solid)");
    expect(css).toContain("var(--t3-foreground)");
    expect(css).toContain("var(--t3-border)");
    expect(css).toContain("var(--t3-input)");
    expect(css).toContain("var(--t3-input-border)");
    expect(css).toContain("var(--t3-focus)");
    expect(css).toContain("var(--t3-danger)");
    expect(css).toContain("color-scheme: inherit");
    expect(css).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{[^}]*var\(--t3-/s);

    const themeTokens = new Set(theme.match(/--t3-[a-z0-9-]+/g) ?? []);
    for (const token of css.match(/--t3-[a-z0-9-]+/g) ?? []) {
      expect(themeTokens.has(token), `${token} must exist in theme.css`).toBe(true);
    }
  });
});
