import { z } from "zod";

export function isDaemonApprovalId(id: string): boolean {
  return id.startsWith("daemon:");
}

const watchRemoval = {
  approvalId: z.string().startsWith("daemon:watch:"),
  tool: z.literal("remove_watch_rule"),
  args: z.strictObject({ ruleId: z.uuid() }),
};

const actionApproval = z.discriminatedUnion("state", [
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

export const actionApprovalControlMessageSchema = z.strictObject({
  type: z.literal("action.approval"),
  sessionId: z.string().min(1),
  connectionEpoch: z.number().int().positive(),
  approval: actionApproval.nullable(),
});

export type ActionApproval = z.infer<typeof actionApproval>;
export type ActionApprovalControlMessage = z.infer<typeof actionApprovalControlMessageSchema>;
