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
  test("bundles Inter Variable and uses its medium weight by default", async () => {
    const source = await Bun.file(new URL("./main.ts", import.meta.url)).text();
    expect(source).toContain('import "@fontsource-variable/inter"');
    expect(androidCss).toContain("500 16px/1.5 Inter Variable");
    expect(androidCss).toMatch(/button\s*\{[^}]*font-weight:\s*500;/s);
    expect(androidCss).toMatch(/summary\s*\{[^}]*font-weight:\s*500;/s);
  });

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

  test("enhances every provider select with the shared shadcn control", async () => {
    const html = await Bun.file(new URL("../index.html", import.meta.url)).text();
    const source = await Bun.file(new URL("./main.ts", import.meta.url)).text();
    expect(html).toContain('<select id="new-provider">');
    expect(source).toContain('from "@overseer/ui/select-enhancer"');
    expect(source).toContain("enhanceNativeSelects(document)");
    expect(androidCss).not.toContain("appearance: none");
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
