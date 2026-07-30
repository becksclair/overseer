import { describe, expect, test } from "bun:test";
import desktopCss from "../../desktop/src/desktop-app.css" with { type: "text" };
import css from "./style.css" with { type: "text" };

const androidCss = String(css);
const desktopThemeCss = String(desktopCss);

const sharedBaseTokens = [
  "--color-canvas",
  "--color-surface",
  "--color-surface-solid",
  "--color-surface-muted",
  "--color-text",
  "--color-text-muted",
  "--color-border",
  "--color-accent",
  "--color-accent-strong",
  "--shadow-panel",
  "--shadow-control",
  "--radius-panel",
  "--radius-control",
] as const;

function themeTokens(source: string) {
  const tokens: Record<string, string> = {};
  for (const match of source.matchAll(/^\s*(--(?:color|shadow|radius)-[\w-]+):\s*([^;]+);/gm)) {
    const name = match[1];
    const value = match[2];
    if (name && value) tokens[name] = value.trim();
  }
  return tokens;
}

describe("Android light theme", () => {
  test("matches the shared renderer token vocabulary", () => {
    const androidTokens = themeTokens(androidCss);
    const desktopTokens = themeTokens(desktopThemeCss);
    for (const token of sharedBaseTokens) {
      expect(androidTokens[token]).toBeDefined();
      expect(desktopTokens[token]).toBeDefined();
    }
    expect(androidTokens).toMatchSnapshot();
  });

  test("keeps touch controls and compact layout fallbacks", () => {
    expect(androidCss).toContain("min-height: 2.75rem");
    expect(androidCss).toContain("outline: 3px solid var(--color-accent)");
    expect(androidCss).toContain("@media (max-width: 24rem)");
    expect(androidCss).toContain("env(safe-area-inset-top)");
  });

  test("keeps a touch-visible explicit late-result action with durable local deduplication", async () => {
    const source = await Bun.file(new URL("./main.ts", import.meta.url)).text();
    expect(source).toContain('checkResults.textContent = "Check results"');
    expect(source).toContain('type: "client.late_outcome.retrieve"');
    expect(source).toContain("overseer.lateOutcomeDelivery:");
    expect(source).toContain(
      'rejectPendingLateOutcomeRequests("Control disconnected before result recovery completed")',
    );
  });
});
