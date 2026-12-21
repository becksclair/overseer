import { z } from "zod";

export const workNodeKindSchema = z.enum([
  "session",
  "foreground_task",
  "subagent",
  "coding_thread",
  "routine_run",
  "phone_errand",
  "approval",
  "draft",
  "node_repl",
]);

export const workNodeOwnershipSchema = z.enum(["foreground", "background"]);

export const workNodeStateSchema = z.enum([
  "idle",
  "pending",
  "running",
  "waiting",
  "blocked",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export const workGraphNodeSchema = z
  .object({
    id: z.string().min(1),
    parentId: z.string().nullable(),
    kind: workNodeKindSchema,
    label: z.string(),
    ownership: workNodeOwnershipSchema,
    state: workNodeStateSchema,
    waitingReason: z.string().optional(),
    startedAt: z.string().optional(),
    updatedAt: z.string(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const workGraphSummarySchema = z
  .object({
    totalNodes: z.number().int().nonnegative(),
    activeCount: z.number().int().nonnegative(),
    waitingCount: z.number().int().nonnegative(),
    backgroundCount: z.number().int().nonnegative(),
    foregroundTaskId: z.string().nullable(),
  })
  .strict();

export const workGraphSnapshotSchema = z
  .object({
    sessionId: z.string().min(1),
    threadGeneration: z.number().int().positive().nullable(),
    revision: z.number().int().nonnegative(),
    generatedAt: z.string(),
    nodes: z.array(workGraphNodeSchema),
    summary: workGraphSummarySchema,
  })
  .strict();

export const workGraphChangedControlMessageSchema = z
  .object({
    type: z.literal("WorkGraphChanged"),
    sessionId: z.string().min(1),
    snapshot: workGraphSnapshotSchema,
  })
  .strict();

export type WorkNodeKind = z.infer<typeof workNodeKindSchema>;
export type WorkNodeOwnership = z.infer<typeof workNodeOwnershipSchema>;
export type WorkNodeState = z.infer<typeof workNodeStateSchema>;
export type WorkGraphNode = z.infer<typeof workGraphNodeSchema>;
export type WorkGraphSummary = z.infer<typeof workGraphSummarySchema>;
export type WorkGraphSnapshot = z.infer<typeof workGraphSnapshotSchema>;
export type WorkGraphChangedControlMessage = z.infer<typeof workGraphChangedControlMessageSchema>;
