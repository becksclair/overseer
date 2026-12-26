import {
  PROTOCOL_VERSION,
  type CommandEnvelope,
  type OwningClientSession,
} from "@overseer/protocol";

export type ControlIdentity = Pick<
  OwningClientSession,
  "sessionId" | "connectionEpoch" | "provider"
>;

export function createDesktopCommand(
  identity: ControlIdentity,
  type: CommandEnvelope["type"],
  payload: CommandEnvelope["payload"],
  taskId?: string,
  commandId: string = crypto.randomUUID(),
): CommandEnvelope {
  return {
    protocolVersion: PROTOCOL_VERSION,
    sessionId: identity.sessionId,
    provider: identity.provider,
    connectionEpoch: identity.connectionEpoch,
    eventId: crypto.randomUUID(),
    commandId,
    ...(taskId ? { taskId } : {}),
    source: "desktop",
    ingestionPolicy: "eligible",
    createdAt: new Date().toISOString(),
    type,
    payload,
  } as CommandEnvelope;
}
