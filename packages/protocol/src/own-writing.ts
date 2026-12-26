import { z } from "zod";

/** Whether the assistant may write to the owner unasked outside a call, on every device. */
export const ownWritingSchema = z.object({
  revision: z.number().int().positive(),
  enabled: z.boolean(),
});
export const ownWritingUpdateSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  enabled: z.boolean(),
});
export type OwnWriting = z.infer<typeof ownWritingSchema>;
export type OwnWritingUpdate = z.infer<typeof ownWritingUpdateSchema>;
