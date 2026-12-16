import { z } from "zod";

// Control messages are deliberately outside CommandEnvelope. A recorded command must never
// turn Computer Use back on or produce a fresh microphone edge after reconnect or restart.
const identity = {
  sessionId: z.string().min(1),
  connectionEpoch: z.number().int().positive(),
};
export const computerUseControlSchema = z.strictObject({
  type: z.literal("client.computer-use"),
  ...identity,
  enabled: z.boolean(),
});
export const desktopSpeechSchema = z.strictObject({
  type: z.literal("client.desktop-speech"),
  ...identity,
  phase: z.enum(["start", "end"]),
});
export const computerUseStateSchema = z.strictObject({
  type: z.literal("computer-use.state"),
  ...identity,
  enabled: z.boolean(),
  available: z.boolean(),
  reason: z.string().max(200).optional(),
});
export type ComputerUseState = z.infer<typeof computerUseStateSchema>;
export type ComputerUseControl = z.infer<typeof computerUseControlSchema>;
export type DesktopSpeech = z.infer<typeof desktopSpeechSchema>;
