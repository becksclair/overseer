import type { OperatorToolBinding } from "@overseer/operator-contract";
import type { VoiceLocale } from "@overseer/protocol";
import { z } from "zod";

export const googleCalendarReadToolName = "calendar_list_upcoming";
const pageSize = 10;
const titleBytes = 256;
const resultBytes = 8 * 1024;
const deadlineMs = 5_000;
/** How far ahead the provider lists if a request names no end, as its reference documents. */
const listedAheadMs = 7 * 24 * 60 * 60 * 1000;
/** What the read leaves out, so that a gap in the list does not pass for free time. */
export const calendarNotCovered: Readonly<Record<VoiceLocale, readonly string[]>> = {
  en: [
    "out-of-office and focus blocks",
    "bookings that Gmail added",
    "birthdays",
    "every other calendar of the owner, in this account or only on a phone",
  ],
  "es-ES": [
    "los bloques de ausencia y de concentración",
    "las reservas que añadió Gmail",
    "los cumpleaños",
    "cualquier otro calendario de Bex, en esta cuenta o solo en un teléfono",
  ],
};

const calendarIdSchema = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[^\s\p{Cc}]+$/u)
  .refine((id) => id !== "primary");
const inputSchema = z.strictObject({});
const timeZone = z
  .string()
  .max(128)
  .refine((value) => {
    try {
      return Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone.length > 0;
    } catch {
      return false;
    }
  });
const pageSchema = z.object({
  isError: z.literal(false).optional(),
  structuredContent: z.object({
    events: z.array(z.unknown()),
    summary: z.string().optional(),
    timeZone: timeZone.optional(),
    nextPageToken: z.string().optional(),
  }),
});

const timestamp = z.iso.datetime({ offset: true }).max(35);
const eventTime = z.union([
  z
    .object({ date: z.iso.date(), dateTime: z.never().optional() })
    .transform(({ date }) => ({ allDay: true, value: date })),
  z
    .object({ dateTime: timestamp, date: z.never().optional() })
    .transform(({ dateTime }) => ({ allDay: false, value: dateTime })),
]);
/** The entry of the calendar's owner among those invited. */
const ownAttendeeSchema = z.object({
  self: z.literal(true),
  responseStatus: z.enum(["needsAction", "declined", "tentative", "accepted"]),
});
const eventSchema = z.union([
  z.object({ status: z.literal("cancelled") }),
  z.object({
    status: z.enum(["confirmed", "tentative"]).default("confirmed"),
    summary: z.string().optional(),
    // Google treats an event that does not say as busy.
    availability: z
      .enum(["AVAILABILITY_UNSPECIFIED", "AVAILABILITY_BUSY", "AVAILABILITY_FREE"])
      .default("AVAILABILITY_UNSPECIFIED")
      .transform((value) => (value === "AVAILABILITY_FREE" ? "free" : "busy")),
    attendees: z.array(z.unknown()).default([]),
    start: eventTime,
    end: eventTime,
  }),
]);

type ListEventsRequest = {
  name: "list_events";
  arguments: {
    calendarId: string;
    pageSize: number;
    orderBy: "startTime";
    eventType: ["DEFAULT"];
  };
};
type CalendarEvent = {
  title: string | null;
  status: "confirmed" | "tentative";
  availability: "busy" | "free";
  /** The owner's own answer to the invitation, or null if there is none to answer. */
  responseStatus: z.infer<typeof ownAttendeeSchema>["responseStatus"] | null;
  allDay: boolean;
  start: string;
  endExclusive: string;
};

const denied = (reason: string) => ({ kind: "denied" as const, reason });
const stale = denied("Calendar read is no longer authorized");
/** Without this, a calendar that could not be read would pass for an empty one. */
export const unreadCalendar = (what: string) => ({
  kind: "unavailable" as const,
  reason: `The read of the selected Google calendar ${what}. What is on it is unknown, not empty.`,
});
const unavailable = unreadCalendar("failed");
export const calendarReadOnce = denied(
  "Each request gets one calendar read, and this request already had it",
);

function boundedTitle(value: string) {
  let bytes = 0;
  let length = 0;
  for (const character of value) {
    bytes += Buffer.byteLength(character);
    if (bytes > titleBytes) break;
    length += character.length;
  }
  return value.slice(0, length);
}

function submillisecond(value: string) {
  // Date.parse compares whole milliseconds. Trailing zeroes do not affect a fractional tie.
  return (/\.\d{3}(\d+)/u.exec(value)?.[1] ?? "").replace(/0+$/u, "");
}

function projectPage(reply: unknown, askedAt: number) {
  const parsed = pageSchema.safeParse(reply);
  if (!parsed.success) return unavailable;
  const page = parsed.data.structuredContent;
  const events: CalendarEvent[] = [];
  const span = {
    from: new Date(askedAt).toISOString(),
    untilExclusive: new Date(askedAt + listedAheadMs).toISOString(),
  };
  const data = {
    observedAt: new Date().toISOString(),
    /** The title of the only calendar that was read. */
    calendar: page.summary === undefined ? null : boundedTitle(page.summary),
    /** The time that the list covers. Its events are in the order of their start. */
    listed: span,
    notCovered: calendarNotCovered.en,
    timeZone: page.timeZone ?? null,
    // The self endpoint may omit events under provider policy, even on a terminal page.
    coverage: "unknown" as const,
    hasMore: Boolean(page.nextPageToken),
    truncated: page.events.length > pageSize,
    events,
  };

  let isCut = data.hasMore || data.truncated;
  let lastStart: string | undefined;
  for (const row of page.events.slice(0, pageSize)) {
    const event = eventSchema.safeParse(row);
    if (!event.success) return unavailable;
    if (event.data.status === "cancelled") continue;
    const { start: from, end: until, status, summary, availability, attendees } = event.data;
    const { allDay, value: start } = from;
    const { value: endExclusive } = until;
    if (allDay !== until.allDay) return unavailable;
    const startTime = Date.parse(start);
    const endTime = Date.parse(endExclusive);
    if (
      !(startTime <= endTime) ||
      (startTime === endTime && (allDay || submillisecond(start) > submillisecond(endExclusive)))
    )
      return unavailable;
    lastStart = start;
    const title = summary === undefined ? null : boundedTitle(summary);
    data.truncated ||= title !== null && title !== summary;
    const responseStatus =
      attendees.map((one) => ownAttendeeSchema.safeParse(one).data).find(Boolean)?.responseStatus ??
      null;
    events.push({
      title,
      status,
      availability,
      responseStatus,
      allDay,
      start,
      endExclusive,
    });
    // Pi escapes angle brackets in untrusted tool output before sending it to the model.
    if (Buffer.byteLength(JSON.stringify(data).replaceAll("<", "\\u003c")) > resultBytes) {
      events.pop();
      data.truncated = true;
      isCut = true;
      break;
    }
  }
  // What starts later than the last event was not listed. One that is under way began before now.
  if (isCut)
    span.untilExclusive = lastStart && Date.parse(lastStart) > askedAt ? lastStart : span.from;
  return { kind: "untrusted", source: "google-calendar", data } as const;
}

/** The caller supplies live Calendar task authorization and a bounded, abortable MCP dependency. */
export function googleCalendarRead(
  configuredCalendarId: string,
  callTool: (request: ListEventsRequest, signal: AbortSignal) => Promise<unknown>,
) {
  const calendarId = calendarIdSchema.parse(configuredCalendarId);
  return {
    bind(isAuthorized: () => boolean) {
      return {
        tools: [
          {
            name: googleCalendarReadToolName,
            description:
              "List up to ten ordinary upcoming events from the one Google calendar that the owner selected. " +
              "The result names the time that the list covers and what it leaves out. Any other time, " +
              "and any other calendar, is unknown, not free. " +
              "The provider may omit events even when there is no next page.",
            inputSchema,
          },
        ],
        async invoke(name, args, { signal }) {
          const current = () => !signal?.aborted && isAuthorized() === true;
          if (!current()) return stale;
          if (name !== googleCalendarReadToolName || !inputSchema.safeParse(args).success)
            return denied("Invalid Calendar read request");

          const deadline = AbortSignal.timeout(deadlineMs);
          const askedAt = Date.now();
          const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
          try {
            const reply = await callTool(
              {
                name: "list_events",
                arguments: { calendarId, pageSize, orderBy: "startTime", eventType: ["DEFAULT"] },
              },
              requestSignal,
            );
            if (!current()) return stale;
            return requestSignal.aborted
              ? unreadCalendar("timed out")
              : projectPage(reply, askedAt);
          } catch {
            if (!current()) return stale;
            return deadline.aborted ? unreadCalendar("timed out") : unavailable;
          }
        },
      } satisfies OperatorToolBinding;
    },
  };
}

export type GoogleCalendarReadBinding = Pick<ReturnType<typeof googleCalendarRead>, "bind">;
