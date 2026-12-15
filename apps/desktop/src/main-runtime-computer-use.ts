export const CLIENT_COMPUTER_USE_TYPE = "client.computer-use" as const;
export const CLIENT_DESKTOP_SPEECH_TYPE = "client.desktop-speech" as const;

export type MainControlIdentity = {
  sessionId: string;
  connectionEpoch: number;
};

export type ValidatedClientComputerUseMessage = {
  type: typeof CLIENT_COMPUTER_USE_TYPE;
  enabled: boolean;
  sessionId: string;
  connectionEpoch: number;
};

export type ValidatedClientDesktopSpeechMessage = {
  type: typeof CLIENT_DESKTOP_SPEECH_TYPE;
  phase: "start" | "end";
  sessionId: string;
  connectionEpoch: number;
};

type ValidationResult<T> = { ok: true; payload: T } | { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function matchesIdentity(
  message: Record<string, unknown>,
  identity: MainControlIdentity | undefined,
): identity is MainControlIdentity {
  return (
    identity !== undefined &&
    typeof message.sessionId === "string" &&
    message.sessionId.length > 0 &&
    message.sessionId === identity.sessionId &&
    typeof message.connectionEpoch === "number" &&
    Number.isInteger(message.connectionEpoch) &&
    message.connectionEpoch >= 1 &&
    message.connectionEpoch === identity.connectionEpoch
  );
}

export function validateClientComputerUseMessage(
  message: unknown,
  context: {
    ownedDesktop: boolean;
    isMainDesktopWindow: boolean;
    identity: MainControlIdentity | undefined;
  },
): ValidationResult<ValidatedClientComputerUseMessage> {
  if (!context.ownedDesktop || !context.isMainDesktopWindow)
    return { ok: false, reason: "Computer Use requires the local desktop app." };
  if (
    !isRecord(message) ||
    message.type !== CLIENT_COMPUTER_USE_TYPE ||
    typeof message.enabled !== "boolean" ||
    !matchesIdentity(message, context.identity)
  )
    return { ok: false, reason: "Computer Use toggle is stale" };
  return {
    ok: true,
    payload: {
      type: CLIENT_COMPUTER_USE_TYPE,
      enabled: message.enabled,
      sessionId: context.identity.sessionId,
      connectionEpoch: context.identity.connectionEpoch,
    },
  };
}

export function validateClientDesktopSpeechMessage(
  message: unknown,
  identity: MainControlIdentity | undefined,
): ValidationResult<ValidatedClientDesktopSpeechMessage> {
  if (
    !isRecord(message) ||
    message.type !== CLIENT_DESKTOP_SPEECH_TYPE ||
    (message.phase !== "start" && message.phase !== "end") ||
    !matchesIdentity(message, identity)
  )
    return { ok: false, reason: "speech edge is stale" };
  return {
    ok: true,
    payload: {
      type: CLIENT_DESKTOP_SPEECH_TYPE,
      phase: message.phase,
      sessionId: identity.sessionId,
      connectionEpoch: identity.connectionEpoch,
    },
  };
}
