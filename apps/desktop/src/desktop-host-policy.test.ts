import { describe, expect, test } from "bun:test";
import { geminiEnabled, SETTINGS_CAPABILITIES_BASE } from "@overseer/protocol";
import {
  createDesktopDisplayMediaHandler,
  getScreenRecordingAccessState,
  hasScreenRecordingAccess,
  installDesktopDisplayMediaHandler,
  isCurrentControlRecord,
  isDesktopRendererUrl,
  MACOS_SCREEN_RECORDING_DENIED_REASON,
  normalizeDisplayMediaPickerSources,
  permitsDesktopMedia,
  requireDaemonGemini,
  resolveGeminiProviderConfiguration,
  resolveIntendedDisplayMediaOutcome,
  resolveIntendedDisplayMediaSource,
  type DisplayMediaFrameLike,
  type DisplayMediaPickerSource,
  type DisplayMediaRequestIntent,
  type DisplayMediaSourceLike,
  type DisplayMediaSourcePreference,
  type DisplayMediaStreamsGrant,
  type PublicVoiceProvider,
  resolveVoiceProviderConfiguration,
} from "./desktop-host-policy.ts";

/** Gemini tests run only with OVERSEER_ENABLE_GEMINI=1, the daemon's own switch. */
const geminiTest = test.skipIf(!geminiEnabled(process.env));

function capabilities(providers: readonly string[]) {
  return {
    available: true as const,
    body: {
      ...SETTINGS_CAPABILITIES_BASE,
      realtime: { ...SETTINGS_CAPABILITIES_BASE.realtime, providers },
      personas: [{ id: "sky", displayName: "Kate", revision: 1, description: "Default voice" }],
      operator: {
        runtime_modes: ["full-access", "auto-accept-edits"],
        available: false,
        providers: [],
      },
    },
  };
}

describe("desktop host policy", () => {
  test("offers Gemini only when overseerd lists it as a realtime provider", () => {
    const gemini = { provider: "gemini" as const, available: true as const, model: "models/test" };
    const disabled: PublicVoiceProvider = {
      provider: "gemini",
      available: false,
      reason:
        "Gemini voice is turned off on overseerd (set OVERSEER_ENABLE_GEMINI=1 to turn it on)",
    };
    expect(requireDaemonGemini(gemini, capabilities(["openai", "gemini"]))).toEqual(gemini);
    expect(requireDaemonGemini(gemini, capabilities(["openai"]))).toEqual(disabled);
    expect(requireDaemonGemini(gemini, { available: true, body: { unexpected: true } })).toEqual(
      disabled,
    );
    expect(
      requireDaemonGemini(gemini, { available: false, reason: "overseerd is offline" }),
    ).toEqual({ provider: "gemini", available: false, reason: "overseerd is offline" });
    const openai = { provider: "openai" as const, available: true as const };
    expect(requireDaemonGemini(openai, capabilities(["openai"]))).toBe(openai);
  });

  geminiTest(
    "keeps OpenAI as the no-provider default and fails closed for incomplete Gemini config",
    () => {
      expect(resolveVoiceProviderConfiguration({})).toEqual({
        provider: "openai",
        available: true,
      });
      expect(resolveVoiceProviderConfiguration({ OVERSEER_VOICE_PROVIDER: "gemini" })).toEqual({
        provider: "gemini",
        available: false,
        reason: "Gemini API key is absent",
      });
      expect(() =>
        resolveVoiceProviderConfiguration({ OVERSEER_VOICE_PROVIDER: "arbitrary" }),
      ).toThrow("must be openai or gemini");
      expect(
        resolveGeminiProviderConfiguration({
          OVERSEER_VOICE_PROVIDER: "openai",
          GEMINI_API_KEY: "secret",
        }),
      ).toMatchObject({ available: true });
    },
  );

  test("allows media only to the local renderer owned by the window", () => {
    expect(permitsDesktopMedia(7, 7, "media", "file:///opt/overseer/renderer.html")).toBe(true);
    expect(permitsDesktopMedia(7, 8, "media", "file:///opt/overseer/renderer.html")).toBe(false);
    expect(permitsDesktopMedia(7, 7, "media", "https://example.test/")).toBe(false);
    expect(permitsDesktopMedia(7, 7, "geolocation", "file:///opt/overseer/renderer.html")).toBe(
      false,
    );
  });

  test("allows the camera and the microphone to the desktop page and to no other window", () => {
    const page = "file:///opt/overseer/renderer.html";
    for (const mediaTypes of [["video"], ["audio"], ["audio", "video"]]) {
      expect(permitsDesktopMedia(7, 7, "media", page, mediaTypes)).toBe(true);
      expect(permitsDesktopMedia(7, 8, "media", page, mediaTypes)).toBe(false);
      expect(permitsDesktopMedia(7, undefined, "media", page, mediaTypes)).toBe(false);
      expect(permitsDesktopMedia(7, 7, "media", "https://example.test/", mediaTypes)).toBe(false);
    }
  });

  test("refuses a media request for anything but audio and video, and scopes display-capture to view-only desktop page", () => {
    const page = "file:///opt/overseer/renderer.html";
    expect(permitsDesktopMedia(7, 7, "media", page, [])).toBe(false);
    expect(permitsDesktopMedia(7, 7, "media", page, ["video", "screen"])).toBe(false);
    expect(permitsDesktopMedia(7, 7, "media", page, ["unknown"])).toBe(false);
    expect(permitsDesktopMedia(7, 7, "notifications", page)).toBe(false);

    // View-only display-capture is allowed strictly for the owning desktop renderer window.
    expect(permitsDesktopMedia(7, 7, "display-capture", page)).toBe(true);
    expect(permitsDesktopMedia(7, 7, "display-capture", page, ["video"])).toBe(true);
    expect(permitsDesktopMedia(7, 7, "display-capture", page, [])).toBe(false);
    expect(permitsDesktopMedia(7, 7, "display-capture", page, ["audio"])).toBe(false);
    expect(permitsDesktopMedia(7, 7, "display-capture", page, ["audio", "video"])).toBe(false);
    expect(permitsDesktopMedia(7, 8, "display-capture", page, ["video"])).toBe(false);
    expect(permitsDesktopMedia(7, undefined, "display-capture", page, ["video"])).toBe(false);
    expect(permitsDesktopMedia(7, 7, "display-capture", "https://example.test/", ["video"])).toBe(
      false,
    );
  });

  test("publishes a control close only for the current socket record", () => {
    const current = { socket: "replacement" };
    const superseded = { socket: "old" };
    expect(isCurrentControlRecord(current, current)).toBe(true);
    expect(isCurrentControlRecord(current, superseded)).toBe(false);
    expect(isCurrentControlRecord(undefined, superseded)).toBe(false);
  });

  describe("display media request handler", () => {
    const rendererUrl = "file:///opt/overseer/renderer.html";
    // Intentionally put a window first and secondary display before primary to prove we NEVER
    // silently pick arbitrary sources[0].
    const multiDisplaySources: DisplayMediaSourceLike[] = [
      { id: "window:10:0", name: "Editor — main.ts", display_id: "" },
      { id: "screen:1:0", name: "Built-in Retina Display", display_id: "101" },
      { id: "window:20:0", name: "Terminal — zsh", display_id: "" },
      { id: "screen:2:0", name: "External Studio Display", display_id: "202" },
    ];

    test("installs without forcing useSystemPicker so ambient sharing resolves in one step and degrades gracefully when hook is absent", () => {
      let registeredOpts: { useSystemPicker: boolean } | undefined;
      let registeredHandler: unknown;
      const installed = installDesktopDisplayMediaHandler(
        {
          setDisplayMediaRequestHandler(handler, opts) {
            registeredHandler = handler;
            registeredOpts = opts;
          },
        },
        {
          getMainFrame: () => ({ url: rendererUrl }),
          expectedRendererUrl: rendererUrl,
        },
      );
      expect(installed).toBe(true);
      expect(typeof registeredHandler).toBe("function");
      expect(registeredOpts).toBeUndefined();

      expect(
        installDesktopDisplayMediaHandler(
          {},
          {
            getMainFrame: () => ({ url: rendererUrl }),
            expectedRendererUrl: rendererUrl,
          },
        ),
      ).toBe(false);
      expect(
        installDesktopDisplayMediaHandler(undefined, {
          getMainFrame: () => ({ url: rendererUrl }),
        }),
      ).toBe(false);
    });

    test("deterministically picks the display in focus (cursor display_id), never arbitrary sources[0], and omits audio", async () => {
      const mainFrame: DisplayMediaFrameLike = {
        url: `${rendererUrl}?theme=dark`,
        isDestroyed: () => false,
      };
      const sourceCalls: Array<{ types: Array<"screen" | "window"> }> = [];
      const grantedEvents: Array<{
        source: DisplayMediaPickerSource;
        explicitSwitch: boolean;
      }> = [];

      // Display #2 ("202") is in focus even though window:10:0 is sources[0] and screen:1:0 is primary ("101").
      const handler = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        getSources: async (opts) => {
          sourceCalls.push(opts);
          return multiDisplaySources;
        },
        getFocusedDisplayId: () => "202",
        getPrimaryDisplayId: () => "101",
        onSourceGranted: (source, details) =>
          grantedEvents.push({ source, explicitSwitch: details.explicitSwitch }),
      });

      const granted = await new Promise<DisplayMediaStreamsGrant>((resolve) => {
        handler(
          {
            frame: mainFrame,
            videoRequested: true,
            audioRequested: true,
            userGesture: true,
          },
          resolve,
        );
      });
      expect(sourceCalls).toEqual([{ types: ["screen", "window"] }]);
      expect(granted).toEqual({
        video: { id: "screen:2:0", name: "External Studio Display", display_id: "202" },
      });
      expect("audio" in granted).toBe(false);
      expect(grantedEvents).toEqual([
        {
          source: {
            id: "screen:2:0",
            name: "External Studio Display",
            kind: "screen",
            displayId: "202",
          },
          explicitSwitch: false,
        },
      ]);
    });

    test("falls back to primary display when focused display lookup does not match, and refuses when no screen exists (never picks a random window)", async () => {
      const mainFrame: DisplayMediaFrameLike = {
        url: rendererUrl,
        isDestroyed: () => false,
      };

      // Focused display ID doesn't match any source -> deterministically falls back to primary ("101").
      const primaryFallback = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        getSources: async () => multiDisplaySources,
        getFocusedDisplayId: () => "999",
        getPrimaryDisplayId: () => "101",
      });
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          primaryFallback(
            { frame: mainFrame, videoRequested: true, audioRequested: true },
            resolve,
          ),
        ),
      ).toEqual({
        video: { id: "screen:1:0", name: "Built-in Retina Display", display_id: "101" },
      });

      // Only windows available -> MUST refuse with {} (never silently share sources[0] window).
      const windowsOnly = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        getSources: async () => [
          { id: "window:10:0", name: "Private Mail" },
          { id: "window:20:0", name: "Password Manager" },
        ],
        getFocusedDisplayId: () => "101",
        getPrimaryDisplayId: () => "101",
      });
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          windowsOnly({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({});

      // Multiple screens with neither focused nor primary matching -> refuses rather than guessing sources[0].
      const ambiguousScreens = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        getSources: async () => multiDisplaySources,
        getFocusedDisplayId: () => undefined,
        getPrimaryDisplayId: () => undefined,
      });
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          ambiguousScreens({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({});

      // Single screen with empty display_id (e.g. single-display Wayland) -> resolves unambiguously.
      const singleScreen = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        getSources: async () => [
          { id: "window:10:0", name: "Editor" },
          { id: "screen:0:0", name: "Entire Screen", display_id: "" },
        ],
        getFocusedDisplayId: () => "101",
        getPrimaryDisplayId: () => "101",
      });
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          singleScreen({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({
        video: { id: "screen:0:0", name: "Entire Screen", display_id: "" },
      });
    });

    test("honors remembered preference when still present and falls back to focused -> primary when disconnected", async () => {
      const mainFrame: DisplayMediaFrameLike = {
        url: rendererUrl,
        isDestroyed: () => false,
      };
      let preferred: DisplayMediaSourcePreference | null = {
        sourceId: "screen:2:0",
        displayId: "202",
        kind: "screen",
        name: "External Studio Display",
      };
      let availableSources: DisplayMediaSourceLike[] = multiDisplaySources;

      const handler = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        getSources: async () => availableSources,
        getPreferredSource: () => preferred,
        getFocusedDisplayId: () => "101",
        getPrimaryDisplayId: () => "101",
      });

      // 1. Remembered external display wins over focused built-in display while connected.
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          handler({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({
        video: { id: "screen:2:0", name: "External Studio Display", display_id: "202" },
      });

      // 2. Remembered display still matches by display_id even if Electron reindexes screen:N:0.
      availableSources = [
        { id: "screen:1:0", name: "Built-in Retina Display", display_id: "101" },
        { id: "screen:9:0", name: "External Studio Display", display_id: "202" },
      ];
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          handler({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({
        video: { id: "screen:9:0", name: "External Studio Display", display_id: "202" },
      });

      // 2b. Monitor reindexing collision: another monitor now has screen:2:0 (display_id "303")
      // while the remembered display ("202") moved to screen:3:0 -> display_id MUST win over stale sourceId.
      availableSources = [
        { id: "screen:1:0", name: "Built-in Retina Display", display_id: "101" },
        { id: "screen:2:0", name: "Conference TV", display_id: "303" },
        { id: "screen:3:0", name: "External Studio Display", display_id: "202" },
      ];
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          handler({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({
        video: { id: "screen:3:0", name: "External Studio Display", display_id: "202" },
      });

      // 2c. Preferred display ("202") disconnected while a different monitor took screen:2:0 ("303"):
      // MUST NOT match the disagreeing display_id; falls back cleanly to focused display ("101").
      availableSources = [
        { id: "screen:1:0", name: "Built-in Retina Display", display_id: "101" },
        { id: "screen:2:0", name: "Conference TV", display_id: "303" },
      ];
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          handler({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({
        video: { id: "screen:1:0", name: "Built-in Retina Display", display_id: "101" },
      });

      // 3. External display disconnected -> falls back cleanly to focused display ("101").
      availableSources = [
        { id: "window:10:0", name: "Editor — main.ts" },
        { id: "screen:1:0", name: "Built-in Retina Display", display_id: "101" },
      ];
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          handler({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({
        video: { id: "screen:1:0", name: "Built-in Retina Display", display_id: "101" },
      });

      // 4. Remembered specific window matches while open, then falls back to focused display when closed.
      preferred = { sourceId: "window:10:0", kind: "window", name: "Editor — main.ts" };
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          handler({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({
        video: { id: "window:10:0", name: "Editor — main.ts" },
      });

      availableSources = [{ id: "screen:1:0", name: "Built-in Retina Display", display_id: "101" }];
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          handler({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({
        video: { id: "screen:1:0", name: "Built-in Retina Display", display_id: "101" },
      });
    });

    test("supports explicit switch target (screen or window) and refuses spoofed/stale explicit IDs", async () => {
      const mainFrame: DisplayMediaFrameLike = {
        url: rendererUrl,
        isDestroyed: () => false,
      };
      let pendingRequest: string | null = "window:10:0";
      const grantedEvents: Array<{
        source: DisplayMediaPickerSource;
        explicitSwitch: boolean;
      }> = [];

      const handler = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        getSources: async () => multiDisplaySources,
        consumeRequestedSourceId: () => {
          const next = pendingRequest;
          pendingRequest = null;
          return next;
        },
        getFocusedDisplayId: () => "101",
        getPrimaryDisplayId: () => "101",
        onSourceGranted: (source, details) =>
          grantedEvents.push({ source, explicitSwitch: details.explicitSwitch }),
      });

      // Explicit switch to window #1 grants that exact window (view-only, no audio).
      const windowGrant = await new Promise<DisplayMediaStreamsGrant>((resolve) =>
        handler({ frame: mainFrame, videoRequested: true, audioRequested: true }, resolve),
      );
      expect(windowGrant).toEqual({
        video: { id: "window:10:0", name: "Editor — main.ts", display_id: "" },
      });
      expect("audio" in windowGrant).toBe(false);
      expect(grantedEvents).toEqual([
        {
          source: { id: "window:10:0", name: "Editor — main.ts", kind: "window" },
          explicitSwitch: true,
        },
      ]);

      // Spoofed/stale explicit switch ID refuses with {} (never silently falls back to another screen).
      pendingRequest = "screen:999:0";
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          handler({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({});

      // Cleared/aborted explicit switch (e.g. window hide/stop/TTL before handler runs) MUST
      // fail closed without calling getSources or falling back to ambient display selection.
      let abortedGetSourcesCalls = 0;
      const choiceEvents: Array<readonly DisplayMediaPickerSource[]> = [];
      let nextIntent: DisplayMediaRequestIntent = { kind: "aborted-explicit" };
      const abortedHandler = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        getSources: async () => {
          abortedGetSourcesCalls += 1;
          return multiDisplaySources;
        },
        consumeDisplayMediaRequest: () => {
          const current = nextIntent;
          nextIntent = { kind: "ambient" };
          return current;
        },
        getFocusedDisplayId: () => "202",
        getPrimaryDisplayId: () => "101",
        onNeedsSourceChoice: (sources) => choiceEvents.push(sources),
      });
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          abortedHandler({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({});
      expect(abortedGetSourcesCalls).toBe(0);
      expect(choiceEvents).toEqual([]);
    });

    test("refuses when window or frame is destroyed or navigated away during lookup", async () => {
      let windowDestroyed = false;
      let frameDestroyed = false;
      let frameUrl = rendererUrl;
      const mainFrame: DisplayMediaFrameLike = {
        get url() {
          return frameUrl;
        },
        isDestroyed: () => frameDestroyed,
      };

      const windowDestroyedMidLookup = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        isWindowDestroyed: () => windowDestroyed,
        getSources: async () => {
          windowDestroyed = true;
          return multiDisplaySources;
        },
        getFocusedDisplayId: () => "202",
        getPrimaryDisplayId: () => "101",
      });
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          windowDestroyedMidLookup({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({});

      windowDestroyed = false;
      const navigatedMidLookup = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        isWindowDestroyed: () => windowDestroyed,
        getSources: async () => {
          frameUrl = "https://evil.example/hijack.html";
          return multiDisplaySources;
        },
        getFocusedDisplayId: () => "202",
        getPrimaryDisplayId: () => "101",
      });
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          navigatedMidLookup({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({});

      frameUrl = rendererUrl;
      const frameDestroyedMidLookup = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        getSources: async () => {
          frameDestroyed = true;
          return multiDisplaySources;
        },
        getFocusedDisplayId: () => "202",
        getPrimaryDisplayId: () => "101",
      });
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          frameDestroyedMidLookup({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({});
    });

    test("denies unauthorized frames, subframes, foreign URLs, destroyed frames, and non-video requests", async () => {
      const mainFrame: DisplayMediaFrameLike = { url: rendererUrl, isDestroyed: () => false };
      const subframe: DisplayMediaFrameLike = { url: rendererUrl, isDestroyed: () => false };
      const foreignMainFrame: DisplayMediaFrameLike = {
        url: "https://evil.example/renderer.html",
        isDestroyed: () => false,
      };
      const destroyedMainFrame: DisplayMediaFrameLike = {
        url: rendererUrl,
        isDestroyed: () => true,
      };

      let getSourcesCalls = 0;
      const getSources = async () => {
        getSourcesCalls += 1;
        return multiDisplaySources;
      };

      const run = (
        activeMain: DisplayMediaFrameLike | null,
        request: Parameters<ReturnType<typeof createDesktopDisplayMediaHandler>>[0],
        windowDestroyed = false,
      ) =>
        new Promise<DisplayMediaStreamsGrant>((resolve) => {
          const handler = createDesktopDisplayMediaHandler({
            getMainFrame: () => activeMain,
            expectedRendererUrl: rendererUrl,
            isWindowDestroyed: () => windowDestroyed,
            getSources,
            getFocusedDisplayId: () => "202",
            getPrimaryDisplayId: () => "101",
          });
          handler(request, resolve);
        });

      expect(await run(mainFrame, { frame: null, videoRequested: true })).toEqual({});
      expect(await run(mainFrame, { frame: subframe, videoRequested: true })).toEqual({});
      expect(
        await run(foreignMainFrame, { frame: foreignMainFrame, videoRequested: true }),
      ).toEqual({});
      expect(
        await run(destroyedMainFrame, { frame: destroyedMainFrame, videoRequested: true }),
      ).toEqual({});
      expect(await run(mainFrame, { frame: mainFrame, videoRequested: false })).toEqual({});
      expect(await run(mainFrame, { frame: mainFrame, videoRequested: true }, true)).toEqual({});
      expect(getSourcesCalls).toBe(0);
    });

    test("denies cleanly when desktopCapturer fails or returns no sources", async () => {
      const mainFrame: DisplayMediaFrameLike = {
        url: rendererUrl,
        isDestroyed: () => false,
      };

      const failingSources = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        getSources: async () => {
          throw new Error("capture unavailable");
        },
        getFocusedDisplayId: () => "101",
      });
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          failingSources({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({});

      const empty = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        getSources: async () => [],
        getFocusedDisplayId: () => "101",
      });
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          empty({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({});
    });

    test("normalizeDisplayMediaPickerSources deduplicates, preserves displayId, trims blank names, and orders screens before windows", () => {
      expect(
        normalizeDisplayMediaPickerSources([
          { id: "window:1:0", name: "  " },
          { id: "screen:1:0", name: "Display 1", display_id: "101" },
          { id: "screen:1:0", name: "Duplicate Display 1", display_id: "101" },
          { id: "window:2:0", name: "Browser" },
          { id: "screen:2:0", name: "", display_id: "202" },
        ]),
      ).toEqual([
        { id: "screen:1:0", name: "Display 1", kind: "screen", displayId: "101" },
        { id: "screen:2:0", name: "Screen", kind: "screen", displayId: "202" },
        { id: "window:1:0", name: "Window", kind: "window" },
        { id: "window:2:0", name: "Browser", kind: "window" },
      ]);
      expect(resolveIntendedDisplayMediaSource([], { focusedDisplayId: "101" })).toBeNull();
    });

    test("isDesktopRendererUrl matches exact page URL when configured and file:// otherwise", () => {
      expect(isDesktopRendererUrl("file:///opt/overseer/renderer.html")).toBe(true);
      expect(isDesktopRendererUrl("https://example.test/renderer.html")).toBe(false);
      expect(
        isDesktopRendererUrl(
          "http://127.0.0.1:5173/renderer.html#call",
          "http://127.0.0.1:5173/renderer.html",
        ),
      ).toBe(true);
      expect(
        isDesktopRendererUrl(
          "http://127.0.0.1:5173/other.html",
          "http://127.0.0.1:5173/renderer.html",
        ),
      ).toBe(false);
    });

    test("enforces macOS Screen Recording OS consent while allowing first-time not-determined prompt via getSources", async () => {
      const mainFrame: DisplayMediaFrameLike = {
        url: rendererUrl,
        isDestroyed: () => false,
      };
      let getSourcesCalls = 0;
      const deniedNotices: string[] = [];

      // Explicitly denied / restricted / unknown fail closed BEFORE calling getSources.
      for (const deniedStatus of ["denied", "restricted", "unknown"]) {
        const deniedHandler = createDesktopDisplayMediaHandler({
          getMainFrame: () => mainFrame,
          expectedRendererUrl: rendererUrl,
          platform: "darwin",
          getScreenAccessStatus: () => deniedStatus,
          getSources: async () => {
            getSourcesCalls += 1;
            return multiDisplaySources;
          },
          getFocusedDisplayId: () => "202",
          onPermissionDenied: (reason) => deniedNotices.push(reason),
        });

        expect(
          await new Promise<DisplayMediaStreamsGrant>((resolve) =>
            deniedHandler({ frame: mainFrame, videoRequested: true }, resolve),
          ),
        ).toEqual({});
      }

      expect(getSourcesCalls).toBe(0);
      expect(deniedNotices).toHaveLength(3);
      expect(deniedNotices[0]).toBe(MACOS_SCREEN_RECORDING_DENIED_REASON);
      expect(deniedNotices[0]).toContain("Screen Recording");
      expect(deniedNotices[0]).toContain("System Settings");

      // First-time `"not-determined"` MUST call getSources so macOS triggers the OS consent
      // prompt, and still deny cleanly if status remains ungranted afterward.
      expect(
        getScreenRecordingAccessState({
          platform: "darwin",
          getScreenAccessStatus: () => "not-determined",
        }),
      ).toBe("prompt");

      let firstPromptStatus = "not-determined";
      let promptGetSourcesCalls = 0;
      const promptDeniedNotices: string[] = [];
      const firstPromptStillDenied = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        platform: "darwin",
        getScreenAccessStatus: () => firstPromptStatus,
        getSources: async () => {
          promptGetSourcesCalls += 1;
          // User dismissed or needs restart -> still not granted.
          return multiDisplaySources;
        },
        getFocusedDisplayId: () => "202",
        onPermissionDenied: (reason) => promptDeniedNotices.push(reason),
      });
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          firstPromptStillDenied({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({});
      expect(promptGetSourcesCalls).toBe(1);
      expect(promptDeniedNotices).toEqual([MACOS_SCREEN_RECORDING_DENIED_REASON]);

      // First-time `"not-determined"` succeeds immediately when macOS transitions to `"granted"` during getSources.
      firstPromptStatus = "not-determined";
      const firstPromptGranted = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        platform: "darwin",
        getScreenAccessStatus: () => firstPromptStatus,
        getSources: async () => {
          promptGetSourcesCalls += 1;
          firstPromptStatus = "granted";
          return multiDisplaySources;
        },
        getFocusedDisplayId: () => "202",
        getPrimaryDisplayId: () => "101",
      });
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          firstPromptGranted({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({
        video: { id: "screen:2:0", name: "External Studio Display", display_id: "202" },
      });
      expect(promptGetSourcesCalls).toBe(2);

      // Missing probe on explicit darwin fails closed; Linux ignores macOS Screen Recording status.
      expect(hasScreenRecordingAccess({ platform: "darwin" })).toBe(false);
      expect(
        hasScreenRecordingAccess({
          platform: "darwin",
          getScreenAccessStatus: () => {
            throw new Error("TCC unavailable");
          },
        }),
      ).toBe(false);
      expect(
        hasScreenRecordingAccess({
          platform: "linux",
          getScreenAccessStatus: () => "denied",
        }),
      ).toBe(true);

      // Granted on macOS proceeds normally.
      const grantedHandler = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        platform: "darwin",
        getScreenAccessStatus: () => "granted",
        getSources: async () => multiDisplaySources,
        getFocusedDisplayId: () => "202",
        getPrimaryDisplayId: () => "101",
      });
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          grantedHandler({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({
        video: { id: "screen:2:0", name: "External Studio Display", display_id: "202" },
      });
    });

    test("surfaces onNeedsSourceChoice on multi-display Linux with empty display_id even when an empty-displayId screen was remembered", async () => {
      const mainFrame: DisplayMediaFrameLike = {
        url: rendererUrl,
        isDestroyed: () => false,
      };
      const linuxMultiDisplay: DisplayMediaSourceLike[] = [
        { id: "window:10:0", name: "Editor", display_id: "" },
        { id: "screen:0:0", name: "Screen 1 (DP-1)", display_id: "" },
        { id: "screen:1:0", name: "Screen 2 (HDMI-1)", display_id: "" },
      ];

      expect(
        resolveIntendedDisplayMediaOutcome(linuxMultiDisplay, {
          focusedDisplayId: "101",
          primaryDisplayId: "101",
        }),
      ).toEqual({ ok: false, reason: "ambiguous-displays" });

      // Remembered screen WITHOUT displayId MUST NOT trust reusable screen:1:0 on multi-display Linux.
      expect(
        resolveIntendedDisplayMediaOutcome(linuxMultiDisplay, {
          preferredSource: {
            sourceId: "screen:1:0",
            kind: "screen",
            name: "Screen 2 (HDMI-1)",
          },
          focusedDisplayId: "101",
          primaryDisplayId: "101",
        }),
      ).toEqual({ ok: false, reason: "ambiguous-displays" });

      // Single-display Linux without displayId still resolves cleanly.
      expect(
        resolveIntendedDisplayMediaOutcome(
          [{ id: "screen:0:0", name: "Entire Screen", display_id: "" }],
          {
            preferredSource: {
              sourceId: "screen:0:0",
              kind: "screen",
              name: "Entire Screen",
            },
          },
        ),
      ).toEqual({
        ok: true,
        source: { id: "screen:0:0", name: "Entire Screen", display_id: "" },
        explicitSwitch: false,
      });

      const choicePrompts: Array<readonly DisplayMediaPickerSource[]> = [];
      const handler = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        platform: "linux",
        getSources: async () => linuxMultiDisplay,
        getPreferredSource: () => ({
          sourceId: "screen:1:0",
          kind: "screen",
          name: "Screen 2 (HDMI-1)",
        }),
        getFocusedDisplayId: () => "101",
        getPrimaryDisplayId: () => "101",
        onNeedsSourceChoice: (sources) => choicePrompts.push(sources),
      });

      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          handler({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({});
      expect(choicePrompts).toEqual([
        [
          { id: "screen:0:0", name: "Screen 1 (DP-1)", kind: "screen" },
          { id: "screen:1:0", name: "Screen 2 (HDMI-1)", kind: "screen" },
          { id: "window:10:0", name: "Editor", kind: "window" },
        ],
      ]);

      // Windows-only refusal must NOT falsely report ambiguous displays.
      const windowsOnlyChoices: Array<readonly DisplayMediaPickerSource[]> = [];
      const windowsOnlyHandler = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        getSources: async () => [{ id: "window:10:0", name: "Private Mail" }],
        onNeedsSourceChoice: (sources) => windowsOnlyChoices.push(sources),
      });
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          windowsOnlyHandler({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({});
      expect(windowsOnlyChoices).toEqual([]);
    });

    test("main-runtime wires deterministic focused-display selection, macOS Screen Recording check, remembered preference, and fenced switch IPC", async () => {
      const main = await Bun.file(new URL("./main-runtime.ts", import.meta.url)).text();
      expect(main).toContain("installDesktopDisplayMediaHandler(session.defaultSession");
      expect(main).toContain("desktopCapturer.getSources(opts)");
      expect(main).toContain('systemPreferences.getMediaAccessStatus("screen")');
      expect(main).toContain("screen.getDisplayNearestPoint(screen.getCursorScreenPoint())");
      expect(main).toContain("screen.getPrimaryDisplay()");
      expect(main).toContain("consumeDisplayMediaRequest:");
      expect(main).toContain("getPreferredSource:");
      expect(main).toContain("onPermissionDenied:");
      expect(main).toContain("onNeedsSourceChoice:");
      expect(main).toContain('window.webContents.ipc.handle("screen-share-list-sources"');
      expect(main).toContain('window.webContents.ipc.handle("screen-share-select-source"');
      expect(main).toContain('window.webContents.ipc.handle("screen-share-prepare-ambient"');
      expect(main).toContain('window.webContents.ipc.handle("screen-share-commit-source"');
      expect(main).toContain('window.webContents.ipc.handle("screen-share-discard-pending-grant"');
      expect(main).toContain('window.webContents.ipc.handle("screen-share-stopped"');
      expect(main).toContain("isWindowDestroyed:");
    });
  });
});
