import {
  PROTOCOL_VERSION,
  type CommandEnvelope,
  type OwningClientSession,
  type Provider,
} from "@overseer/protocol";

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
