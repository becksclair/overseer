import { settingsCapabilitiesSchema } from "@overseer/protocol";
import { DEFAULT_GEMINI_LIVE_MODEL } from "./gemini-main-host.ts";

export type VoiceProviderConfiguration =
  | { provider: "openai"; available: true }
  | { provider: "gemini"; available: false; reason: string }
  | { provider: "gemini"; available: true; apiKey: string; model: string };

export type GeminiProviderConfiguration =
  | { available: false; reason: string }
  | { available: true; apiKey: string; model: string };

export function resolveGeminiProviderConfiguration(
  environment: NodeJS.ProcessEnv,
): GeminiProviderConfiguration {
  const apiKey = environment.GEMINI_API_KEY ?? environment.GOOGLE_GENERATIVE_AI_API_KEY;
  if (!apiKey) return { available: false, reason: "Gemini API key is absent" };
  const model = environment.OVERSEER_GEMINI_MODEL ?? DEFAULT_GEMINI_LIVE_MODEL;
  if (model !== DEFAULT_GEMINI_LIVE_MODEL)
    return { available: false, reason: "Gemini Live model is unsupported" };
  return { available: true, apiKey, model };
}

export function resolveVoiceProviderConfiguration(
  environment: NodeJS.ProcessEnv,
): VoiceProviderConfiguration {
  const provider = environment.OVERSEER_VOICE_PROVIDER ?? "openai";
  if (provider !== "openai" && provider !== "gemini")
    throw new Error("OVERSEER_VOICE_PROVIDER must be openai or gemini");
  if (provider === "openai") return { provider, available: true };
  const configuration = resolveGeminiProviderConfiguration(environment);
  return { provider, ...configuration };
}

export type PublicVoiceProvider =
  | { provider: "openai"; available: true }
  | { provider: "gemini"; available: true; model: string }
  | { provider: "gemini"; available: false; reason: string };

/**
 * A desktop configured for Gemini uses it only when overseerd lists Gemini among its realtime
 * providers; otherwise Gemini is reported unavailable rather than silently replaced by OpenAI.
 */
export function requireDaemonGemini(
  configuration: PublicVoiceProvider,
  capabilities: { available: true; body: unknown } | { available: false; reason: string },
): PublicVoiceProvider {
  if (configuration.provider !== "gemini" || !configuration.available) return configuration;
  if (!capabilities.available)
    return { provider: "gemini", available: false, reason: capabilities.reason };
  const parsed = settingsCapabilitiesSchema.safeParse(capabilities.body);
  if (parsed.success && parsed.data.realtime.providers.some((name) => name === "gemini"))
    return configuration;
  return {
    provider: "gemini",
    available: false,
    reason: "Gemini voice is turned off on overseerd (set OVERSEER_ENABLE_GEMINI=1 to turn it on)",
  };
}

/**
 * Checks whether a frame or requesting URL belongs to the desktop renderer page.
 * When `expectedRendererUrl` is provided, requires an exact page match (ignoring query/hash);
 * otherwise accepts only `file://` URLs.
 */
export function isDesktopRendererUrl(
  requestingUrl: string | undefined,
  expectedRendererUrl?: string,
): boolean {
  if (typeof requestingUrl !== "string" || !requestingUrl) return false;
  if (expectedRendererUrl !== undefined) {
    return requestingUrl.split(/[?#]/, 1)[0] === expectedRendererUrl.split(/[?#]/, 1)[0];
  }
  return requestingUrl.startsWith("file://");
}

/**
 * Microphone, camera, and view-only display capture access go to the desktop window's own page and
 * nowhere else. A `media` request that lists `mediaTypes` may ask only for audio and video; a
 * `display-capture` request may ask only for video (never display/system audio).
 */
export function permitsDesktopMedia(
  windowWebContentsId: number,
  requesterWebContentsId: number | undefined,
  permission: string,
  requestingUrl: string,
  mediaTypes?: readonly string[],
): boolean {
  if (requesterWebContentsId !== windowWebContentsId || !isDesktopRendererUrl(requestingUrl)) {
    return false;
  }
  if (permission === "display-capture") {
    return (
      mediaTypes === undefined ||
      (mediaTypes.length > 0 && mediaTypes.every((mediaType) => mediaType === "video"))
    );
  }
  return (
    permission === "media" &&
    (mediaTypes === undefined ||
      (mediaTypes.length > 0 &&
        mediaTypes.every((mediaType) => mediaType === "audio" || mediaType === "video")))
  );
}

export interface DisplayMediaFrameLike {
  readonly url: string;
  readonly isDestroyed?: () => boolean;
}

export interface DisplayMediaRequestLike {
  readonly frame: DisplayMediaFrameLike | null;
  readonly securityOrigin?: string;
  readonly videoRequested?: boolean;
  readonly audioRequested?: boolean;
  readonly userGesture?: boolean;
}

export interface DisplayMediaSourceLike {
  readonly id: string;
  readonly name: string;
}

export interface DisplayMediaStreamsGrant {
  video?: DisplayMediaSourceLike;
}

export interface DisplayMediaSessionLike {
  setDisplayMediaRequestHandler?: (
    handler:
      | ((
          request: DisplayMediaRequestLike,
          callback: (streams: DisplayMediaStreamsGrant) => void,
        ) => void)
      | null,
    opts?: { useSystemPicker: boolean },
  ) => void;
}

export interface DesktopDisplayMediaHandlerOptions {
  getMainFrame: () => DisplayMediaFrameLike | null | undefined;
  expectedRendererUrl?: string;
  getSources?: (options: {
    types: Array<"screen" | "window">;
  }) => Promise<readonly DisplayMediaSourceLike[]>;
}

/**
 * Builds the Electron `setDisplayMediaRequestHandler` fallback callback fenced strictly to the
 * desktop window's main frame and renderer URL. Always grants view-only video (never audio).
 */
export function createDesktopDisplayMediaHandler(options: DesktopDisplayMediaHandlerOptions) {
  return (
    request: DisplayMediaRequestLike,
    callback: (streams: DisplayMediaStreamsGrant) => void,
  ): void => {
    const respond = (streams: DisplayMediaStreamsGrant) => {
      try {
        callback(streams);
      } catch {
        // Electron throws if the requesting frame was destroyed before the callback ran.
      }
    };

    const mainFrame = options.getMainFrame();
    const frame = request.frame;
    if (
      !frame ||
      !mainFrame ||
      frame !== mainFrame ||
      frame.isDestroyed?.() === true ||
      !isDesktopRendererUrl(frame.url, options.expectedRendererUrl) ||
      request.videoRequested === false
    ) {
      respond({});
      return;
    }

    if (typeof options.getSources !== "function") {
      respond({});
      return;
    }

    void options
      .getSources({ types: ["screen", "window"] })
      .then((sources) => {
        if (frame.isDestroyed?.() === true || options.getMainFrame() !== frame) {
          respond({});
          return;
        }
        const chosen = sources.find((source) => source.id.startsWith("screen:")) ?? sources[0];
        if (!chosen) {
          respond({});
          return;
        }
        // View-only screen share: omit audio unconditionally (never loopback audio).
        respond({ video: chosen });
      })
      .catch(() => {
        respond({});
      });
  };
}

/**
 * Installs `setDisplayMediaRequestHandler(..., { useSystemPicker: true })` when supported by the
 * Electron session, degrading gracefully in mocks or runtimes without display-media support.
 */
export function installDesktopDisplayMediaHandler(
  targetSession: DisplayMediaSessionLike | null | undefined,
  options: DesktopDisplayMediaHandlerOptions,
): boolean {
  if (typeof targetSession?.setDisplayMediaRequestHandler !== "function") return false;
  const handler = createDesktopDisplayMediaHandler(options);
  targetSession.setDisplayMediaRequestHandler(handler, { useSystemPicker: true });
  return true;
}

export function isCurrentControlRecord<T>(current: T | undefined, closing: T): boolean {
  return current === closing;
}
