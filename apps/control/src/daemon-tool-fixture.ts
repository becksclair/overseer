import type { DaemonToolScope } from "./daemon-tool-approvals.ts";

export const scope: DaemonToolScope = {
  sessionId: "voice",
  taskId: "task",
  dispatchId: "dispatch",
  threadGeneration: 1,
  contextEpoch: 1,
  connectionEpoch: 1,
  ownerId: "owner",
};
