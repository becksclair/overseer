import { z } from "zod";

// Deliberately outside CommandEnvelope. A recorded command must never produce a fresh microphone
// edge after a reconnect or a restart.
export const desktopSpeechSchema = z.strictObject({
  type: z.literal("client.desktop-speech"),
  sessionId: z.string().min(1),
  connectionEpoch: z.number().int().positive(),
  phase: z.enum(["start", "end"]),
});
export type DesktopSpeech = z.infer<typeof desktopSpeechSchema>;

/** Tells the app of a call that the assistant uses the computer it is on, or no longer does. */
export const computerInUseSchema = z.strictObject({
  type: z.literal("computer.in-use"),
  sessionId: z.string().min(1),
  connectionEpoch: z.number().int().positive(),
  inUse: z.boolean(),
});
export type ComputerInUse = z.infer<typeof computerInUseSchema>;
