import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  DisplayMediaPickerSource,
  DisplayMediaSourceLike,
  DisplayMediaSourcePreference,
} from "./desktop-host-policy.ts";
import {
  createMainDisplayMediaCoordinator,
  createRendererDisplayMediaSwitcher,
  displayMediaSourceKindLabel,
  formatScreenShareBadge,
  parseScreenShareSelectSourcePayload,
} from "./display-media-picker.ts";
import {
  clearScreenSharePreference,
  readScreenSharePreference,
  writeScreenSharePreference,
} from "./screen-share-preference.ts";

const RAW_SOURCES: readonly DisplayMediaSourceLike[] = [
  { id: "window:10:0", name: "Editor — main.ts", display_id: "" },
  { id: "screen:1:0", name: "Built-in Retina Display", display_id: "101" },
  { id: "window:20:0", name: "Terminal — zsh", display_id: "" },
  { id: "screen:2:0", name: "External Studio Display", display_id: "202" },
];

const PICKER_SOURCES: readonly DisplayMediaPickerSource[] = [
  { id: "screen:1:0", name: "Built-in Retina Display", kind: "screen", displayId: "101" },
  { id: "screen:2:0", name: "External Studio Display", kind: "screen", displayId: "202" },
  { id: "window:10:0", name: "Editor — main.ts", kind: "window" },
  { id: "window:20:0", name: "Terminal — zsh", kind: "window" },
];

describe("main display-media coordinator and preference persistence", () => {
  test("lists normalized sources, validates switch selections strictly, and persists preference only on explicit switch grant", async () => {
    let destroyed = false;
    const stored: { current: DisplayMediaSourcePreference | null } = { current: null };
    const notified: DisplayMediaPickerSource[] = [];

    const coordinator = createMainDisplayMediaCoordinator({
      isWindowDestroyed: () => destroyed,
      getSources: async () => RAW_SOURCES,
      readPreference: () => stored.current,
      writePreference: (pref) => {
        stored.current = pref;
      },
      clearPreference: () => {
        stored.current = null;
      },
      notifySourceGranted: (source) => notified.push(source),
    });

    // 1. Lists screens before windows with activeSourceId null initially.
    expect(await coordinator.listSources()).toEqual({
      available: true,
      sources: PICKER_SOURCES,
      activeSourceId: null,
      preferredSource: null,
    });

    // 2. Spoofed source ID is rejected without staging a pending switch.
    expect(await coordinator.selectSource({ sourceId: "screen:999:0" })).toEqual({
      ok: false,
      reason: "Selected screen or window is no longer available.",
    });
    expect(coordinator.consumeRequestedSourceId()).toBeNull();

    // 3. Valid switch selection stages one-shot requestedSourceId without mutating stored preference yet.
    const selected = await coordinator.selectSource({ sourceId: "screen:2:0" });
    expect(selected).toEqual({
      ok: true,
      source: {
        id: "screen:2:0",
        name: "External Studio Display",
        kind: "screen",
        displayId: "202",
      },
    });
    expect(stored.current).toBeNull();
    expect(coordinator.consumeRequestedSourceId()).toBe("screen:2:0");
    // Consuming is strictly one-shot.
    expect(coordinator.consumeRequestedSourceId()).toBeNull();

    // 4. Recording an explicit switch grant updates active source, persists preference, and notifies renderer.
    coordinator.recordSourceGranted(
      { id: "screen:2:0", name: "External Studio Display", kind: "screen", displayId: "202" },
      { explicitSwitch: true },
    );
    expect(stored.current).toEqual({
      sourceId: "screen:2:0",
      displayId: "202",
      kind: "screen",
      name: "External Studio Display",
    });
    expect(coordinator.getPreferredSource()).toEqual(stored.current);
    expect(coordinator.getActiveSource()?.id).toBe("screen:2:0");
    expect(notified).toEqual([
      { id: "screen:2:0", name: "External Studio Display", kind: "screen", displayId: "202" },
    ]);

    // 5. Non-explicit ambient grant updates activeSource but does NOT overwrite remembered preference.
    coordinator.recordSourceGranted(
      { id: "screen:1:0", name: "Built-in Retina Display", kind: "screen", displayId: "101" },
      { explicitSwitch: false },
    );
    expect(coordinator.getActiveSource()?.id).toBe("screen:1:0");
    expect(coordinator.getPreferredSource()?.sourceId).toBe("screen:2:0");

    // 6. Destroyed window refuses listSources and selectSource cleanly.
    destroyed = true;
    expect(await coordinator.listSources()).toMatchObject({ available: false, sources: [] });
    expect(await coordinator.selectSource({ sourceId: "screen:1:0" })).toMatchObject({ ok: false });
  });

  test("validates selectSource payloads strictly", () => {
    expect(parseScreenShareSelectSourcePayload(null)).toBeNull();
    expect(parseScreenShareSelectSourcePayload({})).toBeNull();
    expect(parseScreenShareSelectSourcePayload({ sourceId: "" })).toBeNull();
    expect(parseScreenShareSelectSourcePayload({ sourceId: 42 })).toBeNull();
    expect(parseScreenShareSelectSourcePayload({ sourceId: "window:10:0" })).toEqual({
      sourceId: "window:10:0",
    });
  });

  test("round-trips remembered screen/window preference atomically on disk", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "overseer-screen-pref-"));
    try {
      expect(readScreenSharePreference(dir)).toBeNull();
      const pref: DisplayMediaSourcePreference = {
        sourceId: "screen:2:0",
        displayId: "202",
        kind: "screen",
        name: "External Studio Display",
      };
      writeScreenSharePreference(dir, pref);
      expect(readScreenSharePreference(dir)).toEqual(pref);

      clearScreenSharePreference(dir);
      expect(readScreenSharePreference(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("renderer optional Switch source dialog state machine", () => {
  test("cancelling leaves current share unchanged; selecting and confirming triggers switch", () => {
    const confirmed: DisplayMediaPickerSource[] = [];
    const shownCalls: Array<{
      sources: readonly DisplayMediaPickerSource[];
      activeId: string | null;
    }> = [];
    let cancelledCount = 0;
    let lastSelectedId: string | null = "unset";
    let closeCount = 0;

    const switcher = createRendererDisplayMediaSwitcher({
      view: {
        show(sources, activeSourceId) {
          shownCalls.push({ sources, activeId: activeSourceId });
        },
        renderSelection(selectedId) {
          lastSelectedId = selectedId;
        },
        close() {
          closeCount += 1;
        },
      },
      onConfirmSource: (source) => {
        confirmed.push(source);
      },
      onCancel: () => {
        cancelledCount += 1;
      },
    });

    // Empty source list refuses to open.
    expect(switcher.open([], null)).toBe(false);
    expect(switcher.isOpen()).toBe(false);

    // Opening shows sources with current active ID and no pre-selection.
    expect(switcher.open(PICKER_SOURCES, "screen:1:0")).toBe(true);
    expect(switcher.isOpen()).toBe(true);
    expect(shownCalls).toEqual([{ sources: PICKER_SOURCES, activeId: "screen:1:0" }]);
    expect(lastSelectedId).toBeNull();
    expect(switcher.confirm()).toBeNull();

    // Cancelling closes cleanly and invokes neither switch nor confirm.
    expect(switcher.cancel()).toBe(true);
    expect(switcher.isOpen()).toBe(false);
    expect(cancelledCount).toBe(1);
    expect(confirmed).toEqual([]);
    expect(switcher.cancel()).toBe(false);

    // Selecting window #1 and confirming switches to that exact source.
    expect(switcher.open(PICKER_SOURCES, "screen:1:0")).toBe(true);
    expect(switcher.select("screen:bogus:0")).toBeNull();
    expect(switcher.select("window:10:0")).toEqual({
      id: "window:10:0",
      name: "Editor — main.ts",
      kind: "window",
    });
    expect(switcher.confirm()).toEqual({
      id: "window:10:0",
      name: "Editor — main.ts",
      kind: "window",
    });
    expect(switcher.isOpen()).toBe(false);
    expect(closeCount).toBe(2);
    expect(confirmed).toEqual([{ id: "window:10:0", name: "Editor — main.ts", kind: "window" }]);
    // Subsequent close event after confirm does NOT fire cancel.
    expect(switcher.cancel()).toBe(false);
    expect(cancelledCount).toBe(1);
  });

  test("formats visible active source badges and Screen/Window kind labels cleanly", () => {
    expect(displayMediaSourceKindLabel("screen")).toBe("Screen");
    expect(displayMediaSourceKindLabel("window")).toBe("Window");

    expect(
      formatScreenShareBadge("on", "External Studio Display", { visible: true, canStart: true }),
    ).toEqual({
      panelTitle: "Sharing",
      sourceLabel: "External Studio Display",
      panelAriaLabel: "Screen share: External Studio Display",
      toggleAriaLabel: "Share screen: On (External Studio Display)",
      toggleTitle: "Stop sharing External Studio Display",
    });

    expect(formatScreenShareBadge("on", null, { visible: true, canStart: true })).toEqual({
      panelTitle: "Sharing",
      sourceLabel: "Screen",
      panelAriaLabel: "Screen share",
      toggleAriaLabel: "Share screen: On",
      toggleTitle: "Stop sharing screen",
    });

    expect(formatScreenShareBadge("starting", null, { visible: true, canStart: true })).toEqual({
      panelTitle: "Starting screen share…",
      sourceLabel: null,
      panelAriaLabel: "Starting screen share",
      toggleAriaLabel: "Share screen: Starting",
      toggleTitle: "Cancel screen share",
    });

    expect(formatScreenShareBadge("off", null, { visible: true, canStart: true })).toEqual({
      panelTitle: "Sharing screen",
      sourceLabel: null,
      panelAriaLabel: "Screen share",
      toggleAriaLabel: "Share screen: Off",
      toggleTitle: "Share screen (view only)",
    });
  });
});

describe("theme-aware screen share switcher markup and styles", () => {
  test("renderer.html includes active source badge, Switch source button, Stop button, and accessible switcher modal", async () => {
    const html = await Bun.file(new URL("../renderer.html", import.meta.url)).text();
    expect(html).toContain('id="screen-share-source"');
    expect(html).toContain('id="screen-share-switch"');
    expect(html).toContain('id="screen-share-stop"');
    expect(html).toContain('id="screen-share-picker-dialog"');
    expect(html).toContain('id="screen-share-picker-list"');
    expect(html).toContain('role="listbox"');
    expect(html).toContain('id="screen-share-picker-cancel"');
    expect(html).toContain('id="screen-share-picker-confirm"');

    const cancelButton =
      html.match(/<button[^>]*id="screen-share-picker-cancel"[^>]*>/s)?.[0] ?? "";
    const confirmButton =
      html.match(/<button[^>]*id="screen-share-picker-confirm"[^>]*>/s)?.[0] ?? "";
    expect(cancelButton).toMatch(/\bautofocus\b/);
    expect(confirmButton).toMatch(/\bdisabled\b/);
  });

  test("switcher and source-badge CSS uses only packages/ui/src/theme.css tokens with no hardcoded colors", async () => {
    const css = await Bun.file(new URL("./ambient-app.css", import.meta.url)).text();
    const theme = await Bun.file(
      new URL("../../../packages/ui/src/theme.css", import.meta.url),
    ).text();

    const themeTokens = new Set(
      [...theme.matchAll(/(--t3-[a-z0-9-]+)\s*:/g)].map((match) => match[1]!),
    );
    const start = css.indexOf(".screen-share-panel__bar {");
    const end = css.indexOf(".camera-panel__bar {", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const pickerCss = css.slice(start, end);
    const usedTokens = [...pickerCss.matchAll(/var\((--t3-[a-z0-9-]+)\)/g)].map(
      (match) => match[1]!,
    );
    expect(usedTokens.length).toBeGreaterThan(0);
    for (const token of usedTokens) {
      expect(themeTokens.has(token), `${token} must exist in packages/ui/src/theme.css`).toBe(true);
    }

    // Never hardcode hex, rgb(), rgba(), hsl(), or hsla() colors in the switcher CSS.
    expect(pickerCss).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(pickerCss).not.toMatch(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i);

    // Keyboard focus and high-contrast modes are styled cleanly.
    expect(pickerCss).toContain(".screen-share-picker__option:focus-visible");
    expect(pickerCss).toContain("var(--t3-focus)");
    expect(css).toContain('.screen-share-picker__option[aria-selected="true"]');
  });
});
