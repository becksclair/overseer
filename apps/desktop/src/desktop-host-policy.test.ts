import { describe, expect, test } from "bun:test";
import { geminiEnabled, SETTINGS_CAPABILITIES_BASE } from "@overseer/protocol";
import {
  createDesktopDisplayMediaHandler,
  installDesktopDisplayMediaHandler,
  isCurrentControlRecord,
  isDesktopRendererUrl,
  permitsDesktopMedia,
  requireDaemonGemini,
  resolveGeminiProviderConfiguration,
  type DisplayMediaFrameLike,
  type DisplayMediaSourceLike,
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

    test("installs with useSystemPicker: true and degrades gracefully when session lacks the hook", () => {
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
      expect(registeredOpts).toEqual({ useSystemPicker: true });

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

    test("grants view-only screen source to the desktop main frame and never includes audio", async () => {
      const mainFrame: DisplayMediaFrameLike = {
        url: `${rendererUrl}?theme=dark`,
        isDestroyed: () => false,
      };
      const sourceCalls: Array<{ types: Array<"screen" | "window"> }> = [];
      const sources: DisplayMediaSourceLike[] = [
        { id: "window:10:0", name: "Editor" },
        { id: "screen:1:0", name: "Entire Screen" },
      ];
      const handler = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        getSources: async (opts) => {
          sourceCalls.push(opts);
          return sources;
        },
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
      expect(granted).toEqual({ video: { id: "screen:1:0", name: "Entire Screen" } });
      expect("audio" in granted).toBe(false);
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
        return [{ id: "screen:1:0", name: "Screen" }];
      };

      const run = (
        activeMain: DisplayMediaFrameLike | null,
        request: Parameters<ReturnType<typeof createDesktopDisplayMediaHandler>>[0],
      ) =>
        new Promise<DisplayMediaStreamsGrant>((resolve) => {
          const handler = createDesktopDisplayMediaHandler({
            getMainFrame: () => activeMain,
            expectedRendererUrl: rendererUrl,
            getSources,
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
      expect(getSourcesCalls).toBe(0);
    });

    test("denies cleanly when desktopCapturer fails, returns no sources, or frame is destroyed mid-lookup", async () => {
      let destroyed = false;
      const mainFrame: DisplayMediaFrameLike = {
        url: rendererUrl,
        isDestroyed: () => destroyed,
      };

      const failing = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        getSources: async () => {
          throw new Error("capture unavailable");
        },
      });
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          failing({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({});

      const empty = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        getSources: async () => [],
      });
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          empty({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({});

      const midDestroy = createDesktopDisplayMediaHandler({
        getMainFrame: () => mainFrame,
        expectedRendererUrl: rendererUrl,
        getSources: async () => {
          destroyed = true;
          return [{ id: "screen:1:0", name: "Screen" }];
        },
      });
      expect(
        await new Promise<DisplayMediaStreamsGrant>((resolve) =>
          midDestroy({ frame: mainFrame, videoRequested: true }, resolve),
        ),
      ).toEqual({});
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

    test("main-runtime registers installDesktopDisplayMediaHandler on session.defaultSession", async () => {
      const main = await Bun.file(new URL("./main-runtime.ts", import.meta.url)).text();
      expect(main).toContain("installDesktopDisplayMediaHandler(session.defaultSession");
      expect(main).toContain("desktopCapturer.getSources(opts)");
    });
  });
});
