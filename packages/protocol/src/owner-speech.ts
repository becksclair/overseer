import { z } from "zod";

// Live observations only. Never replay these as commands or infer identity or trust from them.
export const OWNER_SPEECH_INTERVAL_MS = 1_000;
export const ownerSpeechSchema = z
  .strictObject({
    type: z.literal("client.owner-speech"),
    sessionId: z.string().min(1),
    connectionEpoch: z.int().positive(),
    // Between edges the capture loop reports its current state, including in silence.
    phase: z.enum(["start", "end", "quiet", "speaking"]),
    // Both are Unix milliseconds on the capture device. The last voiced frame can precede
    // the decision to end speech by hundreds of milliseconds.
    atMs: z.int().nonnegative(),
    detectedAtMs: z.int().nonnegative(),
  })
  .refine(({ atMs, detectedAtMs }) => atMs <= detectedAtMs);

export type OwnerSpeech = z.infer<typeof ownerSpeechSchema>;
