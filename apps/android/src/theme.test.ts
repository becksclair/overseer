import { describe, expect, test } from "bun:test";
import theme from "../../../packages/ui/src/theme.css" with { type: "text" };
import config from "../capacitor.config.json";
import css from "./style.css" with { type: "text" };

const androidCss = String(css);
describe("Android T3 Chat theme", () => {
  test("bundles the T3 mobile DM Sans family for interface text", async () => {
    const source = await Bun.file(new URL("./main.ts", import.meta.url)).text();
    expect(source).toContain('import "@fontsource-variable/dm-sans"');
    expect(androidCss).toContain('--t3-font-sans: "DM Sans Variable"');
    expect(androidCss).toContain("400 16px/1.5 var(--t3-font-sans)");
    expect(androidCss).toMatch(/button\s*\{[^}]*font-weight:\s*500;/s);
    expect(androidCss).toMatch(/summary\s*\{[^}]*font-weight:\s*500;/s);
  });

  test.each([
    ["light", "values"],
    ["dark", "values-night"],
  ])(
    "matches the %s canvas and header across native and web surfaces",
    async (appearance, resourceDir) => {
      const html = await Bun.file(new URL("../index.html", import.meta.url)).text();
      const colors = await Bun.file(
        new URL(`../android/app/src/main/res/${resourceDir}/colors.xml`, import.meta.url),
      ).text();
      const canvas = colors.match(/<color name="overseer_canvas">(#[a-f0-9]{6})<\/color>/)?.[1];
      expect(canvas).toBeDefined();
      const [light, dark] = String(theme).split("@media (prefers-color-scheme: dark)");
      expect(appearance === "dark" ? dark : light).toContain(`--t3-screen: ${canvas};`);
      const header = colors.match(/<color name="overseer_header">(#[a-f0-9]{6})<\/color>/)?.[1];
      expect(header).toBeDefined();
      expect(html).toContain(`media="(prefers-color-scheme: ${appearance})" content="${header}"`);
      if (appearance === "light")
        expect(header).toBe(config.cordova.preferences.StatusBarBackgroundColor);
    },
  );

  test("keeps touch controls, composer peek drawer, and compact layout fallbacks", async () => {
    const ambientCss = await Bun.file(new URL("./ambient-app.css", import.meta.url)).text();
    const html = await Bun.file(new URL("../index.html", import.meta.url)).text();
    expect(androidCss).toContain("min-height: 2.75rem");
    expect(androidCss).toContain("outline: 3px solid var(--t3-focus)");
    expect(androidCss).toContain("@media (max-width: 24rem)");
    expect(androidCss).toContain("env(safe-area-inset-top)");
    expect(ambientCss).toContain("--drawer-closed-height: 4.85rem");
    expect(ambientCss).toContain('.thread-feed[aria-hidden="true"]');
    expect(ambientCss).toContain("var(--overseer-voice-cta-bg)");
    expect(html).toContain('<div id="chat-drawer-content" class="chat-drawer__content">');
    expect(html).toContain('<div class="thread-feed" aria-hidden="true">');
    expect(html).toContain('class="resume-chip__title"');
    expect(html).toContain('class="voice-toggle__label"');
  });

  test("keeps the new-session provider picker in Settings", async () => {
    const html = await Bun.file(new URL("../index.html", import.meta.url)).text();
    const source = await Bun.file(new URL("./main.ts", import.meta.url)).text();
    expect(html.match(/<details id="settings-panel"[\s\S]*?<\/details>/)?.[0]).toContain(
      '<select id="new-provider">',
    );
    expect(html.match(/<section id="voice"[\s\S]*?<\/section>/)?.[0]).not.toContain("new-provider");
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
