import { z } from "zod";

const approvalId = z.string().startsWith("daemon:reminder-create:");

const reminderCreateCard = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("pending"),
    approvalId,
    taskId: z.string().min(1),
    title: z.string().min(1).max(500),
    /** The exact instant the reminder fires, shown in `timezone`. */
    dueAt: z.iso.datetime({ offset: true }),
    timezone: z.string().min(1),
    /** The card can be answered until this time, never past `dueAt`. */
    expiresAt: z.number().int().positive(),
  }),
  z.strictObject({
    state: z.literal("resolved"),
    approvalId,
    outcome: z.enum(["created", "elapsed", "denied", "failed", "indeterminate"]),
  }),
]);

/** Sent only to a desktop owner that advertised `reminderCreateCards`; others never see it. */
export const reminderCreateControlMessageSchema = z.strictObject({
  type: z.literal("reminder.create"),
  sessionId: z.string().min(1),
  connectionEpoch: z.number().int().positive(),
  create: reminderCreateCard.nullable(),
});

export type ReminderCreateCard = z.infer<typeof reminderCreateCard>;
export type ReminderCreateControlMessage = z.infer<typeof reminderCreateControlMessageSchema>;
