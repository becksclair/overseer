import { describe, expect, test } from "bun:test";
import bubbleCss from "./bubble-app.css" with { type: "text" };

describe("compact macOS Computer Use voice bubble presentation", () => {
  test("preserves existing accessible controls, compact layout styles, and theme tokens", async () => {
    const html = await Bun.file(new URL("../bubble.html", import.meta.url)).text();
    const appSource = await Bun.file(new URL("./bubble-app.ts", import.meta.url)).text();

    // Reuses the existing controls: Snap, Hide, End, and Snapshot Clear.
    expect(html).toContain('id="bubble-snap"');
    expect(html).toContain('id="bubble-hide"');
    expect(html).toContain('id="bubble-end"');
    expect(html).toContain('id="bubble-snapshot-pill"');
    expect(html).toContain('id="bubble-snapshot-clear"');
    expect(html).toContain('id="bubble-camera-pill"');
    expect(html).toContain('id="bubble-camera-stop"');
    expect(html).toContain('id="bubble-analysis-pill"');
    expect(html).toContain('id="orb-host"');
    expect(html).toContain('id="bubble-text"');

    // Switches layout via data-layout and republishes hit regions on layout change.
    expect(appSource).toContain('presentation.compact ? "compact" : "default"');
    expect(appSource).toContain("document.documentElement.dataset.layout = nextLayout");
    expect(appSource).toContain(
      "if (needsRegions || visibilityChanged || cameraChanged || analysisChanged || layoutChanged)",
    );

    // Compact CSS fits 100% of compact window bounds with compact orb, theme tokens, and accessible focus.
    expect(bubbleCss).toContain(':root[data-layout="compact"]');
    expect(bubbleCss).toContain("--voice-orb-size: 44px !important;");
    expect(bubbleCss).toContain(':root[data-layout="compact"] #bubble-end');
    expect(bubbleCss).toContain("var(--t3-danger-foreground)");
    expect(bubbleCss).toContain("#bubble-snapshot-clear:focus-visible");
    expect(bubbleCss).toContain("@media (forced-colors: active)");
    expect(bubbleCss).toContain("@media (prefers-reduced-motion: reduce)");
  });

  test("resizes native window bounds safely on macOS and resets compact mode on connection lifecycle", async () => {
    const bubbleMain = await Bun.file(new URL("./voice-bubble-main.ts", import.meta.url)).text();
    const mainRuntime = await Bun.file(new URL("./main-runtime.ts", import.meta.url)).text();

    // Toggles resizable around native size changes so macOS NSWindow actually resizes.
    expect(bubbleMain).toContain("bubbleWindow.setResizable(true)");
    expect(bubbleMain).toContain("bubbleWindow.setResizable(false)");
    // Enables compact Computer Use bubble on both macOS and Linux.
    expect(bubbleMain).toContain(
      '(process.platform === "darwin" || process.platform === "linux") && compact',
    );
    expect(bubbleMain).toContain("compact: compactMode");

    // Main process drives compact state from authoritative computer-use.state and resets on lifecycle changes.
    expect(mainRuntime).toContain("resolveBubbleCompactFromControlMessage");
    expect(mainRuntime).toContain("bubbleByWindow.get(webContentsId)?.setCompact(false)");
    expect(mainRuntime).toContain("bubbleByWindow.get(event.sender.id)?.setCompact(false)");
    expect(mainRuntime).toContain("bubbleByWindow.get(event.sender.id)?.setCompact(compact)");
  });
});
