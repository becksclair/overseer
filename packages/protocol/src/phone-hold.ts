import { z } from "zod";

/**
 * Whether the phone call of a session is on hold at the phone, as while the owner takes another call
 * there. Nothing that is said reaches either side meanwhile.
 */
export const phoneHoldSchema = z.strictObject({
  type: z.literal("client.phone-hold"),
  sessionId: z.string().min(1),
  connectionEpoch: z.int().positive(),
  onHold: z.boolean(),
});

export type PhoneHold = z.infer<typeof phoneHoldSchema>;
