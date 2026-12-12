import { z } from "zod";

const scheduledFields = {
  id: z.uuid(),
  title: z.string(),
  /** The next time it is due. */
  dueAt: z.iso.datetime({ offset: true }),
  timezone: z.string(),
  createdAt: z.iso.datetime({ offset: true }),
  /** Bumped by every edit; send it back with an edit so it cannot overwrite a newer one. */
  revision: z.number().int().min(1).optional(),
  /** Items it has delivered, on schedule or run manually. */
  runCount: z.number().int().min(0).optional(),
  lastFiredAt: z.iso.datetime({ offset: true }).optional(),
};

/**
 * A reminder still scheduled to fire. Daemons from before recurring reminders send no `kind`; they
 * only had one-shots, so those parse as `once`.
 */
const scheduledReminderSchema = z.preprocess(
  (value) =>
    value !== null && typeof value === "object" && !("kind" in value)
      ? { ...value, kind: "once" }
      : value,
  z.discriminatedUnion("kind", [
    z.object({ ...scheduledFields, kind: z.literal("once") }),
    z.object({
      ...scheduledFields,
      kind: z.literal("recurring"),
      /** Five-field cron, read in `timezone`. */
      cron: z.string(),
      missedRunPolicy: z.enum(["coalesce", "skip", "run_once"]),
    }),
  ]),
);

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
  /**
   * Missed slots this item stands for: 0 on time, 1 for one missed slot, more when coalesced.
   * Absent from daemons that predate recurring reminders.
   */
  missedSlots: z.number().int().min(0).optional(),
  /** Present when more slots were missed than one catch-up counts; `missedSlots` is a minimum. */
  missedSlotsLowerBound: z.literal(true).optional(),
  /** Present when the item came from running the reminder now rather than from its schedule. */
  manual: z.literal(true).optional(),
});

/**
 * A reminder that will not fire until enabled. A paused one-shot keeps its due time; a paused
 * recurring reminder has no next slot until it is enabled, so it carries none.
 */
const { dueAt, ...definitionFields } = scheduledFields;
const pausedReminderSchema = z.discriminatedUnion("kind", [
  z.object({
    ...definitionFields,
    /** When it fires if enabled before then. */
    dueAt,
    kind: z.literal("once"),
    pausedAt: z.iso.datetime({ offset: true }),
  }),
  z.object({
    ...definitionFields,
    kind: z.literal("recurring"),
    cron: z.string(),
    missedRunPolicy: z.enum(["coalesce", "skip", "run_once"]),
    pausedAt: z.iso.datetime({ offset: true }),
  }),
]);

/** Entries this client cannot read are left out rather than failing the response. */
const readable = <T>(schema: z.ZodType<T>) =>
  z.array(z.unknown()).transform((entries) =>
    entries.flatMap((entry) => {
      const parsed = schema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    }),
  );

/**
 * `GET /v1/reminders`. A reminder this client cannot read, such as a kind or policy added by a
 * newer daemon, is left out instead of failing the response, so its items still show.
 */
export const reminderListResponseSchema = z.object({
  reminders: readable(scheduledReminderSchema),
  /** Absent from daemons that cannot pause reminders. */
  pausedReminders: readable(pausedReminderSchema).default([]),
  items: z.array(reminderItemSchema),
});

export type ReminderItem = z.infer<typeof reminderItemSchema>;
export type ScheduledReminder = z.infer<typeof scheduledReminderSchema>;
export type PausedReminder = z.infer<typeof pausedReminderSchema>;

/** `POST /v1/reminder-items/:id/ack`; the daemon accepts only lowercase UUIDs in the path. */
export const reminderAckPath = (itemId: string) =>
  `/v1/reminder-items/${encodeURIComponent(z.uuid().parse(itemId).toLowerCase())}/ack`;

/**
 * `PATCH /v1/reminders/:id` that resumes exactly the paused reminder the owner saw: its ID and the
 * revision shown. A reminder edited or resumed since then is refused as a conflict, never resent.
 */
export const reminderResumeRequest = (reminderId: string, revision: number) => {
  if (!Number.isSafeInteger(revision) || revision < 1)
    throw new Error("A reminder revision is required");
  return {
    path: `/v1/reminders/${encodeURIComponent(z.uuid().parse(reminderId).toLowerCase())}`,
    body: { revision, enabled: true as const },
  };
};
