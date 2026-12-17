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
 * Microphone and camera access go to the desktop window's own page and nowhere else. A request
 * that says which devices it wants (`mediaTypes`) may ask only for audio and video.
 */
export function permitsDesktopMedia(
  windowWebContentsId: number,
  requesterWebContentsId: number | undefined,
  permission: string,
  requestingUrl: string,
  mediaTypes?: readonly string[],
): boolean {
  return (
    requesterWebContentsId === windowWebContentsId &&
    permission === "media" &&
    requestingUrl.startsWith("file://") &&
    (mediaTypes === undefined ||
      (mediaTypes.length > 0 &&
        mediaTypes.every((mediaType) => mediaType === "audio" || mediaType === "video")))
  );
}

export function isCurrentControlRecord<T>(current: T | undefined, closing: T): boolean {
  return current === closing;
}
