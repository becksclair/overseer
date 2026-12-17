import { z } from "zod";
import { approvalText, approvalLine } from "./approval-text.ts";

export function isDaemonApprovalId(id: string): boolean {
  return id.startsWith("daemon:");
}

const uuid = z.uuid();

const watchRemoval = {
  approvalId: z.string().startsWith("daemon:watch:"),
  tool: z.literal("remove_watch_rule"),
  args: z.strictObject({ ruleId: uuid }),
};

const watchApproval = z.discriminatedUnion("state", [
  z.strictObject({
    ...watchRemoval,
    state: z.literal("pending"),
    taskId: z.string().min(1),
    ruleName: z.string().min(1),
    reason: z.string().min(1),
    expiresAt: z.number().int().positive(),
  }),
  z.strictObject({
    ...watchRemoval,
    state: z.literal("resolved"),
    outcome: z.enum(["removed", "absent", "denied", "failed", "indeterminate"]),
  }),
]);

const CODING_APPROVAL_PREFIX = "daemon:coding:";

const codingApprovalId = z
  .string()
  .startsWith(CODING_APPROVAL_PREFIX)
  .refine((id) => uuid.safeParse(id.slice(CODING_APPROVAL_PREFIX.length)).success, {
    message: "Coding approval ID must end with a UUID",
  });

export const codingInstructionSchema = approvalText.max(8_000);

const codingTarget = z.strictObject({
  projectId: approvalLine,
  instanceId: approvalLine,
  model: approvalLine,
  reasoningEffort: approvalLine.optional(),
});

const codingApprovalBase = {
  state: z.literal("pending"),
  taskId: z.string().min(1),
  approvalId: codingApprovalId,
  expiresAt: z.number().int().positive(),
  reason: z.string().min(1),
  target: codingTarget,
};

const codingApproval = z.discriminatedUnion("tool", [
  z.strictObject({
    ...codingApprovalBase,
    tool: z.literal("delegate_coding"),
    args: z.strictObject({ task: codingInstructionSchema }),
  }),
  z.strictObject({
    ...codingApprovalBase,
    tool: z.literal("coding_steer"),
    args: z.strictObject({ jobId: uuid, message: codingInstructionSchema }),
  }),
  z.strictObject({
    ...codingApprovalBase,
    tool: z.literal("coding_cancel"),
    args: z.strictObject({ jobId: uuid }),
  }),
]);

const PLUGIN_APPROVAL_PREFIX = "daemon:plugin:";

const pluginApprovalId = z
  .string()
  .startsWith(PLUGIN_APPROVAL_PREFIX)
  .refine((id) => uuid.safeParse(id.slice(PLUGIN_APPROVAL_PREFIX.length)).success, {
    message: "Plugin approval ID must end with a UUID",
  });

export const pluginMcpApprovalSchema = z.strictObject({
  state: z.literal("pending"),
  taskId: z.string().min(1),
  approvalId: pluginApprovalId,
  expiresAt: z.number().int().positive(),
  reason: z.string().min(1),
  tool: z.literal("plugin_mcp_call"),
  args: z.strictObject({
    plugin: approvalLine,
    server: approvalLine,
    mcpTool: approvalLine,
    summary: approvalText.max(2_000),
    destructive: z.boolean(),
  }),
});

const actionApproval = z.union([watchApproval, codingApproval, pluginMcpApprovalSchema]);

export const actionApprovalControlMessageSchema = z.strictObject({
  type: z.literal("action.approval"),
  sessionId: z.string().min(1),
  connectionEpoch: z.number().int().positive(),
  approval: actionApproval.nullable(),
});

export type CodingApproval = z.infer<typeof codingApproval>;
export type PluginMcpApproval = z.infer<typeof pluginMcpApprovalSchema>;
export type ActionApproval = z.infer<typeof actionApproval>;
export type ActionApprovalControlMessage = z.infer<typeof actionApprovalControlMessageSchema>;
