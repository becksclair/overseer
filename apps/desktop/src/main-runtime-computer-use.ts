import {
  computerUseControlSchema,
  computerUseStateSchema,
  desktopSpeechSchema,
  type ComputerUseControl,
  type DesktopSpeech,
} from "@overseer/protocol";

export const CLIENT_COMPUTER_USE_TYPE = "client.computer-use" as const;
export const CLIENT_DESKTOP_SPEECH_TYPE = "client.desktop-speech" as const;
export const CLIENT_LIVE_VIDEO_STATS_TYPE = "client.live_video.stats" as const;
export const CLIENT_ANALYSIS_SWAP_CANCELLED_TYPE = "client.analysis_swap.cancelled" as const;

export interface ClientAnalysisSwapCancelledMessage {
  type: typeof CLIENT_ANALYSIS_SWAP_CANCELLED_TYPE;
  sessionId: string;
  connectionEpoch: number;
  swapGeneration?: number;
}

const LIVE_VIDEO_DIRECTIONS = new Set(["sendonly", "sendrecv", "recvonly", "inactive", "stopped"]);
const LIVE_VIDEO_MIME_REGEX =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,20}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,40}$/u;

export interface ClientLiveVideoStatsMessage {
  type: typeof CLIENT_LIVE_VIDEO_STATS_TYPE;
  sessionId: string;
  connectionEpoch: number;
  swapGeneration?: number;
  activeSource: "camera" | "screen" | null;
  stats: {
    bytesSent: number;
    framesEncoded: number;
    framesSent: number;
    fps: number | null;
    codec: string | null;
    currentDirection: "sendonly" | "sendrecv" | "recvonly" | "inactive" | "stopped" | null;
  } | null;
}

export type MainControlIdentity = Pick<ComputerUseControl, "sessionId" | "connectionEpoch">;

type ValidationResult<T> = { ok: true; payload: T } | { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function matchesIdentity(
  parsed: MainControlIdentity,
  identity: MainControlIdentity | undefined,
): boolean {
  return (
    identity !== undefined &&
    parsed.sessionId === identity.sessionId &&
    parsed.connectionEpoch === identity.connectionEpoch
  );
}

export function validateClientComputerUseMessage(
  message: unknown,
  context: {
    ownedDesktop: boolean;
    isMainDesktopWindow: boolean;
    identity: MainControlIdentity | undefined;
  },
): ValidationResult<ComputerUseControl> {
  if (!context.ownedDesktop || !context.isMainDesktopWindow)
    return { ok: false, reason: "Computer Use requires the local desktop app." };
  // Pick only protocol fields before strict validation so extra renderer keys are stripped rather
  // than forwarded onto the control socket.
  const parsed = computerUseControlSchema.safeParse(
    isRecord(message)
      ? {
          type: message.type,
          enabled: message.enabled,
          sessionId: message.sessionId,
          connectionEpoch: message.connectionEpoch,
        }
      : message,
  );
  if (!parsed.success || !matchesIdentity(parsed.data, context.identity))
    return { ok: false, reason: "Computer Use toggle is stale" };
  return { ok: true, payload: parsed.data };
}

export function validateClientDesktopSpeechMessage(
  message: unknown,
  identity: MainControlIdentity | undefined,
): ValidationResult<DesktopSpeech> {
  const parsed = desktopSpeechSchema.safeParse(
    isRecord(message)
      ? {
          type: message.type,
          phase: message.phase,
          sessionId: message.sessionId,
          connectionEpoch: message.connectionEpoch,
        }
      : message,
  );
  if (!parsed.success || !matchesIdentity(parsed.data, identity))
    return { ok: false, reason: "speech edge is stale" };
  return { ok: true, payload: parsed.data };
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function validateClientLiveVideoStatsMessage(
  message: unknown,
  identity: MainControlIdentity | undefined,
): ValidationResult<ClientLiveVideoStatsMessage> {
  if (!isRecord(message) || Array.isArray(message) || message.type !== CLIENT_LIVE_VIDEO_STATS_TYPE)
    return { ok: false, reason: "invalid live video stats" };
  const { sessionId, connectionEpoch, swapGeneration, activeSource, stats } = message;
  if (
    typeof sessionId !== "string" ||
    !sessionId ||
    sessionId.length > 128 ||
    typeof connectionEpoch !== "number" ||
    !Number.isInteger(connectionEpoch) ||
    connectionEpoch < 1
  )
    return { ok: false, reason: "live video stats session is invalid" };
  if (
    swapGeneration !== undefined &&
    (typeof swapGeneration !== "number" || !Number.isInteger(swapGeneration) || swapGeneration < 0)
  )
    return { ok: false, reason: "invalid live video swapGeneration" };
  if (!matchesIdentity({ sessionId, connectionEpoch }, identity))
    return { ok: false, reason: "live video stats session is stale" };

  let normalizedSource: "camera" | "screen" | null;
  if (activeSource === "camera" || activeSource === "screen") {
    normalizedSource = activeSource;
  } else if (activeSource === null || activeSource === "none") {
    normalizedSource = null;
  } else {
    return { ok: false, reason: "invalid live video activeSource" };
  }

  if (stats === null) {
    return {
      ok: true,
      payload: {
        type: CLIENT_LIVE_VIDEO_STATS_TYPE,
        sessionId,
        connectionEpoch,
        ...(swapGeneration !== undefined ? { swapGeneration } : {}),
        activeSource: normalizedSource,
        stats: null,
      },
    };
  }

  if (!isRecord(stats) || Array.isArray(stats))
    return { ok: false, reason: "invalid live video stats payload" };
  const { bytesSent, framesEncoded, framesSent, fps, codec, currentDirection } = stats;
  if (
    !isFiniteNonNegative(bytesSent) ||
    !isFiniteNonNegative(framesEncoded) ||
    !isFiniteNonNegative(framesSent) ||
    !(fps === null || isFiniteNonNegative(fps)) ||
    !(
      codec === null ||
      (typeof codec === "string" &&
        codec.length >= 3 &&
        codec.length <= 64 &&
        LIVE_VIDEO_MIME_REGEX.test(codec))
    ) ||
    !(
      currentDirection === null ||
      (typeof currentDirection === "string" && LIVE_VIDEO_DIRECTIONS.has(currentDirection))
    )
  ) {
    return { ok: false, reason: "invalid live video stats payload" };
  }

  return {
    ok: true,
    payload: {
      type: CLIENT_LIVE_VIDEO_STATS_TYPE,
      sessionId,
      connectionEpoch,
      ...(swapGeneration !== undefined ? { swapGeneration } : {}),
      activeSource: normalizedSource,
      stats: {
        bytesSent,
        framesEncoded,
        framesSent,
        fps,
        codec,
        currentDirection: currentDirection as ClientLiveVideoStatsMessage["stats"] extends infer S
          ? S extends { currentDirection: infer D }
            ? D
            : never
          : never,
      },
    },
  };
}

export function validateClientAnalysisSwapCancelledMessage(
  message: unknown,
  identity: MainControlIdentity | undefined,
): ValidationResult<ClientAnalysisSwapCancelledMessage> {
  if (!isRecord(message) || message.type !== CLIENT_ANALYSIS_SWAP_CANCELLED_TYPE)
    return { ok: false, reason: "invalid analysis swap cancellation" };
  const { sessionId, connectionEpoch, swapGeneration } = message;
  if (
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    typeof connectionEpoch !== "number" ||
    !Number.isInteger(connectionEpoch) ||
    connectionEpoch < 1
  )
    return { ok: false, reason: "analysis swap cancellation session is invalid" };
  if (
    swapGeneration !== undefined &&
    (typeof swapGeneration !== "number" || !Number.isInteger(swapGeneration) || swapGeneration < 0)
  )
    return { ok: false, reason: "invalid analysis swap cancellation swapGeneration" };
  if (!matchesIdentity({ sessionId, connectionEpoch }, identity))
    return { ok: false, reason: "analysis swap cancellation session is stale" };
  return {
    ok: true,
    payload: {
      type: CLIENT_ANALYSIS_SWAP_CANCELLED_TYPE,
      sessionId,
      connectionEpoch,
      ...(swapGeneration !== undefined ? { swapGeneration } : {}),
    },
  };
}

export function resolveBubbleCompactFromControlMessage(
  message: unknown,
  context: {
    platform: NodeJS.Platform;
    ownedDesktop: boolean;
    identity: MainControlIdentity | undefined;
  },
): boolean | undefined {
  if ((context.platform !== "darwin" && context.platform !== "linux") || !context.ownedDesktop)
    return undefined;
  const parsed = computerUseStateSchema.safeParse(message);
  if (!parsed.success || !matchesIdentity(parsed.data, context.identity)) return undefined;
  return parsed.data.enabled && parsed.data.available;
}
