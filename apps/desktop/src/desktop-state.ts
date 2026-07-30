import {
  PROTOCOL_VERSION,
  type CommandEnvelope,
  type OwningClientSession,
  type Provider,
} from "@overseer/protocol";
import type { VoiceOrbActivity } from "./voice-orb.ts";

export type ControlIdentity = Pick<OwningClientSession, "sessionId" | "connectionEpoch">;

export function createDesktopCommand(
  identity: ControlIdentity,
  type: CommandEnvelope["type"],
  payload: CommandEnvelope["payload"],
  taskId?: string,
  provider: Provider = "openai",
): CommandEnvelope {
  return {
    protocolVersion: PROTOCOL_VERSION,
    sessionId: identity.sessionId,
    provider,
    connectionEpoch: identity.connectionEpoch,
    eventId: crypto.randomUUID(),
    commandId: crypto.randomUUID(),
    ...(taskId ? { taskId } : {}),
    source: "desktop",
    ingestionPolicy: "eligible",
    createdAt: new Date().toISOString(),
    type,
    payload,
  } as CommandEnvelope;
}

export function activityForRealtimeEvent(
  type: string,
  current: VoiceOrbActivity,
): VoiceOrbActivity {
  if (type === "output_audio_buffer.started") return "speaking";
  if (
    type === "output_audio_buffer.stopped" ||
    type === "response.done" ||
    type === "input_audio_buffer.speech_started"
  )
    return "listening";
  if (type === "response.created" || type === "response.output_item.added") return "thinking";
  return current;
}
