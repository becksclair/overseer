import { describe, expect, test } from "bun:test";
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

  test("starts on the call field's black in both system modes, native and web", async () => {
    const html = await Bun.file(new URL("../index.html", import.meta.url)).text();
    const values = new URL("../android/app/src/main/res/", import.meta.url);
    const colors = await Bun.file(new URL("values/colors.xml", values)).text();
    const night = await Bun.file(new URL("values-night/colors.xml", values)).text();
    expect(colors).toContain('<color name="overseer_canvas">#000000</color>');
    expect(colors).toContain('<color name="overseer_header">#000000</color>');
    expect(night).not.toMatch(/overseer_(?:canvas|header)/);
    expect(config.cordova.preferences.StatusBarBackgroundColor).toBe("#000000");
    expect(html).toContain('<html lang="en" data-appearance="dark">');
    expect(html).toContain('<meta name="theme-color" content="#000000" />');
  });

  test("extends the main canvas into the status bar and avoids clipping the orb corona", async () => {
    const ambientCss = await Bun.file(new URL("./ambient-app.css", import.meta.url)).text();
    const mainActivity = await Bun.file(
      new URL(
        "../android/app/src/main/java/com/heliasar/overseer/MainActivity.java",
        import.meta.url,
      ),
    ).text();
    const ipadController = await Bun.file(
      new URL("../ios/App/App/OverseerViewController.swift", import.meta.url),
    ).text();

    expect(ambientCss).not.toContain("#291830");
    expect(ambientCss).not.toContain("overseer-titlebar-sky");
    expect(ambientCss).not.toMatch(/\.page-header\s*\{[^}]*background:/s);
    expect(ambientCss).not.toMatch(/\.voice-stage\s*\{[^}]*overflow:\s*clip/s);
    expect(mainActivity).toContain("bars.setAppearanceLightStatusBars(false);");
    expect(ipadController).not.toContain("preferredStatusBarStyle");
    expect(ipadController).toContain("webView.scrollView.topEdgeEffect.isHidden = true");
  });

  test("keeps touch controls, composer peek drawer, and compact layout fallbacks", async () => {
    const ambientCss = await Bun.file(new URL("./ambient-app.css", import.meta.url)).text();
    const html = await Bun.file(new URL("../index.html", import.meta.url)).text();
    expect(androidCss).toContain("min-height: 2.75rem");
    expect(androidCss).toContain("outline: 3px solid var(--t3-focus)");
    expect(androidCss).toContain("@media (max-width: 24rem)");
    expect(androidCss).toContain("env(safe-area-inset-top)");
    expect(ambientCss).toContain('.thread-feed[aria-hidden="true"]');
    expect(html).toContain('<div id="chat-drawer-content" class="chat-drawer__content">');
    expect(html).toContain('<div class="thread-feed" aria-hidden="true">');
    expect(html).toContain('class="resume-chip__title"');
    expect(html).toContain('class="voice-toggle__label"');
  });

  test("sizes the voice stage within the dynamic viewport and both system insets", async () => {
    const fieldCss = await Bun.file(new URL("./call-shell.css", import.meta.url)).text();
    const ambientCss = await Bun.file(new URL("./ambient-app.css", import.meta.url)).text();
    const source = await Bun.file(new URL("./main.ts", import.meta.url)).text();
    expect(source).toContain('mountComposerAttachments(taskForm, $("#app"),');
    expect(ambientCss).toMatch(/body\s*\{[^}]*height: 100dvh;/);
    expect(ambientCss).toContain("padding: var(--titlebar-height) 0 env(safe-area-inset-bottom)");
    expect(fieldCss).toContain("--drawer-closed-height: var(--grip-height);");
    expect(ambientCss).toContain("padding-bottom: var(--drawer-closed-height)");
    expect(ambientCss).toMatch(
      /\.chat-drawer:not\(\[hidden\]\)\s*\{[^}]*height: var\(--drawer-closed-height\)/,
    );
    expect(ambientCss).toMatch(/\.voice-stage\s*\{[^}]*height: 100%;/);
    expect(ambientCss).not.toContain("calc(100vh - 4.5rem)");
  });

  test("enhances native selects with the shared control", async () => {
    const source = await Bun.file(new URL("./main.ts", import.meta.url)).text();
    expect(source).toContain('from "@overseer/ui/select-enhancer"');
    expect(source).toContain("enhanceNativeSelects(document)");
    expect(androidCss).not.toContain("appearance: none");
  });

  test("keeps a touch-visible explicit late-result action with durable local deduplication", async () => {
    const source = await Bun.file(new URL("./main.ts", import.meta.url)).text();
    expect(source).toContain('label: "Check results"');
    expect(source).toContain('type: "client.late_outcome.retrieve"');
    expect(source).toContain("overseer.lateOutcomeDelivery:");
    expect(source).toContain(
      'rejectPendingLateOutcomeRequests("Control disconnected before result recovery completed")',
    );
  });

  test("keeps the Android splash screen static, high-resolution, and unified dark across themes", async () => {
    const resRoot = new URL("../android/app/src/main/res/", import.meta.url);
    const styles = await Bun.file(new URL("values/styles.xml", resRoot)).text();
    const launchWindow = await Bun.file(new URL("drawable/launch_window.xml", resRoot)).text();

    expect(await Bun.file(new URL("values-night/styles.xml", resRoot)).exists()).toBe(false);
    expect(styles).toContain(
      '<item name="windowSplashScreenBackground">@color/overseer_splash_bg</item>',
    );
    expect(styles).toContain(
      '<item name="windowSplashScreenAnimatedIcon">@drawable/launch_orb</item>',
    );
    expect(styles).toContain('<item name="android:windowLightStatusBar">false</item>');
    expect(styles).toContain(
      '<item name="android:windowLightNavigationBar" tools:targetApi="27">false</item>',
    );
    expect(styles).not.toContain("windowSplashScreenBrandingImage");
    expect(styles).not.toContain("launch_orbit_motion");

    expect(await Bun.file(new URL("values/colors.xml", resRoot)).text()).toContain(
      '"overseer_splash_bg">#000000<',
    );
    expect(launchWindow).toContain('android:drawable="@drawable/launch_orb"');
    expect(launchWindow).toContain('android:drawable="@drawable/launch_wordmark"');
    expect(launchWindow).not.toContain("<animated-image");

    // Verify all splash WebP drawables are static (non-animated) so cold launch decodes zero animation frames.
    for (const relPath of [
      "drawable-xxhdpi/launch_orb.webp",
      "drawable-xxhdpi/launch_wordmark.webp",
    ]) {
      const bytes = new Uint8Array(await Bun.file(new URL(relPath, resRoot)).arrayBuffer());
      const header = String.fromCharCode(...bytes.subarray(0, 16));
      expect(header.startsWith("RIFF")).toBe(true);
      expect(header.slice(8, 12)).toBe("WEBP");
      if (header.slice(12, 16) === "VP8X") {
        // VP8X flags byte (offset 20), bit 1 (0x02) signals an animated WebP.
        expect(bytes[20]! & 0x02).toBe(0);
      }
    }
  });
});

test("scanner retries update only the label inside the button", async () => {
  const html = await Bun.file(new URL("../index.html", import.meta.url)).text();
  const source = await Bun.file(new URL("./main.ts", import.meta.url)).text();
  expect(html).toMatch(/id="scan"[^>]*>\s*<span id="scan-label">/);
  expect(source).toContain('$("#scan-label").textContent = "Scan again"');
  expect(source).not.toContain("scanButton.textContent");
});

test("keeps a dismissible sessions backdrop and gives Settings a full-height workspace", async () => {
  const ambientCss = await Bun.file(new URL("./ambient-app.css", import.meta.url)).text();
  const shell = await Bun.file(new URL("./android-shell.tsx", import.meta.url)).text();

  expect(ambientCss).toMatch(/\.panel-backdrop\s*\{[^}]*position:\s*fixed;[^}]*z-index:\s*69;/s);
  expect(ambientCss).toMatch(
    /:root\[data-panel="sessions"\]\s+#sessions-panel:not\(\[hidden\]\)[\s\S]*?max-width:\s*34rem;[\s\S]*?margin-inline:\s*auto;[\s\S]*?z-index:\s*70;/,
  );
  const settings = await Bun.file(
    new URL("../../../packages/ui/src/settings-workspace.css", import.meta.url),
  ).text();
  expect(settings).toContain("inset: var(--settings-top) 0 0 var(--settings-rail)");
  expect(settings).toContain("--settings-rail: 0px");
  expect(shell).toContain('<div className="panel-backdrop"');
  expect(shell).toContain("onClick={() => setPanel()}");
  const header = await Bun.file(
    new URL("../../../packages/ui/src/halo-shell.tsx", import.meta.url),
  ).text();
  expect(header).toContain('event.key !== "Escape"');
});

test("shares the Halo header, with the version in Settings", async () => {
  const html = await Bun.file(new URL("../index.html", import.meta.url)).text();
  const source = await Bun.file(new URL("./main.ts", import.meta.url)).text();

  expect(html).toMatch(
    /<header class="page-header halo-header">\s*<nav id="halo-navigation" aria-label="Overseer"><\/nav>/,
  );
  expect(html).toMatch(/<span id="connection" class="halo-status" hidden><\/span>/);
  expect(html).toMatch(
    /<nav id="settings-rail"[\s\S]*id="settings-version"[^>]*><\/span>\s*<\/nav>/,
  );
  expect(source).toContain('import "@overseer/ui/halo-shell.css"');

  const iosEnrollment = await Bun.file(
    new URL("../ios/App/App/Enrollment.swift", import.meta.url),
  ).text();
  const iosController = await Bun.file(
    new URL("../ios/App/App/OverseerViewController.swift", import.meta.url),
  ).text();
  expect(iosEnrollment).toContain('Bundle.main.infoDictionary?["CFBundleShortVersionString"]');
  expect(iosEnrollment).toContain('"appVersion": Self.currentAppVersion');
  expect(iosController).toContain(
    'device?.status ?? ["enrolled": false, "appVersion": Enrollment.currentAppVersion]',
  );
});
