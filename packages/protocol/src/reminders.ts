import { z } from "zod";

/** A reminder that has not fired yet. */
const scheduledReminderSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  dueAt: z.iso.datetime({ offset: true }),
  timezone: z.string(),
  createdAt: z.iso.datetime({ offset: true }),
});

/** A fired reminder shared by every client until one of them acknowledges it. */
const reminderItemSchema = z.object({
  id: z.uuid(),
  reminderId: z.uuid(),
  title: z.string(),
  /**
   * The original due time, even when the daemon was stopped and delivered it late. For a manual
   * run it is the time the run was requested.
   */
  dueAt: z.iso.datetime({ offset: true }),
  timezone: z.string(),
  firedAt: z.iso.datetime({ offset: true }),
  overdue: z.boolean(),
  /** Present when the item came from running the reminder now rather than from its schedule. */
  manual: z.literal(true).optional(),
});

/** `GET /v1/reminders`. */
export const reminderListResponseSchema = z.object({
  reminders: z.array(scheduledReminderSchema),
  items: z.array(reminderItemSchema),
});

export type ReminderItem = z.infer<typeof reminderItemSchema>;

/** `POST /v1/reminder-items/:id/ack`; the daemon accepts only lowercase UUIDs in the path. */
export const reminderAckPath = (itemId: string) =>
  `/v1/reminder-items/${encodeURIComponent(z.uuid().parse(itemId).toLowerCase())}/ack`;
