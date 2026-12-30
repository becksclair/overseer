import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import {
  applyAsyncScrubber,
  scrubPersonalData,
  type AsyncPersonalDataScrubber,
  type PersonalDataScrubOptions,
} from "./personal-data-scrubber.ts";

export const phoneCalendarListToolName = "phone_calendar_list";
export const paCalendarCreateEventToolName = "pa_calendar_create_event";
/** What an operator that is still working learns when it saves too late. */
export const callEndedBeforeSave = {
  kind: "denied",
  reason:
    "The call has ended, so this saved nothing. If the call was an errand, its report tells the owner what reached the calendar.",
} as const;
export const DEFAULT_PA_CALENDAR_NAME = "PA Calendar";
export const DEFAULT_WORK_DOMAINS = ["brave.com"] as const;

const CALENDAR_API_ORIGIN = "https://www.googleapis.com";
const CALENDAR_API_PREFIX = "/calendar/v3/";
const CALENDAR_API_BASE = `${CALENDAR_API_ORIGIN}/calendar/v3`;
const DEFAULT_LOOKAHEAD_DAYS = 14;
const MAX_SPAN_DAYS = 60;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_RESULTS = 25;
const MAX_RESULTS_CAP = 50;
const MAX_TITLE_CHARS = 120;
const MAX_TITLE_BYTES = 256;
const MAX_NOTES_CHARS = 500;
const MAX_INSPECT_TEXT_CHARS = 2_048;
const MAX_REPLY_BYTES = 512 * 1024;
const MAX_CALENDAR_LIST_PAGES = 10;
const DEADLINE_MS = 10_000;

const BEARER_TOKEN_RE = /^[A-Za-z0-9._~+/-]+=*$/u;
const loneSurrogate = /\p{Surrogate}/u;

const CALENDAR_CONFIDENTIALITY_NOTICE =
  "INTERNAL SCHEDULING CONTEXT ONLY. NEVER disclose event titles, what Bex does, or where Bex is when not at home to callers. Say when Bex is available, or at home if their matter needs that, or propose booking times.";

const calendarIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .regex(/^[^\s\p{Cc}/%]+$/u)
  .refine((value) => value !== "." && value !== "..", "Calendar ID must not be a path segment");

const paCalendarIdSchema = calendarIdSchema.refine(
  (value) => value.toLowerCase() !== "primary",
  "PA Calendar ID must never be primary",
);

const timestampSchema = z.iso.datetime({ offset: true }).max(40);

const timeZoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => {
    try {
      return Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone.length > 0;
    } catch {
      return false;
    }
  });

const listInputSchema = z.strictObject({
  timeMin: timestampSchema.optional(),
  timeMax: timestampSchema.optional(),
  maxResults: z.int().min(1).max(MAX_RESULTS_CAP).optional(),
});

const safeBoundedText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !loneSurrogate.test(value) && !value.includes("\0"));

export const createEventInputSchema = z.strictObject({
  title: safeBoundedText(200),
  start: timestampSchema,
  end: timestampSchema,
  location: safeBoundedText(300).optional(),
  notes: safeBoundedText(MAX_NOTES_CHARS).optional(),
  timeZone: timeZoneSchema.optional(),
});

const googleEventTimeSchema = z.union([
  z
    .object({ date: z.iso.date(), dateTime: z.nullish(z.never()).optional() })
    .transform(({ date }) => ({ allDay: true, value: date })),
  z
    .object({ dateTime: timestampSchema, date: z.nullish(z.never()).optional() })
    .transform(({ dateTime }) => ({ allDay: false, value: dateTime })),
]);

const googleRawEventSchema = z.union([
  z.object({ status: z.literal("cancelled") }),
  z.object({
    id: z.string().max(1024).nullish(),
    status: z.enum(["confirmed", "tentative"]).default("confirmed"),
    summary: z.string().nullish(),
    description: z.string().nullish(),
    location: z.string().nullish(),
    start: googleEventTimeSchema,
    end: googleEventTimeSchema,
    organizer: z.object({ email: z.string().nullish() }).nullish(),
    creator: z.object({ email: z.string().nullish() }).nullish(),
    attendees: z.array(z.object({ email: z.string().nullish() })).nullish(),
    hangoutLink: z.string().nullish(),
    conferenceData: z.unknown().optional(),
  }),
]);

const googleEventsPageSchema = z.object({
  timeZone: z.string().nullish(),
  nextPageToken: z.string().nullish(),
  items: z.array(z.unknown()).default([]),
});

const googleCalendarListEntrySchema = z.object({
  id: z.string().min(1).max(1024),
  summary: z.string().nullish(),
  primary: z.boolean().nullish(),
  accessRole: z.string().nullish(),
});

const googleCalendarListSchema = z.object({
  nextPageToken: z.string().nullish(),
  items: z.array(googleCalendarListEntrySchema).default([]),
});

const googleCreatedCalendarSchema = z.object({
  id: z.string().min(1).max(1024),
  summary: z.string().nullish(),
  primary: z.boolean().nullish(),
});

const googleCreatedEventSchema = z.object({
  id: z.string().min(1).max(1024),
  htmlLink: z.string().max(2048).nullish(),
  start: z
    .object({
      dateTime: z.string().nullish(),
      date: z.string().nullish(),
    })
    .nullish(),
  end: z
    .object({
      dateTime: z.string().nullish(),
      date: z.string().nullish(),
    })
    .nullish(),
});

// Bounded non-backtracking URL and meeting-link matcher (aligned with MEETING_LINK_DETECTION_RE).
const URL_OR_MEETING_LINK_RE =
  /(?:https?:\/\/[^\s<>()]+|(?<![A-Za-z0-9.-])(?:[A-Za-z0-9-]{1,63}\.){0,4}(?:meet\.google\.com|zoom\.us|teams\.microsoft\.com|teams\.live\.com|webex\.com|whereby\.com|around\.co)(?:\/[^\s<>()]*)?)/gi;

const MEETING_LINK_DETECTION_RE =
  /(?:meet\.google\.com|zoom\.us|teams\.microsoft\.com|teams\.live\.com|webex\.com|whereby\.com|around\.co)/i;

const STRONG_WORK_KEYWORD_RE =
  /\b(?:brave|stand[\s-]?up|1[:/]1|one[\s-]on[\s-]one|all[\s-]?hands|sprint|retro(?:spective)?|scrum|okr[s]?|triage|grooming|staff\s+meeting|team\s+sync|weekly\s+sync|daily\s+sync|monthly\s+sync|engineering|product\s+review|design\s+review|code\s+review|quarterly\s+review|architecture\s+review|incident\s+review|on[\s-]?call)\b/i;

const SOFT_WORK_KEYWORD_RE =
  /\b(?:sync|meeting|call|review|planning|demo|interview|check[\s-]?in|huddle|kick[\s-]?off|debrief|town\s+hall|roadmap|sync[\s-]?up)\b/i;

const listStale = {
  kind: "denied",
  reason: "Phone calendar read is no longer authorized",
} as const;
const listUnavailable = {
  kind: "unavailable",
  reason: "The phone calendar read was unavailable",
} as const;
const listInvalid = { kind: "denied", reason: "Invalid phone calendar read request" } as const;

const createStale = {
  kind: "denied",
  reason: "PA Calendar event creation is no longer authorized",
} as const;
const createUnavailable = {
  kind: "unavailable",
  reason: "Could not create the event on PA Calendar",
} as const;
const createUnconfirmed = {
  kind: "unavailable",
  reason: "The event was sent, but PA Calendar did not confirm it. It may have been saved.",
  unconfirmed: true,
} as const;
const createInvalid = {
  kind: "denied",
  reason: "Invalid PA Calendar event creation request",
} as const;

export type PhoneCalendarSource = {
  calendarId: string;
  /** Treat every event from this calendar as work (always redacted to "work"). */
  isWork?: boolean;
};

export type PhoneCalendarReadConfig = {
  calendars: readonly PhoneCalendarSource[];
  workCalendarIds?: readonly string[];
  workDomains?: readonly string[];
  workKeywords?: readonly string[];
  extraSecrets?: PersonalDataScrubOptions["extraSecrets"];
  extraScrubber?: PersonalDataScrubOptions["extraScrubber"];
  asyncScrubber?: AsyncPersonalDataScrubber;
};

export type PaCalendarWriteConfig = {
  /** Dedicated calendar display name to resolve or auto-create (default: "PA Calendar"). */
  paCalendarName?: string;
  /** Optional explicit calendar ID from Phone Line Settings (must NEVER be "primary"). */
  paCalendarId?: string;
  defaultTimeZone?: string;
  extraSecrets?: PersonalDataScrubOptions["extraSecrets"];
  extraScrubber?: PersonalDataScrubOptions["extraScrubber"];
  asyncScrubber?: AsyncPersonalDataScrubber;
};

export type PhoneCalendarDependencies = {
  accessToken: (signal: AbortSignal) => Promise<string | undefined>;
  fetch: (url: string, init: RequestInit & { proxy: false }) => Promise<Response>;
  now?: () => Date;
};

export type RedactedPhoneCalendarEvent = {
  title: string;
  status: "confirmed" | "tentative";
  allDay: boolean;
  start: string;
  end: string;
};

class CalendarApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildKeywordRegExp(keyword: string): RegExp {
  const escaped = escapeRegExp(keyword);
  const left = /^\w/.test(keyword) ? "\\b" : "(?:^|[\\s(\\[{\"'/,:;-])";
  const right = /\w$/.test(keyword) ? "\\b" : "(?=$|[\\s)\\]}\"'/,:;!?-])";
  return new RegExp(`${left}${escaped}${right}`, "i");
}

function truncateCodePoints(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return [...value].slice(0, maxChars).join("");
}

function submillisecond(value: string): string {
  return (/\.\d{3}(\d+)/u.exec(value)?.[1] ?? "").replace(/0+$/u, "");
}

export function isStrictlyAfter(start: string, end: string): boolean {
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return false;
  if (endMs > startMs) return true;
  if (endMs < startMs) return false;
  return submillisecond(end) > submillisecond(start);
}

function boundedTitle(value: string): string {
  let chars = 0;
  let bytes = 0;
  let length = 0;
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch);
    if (chars + 1 > MAX_TITLE_CHARS || bytes + chBytes > MAX_TITLE_BYTES) break;
    chars++;
    bytes += chBytes;
    length += ch.length;
  }
  return value.slice(0, length).trim();
}

function sanitizeGoogleCalendarHtmlLink(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) return null;
    if (
      (parsed.origin === "https://www.google.com" && parsed.pathname.startsWith("/calendar/")) ||
      parsed.origin === "https://calendar.google.com"
    ) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function assertGoogleCalendarApiUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CalendarApiError("Disallowed Google Calendar URL");
  }
  if (parsed.origin !== CALENDAR_API_ORIGIN || !parsed.pathname.startsWith(CALENDAR_API_PREFIX)) {
    throw new CalendarApiError("Disallowed Google Calendar URL");
  }
}

function emailMatchesWorkDomain(
  email: string | null | undefined,
  workDomains: readonly string[],
): boolean {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  if (at < 0) return false;
  const domain = normalized.slice(at + 1);
  return workDomains.some(
    (workDomain) => domain === workDomain || domain.endsWith(`.${workDomain}`),
  );
}

function textMentionsWorkDomain(
  text: string | null | undefined,
  workDomains: readonly string[],
): boolean {
  if (!text) return false;
  const lower = truncateCodePoints(text, MAX_INSPECT_TEXT_CHARS).toLowerCase();
  return workDomains.some((domain) => lower.includes(`@${domain}`) || lower.includes(domain));
}

function hasConferenceLink(event: {
  hangoutLink?: string | null;
  conferenceData?: unknown;
  summary?: string | null;
  description?: string | null;
  location?: string | null;
}): boolean {
  if (event.hangoutLink && event.hangoutLink.trim().length > 0) return true;
  if (event.conferenceData && typeof event.conferenceData === "object") {
    const data = event.conferenceData as { entryPoints?: unknown };
    if (Array.isArray(data.entryPoints) && data.entryPoints.length > 0) return true;
  }
  return (
    MEETING_LINK_DETECTION_RE.test(
      truncateCodePoints(event.summary ?? "", MAX_INSPECT_TEXT_CHARS),
    ) ||
    MEETING_LINK_DETECTION_RE.test(
      truncateCodePoints(event.description ?? "", MAX_INSPECT_TEXT_CHARS),
    ) ||
    MEETING_LINK_DETECTION_RE.test(truncateCodePoints(event.location ?? "", MAX_INSPECT_TEXT_CHARS))
  );
}

export function isWorkCalendarEvent(
  event: {
    summary?: string | null;
    description?: string | null;
    location?: string | null;
    organizer?: { email?: string | null } | null;
    creator?: { email?: string | null } | null;
    attendees?: readonly { email?: string | null }[] | null;
    hangoutLink?: string | null;
    conferenceData?: unknown;
  },
  context: {
    isWorkCalendar: boolean;
    workDomains: readonly string[];
    customWorkKeywordPatterns: readonly RegExp[];
  },
): boolean {
  if (context.isWorkCalendar) return true;

  if (emailMatchesWorkDomain(event.organizer?.email, context.workDomains)) return true;
  if (emailMatchesWorkDomain(event.creator?.email, context.workDomains)) return true;
  if (
    event.attendees?.some((attendee) => emailMatchesWorkDomain(attendee.email, context.workDomains))
  ) {
    return true;
  }

  const summary = truncateCodePoints(event.summary ?? "", MAX_INSPECT_TEXT_CHARS);
  const description = truncateCodePoints(event.description ?? "", MAX_INSPECT_TEXT_CHARS);
  const location = truncateCodePoints(event.location ?? "", MAX_INSPECT_TEXT_CHARS);
  const fields = [summary, description, location];

  for (const field of fields) {
    if (!field) continue;
    if (STRONG_WORK_KEYWORD_RE.test(field)) return true;
    if (context.customWorkKeywordPatterns.some((re) => re.test(field))) return true;
    if (textMentionsWorkDomain(field, context.workDomains)) return true;
  }

  const hasWorkMarker =
    hasConferenceLink(event) ||
    (event.attendees !== undefined && event.attendees !== null && event.attendees.length >= 2);
  if (hasWorkMarker && SOFT_WORK_KEYWORD_RE.test(summary)) return true;

  return false;
}

function scrubNonWorkTitle(
  rawSummary: string | null | undefined,
  options: Pick<PhoneCalendarReadConfig, "extraSecrets" | "extraScrubber">,
): string {
  if (!rawSummary) return "busy";
  const prebounded = truncateCodePoints(rawSummary, MAX_INSPECT_TEXT_CHARS);
  const withoutLinks = prebounded.replace(URL_OR_MEETING_LINK_RE, " ");
  const scrubbed = scrubPersonalData(withoutLinks, {
    extraSecrets: options.extraSecrets,
    extraScrubber: options.extraScrubber,
  });
  const collapsed = scrubbed
    .replace(/[\r\n\t\p{Cc}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const bounded = boundedTitle(collapsed);
  return bounded.length > 0 ? bounded : "busy";
}

async function raceWithAbort<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw new CalendarApiError("Aborted");
  const cancelled = Promise.withResolvers<never>();
  const onAbort = () => cancelled.reject(new CalendarApiError("Aborted"));
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([cancelled.promise, work()]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function googleCalendarJsonRequest(
  dependencies: PhoneCalendarDependencies,
  url: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  signal: AbortSignal,
  current: () => boolean,
  body?: unknown,
): Promise<unknown> {
  assertGoogleCalendarApiUrl(url);
  if (signal.aborted || !current()) throw new CalendarApiError("Aborted");

  const token = await dependencies.accessToken(signal);
  if (
    signal.aborted ||
    !current() ||
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > 4096 ||
    !BEARER_TOKEN_RE.test(token)
  ) {
    throw new CalendarApiError("Unavailable token");
  }

  // What has been sent to the calendar may already stand there, so its answer is read even if the
  // call ends meanwhile. Reading needs the authority to the end.
  const mayRead = method === "GET" ? current : () => true;
  const response = await dependencies.fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      ...(body !== undefined && { "content-type": "application/json" }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal,
    redirect: "error",
    proxy: false,
    credentials: "omit",
    cache: "no-store",
  });

  if (
    method === "DELETE" &&
    response.status === 204 &&
    !response.redirected &&
    (!response.url || response.url === url)
  )
    return;
  if (
    signal.aborted ||
    !mayRead() ||
    !response.ok ||
    response.redirected ||
    (response.url !== "" && response.url !== url) ||
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
      "application/json" ||
    !response.body
  ) {
    void response.body?.cancel().catch(() => undefined);
    throw new CalendarApiError("Google Calendar API request failed", response.status);
  }

  const reader = response.body.getReader();
  const stop = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted || !mayRead()) throw new CalendarApiError("Aborted");
      if (done) break;
      total += value.byteLength;
      if (total > MAX_REPLY_BYTES) throw new CalendarApiError("Reply too large");
      chunks.push(value);
    }
    const merged = Buffer.concat(chunks, total);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(merged);
    return JSON.parse(text);
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
    reader.releaseLock();
  }
}

/**
 * Smart `"work"`-redacted calendar reader for `external_phone` calls.
 * Preserves non-work scheduling/travel context internally while stripping all attendees,
 * meeting links, organizer details, and descriptions, and redacting Brave/work events to `"work"`.
 */
export function phoneCalendarList(
  config: PhoneCalendarReadConfig,
  dependencies: PhoneCalendarDependencies,
) {
  if (config.calendars.length === 0) {
    throw new Error("At least one calendar source is required for phone_calendar_list");
  }
  const workCalendarSet = new Set(
    (config.workCalendarIds ?? []).map((id) => calendarIdSchema.parse(id).toLowerCase()),
  );
  const calendars = config.calendars.map((entry) => {
    const id = calendarIdSchema.parse(entry.calendarId);
    return {
      calendarId: id,
      isWork: entry.isWork === true || workCalendarSet.has(id.toLowerCase()),
    };
  });
  const workDomains = (config.workDomains ?? DEFAULT_WORK_DOMAINS)
    .map((domain) => domain.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
  const customWorkKeywordPatterns = (config.workKeywords ?? [])
    .map((kw) => kw.trim())
    .filter(Boolean)
    .map(buildKeywordRegExp);

  return {
    bind(isAuthorized: () => boolean): OperatorToolBinding {
      return {
        tools: [
          {
            name: phoneCalendarListToolName,
            description:
              "List upcoming events across Bex's calendars for scheduling and availability checks (default: now to +14 days, max span 60 days). " +
              "Work/Brave meetings are redacted to 'work'; attendees, meeting links, and descriptions are stripped. " +
              CALENDAR_CONFIDENTIALITY_NOTICE,
            inputSchema: listInputSchema,
            validateRawArguments: true as const,
          },
        ],
        async invoke(name, args, { signal }) {
          const current = () => !signal?.aborted && isAuthorized() === true;
          if (!current()) return listStale;
          if (name !== phoneCalendarListToolName) return listInvalid;
          const parsed = listInputSchema.safeParse(args);
          if (!parsed.success) return listInvalid;

          const nowDate = (dependencies.now ?? (() => new Date()))();
          const timeMin = parsed.data.timeMin ?? nowDate.toISOString();
          const startMs = Date.parse(timeMin);
          if (!Number.isFinite(startMs)) return listInvalid;
          const timeMax =
            parsed.data.timeMax ??
            new Date(startMs + DEFAULT_LOOKAHEAD_DAYS * MS_PER_DAY).toISOString();
          const endMs = Date.parse(timeMax);
          if (
            !Number.isFinite(endMs) ||
            endMs <= startMs ||
            endMs - startMs > MAX_SPAN_DAYS * MS_PER_DAY
          ) {
            return listInvalid;
          }
          const maxResults = parsed.data.maxResults ?? DEFAULT_MAX_RESULTS;

          const lifetime = new AbortController();
          const signals = [lifetime.signal, AbortSignal.timeout(DEADLINE_MS)];
          if (signal) signals.push(signal);
          const requestSignal = AbortSignal.any(signals);

          try {
            return await raceWithAbort(requestSignal, async () => {
              const byKey = new Map<
                string,
                { event: RedactedPhoneCalendarEvent; isWork: boolean; sortMs: number }
              >();
              let resolvedTimeZone: string | null = null;
              let truncated = false;

              const fields =
                "timeZone,nextPageToken,items(id,status,summary,description,location,start,end,organizer(email),creator(email),attendees(email),hangoutLink,conferenceData)";

              for (const source of calendars) {
                const params = new URLSearchParams({
                  singleEvents: "true",
                  orderBy: "startTime",
                  timeMin,
                  timeMax,
                  maxResults: String(maxResults),
                  fields,
                });
                const url = `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(source.calendarId)}/events?${params}`;
                const rawPage = await googleCalendarJsonRequest(
                  dependencies,
                  url,
                  "GET",
                  requestSignal,
                  current,
                );
                const page = googleEventsPageSchema.safeParse(rawPage);
                if (!page.success) return current() ? listUnavailable : listStale;
                if (!resolvedTimeZone && page.data.timeZone) {
                  const tz = timeZoneSchema.safeParse(page.data.timeZone);
                  if (tz.success) resolvedTimeZone = tz.data;
                }
                if (page.data.nextPageToken) truncated = true;

                for (const row of page.data.items) {
                  const eventParsed = googleRawEventSchema.safeParse(row);
                  if (!eventParsed.success) {
                    // Never silently hide a potentially busy slot when a row cannot be parsed.
                    truncated = true;
                    continue;
                  }
                  if (eventParsed.data.status === "cancelled") continue;

                  const raw = eventParsed.data;
                  if (raw.start.allDay !== raw.end.allDay) {
                    truncated = true;
                    continue;
                  }
                  const start = raw.start.value;
                  const end = raw.end.value;
                  const eventStartMs = Date.parse(start);
                  const eventEndMs = Date.parse(end);
                  if (!Number.isFinite(eventStartMs) || !Number.isFinite(eventEndMs)) {
                    truncated = true;
                    continue;
                  }
                  if (eventEndMs < eventStartMs) {
                    truncated = true;
                    continue;
                  }

                  const isWork = isWorkCalendarEvent(raw, {
                    isWorkCalendar: source.isWork,
                    workDomains,
                    customWorkKeywordPatterns,
                  });

                  const title = isWork ? "work" : scrubNonWorkTitle(raw.summary, config);
                  const projected: RedactedPhoneCalendarEvent = {
                    title,
                    status: raw.status,
                    allDay: raw.start.allDay,
                    start,
                    end,
                  };

                  const dedupKey = raw.id
                    ? `id:${raw.id}:${start}`
                    : `slot:${start}:${end}:${raw.start.allDay}`;
                  const existing = byKey.get(dedupKey);
                  if (!existing) {
                    byKey.set(dedupKey, { event: projected, isWork, sortMs: eventStartMs });
                  } else if (isWork && !existing.isWork) {
                    // Fail closed: if any calendar classifies the same event as work, keep "work".
                    byKey.set(dedupKey, { event: projected, isWork: true, sortMs: eventStartMs });
                  }
                }
              }

              if (!current()) return listStale;

              const sorted = [...byKey.values()].toSorted((a, b) => {
                if (a.sortMs !== b.sortMs) return a.sortMs - b.sortMs;
                return a.event.start.localeCompare(b.event.start);
              });
              if (sorted.length > maxResults) truncated = true;
              const events = sorted.slice(0, maxResults).map((entry) => entry.event);

              const scrubbedEvents = config.asyncScrubber
                ? await Promise.all(
                    events.map(async (event) => ({
                      ...event,
                      title: truncateCodePoints(
                        await applyAsyncScrubber(event.title, config.asyncScrubber),
                        MAX_TITLE_CHARS,
                      ),
                    })),
                  )
                : events;
              if (!current()) return listStale;

              return {
                kind: "untrusted",
                source: "phone_calendar",
                data: {
                  observedAt: nowDate.toISOString(),
                  timeMin,
                  timeMax,
                  timeZone: resolvedTimeZone,
                  truncated,
                  events: scrubbedEvents,
                  confidentialityNotice: CALENDAR_CONFIDENTIALITY_NOTICE,
                },
              } as const;
            });
          } catch {
            return current() ? listUnavailable : listStale;
          } finally {
            lifetime.abort();
          }
        },
      };
    },
  };
}

/** What goes into the calendar from a call, without personal data that nobody needs there. */
export async function cleanEvent(
  {
    title,
    location,
    notes,
  }: Pick<z.infer<typeof createEventInputSchema>, "title" | "location" | "notes">,
  config: Pick<PaCalendarWriteConfig, "extraSecrets" | "extraScrubber" | "asyncScrubber">,
) {
  const { extraSecrets, extraScrubber, asyncScrubber } = config;
  const scrubbed = async (value: string, controls: RegExp, maxChars: number) => {
    const text = scrubPersonalData(value, { extraSecrets, extraScrubber });
    const clean = await applyAsyncScrubber(text, asyncScrubber);
    return truncateCodePoints(clean.replace(controls, " ").trim(), maxChars);
  };
  const cleanTitle = await scrubbed(title, /[\r\n\t\p{Cc}]+/gu, 200);
  if (!cleanTitle) return;
  const cleanLocation = location && (await scrubbed(location, /[\r\n\t\p{Cc}]+/gu, 300));
  const cleanNotes = notes && (await scrubbed(notes, /(?:(?!\n|\r|\t)\p{Cc})+/gu, MAX_NOTES_CHARS));
  return {
    title: cleanTitle,
    ...(cleanLocation && { location: cleanLocation }),
    ...(cleanNotes && { notes: cleanNotes }),
  };
}

/**
 * Writes bookings exclusively to Bex's dedicated `"PA Calendar"` (resolving or auto-creating it).
 * Hard invariant: NEVER writes to `"primary"` (neither by alias nor by primary calendar email ID).
 */
export function paCalendarCreateEvent(
  config: PaCalendarWriteConfig,
  dependencies: PhoneCalendarDependencies,
) {
  const paCalendarName = (config.paCalendarName ?? DEFAULT_PA_CALENDAR_NAME).trim();
  if (!paCalendarName || paCalendarName.length > 120) {
    throw new Error("PA Calendar name must be a non-empty string up to 120 characters");
  }
  const configuredPaCalendarId =
    config.paCalendarId !== undefined ? paCalendarIdSchema.parse(config.paCalendarId) : undefined;
  const defaultTimeZone =
    config.defaultTimeZone !== undefined ? timeZoneSchema.parse(config.defaultTimeZone) : undefined;

  let cachedCalendarId: string | undefined;
  let resolvingPromise: Promise<string> | undefined;

  async function verifyConfiguredCalendarId(
    calendarId: string,
    signal: AbortSignal,
    current: () => boolean,
  ): Promise<string> {
    const params = new URLSearchParams({ fields: "id,primary,accessRole" });
    const url = `${CALENDAR_API_BASE}/users/me/calendarList/${encodeURIComponent(calendarId)}?${params}`;
    const raw = await googleCalendarJsonRequest(dependencies, url, "GET", signal, current);
    const entry = googleCalendarListEntrySchema.parse(raw);
    if (
      entry.primary === true ||
      entry.id.trim().toLowerCase() === "primary" ||
      (entry.accessRole !== "owner" && entry.accessRole !== "writer")
    ) {
      throw new CalendarApiError("Configured PA Calendar is primary or not writable");
    }
    return paCalendarIdSchema.parse(entry.id);
  }

  async function resolveOrCreatePaCalendarIdInner(
    signal: AbortSignal,
    current: () => boolean,
  ): Promise<string> {
    if (configuredPaCalendarId !== undefined) {
      const verified = await verifyConfiguredCalendarId(configuredPaCalendarId, signal, current);
      cachedCalendarId = verified;
      return verified;
    }

    const targetLower = paCalendarName.toLowerCase();
    let pageToken: string | undefined;

    for (let page = 0; page < MAX_CALENDAR_LIST_PAGES; page++) {
      const params = new URLSearchParams({
        fields: "nextPageToken,items(id,summary,primary,accessRole)",
        minAccessRole: "writer",
      });
      if (pageToken) params.set("pageToken", pageToken);

      const url = `${CALENDAR_API_BASE}/users/me/calendarList?${params}`;
      const raw = await googleCalendarJsonRequest(dependencies, url, "GET", signal, current);
      const parsed = googleCalendarListSchema.parse(raw);

      const match = parsed.items.find(
        (item) =>
          item.primary !== true &&
          item.id.trim().toLowerCase() !== "primary" &&
          (item.accessRole === "owner" || item.accessRole === "writer") &&
          item.summary?.trim().toLowerCase() === targetLower,
      );
      if (match) {
        cachedCalendarId = paCalendarIdSchema.parse(match.id);
        return cachedCalendarId;
      }

      if (!parsed.nextPageToken) {
        pageToken = undefined;
        break;
      }
      pageToken = parsed.nextPageToken;
    }

    if (pageToken) {
      throw new CalendarApiError("Calendar list pagination limit exceeded");
    }

    // Dedicated PA Calendar does not exist yet — create it automatically (never fall back to primary).
    const createUrl = `${CALENDAR_API_BASE}/calendars`;
    const createdRaw = await googleCalendarJsonRequest(
      dependencies,
      createUrl,
      "POST",
      signal,
      current,
      {
        summary: paCalendarName,
        ...(defaultTimeZone ? { timeZone: defaultTimeZone } : {}),
      },
    );
    const created = googleCreatedCalendarSchema.parse(createdRaw);
    if (created.primary === true || created.id.trim().toLowerCase() === "primary") {
      throw new CalendarApiError("Refusing to write to primary calendar");
    }
    cachedCalendarId = paCalendarIdSchema.parse(created.id);
    return cachedCalendarId;
  }

  async function resolveOrCreatePaCalendarId(
    signal: AbortSignal,
    current: () => boolean,
  ): Promise<string> {
    if (cachedCalendarId) {
      if (cachedCalendarId.toLowerCase() === "primary") {
        throw new CalendarApiError("Refusing to write to primary calendar");
      }
      return cachedCalendarId;
    }
    if (!resolvingPromise) {
      const run = resolveOrCreatePaCalendarIdInner(signal, current).finally(() => {
        if (resolvingPromise === run) resolvingPromise = undefined;
      });
      resolvingPromise = run;
    }
    return await resolvingPromise;
  }

  return {
    bind(isAuthorized: () => boolean): OperatorToolBinding {
      return {
        tools: [
          {
            name: paCalendarCreateEventToolName,
            description:
              `Create a confirmed booking or appointment on Bex's dedicated "${paCalendarName}" Google Calendar ` +
              "(auto-resolves or auto-creates it; never writes to Bex's primary calendar). " +
              "Include confirmation references or venue phone numbers in notes (scrubbed and bounded to 500 chars).",
            inputSchema: createEventInputSchema,
            validateRawArguments: true as const,
          },
        ],
        async invoke(
          name,
          args,
          { signal, calendarEventId, calendarEntry, calendarStillAuthorized },
        ) {
          const current = () =>
            !signal?.aborted && isAuthorized() === true && (calendarStillAuthorized?.() ?? true);
          if (!current()) return createStale;
          if (calendarEventId !== undefined && !/^[a-f0-9]{32}$/.test(calendarEventId))
            return createInvalid;
          if (name !== paCalendarCreateEventToolName) return createInvalid;
          if (calendarEntry && !calendarEventId) return createInvalid;
          const ownEntry = async (url: string, request: AbortSignal) => {
            const raw = await googleCalendarJsonRequest(dependencies, url, "GET", request, current);
            const gone = z
              .object({ id: z.literal(calendarEventId!), status: z.literal("cancelled") })
              .safeParse(raw);
            if (gone.success) return gone.data;
            return z
              .object({
                id: z.literal(calendarEventId!),
                status: z.enum(["confirmed", "tentative"]),
                location: z.string().nullish(),
                description: z.string().nullish(),
                extendedProperties: z.object({
                  private: z.object({
                    overseerGoal: z.literal(calendarEntry!.marker(calendarEventId!)),
                  }),
                }),
              })
              .parse(raw);
          };
          if (calendarEntry?.action === "remove") {
            const timeout = AbortSignal.timeout(DEADLINE_MS);
            const request = signal ? AbortSignal.any([signal, timeout]) : timeout;
            try {
              const calendarId = await resolveOrCreatePaCalendarId(request, current);
              const url = `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${calendarEventId}`;
              const entry = await ownEntry(url, request);
              if (entry.status !== "cancelled")
                await googleCalendarJsonRequest(dependencies, url, "DELETE", request, current);
              return {
                kind: "untrusted",
                source: "pa_calendar",
                data: { removed: calendarEventId },
              };
            } catch {
              return {
                kind: "denied",
                reason: "Could not verify removal of this goal’s calendar entry.",
              };
            }
          }
          const parsed = createEventInputSchema.safeParse(args);
          if (!parsed.success) return createInvalid;

          const { title, start, end, location, notes, timeZone } = parsed.data;
          if (!isStrictlyAfter(start, end)) return createInvalid;

          const clean = await cleanEvent({ title, location, notes }, config);
          if (!clean) return createInvalid;
          const { title: cleanTitle, location: cleanLocation, notes: cleanNotes } = clean;
          if (!current()) return createStale;

          const lifetime = new AbortController();
          const signals = [lifetime.signal, AbortSignal.timeout(DEADLINE_MS)];
          if (signal) signals.push(signal);
          const requestSignal = AbortSignal.any(signals);

          const effectiveTimeZone = timeZone ?? defaultTimeZone;
          const eventPayload = {
            ...(calendarEventId ? { id: calendarEventId } : {}),
            ...(calendarEntry && {
              extendedProperties: {
                private: { overseerGoal: calendarEntry.marker(calendarEventId!) },
              },
            }),
            summary: cleanTitle,
            start: {
              dateTime: start,
              ...(effectiveTimeZone ? { timeZone: effectiveTimeZone } : {}),
            },
            end: {
              dateTime: end,
              ...(effectiveTimeZone ? { timeZone: effectiveTimeZone } : {}),
            },
            ...(cleanLocation ? { location: cleanLocation } : {}),
            ...(cleanNotes ? { description: cleanNotes } : {}),
          };

          /** The event was sent, and nothing said yet that the calendar turned it down. */
          let unconfirmed = false;
          const retained: string[] = [];
          const postEvent = async (
            calendarId: string,
          ): Promise<z.infer<typeof googleCreatedEventSchema>> => {
            if (calendarId.trim().toLowerCase() === "primary") {
              throw new CalendarApiError("Refusing to write to primary calendar");
            }
            const url = `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events`;
            const posting: PhoneCalendarDependencies = {
              ...dependencies,
              fetch: (...request) => {
                unconfirmed = true;
                return dependencies.fetch(...request);
              },
            };
            try {
              const raw = await googleCalendarJsonRequest(
                posting,
                url,
                "POST",
                requestSignal,
                current,
                eventPayload,
              );
              return googleCreatedEventSchema.parse(raw);
            } catch (error) {
              const status = error instanceof CalendarApiError ? error.status : undefined;
              if (status !== undefined && status !== 409 && status >= 400 && status < 500)
                unconfirmed = false;
              if (!calendarEventId || status !== 409) throw error;
              if (calendarEntry) {
                unconfirmed = false;
                const address = `${url}/${calendarEventId}`;
                const before = await ownEntry(address, requestSignal);
                if (before.status === "cancelled") {
                  if (!current()) throw new CalendarApiError("Permission withdrawn");
                  calendarEventId = calendarEntry.replaceCancelled(calendarEventId);
                  eventPayload.id = calendarEventId;
                  eventPayload.extendedProperties = {
                    private: { overseerGoal: calendarEntry.marker(calendarEventId!) },
                  };
                  return postEvent(calendarId);
                }
                if (!cleanLocation && before.location) retained.push("location");
                if (!cleanNotes && before.description) retained.push("notes");
                const { id: _, ...changes } = eventPayload;
                const updated = await googleCalendarJsonRequest(
                  posting,
                  address,
                  "PATCH",
                  requestSignal,
                  current,
                  changes,
                );
                return googleCreatedEventSchema
                  .extend({ id: z.literal(calendarEventId) })
                  .parse(updated);
              }
              // The first POST may have committed before a lost response. A conflict
              // alone does not prove that a live event exists.
              const raw = await googleCalendarJsonRequest(
                dependencies,
                `${url}/${calendarEventId}`,
                "GET",
                requestSignal,
                current,
              ).catch(() => {
                throw new CalendarApiError("Could not verify existing event");
              });
              return googleCreatedEventSchema
                .extend({
                  id: z.literal(calendarEventId),
                  status: z.enum(["confirmed", "tentative"]),
                  start: z.object({
                    dateTime: z.string().refine((value) => Date.parse(value) === Date.parse(start)),
                  }),
                  // Its end may have been an estimate, so the one it has is reported.
                  end: z.object({ dateTime: z.string() }),
                })
                .parse(raw);
            }
          };

          try {
            return await raceWithAbort(requestSignal, async () => {
              let targetCalendarId = await resolveOrCreatePaCalendarId(requestSignal, current);
              let created: z.infer<typeof googleCreatedEventSchema>;
              try {
                created = await postEvent(targetCalendarId);
              } catch (error) {
                // If an auto-resolved cached PA Calendar was deleted externally, re-resolve/create once.
                if (
                  error instanceof CalendarApiError &&
                  error.status === 404 &&
                  configuredPaCalendarId === undefined
                ) {
                  if (cachedCalendarId === targetCalendarId) {
                    cachedCalendarId = undefined;
                  }
                  targetCalendarId = await resolveOrCreatePaCalendarId(requestSignal, current);
                  created = await postEvent(targetCalendarId);
                } else {
                  throw error;
                }
              }

              return {
                kind: "untrusted",
                source: "pa_calendar",
                data: {
                  eventId: created.id,
                  ...(retained.length && { retainedFromPreviousEntry: retained }),
                  calendarName: paCalendarName,
                  start: created.start?.dateTime ?? created.start?.date ?? start,
                  end: created.end?.dateTime ?? created.end?.date ?? end,
                  htmlLink: sanitizeGoogleCalendarHtmlLink(created.htmlLink),
                },
              } as const;
            });
          } catch {
            if (unconfirmed) return createUnconfirmed;
            return current() ? createUnavailable : createStale;
          } finally {
            lifetime.abort();
          }
        },
      };
    },
  };
}

/** Convenience helper combining `phone_calendar_list` and `pa_calendar_create_event` into one binding. */
export function phoneCalendarTools(
  config: PhoneCalendarReadConfig & PaCalendarWriteConfig,
  dependencies: PhoneCalendarDependencies,
) {
  const reader = phoneCalendarList(config, dependencies);
  const writer = paCalendarCreateEvent(config, dependencies);

  return {
    bind(isAuthorized: () => boolean): OperatorToolBinding {
      const readBinding = reader.bind(isAuthorized);
      const writeBinding = writer.bind(isAuthorized);
      return {
        tools: [...readBinding.tools, ...writeBinding.tools],
        async invoke(name, args, call) {
          if (name === phoneCalendarListToolName) return readBinding.invoke(name, args, call);
          if (name === paCalendarCreateEventToolName) return writeBinding.invoke(name, args, call);
          return { kind: "denied", reason: `Unknown phone calendar tool "${name}"` } as const;
        },
      };
    },
  };
}

export type PhoneCalendarListBinding = Pick<ReturnType<typeof phoneCalendarList>, "bind">;
export type PaCalendarCreateEventBinding = Pick<ReturnType<typeof paCalendarCreateEvent>, "bind">;
export type PhoneCalendarToolsBinding = Pick<ReturnType<typeof phoneCalendarTools>, "bind">;
