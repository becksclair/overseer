import { describe, expect, test } from "bun:test";
import ambientCss from "./ambient-app.css" with { type: "text" };
import css from "./desktop-app.css" with { type: "text" };

function themeTokens(source: string) {
  const tokens: Record<string, string> = {};
  for (const match of source.matchAll(/^\s*(--(?:color|shadow|radius)-[\w-]+):\s*([^;]+);/gm)) {
    const name = match[1];
    const value = match[2];
    if (name && value) tokens[name] = value.trim();
  }
  return tokens;
}

describe("desktop light theme", () => {
  test("keeps the semantic token contract stable", () => {
    expect(themeTokens(css)).toMatchSnapshot();
  });

  test("provides wide and compact settings layouts", () => {
    expect(css).toContain("@media (min-width: 900px)");
    expect(css).toContain("@media (max-width: 560px)");
    expect(css).toContain("grid-area: settings");
  });

  test("reflows the desktop shell down to the native minimum window width", () => {
    expect(ambientCss).toContain("min-width: 0;");
    expect(ambientCss).toContain("@media (max-width: 620px)");
    expect(ambientCss).toContain('"brand chrome"');
    expect(ambientCss).toContain('.chat-drawer[data-open="true"]');
    expect(ambientCss).toContain("--drawer-handle-height: 2rem");
    expect(ambientCss).toContain("transform: translateY(calc(100% - var(--drawer-handle-height)))");
    expect(ambientCss).toMatch(/\.timeline\s*\{[^}]*border:\s*0;/s);
    expect(ambientCss).not.toContain("border-top: 1px solid rgb(var(--ui-border))");
    expect(ambientCss).toContain("#cancel-task:disabled");
    expect(ambientCss).toContain("--voice-orb-size: 260px !important;");
    expect(ambientCss).toMatch(/#orb-host\s*\{[^}]*width:\s*260px;[^}]*height:\s*260px;/s);
    expect(ambientCss).toMatch(/#orb-host\s*\{[^}]*justify-self:\s*center;/s);
    expect(ambientCss).not.toContain("--voice-orb-size: clamp(");
    expect(ambientCss).not.toContain("min-width: 560px");
    expect(ambientCss).not.toContain("min-width: 760px");
    expect(ambientCss).not.toContain("--voice-orb-size: 112px");
  });

  test("keeps keyboard focus indicators visible", () => {
    expect(css).toContain(":focus-visible");
    expect(css).toContain("outline: 3px solid var(--color-accent)");
    expect(css).not.toContain("outline: none");
  });

  test("uses the accent treatment only for confirmed service availability", () => {
    expect(ambientCss).toMatch(
      /\.status\[data-online="true"\]\s*\{[^}]*color:\s*rgb\(var\(--ui-primary-foreground\)\);[^}]*background:\s*rgb\(var\(--ui-primary\)\);/s,
    );
    expect(css).toMatch(
      /\.status\[data-online="true"\]\s*\{[^}]*color:\s*white;[^}]*background:\s*var\(--color-accent\);/s,
    );
  });

  test("keeps explicit late-result recovery visible and locally deduplicated", async () => {
    const html = await Bun.file(new URL("../renderer.html", import.meta.url)).text();
    const source = await Bun.file(new URL("./desktop-app.ts", import.meta.url)).text();
    const lateOutcomeSource = await Bun.file(
      new URL("./late-outcome-client.ts", import.meta.url),
    ).text();
    expect(html).toContain('id="check-results"');
    expect(html).toContain("Check for results");
    expect(source).toContain('type: "client.late_outcome.retrieve"');
    expect(lateOutcomeSource).toContain("overseer.lateOutcomeDelivery:");
    expect(source).toContain("lateOutcomeClient.rejectAll(");
  });
});
