import {
  computerUseControlSchema,
  computerUseStateSchema,
  desktopSpeechSchema,
  type ComputerUseControl,
  type DesktopSpeech,
} from "@overseer/protocol";

export const CLIENT_COMPUTER_USE_TYPE = "client.computer-use" as const;
export const CLIENT_DESKTOP_SPEECH_TYPE = "client.desktop-speech" as const;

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
