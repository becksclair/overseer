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

export type DisplayMediaSourceKind = "screen" | "window";

export interface DisplayMediaSourceLike {
  readonly id: string;
  readonly name: string;
  readonly display_id?: string;
}

export interface DisplayMediaPickerSource {
  readonly id: string;
  readonly name: string;
  readonly kind: DisplayMediaSourceKind;
  readonly displayId?: string;
}

export interface DisplayMediaSourcePreference {
  readonly sourceId: string;
  readonly displayId?: string;
  readonly kind: DisplayMediaSourceKind;
  readonly name?: string;
}

export function displayMediaSourceKind(id: string): DisplayMediaSourceKind {
  return id.startsWith("screen:") ? "screen" : "window";
}

function normalizedDisplayId(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Converts a single Electron `desktopCapturer` source into a normalized descriptor for UI display
 * and preference persistence.
 */
export function toDisplayMediaPickerSource(
  source: DisplayMediaSourceLike,
): DisplayMediaPickerSource {
  const kind = displayMediaSourceKind(source.id);
  const trimmed = typeof source.name === "string" ? source.name.trim() : "";
  const displayId = normalizedDisplayId(source.display_id);
  return {
    id: source.id,
    name: trimmed || (kind === "screen" ? "Screen" : "Window"),
    kind,
    ...(displayId ? { displayId } : {}),
  };
}

/**
 * Normalizes Electron `desktopCapturer` sources for the optional in-app switcher:
 * deduplicates by ID, trims empty names to a sensible kind label, and lists screens before windows.
 */
export function normalizeDisplayMediaPickerSources(
  sources: readonly DisplayMediaSourceLike[],
): DisplayMediaPickerSource[] {
  const seen = new Set<string>();
  const screens: DisplayMediaPickerSource[] = [];
  const windows: DisplayMediaPickerSource[] = [];
  for (const source of sources) {
    if (typeof source.id !== "string" || !source.id || seen.has(source.id)) continue;
    seen.add(source.id);
    const normalized = toDisplayMediaPickerSource(source);
    if (normalized.kind === "screen") screens.push(normalized);
    else windows.push(normalized);
  }
  return [...screens, ...windows];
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

export const MACOS_SCREEN_RECORDING_DENIED_REASON =
  "Overseer needs Screen Recording permission. Enable Screen Recording for Overseer in macOS System Settings › Privacy & Security › Screen Recording, then try again.";

export type ScreenRecordingAccessState = "granted" | "prompt" | "denied";

/**
 * Resolves macOS Screen Recording TCC access state:
 * - Non-macOS platforms do not use macOS TCC (`"granted"`).
 * - `"granted"` allows immediate capture.
 * - `"not-determined"` (`"prompt"`) allows calling `desktopCapturer.getSources(...)` so macOS
 *   can display the first-time Screen Recording prompt and register Overseer in System Settings;
 *   callers must re-check `hasScreenRecordingAccess` afterward before granting capture.
 * - `"denied"`, `"restricted"`, missing status callbacks, or errors fail closed (`"denied"`).
 */
export function getScreenRecordingAccessState(options: {
  platform?: NodeJS.Platform;
  getScreenAccessStatus?: () => string;
}): ScreenRecordingAccessState {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return "granted";
  if (typeof options.getScreenAccessStatus !== "function") {
    return options.platform !== "darwin" ? "granted" : "denied";
  }
  try {
    const status = options.getScreenAccessStatus();
    if (status === "granted") return "granted";
    if (status === "not-determined") return "prompt";
    return "denied";
  } catch {
    return "denied";
  }
}

/**
 * Returns true only when Screen Recording OS consent is actively granted (or on non-macOS).
 */
export function hasScreenRecordingAccess(options: {
  platform?: NodeJS.Platform;
  getScreenAccessStatus?: () => string;
}): boolean {
  return getScreenRecordingAccessState(options) === "granted";
}

export type DisplayMediaRequestIntent =
  | { readonly kind: "ambient" }
  | { readonly kind: "explicit"; readonly sourceId: string }
  | { readonly kind: "aborted-explicit" };

export interface DisplayMediaResolutionResult {
  readonly source: DisplayMediaSourceLike;
  readonly explicitSwitch: boolean;
}

export type DisplayMediaResolutionFailureReason =
  | "no-sources"
  | "requested-source-unavailable"
  | "no-screen-sources"
  | "ambiguous-displays";

export type DisplayMediaResolutionOutcome =
  | {
      readonly ok: true;
      readonly source: DisplayMediaSourceLike;
      readonly explicitSwitch: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: DisplayMediaResolutionFailureReason;
    };

/**
 * Deterministically selects the intended display-capture source from a fresh `desktopCapturer`
 * list and reports why resolution failed when no unambiguous source can be chosen:
 * 1. Explicit one-shot switch target (from the optional "Switch source" picker) — must match a
 *    fresh source ID or fail closed (`requested-source-unavailable`).
 * 2. Remembered user preference: for screens with a `displayId`, match `display_id` first (and
 *    never match an exact `sourceId` whose non-empty `display_id` disagrees); fall through if the
 *    remembered display/window is no longer present.
 * 3. Display currently in focus (cursor display `display_id`), screen sources only.
 * 4. Primary display (`display_id`), screen sources only.
 * 5. Sole screen source when only one screen exists and lacks `display_id`.
 * Never falls back to an arbitrary window `sources[0]` or an unmatched multi-display `sources[0]`.
 */
export function resolveIntendedDisplayMediaOutcome(
  sources: readonly DisplayMediaSourceLike[],
  options: {
    requestedSourceId?: string | null;
    preferredSource?: DisplayMediaSourcePreference | null;
    focusedDisplayId?: string | null;
    primaryDisplayId?: string | null;
  } = {},
): DisplayMediaResolutionOutcome {
  const sourceById = new Map<string, DisplayMediaSourceLike>();
  const screenSources: DisplayMediaSourceLike[] = [];
  for (const source of sources) {
    if (typeof source.id !== "string" || !source.id || sourceById.has(source.id)) continue;
    sourceById.set(source.id, source);
    if (displayMediaSourceKind(source.id) === "screen") {
      screenSources.push(source);
    }
  }
  if (sourceById.size === 0) return { ok: false, reason: "no-sources" };

  // 1. Explicit switch request: strictly validate against fresh sources (fail closed if spoofed/stale).
  if (options.requestedSourceId !== undefined && options.requestedSourceId !== null) {
    const requested =
      typeof options.requestedSourceId === "string" && options.requestedSourceId.length > 0
        ? sourceById.get(options.requestedSourceId)
        : undefined;
    return requested
      ? { ok: true, source: requested, explicitSwitch: true }
      : { ok: false, reason: "requested-source-unavailable" };
  }

  // 2. Remembered user preference when still present in fresh sources.
  const preferred = options.preferredSource;
  if (preferred) {
    if (preferred.kind === "screen") {
      const preferredDisplayId = normalizedDisplayId(preferred.displayId);
      if (preferredDisplayId) {
        const displayMatch = screenSources.find(
          (candidate) => normalizedDisplayId(candidate.display_id) === preferredDisplayId,
        );
        if (displayMatch) {
          return { ok: true, source: displayMatch, explicitSwitch: false };
        }
      } else if (screenSources.length === 1) {
        // Without a display_id, only trust reusable screen:N:0 IDs when a single screen exists.
        // On multi-display setups (e.g. Linux with empty display_id), fall through so we never
        // silently capture a different monitor after display reindexing.
        const exactPreferred = sourceById.get(preferred.sourceId);
        if (exactPreferred && displayMediaSourceKind(exactPreferred.id) === "screen") {
          return { ok: true, source: exactPreferred, explicitSwitch: false };
        }
      }
    } else {
      const exactPreferred = sourceById.get(preferred.sourceId);
      if (exactPreferred && displayMediaSourceKind(exactPreferred.id) === "window") {
        return { ok: true, source: exactPreferred, explicitSwitch: false };
      }
    }
  }

  // No screen sources available: refuse safely rather than silently sharing an arbitrary window.
  if (screenSources.length === 0) return { ok: false, reason: "no-screen-sources" };

  // 3. Display currently in focus (cursor display).
  const focusedId = normalizedDisplayId(options.focusedDisplayId ?? undefined);
  if (focusedId) {
    const focusedMatch = screenSources.find(
      (candidate) => normalizedDisplayId(candidate.display_id) === focusedId,
    );
    if (focusedMatch) {
      return { ok: true, source: focusedMatch, explicitSwitch: false };
    }
  }

  // 4. Primary display fallback.
  const primaryId = normalizedDisplayId(options.primaryDisplayId ?? undefined);
  if (primaryId) {
    const primaryMatch = screenSources.find(
      (candidate) => normalizedDisplayId(candidate.display_id) === primaryId,
    );
    if (primaryMatch) {
      return { ok: true, source: primaryMatch, explicitSwitch: false };
    }
  }

  // 5. Sole screen source when only one display exists (e.g. single-monitor Linux without display_id).
  if (screenSources.length === 1) {
    return { ok: true, source: screenSources[0]!, explicitSwitch: false };
  }

  return { ok: false, reason: "ambiguous-displays" };
}

export function resolveIntendedDisplayMediaSource(
  sources: readonly DisplayMediaSourceLike[],
  options: {
    requestedSourceId?: string | null;
    preferredSource?: DisplayMediaSourcePreference | null;
    focusedDisplayId?: string | null;
    primaryDisplayId?: string | null;
  } = {},
): DisplayMediaResolutionResult | null {
  const outcome = resolveIntendedDisplayMediaOutcome(sources, options);
  return outcome.ok ? { source: outcome.source, explicitSwitch: outcome.explicitSwitch } : null;
}

export interface DesktopDisplayMediaHandlerOptions {
  getMainFrame: () => DisplayMediaFrameLike | null | undefined;
  expectedRendererUrl?: string;
  isWindowDestroyed?: () => boolean;
  platform?: NodeJS.Platform;
  /** Returns `systemPreferences.getMediaAccessStatus("screen")` on macOS. */
  getScreenAccessStatus?: () => string;
  getSources?: (options: {
    types: Array<"screen" | "window">;
  }) => Promise<readonly DisplayMediaSourceLike[]>;
  /** Consumes an explicit one-shot source ID selected from the optional "Switch source" picker. */
  consumeRequestedSourceId?: () => string | null | undefined;
  /**
   * Consumes the pending request intent (`ambient`, `explicit`, or `aborted-explicit`).
   * When provided, takes precedence over `consumeRequestedSourceId` so a cleared/expired explicit
   * switch fails closed rather than silently falling back to ambient selection.
   */
  consumeDisplayMediaRequest?: () => DisplayMediaRequestIntent;
  /** Reads the user's remembered preferred display/window for one-step ambient sharing. */
  getPreferredSource?: () => DisplayMediaSourcePreference | null | undefined;
  /** Returns `String(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id)`. */
  getFocusedDisplayId?: () => string | null | undefined;
  /** Returns `String(screen.getPrimaryDisplay().id)`. */
  getPrimaryDisplayId?: () => string | null | undefined;
  /** Invoked when a source is validated and granted (for active-source UI + preference persistence). */
  onSourceGranted?: (
    source: DisplayMediaPickerSource,
    details: { explicitSwitch: boolean },
  ) => void;
  /** Invoked when macOS Screen Recording OS consent is not granted. */
  onPermissionDenied?: (reason: string) => void;
  /** Invoked when ambient selection cannot disambiguate multiple screens (e.g. Linux empty display_id). */
  onNeedsSourceChoice?: (sources: readonly DisplayMediaPickerSource[]) => void;
}

/**
 * Builds the Electron `setDisplayMediaRequestHandler` callback fenced strictly to the desktop
 * window's main frame and renderer URL. Enforces macOS Screen Recording OS consent, resolves
 * one-step ambient sharing deterministically to the remembered preference, focused display, or
 * primary display (never arbitrary `sources[0]`), prompts the in-app chooser on multi-display
 * ambiguity, and always grants view-only video (never audio).
 */
export function createDesktopDisplayMediaHandler(options: DesktopDisplayMediaHandlerOptions) {
  return (
    request: DisplayMediaRequestLike,
    callback: (streams: DisplayMediaStreamsGrant) => void,
  ): void => {
    let settled = false;
    const respond = (streams: DisplayMediaStreamsGrant) => {
      if (settled) return;
      settled = true;
      try {
        callback(streams);
      } catch {
        // Electron throws if the requesting frame was destroyed before the callback ran.
      }
    };

    const isAuthorizedFrame = (
      frame: DisplayMediaFrameLike | null,
    ): frame is DisplayMediaFrameLike => {
      if (options.isWindowDestroyed?.() === true) return false;
      const mainFrame = options.getMainFrame();
      return Boolean(
        frame &&
        mainFrame &&
        frame === mainFrame &&
        frame.isDestroyed?.() !== true &&
        isDesktopRendererUrl(frame.url, options.expectedRendererUrl),
      );
    };

    const frame = request.frame;
    if (!isAuthorizedFrame(frame) || request.videoRequested === false) {
      respond({});
      return;
    }

    if (typeof options.getSources !== "function") {
      respond({});
      return;
    }

    const consumeIntent = (): DisplayMediaRequestIntent => {
      if (typeof options.consumeDisplayMediaRequest === "function") {
        return options.consumeDisplayMediaRequest();
      }
      const requested = options.consumeRequestedSourceId?.();
      if (requested !== undefined && requested !== null) {
        return { kind: "explicit", sourceId: requested };
      }
      return { kind: "ambient" };
    };

    const notifyDenied = () => {
      try {
        options.onPermissionDenied?.(MACOS_SCREEN_RECORDING_DENIED_REASON);
      } catch {
        // Observer failure must not prevent failing closed.
      }
    };

    const accessState = getScreenRecordingAccessState({
      platform: options.platform,
      getScreenAccessStatus: options.getScreenAccessStatus,
    });
    if (accessState === "denied") {
      consumeIntent();
      notifyDenied();
      respond({});
      return;
    }

    const intent = consumeIntent();
    if (intent.kind === "aborted-explicit") {
      respond({});
      return;
    }

    const requestedSourceId = intent.kind === "explicit" ? intent.sourceId : null;
    const preferredSource = options.getPreferredSource?.();

    void options
      .getSources({ types: ["screen", "window"] })
      .then((sources) => {
        if (!isAuthorizedFrame(frame)) {
          respond({});
          return;
        }
        // On macOS, a first-time `"not-determined"` state was allowed to call `getSources` so
        // the OS can show the Screen Recording prompt; require `"granted"` before sharing.
        if (
          !hasScreenRecordingAccess({
            platform: options.platform,
            getScreenAccessStatus: options.getScreenAccessStatus,
          })
        ) {
          notifyDenied();
          respond({});
          return;
        }
        if (sources.length === 0) {
          respond({});
          return;
        }
        const resolved = resolveIntendedDisplayMediaOutcome(sources, {
          requestedSourceId,
          preferredSource,
          focusedDisplayId: options.getFocusedDisplayId?.(),
          primaryDisplayId: options.getPrimaryDisplayId?.(),
        });
        if (!resolved.ok) {
          if (resolved.reason === "ambiguous-displays" && isAuthorizedFrame(frame)) {
            const normalized = normalizeDisplayMediaPickerSources(sources);
            if (normalized.length > 0) {
              try {
                options.onNeedsSourceChoice?.(normalized);
              } catch {
                // Observer failure must not prevent failing closed.
              }
            }
          }
          respond({});
          return;
        }
        if (!isAuthorizedFrame(frame)) {
          respond({});
          return;
        }
        const pickerSource = toDisplayMediaPickerSource(resolved.source);
        try {
          options.onSourceGranted?.(pickerSource, { explicitSwitch: resolved.explicitSwitch });
        } catch {
          // Observer failure must not prevent granting the validated video stream.
        }
        // View-only screen share: omit audio unconditionally (never loopback audio).
        respond({ video: resolved.source });
      })
      .catch(() => {
        if (
          isAuthorizedFrame(frame) &&
          !hasScreenRecordingAccess({
            platform: options.platform,
            getScreenAccessStatus: options.getScreenAccessStatus,
          })
        ) {
          notifyDenied();
        }
        respond({});
      });
  };
}

/**
 * Installs `setDisplayMediaRequestHandler(handler)` without forcing `{ useSystemPicker: true }`
 * so one-step ambient sharing resolves deterministically to the user's intended display without an
 * interrupting OS prompt on every toggle, while degrading gracefully in runtimes without the hook.
 */
export function installDesktopDisplayMediaHandler(
  targetSession: DisplayMediaSessionLike | null | undefined,
  options: DesktopDisplayMediaHandlerOptions,
): boolean {
  if (typeof targetSession?.setDisplayMediaRequestHandler !== "function") return false;
  const handler = createDesktopDisplayMediaHandler(options);
  targetSession.setDisplayMediaRequestHandler(handler);
  return true;
}

export function isCurrentControlRecord<T>(current: T | undefined, closing: T): boolean {
  return current === closing;
}
