import { z } from "zod";

const approvalId = z.string().startsWith("daemon:reminder:");
const instant = z.iso.datetime({ offset: true });

const reminderPause = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("pending"),
    approvalId,
    taskId: z.string().min(1),
    reminderId: z.uuid(),
    title: z.string().min(1).max(500),
    kind: z.enum(["once", "recurring"]),
    timezone: z.string().min(1),
    /** Present for a recurring reminder: its schedule, read in `timezone`. */
    cron: z.string().min(1).optional(),
    /** The exact next slot the pause cancels; a pause approved after it is refused as stale. */
    nextDueAt: instant,
    createdAt: instant,
    /** Other live reminders with the same title, so the owner can tell which one this is. */
    sameTitleCount: z.number().int().nonnegative(),
    expiresAt: z.number().int().positive(),
  }),
  z.strictObject({
    state: z.literal("resolved"),
    approvalId,
    outcome: z.enum(["paused", "stale", "absent", "denied", "failed", "indeterminate"]),
  }),
]);

/** Sent only to a desktop owner that advertised `reminderPauseCards`; others never see it. */
export const reminderPauseControlMessageSchema = z.strictObject({
  type: z.literal("reminder.pause"),
  sessionId: z.string().min(1),
  connectionEpoch: z.number().int().positive(),
  pause: reminderPause.nullable(),
});

export type ReminderPause = z.infer<typeof reminderPause>;
export type ReminderPauseControlMessage = z.infer<typeof reminderPauseControlMessageSchema>;
