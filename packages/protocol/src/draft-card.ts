import { z } from "zod";

const draftId = z.string().startsWith("daemon:draft:");
const revision = z.number().int().positive();
const revisionHash = z.string().regex(/^[0-9a-f]{64}$/u);

// As on reminder cards, keep joiners for language and emoji, but reject hidden
// formatting, blank fillers and unrenderable text. Bodies also allow tabs and newlines.
const hiddenText =
  /(?![\t\r\n\u200C\u200D])[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u034F\u115F\u1160\u3164\uFFA0]/u;
const text = z
  .string()
  .min(1)
  .refine((value) => /[^\s\p{Default_Ignorable_Code_Point}]/u.test(value), "Enter visible text.")
  .refine((value) => !hiddenText.test(value), "Remove hidden control or formatting characters.");
const singleLine = text
  .refine((value) => !/[\t\r\n\p{Zl}\p{Zp}]/u.test(value), "Use one line without tabs.")
  .refine((value) => value === value.trim(), "Remove leading or trailing spaces.");
const editableFields = {
  subject: singleLine.max(500).optional(),
  body: text.max(20_000),
};

export const draftRecipientSchema = z.strictObject({
  name: singleLine.max(200),
  address: singleLine.max(320).refine((value) => !/[,;]/u.test(value), "Use one address."),
});

/** The parts of an outgoing message the owner sees and the transport receives, unchanged. */
export const draftMessageSchema = z.strictObject({
  recipient: draftRecipientSchema,
  ...editableFields,
});

const draftCard = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("pending"),
    draftId,
    revision,
    revisionHash,
    taskId: z.string().min(1),
    channel: singleLine,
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
  ...editableFields,
});

export type DraftMessage = z.infer<typeof draftMessageSchema>;
export type DraftCard = z.infer<typeof draftCard>;
export type DraftCardControlMessage = z.infer<typeof draftCardControlMessageSchema>;
