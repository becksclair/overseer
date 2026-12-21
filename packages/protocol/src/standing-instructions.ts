import { z } from "zod";

const text = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !value.includes("\0"));
const target = { id: z.uuid(), revision: z.number().int().positive() };
export const standingInstructionSchema = z.strictObject({
  ...target,
  text,
  createdBy: z.enum(["owner", "assistant"]),
  updatedAt: z.iso.datetime(),
});
export const standingInstructionChangeSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("add"), text }),
  z.strictObject({ action: z.literal("update"), ...target, text }),
  z.strictObject({ action: z.literal("delete"), ...target }),
]);
export const standingInstructionsSchema = z.strictObject({
  instructions: z.array(standingInstructionSchema),
  conflict: z.enum(["stale", "duplicate"]).optional(),
});
export type StandingInstruction = z.infer<typeof standingInstructionSchema>;
export type StandingInstructionChange = z.infer<typeof standingInstructionChangeSchema>;
export type StandingInstructions = z.infer<typeof standingInstructionsSchema>;

export const geminiStandingInstructionsSchema = z.strictObject({
  type: z.literal("gemini.standing-instructions"),
  logicalCallId: z.string().min(1),
  generation: z.number().int().positive(),
  instructions: z.string().min(1),
});
export type GeminiStandingInstructions = z.infer<typeof geminiStandingInstructionsSchema>;
