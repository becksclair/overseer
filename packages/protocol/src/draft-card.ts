import { z } from "zod";

export function isDaemonDraftId(id: string): boolean {
  return id.startsWith("daemon:draft:");
}

const draftId = z.string().startsWith("daemon:draft:");
const revision = z.number().int().positive();
const revisionHash = z.string().regex(/^[0-9a-f]{64}$/u);
const subject = z.string().min(1).max(500);
const body = z.string().min(1).max(20_000);

export const draftRecipientSchema = z.strictObject({
  name: z.string().min(1).max(200),
  address: z.string().min(1).max(320),
});

/** The parts of an outgoing message the owner sees and the transport receives, unchanged. */
export const draftMessageSchema = z.strictObject({
  recipient: draftRecipientSchema,
  subject: subject.optional(),
  body,
});

const draftCard = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("pending"),
    draftId,
    revision,
    revisionHash,
    taskId: z.string().min(1),
    channel: z.string().min(1),
    ...draftMessageSchema.shape,
    expiresAt: z.number().int().positive(),
  }),
  z.strictObject({
    state: z.literal("resolved"),
    draftId,
    revision,
    outcome: z.enum(["sent", "cancelled", "failed", "indeterminate"]),
  }),
]);

export const draftCardControlMessageSchema = z.strictObject({
  type: z.literal("draft.card"),
  sessionId: z.string().min(1),
  connectionEpoch: z.number().int().positive(),
  draft: draftCard.nullable(),
});

/** Send or cancel exactly one displayed revision. */
export const draftRespondPayloadSchema = z.strictObject({
  draftId,
  revision,
  revisionHash,
  action: z.enum(["send", "cancel"]),
});

/** Replace the subject and body of the current revision; the destination can't change. */
export const draftEditPayloadSchema = z.strictObject({
  draftId,
  baseRevision: revision,
  revisionHash,
  subject: subject.optional(),
  body,
});

export type DraftMessage = z.infer<typeof draftMessageSchema>;
export type DraftCard = z.infer<typeof draftCard>;
export type DraftCardControlMessage = z.infer<typeof draftCardControlMessageSchema>;
