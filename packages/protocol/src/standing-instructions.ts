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
  /**
   * What the assistant had read for the request that she saved it in, beside the owner's own words.
   * Only for an app that asks for it, as older ones reject the field.
   */
  sources: z.array(z.object({ kind: z.string(), name: z.string().optional() })).optional(),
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
