import { z } from "zod";

const approvalId = z.string().startsWith("daemon:reminder-move:");
const instant = z.iso.datetime({ offset: true });

const reminderMoveCard = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("pending"),
    approvalId,
    taskId: z.string().min(1),
    reminderId: z.uuid(),
    title: z.string().min(1).max(500),
    timezone: z.string().min(1),
    /** The slot the reminder has now; a move approved once it arrives is refused as stale. */
    fromDueAt: instant,
    /** The exact instant it fires instead, shown in the same `timezone`. */
    toDueAt: instant,
    createdAt: instant,
    /** Other live reminders with the same title, so the owner can tell which one this is. */
    sameTitleCount: z.number().int().nonnegative(),
    /** The card can be answered until this time, never past either slot. */
    expiresAt: z.number().int().positive(),
  }),
  z.strictObject({
    state: z.literal("resolved"),
    approvalId,
    outcome: z.enum(["moved", "elapsed", "stale", "absent", "denied", "failed", "indeterminate"]),
  }),
]);

/** Sent only to a desktop owner that advertised `reminderMoveCards`; others never see it. */
export const reminderMoveControlMessageSchema = z.strictObject({
  type: z.literal("reminder.move"),
  sessionId: z.string().min(1),
  connectionEpoch: z.number().int().positive(),
  move: reminderMoveCard.nullable(),
});

export type ReminderMoveCard = z.infer<typeof reminderMoveCard>;
export type ReminderMoveControlMessage = z.infer<typeof reminderMoveControlMessageSchema>;
