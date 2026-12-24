import { describe, expect, test } from "bun:test";
import ambientCss from "./ambient-app.css" with { type: "text" };
import callCss from "./call-shell.css" with { type: "text" };
import haloCss from "../../../packages/ui/src/halo-shell.css" with { type: "text" };
import css from "./desktop-app.css" with { type: "text" };

describe("desktop T3 Chat theme", () => {
  test("uses T3 desktop system typography with locally bundled Inter", async () => {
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
    const typography = await Bun.file(new URL("./typography.css", import.meta.url)).text();
    expect(typography).toMatch(/-apple-system, BlinkMacSystemFont, "Inter Variable"/);
    expect(ambientCss).toContain("400 15px/1.5 var(--t3-font-sans)");
    expect(css).toContain("font-weight: 500");
    expect(uiCss).toMatch(/\.ui-button\s*\{[^}]*font-weight:\s*500;/s);
    expect(uiCss).toMatch(/\.ui-menu-content\s*\{[^}]*font-weight:\s*500;/s);
    expect(uiCss).toMatch(/\.ui-alert-dialog-content\s*\{[^}]*font-weight:\s*500;/s);
    expect(bubbleCss).toMatch(/\.bubble-actions button\s*\{[^}]*font-weight:\s*500;/s);
  });

  test("matches the native first paint to the call field or light canvas", async () => {
    const theme = await Bun.file(
      new URL("../../../packages/ui/src/theme.css", import.meta.url),
    ).text();
    const main = await Bun.file(new URL("./main-runtime.ts", import.meta.url)).text();
    const light = theme.match(/--t3-screen:\s*light-dark\((#[\da-f]{6}),/)?.[1];
    expect(light).toBeDefined();
    expect(callCss).toMatch(/\.shell\s*\{[^}]*background: #000000;/s);
    expect(main).toContain(`nativeTheme.shouldUseDarkColors ? "#000000" : "${light}"`);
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
    expect(html.match(/<select\s+id="settings-/g)).toHaveLength(14);
    expect(source).toContain('from "@overseer/ui/select-enhancer"');
    expect(source).toContain("enhanceNativeSelects(document)");
    expect(source).toContain("refreshEnhancedSelect(select)");
    expect(source).toContain("refreshEnhancedSelect(phoneAudioBackendSelect)");
    expect(source).toContain("refreshEnhancedSelect(phoneDefaultOutboundRoleSelect)");
    expect(source).toContain("populatePhoneLineDeviceSelect");
    expect(selectSource).toContain('from "@radix-ui/react-select"');
    expect(selectSource).toContain("SelectPrimitive.Portal");
    const enhancerSource = await Bun.file(
      new URL("../../../packages/ui/src/select-enhancer.tsx", import.meta.url),
    ).text();
    expect(enhancerSource).toContain("wrappingLabel.htmlFor = triggerId");
    expect(ambientCss).not.toMatch(/\.settings-form select\s*\{[^}]*appearance:\s*none/s);
  });

  test("hides the recorded topic selector and its enhanced trigger together", async () => {
    const html = await Bun.file(new URL("../renderer.html", import.meta.url)).text();
    const source = await Bun.file(new URL("./desktop-app.ts", import.meta.url)).text();
    expect(html).toMatch(/<div id="recorded-topic-picker" hidden>\s*<select\s+id="recorded-topic"/);
    expect(source).toContain("topicPicker.hidden = true");
    expect(source).toContain("topicPicker.hidden = entries.length === 0");
    expect(source).toContain("topicPanel.hidden || topicPicker.hidden");
  });

  test("provides responsive device enrollment and management surfaces", async () => {
    const html = await Bun.file(new URL("../renderer.html", import.meta.url)).text();
    const shell = await Bun.file(new URL("./desktop-shell.tsx", import.meta.url)).text();
    expect(html).toContain("data-open-devices");
    expect(ambientCss).toContain(':root[data-panel="devices"] .devices-panel');
    expect(ambientCss).toContain(".qr-frame");
    expect(ambientCss).toContain(".device-row");
    expect(shell).toContain("androidEnrollmentQrResponseSchema.safeParse");
    expect(shell).toContain("AlertDialogContent");
    expect(shell).toContain("window.overseer.devices.revoke");
    expect(shell).toContain("secondsUntilExpiration(qr.expiresAt) <= 0");
    expect(shell).toContain("[active, loadDevices, qr]");
    expect(shell).not.toContain("[active, loadDevices, qr, secondsLeft]");
  });

  test("reflows the desktop shell down to the native minimum window width", () => {
    expect(ambientCss).toContain("min-width: 0;");
    expect(ambientCss).toContain("@media (max-width: 620px)");
    expect(ambientCss).toContain('.chat-drawer[data-open="true"]');
    expect(ambientCss).toContain("--drawer-closed-height: 5.85rem");
    expect(ambientCss).toContain("height: var(--drawer-closed-height)");
    expect(ambientCss).toContain('.conversation[aria-hidden="true"]');
    expect(ambientCss).toMatch(/\.timeline\s*\{[^}]*border:\s*0;/s);
    expect(ambientCss).not.toContain("border-top: 1px solid var(--t3-border)");
    expect(ambientCss).toContain("#cancel-task:disabled");
    expect(callCss).toMatch(
      /#orb-host\s*\{[^}]*width:\s*var\(--orb-size\);[^}]*height:\s*var\(--orb-size\);/s,
    );
    expect(callCss).toMatch(/\.voice-stage\s*\{[^}]*justify-items:\s*center;/s);
    // A media query can adapt to wide windows without imposing a minimum width.
    expect(ambientCss).not.toMatch(/[{;]\s*min-width\s*:\s*(?:560|760)px\b/i);
  });

  test("keeps keyboard focus indicators visible", () => {
    expect(css).toContain(":focus-visible");
    expect(css).toContain("outline: 3px solid var(--t3-focus)");
    expect(css).not.toContain("outline: none");
  });

  test("uses the accent treatment only for confirmed service availability", () => {
    expect(haloCss).toMatch(
      /\.halo-status\[data-online="true"\]::before\s*\{\s*background: light-dark\(#11785b, #5fe9aa\)/,
    );
  });

  test("keeps explicit late-result recovery visible and locally deduplicated", async () => {
    const html = await Bun.file(new URL("../renderer.html", import.meta.url)).text();
    const source = await Bun.file(new URL("./desktop-app.ts", import.meta.url)).text();
    const lateOutcomeSource = await Bun.file(
      new URL("./late-outcome-client.ts", import.meta.url),
    ).text();
    expect(html).toContain('id="check-results"');
    expect(html).toContain("Check results");
    expect(source).toContain('type: "client.late_outcome.retrieve"');
    expect(lateOutcomeSource).toContain("overseer.lateOutcomeDelivery:");
    expect(source).toContain("lateOutcomeClient.rejectAll(");
  });

  test("shares the Halo header and session pane with the iPad app", async () => {
    const html = await Bun.file(new URL("../renderer.html", import.meta.url)).text();
    const app = await Bun.file(new URL("./desktop-app.ts", import.meta.url)).text();
    const shell = await Bun.file(new URL("./desktop-shell.tsx", import.meta.url)).text();
    expect(html).toMatch(
      /<header class="topbar halo-header">\s*<nav id="halo-navigation" aria-label="Overseer"><\/nav>/,
    );
    expect(html).toMatch(/<span class="halo-status" id="connection-status">/);
    expect(html).toMatch(/<aside id="sessions-panel"/);
    expect(html).toMatch(/<nav id="settings-rail"[\s\S]*id="app-version"[^>]*><\/span>\s*<\/nav>/);
    expect(app).toContain('import "@overseer/ui/halo-shell.css"');
    expect(app).toContain('dataset.shell = splitLayout.matches ? "wide" : "phone"');
    expect(shell).toContain("<HaloNavigation panel={panel} onPanel={setPanel} />");
  });

  test("opens wide enough for the call and conversation side by side", async () => {
    const main = await Bun.file(new URL("./main-runtime.ts", import.meta.url)).text();
    const width = Number(main.match(/width: Math\.min\((\d+), workArea\.width\)/)?.[1]);
    const app = await Bun.file(new URL("./desktop-app.ts", import.meta.url)).text();
    const split = Number(
      app.match(/splitLayout = window\.matchMedia\("\(min-width: (\d+)px\)"/)?.[1],
    );
    expect(width).toBeGreaterThan(split);
    expect(main).toContain("nativeTheme.themeSource = readAppearance(daemonDirectory)");
  });
});
