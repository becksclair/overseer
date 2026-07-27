import { PROTOCOL_VERSION, type CommandEnvelope } from "@overseer/protocol";
import type { VoiceOrbActivity } from "./voice-orb.ts";

export type ControlIdentity = {
  sessionId: string;
  connectionEpoch: number;
};

export type RealtimeResponseState = { active: boolean; pending: boolean };

export function advanceRealtimeResponse(
  state: RealtimeResponseState,
  event: "created" | "tool-output" | "done",
): { state: RealtimeResponseState; requestResponse: boolean } {
  if (event === "created") return { state: { ...state, active: true }, requestResponse: false };
  if (event === "tool-output")
    return state.active
      ? { state: { active: true, pending: true }, requestResponse: false }
      : { state, requestResponse: true };
  return state.pending
    ? { state: { active: false, pending: false }, requestResponse: true }
    : { state: { ...state, active: false }, requestResponse: false };
}

export function createDesktopCommand(
  identity: ControlIdentity,
  type: CommandEnvelope["type"],
  payload: CommandEnvelope["payload"],
  taskId?: string,
): CommandEnvelope {
  return {
    protocolVersion: PROTOCOL_VERSION,
    sessionId: identity.sessionId,
    provider: "openai",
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

export function delegatedInstruction(
  event: Record<string, unknown>,
): { callId: string; instruction: string } | undefined {
  if (
    event.type !== "response.function_call_arguments.done" ||
    event.name !== "delegate_to_operator" ||
    typeof event.call_id !== "string" ||
    typeof event.arguments !== "string"
  )
    return undefined;
  try {
    const value = JSON.parse(event.arguments) as { instruction?: unknown };
    if (typeof value.instruction !== "string" || !value.instruction.trim()) return undefined;
    return { callId: event.call_id, instruction: value.instruction.trim() };
  } catch {
    return undefined;
  }
}

export function operatorCancellation(
  event: Record<string, unknown>,
): { callId: string } | undefined {
  if (
    event.type !== "response.function_call_arguments.done" ||
    event.name !== "cancel_operator_task" ||
    typeof event.call_id !== "string"
  )
    return undefined;
  return { callId: event.call_id };
}
