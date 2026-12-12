import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";

export const googleCalendarReadToolName = "calendar_list_upcoming";
const pageSize = 10;
const titleBytes = 256;
const resultBytes = 8 * 1024;
const deadlineMs = 5_000;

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
const eventSchema = z.union([
  z.object({ status: z.literal("cancelled") }),
  z.object({
    status: z.enum(["confirmed", "tentative"]).default("confirmed"),
    summary: z.string().optional(),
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
  allDay: boolean;
  start: string;
  endExclusive: string;
};

const stale = { kind: "denied", reason: "Calendar read is no longer authorized" } as const;
const unavailable = { kind: "unavailable", reason: "The Calendar read was unavailable" } as const;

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

function projectPage(reply: unknown) {
  const parsed = pageSchema.safeParse(reply);
  if (!parsed.success) return unavailable;
  const page = parsed.data.structuredContent;
  const events: CalendarEvent[] = [];
  const data = {
    observedAt: new Date().toISOString(),
    timeZone: page.timeZone ?? null,
    // The self endpoint may omit events under provider policy, even on a terminal page.
    coverage: "unknown" as const,
    hasMore: Boolean(page.nextPageToken),
    truncated: page.events.length > pageSize,
    events,
  };

  for (const row of page.events.slice(0, pageSize)) {
    const event = eventSchema.safeParse(row);
    if (!event.success) return unavailable;
    if (event.data.status === "cancelled") continue;
    const { start: from, end: until, status, summary } = event.data;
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
    const title = summary === undefined ? null : boundedTitle(summary);
    data.truncated ||= title !== null && title !== summary;
    events.push({ status, title, allDay, start, endExclusive });
    // Pi escapes angle brackets in untrusted tool output before sending it to the model.
    if (Buffer.byteLength(JSON.stringify(data).replaceAll("<", "\\u003c")) > resultBytes) {
      events.pop();
      data.truncated = true;
      break;
    }
  }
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
              "List up to ten ordinary upcoming events from the selected calendar. " +
              "The provider may omit events even when there is no next page.",
            inputSchema,
          },
        ],
        async invoke(name, args, { signal }) {
          const current = () => !signal?.aborted && isAuthorized() === true;
          if (!current()) return stale;
          if (name !== googleCalendarReadToolName || !inputSchema.safeParse(args).success)
            return { kind: "denied", reason: "Invalid Calendar read request" } as const;

          const deadline = AbortSignal.timeout(deadlineMs);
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
            return requestSignal.aborted ? unavailable : projectPage(reply);
          } catch {
            return current() ? unavailable : stale;
          }
        },
      } satisfies OperatorToolBinding;
    },
  };
}

export type GoogleCalendarReadBinding = Pick<ReturnType<typeof googleCalendarRead>, "bind">;
