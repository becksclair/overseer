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
  test("bundles Inter Variable and uses its medium weight by default", async () => {
    const appSource = await Bun.file(new URL("./desktop-app.ts", import.meta.url)).text();
    const shellSource = await Bun.file(new URL("./desktop-shell.tsx", import.meta.url)).text();
    const bubbleSource = await Bun.file(new URL("./bubble-app.ts", import.meta.url)).text();
    const bubbleCss = await Bun.file(new URL("./bubble-app.css", import.meta.url)).text();
    const uiCss = await Bun.file(
      new URL("../../../packages/ui/src/styles.css", import.meta.url),
    ).text();
    expect(appSource).toContain('import "@fontsource-variable/inter"');
    expect(shellSource).toContain('import "@fontsource-variable/inter"');
    expect(bubbleSource).toContain('import "@fontsource-variable/inter"');
    expect(ambientCss).toContain("500 15px/1.5 Inter Variable");
    expect(css).toContain("font-weight: 500");
    expect(uiCss).toMatch(/\.ui-button\s*\{[^}]*font-weight:\s*500;/s);
    expect(uiCss).toMatch(/\.ui-menu-content\s*\{[^}]*font-weight:\s*500;/s);
    expect(uiCss).toMatch(/\.ui-alert-dialog-content\s*\{[^}]*font-weight:\s*500;/s);
    expect(bubbleCss).toMatch(/\.bubble-actions button\s*\{[^}]*font-weight:\s*500;/s);
  });

  test("keeps the semantic token contract stable", () => {
    expect(themeTokens(css)).toMatchSnapshot();
  });

  test("provides wide and compact settings layouts", () => {
    expect(css).toContain("@media (min-width: 900px)");
    expect(css).toContain("@media (max-width: 560px)");
    expect(css).toContain("grid-area: settings");
  });

  test("enhances every settings select with the shared shadcn control", async () => {
    const html = await Bun.file(new URL("../renderer.html", import.meta.url)).text();
    const source = await Bun.file(new URL("./desktop-app.ts", import.meta.url)).text();
    const selectSource = await Bun.file(
      new URL("../../../packages/ui/src/select.tsx", import.meta.url),
    ).text();
    expect(html.match(/<select\b/g)).toHaveLength(8);
    expect(source).toContain('from "@overseer/ui/select-enhancer"');
    expect(source).toContain("enhanceNativeSelects(document)");
    expect(source).toContain("refreshEnhancedSelect(select)");
    expect(selectSource).toContain('from "@radix-ui/react-select"');
    expect(selectSource).toContain("SelectPrimitive.Portal");
    const enhancerSource = await Bun.file(
      new URL("../../../packages/ui/src/select-enhancer.tsx", import.meta.url),
    ).text();
    expect(enhancerSource).toContain("wrappingLabel.htmlFor = triggerId");
    expect(ambientCss).not.toMatch(/\.settings-form select\s*\{[^}]*appearance:\s*none/s);
  });

  test("provides responsive device enrollment and management surfaces", async () => {
    const html = await Bun.file(new URL("../renderer.html", import.meta.url)).text();
    const shell = await Bun.file(new URL("./desktop-shell.tsx", import.meta.url)).text();
    expect(html).toContain("data-open-devices");
    expect(ambientCss).toContain(':root[data-panel="devices"] .devices-panel');
    expect(ambientCss).toContain(".qr-frame");
    expect(ambientCss).toContain(".device-row");
    expect(shell).toContain("androidEnrollmentQrResponseSchema.parse");
    expect(shell).toContain("AlertDialogContent");
    expect(shell).toContain("window.overseer.devices.revoke");
    expect(shell).toContain("secondsUntilExpiration(qr.expiresAt) <= 0");
    expect(shell).toContain("[active, loadDevices, qr]");
    expect(shell).not.toContain("[active, loadDevices, qr, secondsLeft]");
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
