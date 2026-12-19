import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MACOS_SCREEN_RECORDING_DENIED_REASON,
  type DisplayMediaPickerSource,
  type DisplayMediaSourceLike,
  type DisplayMediaSourcePreference,
} from "./desktop-host-policy.ts";
import {
  confirmDisplayMediaSelection,
  createMainDisplayMediaCoordinator,
  createRendererDisplayMediaSwitcher,
  DEFAULT_PENDING_SWITCH_TTL_MS,
  displayMediaSourceKindLabel,
  formatScreenShareBadge,
  parseScreenShareSelectSourcePayload,
  type DisplayMediaSwitcherMode,
  type RendererDisplayMediaSwitcherCloseDetails,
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

    // 4. Recording an explicit switch grant stages it without overwriting activeSource or
    //    preferredSource until commitGrantedSource() runs; discarding keeps prior state intact.
    coordinator.recordSourceGranted(
      { id: "screen:2:0", name: "External Studio Display", kind: "screen", displayId: "202" },
      { explicitSwitch: true },
    );
    expect(notified).toEqual([
      { id: "screen:2:0", name: "External Studio Display", kind: "screen", displayId: "202" },
    ]);
    expect(coordinator.getActiveSource()).toBeNull();
    expect(stored.current).toBeNull();
    expect(coordinator.commitGrantedSource()).toBe(true);
    expect(coordinator.commitGrantedSource()).toBe(false);
    expect(stored.current).toEqual({
      sourceId: "screen:2:0",
      displayId: "202",
      kind: "screen",
      name: "External Studio Display",
    });
    expect(coordinator.getPreferredSource()).toEqual(stored.current);
    expect(coordinator.getActiveSource()?.id).toBe("screen:2:0");

    // 4b. Failed switch grant discarded before commit leaves running activeSource & preference intact.
    coordinator.recordSourceGranted(
      { id: "window:10:0", name: "Editor — main.ts", kind: "window" },
      { explicitSwitch: true },
    );
    expect(coordinator.getActiveSource()?.id).toBe("screen:2:0");
    coordinator.discardPendingGrant();
    expect(coordinator.commitGrantedSource()).toBe(false);
    expect(coordinator.getActiveSource()?.id).toBe("screen:2:0");
    expect((await coordinator.listSources()).activeSourceId).toBe("screen:2:0");
    expect(coordinator.getPreferredSource()?.sourceId).toBe("screen:2:0");

    // 5. Non-explicit ambient grant updates activeSource on commit but does NOT overwrite preference.
    coordinator.recordSourceGranted(
      { id: "screen:1:0", name: "Built-in Retina Display", kind: "screen", displayId: "101" },
      { explicitSwitch: false },
    );
    expect(coordinator.commitGrantedSource()).toBe(true);
    expect(coordinator.getActiveSource()?.id).toBe("screen:1:0");
    expect(coordinator.getPreferredSource()?.sourceId).toBe("screen:2:0");

    // 5b. Clearing active source resets activeSourceId while keeping remembered preference intact.
    coordinator.clearActiveSource();
    expect(coordinator.getActiveSource()).toBeNull();
    expect((await coordinator.listSources()).activeSourceId).toBeNull();
    expect(coordinator.getPreferredSource()?.sourceId).toBe("screen:2:0");

    // 6. Destroyed window refuses listSources and selectSource cleanly.
    destroyed = true;
    expect(await coordinator.listSources()).toMatchObject({ available: false, sources: [] });
    expect(await coordinator.selectSource({ sourceId: "screen:1:0" })).toMatchObject({ ok: false });
  });

  test("invalidated or expired explicit switches fail closed instead of falling back to ambient sharing", async () => {
    let clock = 10_000;
    const coordinator = createMainDisplayMediaCoordinator({
      isWindowDestroyed: () => false,
      getSources: async () => RAW_SOURCES,
      now: () => clock,
    });

    // Staged switch consumed just before TTL succeeds.
    expect((await coordinator.selectSource({ sourceId: "window:10:0" })).ok).toBe(true);
    clock += DEFAULT_PENDING_SWITCH_TTL_MS - 1;
    expect(coordinator.consumeDisplayMediaRequest()).toEqual({
      kind: "explicit",
      sourceId: "window:10:0",
    });

    // Staged switch abandoned until TTL elapses returns aborted-explicit (never ambient fallback).
    expect((await coordinator.selectSource({ sourceId: "window:20:0" })).ok).toBe(true);
    clock += DEFAULT_PENDING_SWITCH_TTL_MS;
    expect(coordinator.consumeDisplayMediaRequest()).toEqual({ kind: "aborted-explicit" });
    // Subsequent ambient request resolves normally.
    expect(coordinator.consumeDisplayMediaRequest()).toEqual({ kind: "ambient" });

    // Window hide / prevented close invalidating a staged switch yields aborted-explicit.
    expect((await coordinator.selectSource({ sourceId: "window:10:0" })).ok).toBe(true);
    coordinator.invalidatePendingSwitch();
    expect(coordinator.consumeDisplayMediaRequest()).toEqual({ kind: "aborted-explicit" });

    // clearActiveSource invalidating a staged switch yields aborted-explicit; prepareAmbientShare resets cleanly.
    expect((await coordinator.selectSource({ sourceId: "window:20:0" })).ok).toBe(true);
    coordinator.clearActiveSource();
    coordinator.prepareAmbientShare();
    expect(coordinator.consumeDisplayMediaRequest()).toEqual({ kind: "ambient" });

    // Invalidation while selectSource() is awaiting getSources cancels the switch cleanly.
    const gate = Promise.withResolvers<void>();
    const gatedCoordinator = createMainDisplayMediaCoordinator({
      isWindowDestroyed: () => false,
      getSources: async () => {
        await gate.promise;
        return RAW_SOURCES;
      },
    });
    const pendingSelect = gatedCoordinator.selectSource({ sourceId: "window:10:0" });
    gatedCoordinator.invalidatePendingSwitch();
    gate.resolve();
    expect(await pendingSelect).toEqual({
      ok: false,
      reason: "Screen share source switch was cancelled.",
    });
  });

  test("enforces macOS Screen Recording OS consent while allowing first-time not-determined prompt in listSources and selectSource", async () => {
    let accessStatus = "denied";
    let getSourcesCalls = 0;
    const deniedEvents: string[] = [];
    const choiceEvents: Array<readonly DisplayMediaPickerSource[]> = [];

    const coordinator = createMainDisplayMediaCoordinator({
      isWindowDestroyed: () => false,
      platform: "darwin",
      getScreenAccessStatus: () => accessStatus,
      getSources: async () => {
        getSourcesCalls += 1;
        return RAW_SOURCES;
      },
      notifyPermissionDenied: (reason) => deniedEvents.push(reason),
      notifyNeedsSourceChoice: (sources) => choiceEvents.push(sources),
    });

    expect(await coordinator.listSources()).toEqual({
      available: false,
      sources: [],
      activeSourceId: null,
      preferredSource: null,
      reason: MACOS_SCREEN_RECORDING_DENIED_REASON,
    });
    expect(await coordinator.selectSource({ sourceId: "screen:1:0" })).toEqual({
      ok: false,
      reason: MACOS_SCREEN_RECORDING_DENIED_REASON,
    });
    expect(getSourcesCalls).toBe(0);

    // First-time `"not-determined"` invokes getSources to trigger OS prompt, then denies if still ungranted.
    accessStatus = "not-determined";
    expect(await coordinator.listSources()).toEqual({
      available: false,
      sources: [],
      activeSourceId: null,
      preferredSource: null,
      reason: MACOS_SCREEN_RECORDING_DENIED_REASON,
    });
    expect(getSourcesCalls).toBe(1);

    // When macOS transitions from `"not-determined"` -> `"granted"` during getSources, listing succeeds.
    const promptGrantCoordinator = createMainDisplayMediaCoordinator({
      isWindowDestroyed: () => false,
      platform: "darwin",
      getScreenAccessStatus: () => accessStatus,
      getSources: async () => {
        getSourcesCalls += 1;
        accessStatus = "granted";
        return RAW_SOURCES;
      },
    });
    accessStatus = "not-determined";
    expect((await promptGrantCoordinator.listSources()).available).toBe(true);
    expect(getSourcesCalls).toBe(2);

    coordinator.reportPermissionDenied(MACOS_SCREEN_RECORDING_DENIED_REASON);
    coordinator.reportNeedsSourceChoice(PICKER_SOURCES);
    expect(deniedEvents).toEqual([MACOS_SCREEN_RECORDING_DENIED_REASON]);
    expect(choiceEvents).toEqual([PICKER_SOURCES]);

    // Once granted on macOS, listSources and selectSource succeed.
    accessStatus = "granted";
    expect((await coordinator.listSources()).available).toBe(true);
    expect((await coordinator.selectSource({ sourceId: "screen:1:0" })).ok).toBe(true);
    expect(getSourcesCalls).toBe(4);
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

  test("supports start mode for ambiguous multi-display Linux: cancelling leaves sharing off, confirming starts sharing", async () => {
    const closeDetails: RendererDisplayMediaSwitcherCloseDetails[] = [];
    const confirmed: Array<{ source: DisplayMediaPickerSource; mode: DisplayMediaSwitcherMode }> =
      [];
    const cancelledModes: DisplayMediaSwitcherMode[] = [];

    const switcher = createRendererDisplayMediaSwitcher({
      view: {
        show() {},
        renderSelection() {},
        close(details) {
          closeDetails.push(details);
        },
      },
      onConfirmSource: (source, mode) => {
        confirmed.push({ source, mode });
      },
      onCancel: (mode) => {
        cancelledModes.push(mode);
      },
    });

    const linuxDisplays: DisplayMediaPickerSource[] = [
      { id: "screen:0:0", name: "Screen 1 (DP-1)", kind: "screen" },
      { id: "screen:1:0", name: "Screen 2 (HDMI-1)", kind: "screen" },
    ];

    // Cancelling in start mode closes cleanly and leaves sharing off.
    expect(switcher.open(linuxDisplays, null, "start")).toBe(true);
    expect(switcher.mode()).toBe("start");
    expect(switcher.cancel()).toBe(true);
    expect(switcher.mode()).toBeNull();
    expect(cancelledModes).toEqual(["start"]);
    expect(closeDetails).toEqual([{ reason: "cancel", mode: "start" }]);
    expect(confirmed).toEqual([]);

    // Confirming in start mode invokes onConfirmSource with mode "start".
    expect(switcher.open(linuxDisplays, null, "start")).toBe(true);
    switcher.select("screen:1:0");
    expect(switcher.confirm()).toEqual(linuxDisplays[1]!);
    expect(confirmed).toEqual([{ source: linuxDisplays[1]!, mode: "start" }]);
    expect(closeDetails).toEqual([
      { reason: "cancel", mode: "start" },
      { reason: "confirm", mode: "start" },
    ]);

    // confirmDisplayMediaSelection in start mode calls startScreenShare (not switchScreenShare).
    let pendingName = null as string | null;
    let startCalls = 0;
    let switchCalls = 0;
    let cancelSwitchCalls = 0;
    const started = await confirmDisplayMediaSelection({
      source: linuxDisplays[1]!,
      mode: "start",
      selectSource: async () => ({ ok: true, source: linuxDisplays[1]! }),
      cancelSwitch: async () => {
        cancelSwitchCalls += 1;
      },
      getScreenSharePhase: () => "off",
      canStartScreenShare: () => true,
      setPendingSourceName: (name) => {
        pendingName = name;
      },
      switchScreenShare: async () => {
        switchCalls += 1;
        return { switched: true };
      },
      startScreenShare: async () => {
        startCalls += 1;
        return { started: true };
      },
      showNotice: () => {},
    });
    expect(started).toBe(true);
    expect(startCalls).toBe(1);
    expect(switchCalls).toBe(0);
    expect(cancelSwitchCalls).toBe(0);
    expect(pendingName).toBe("Screen 2 (HDMI-1)");
  });

  test("confirmDisplayMediaSelection prevents mid-stop restart race and cancels unconsumed switches on failure", async () => {
    let phase: "off" | "starting" | "on" = "on";
    let pendingName: string | null = "stale";
    let switchCalls = 0;
    let startCalls = 0;
    let cancelSwitchCalls = 0;
    const notices: string[] = [];

    // 1. User stops screen sharing while selectSource() is awaiting -> MUST NOT restart sharing,
    //    MUST clear pendingName, and MUST call cancelSwitch().
    const selectGate = Promise.withResolvers<void>();
    const racePromise = confirmDisplayMediaSelection({
      source: PICKER_SOURCES[1]!,
      mode: "switch",
      selectSource: async () => {
        await selectGate.promise;
        return { ok: true, source: PICKER_SOURCES[1]! };
      },
      cancelSwitch: async () => {
        cancelSwitchCalls += 1;
      },
      getScreenSharePhase: () => phase,
      canStartScreenShare: () => true,
      setPendingSourceName: (name) => {
        pendingName = name;
      },
      switchScreenShare: async () => {
        switchCalls += 1;
        return { switched: true };
      },
      startScreenShare: async () => {
        startCalls += 1;
        return { started: true };
      },
      showNotice: (msg) => notices.push(msg),
    });

    phase = "off";
    selectGate.resolve();
    expect(await racePromise).toBe(false);
    expect(switchCalls).toBe(0);
    expect(startCalls).toBe(0);
    expect(pendingName).toBeNull();
    expect(cancelSwitchCalls).toBe(1);
    expect(notices).toEqual([]);

    // 2. Failed switchScreenShare() clears pendingName and calls cancelSwitch().
    phase = "on";
    const failedSwitch = await confirmDisplayMediaSelection({
      source: PICKER_SOURCES[2]!,
      mode: "switch",
      selectSource: async () => ({ ok: true, source: PICKER_SOURCES[2]! }),
      cancelSwitch: async () => {
        cancelSwitchCalls += 1;
      },
      getScreenSharePhase: () => phase,
      canStartScreenShare: () => true,
      setPendingSourceName: (name) => {
        pendingName = name;
      },
      switchScreenShare: async () => {
        switchCalls += 1;
        return { switched: false, reason: "cancelled" };
      },
      startScreenShare: async () => {
        startCalls += 1;
        return { started: true };
      },
      showNotice: (msg) => notices.push(msg),
    });
    expect(failedSwitch).toBe(false);
    expect(switchCalls).toBe(1);
    expect(pendingName).toBeNull();
    expect(cancelSwitchCalls).toBe(2);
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

  test("switcher and source-badge CSS wins cascade over camera-panel rules and uses only theme.css tokens", async () => {
    const css = await Bun.file(new URL("./ambient-app.css", import.meta.url)).text();
    const theme = await Bun.file(
      new URL("../../../packages/ui/src/theme.css", import.meta.url),
    ).text();

    const themeTokens = new Set(
      [...theme.matchAll(/(--t3-[a-z0-9-]+)\s*:/g)].map((match) => match[1]!),
    );
    const cameraBarIndex = css.indexOf(".camera-panel__bar {");
    const cameraStopIndex = css.indexOf(".camera-panel__stop {");
    const start = css.indexOf(".camera-panel__bar.screen-share-panel__bar {");
    const switchRuleIndex = css.indexOf(".camera-panel__stop.screen-share-panel__switch {");
    const end = css.indexOf("@keyframes camera-live-pulse", start);
    expect(cameraBarIndex).toBeGreaterThan(-1);
    expect(cameraStopIndex).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(cameraBarIndex);
    expect(start).toBeGreaterThan(cameraStopIndex);
    expect(switchRuleIndex).toBeGreaterThan(cameraStopIndex);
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

    // Unused .screen-share-picker__active rule is removed.
    expect(css).not.toContain(".screen-share-picker__active");

    // Keyboard focus and high-contrast modes are styled cleanly.
    expect(pickerCss).toContain("display: grid;");
    expect(pickerCss).toContain(".screen-share-picker__option:focus-visible");
    expect(pickerCss).toContain("var(--t3-focus)");
    expect(css).toContain('.screen-share-picker__option[aria-selected="true"]');
  });
});
