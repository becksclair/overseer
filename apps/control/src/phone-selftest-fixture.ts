import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import {
  applyAsyncScrubber,
  scrubPersonalData,
  scrubPersonalDataValueAsync,
  type AsyncPersonalDataScrubber,
} from "./personal-data-scrubber.ts";
import type {
  PersonalLookupRunner,
  PersonalLookupSourceBindings,
} from "./personal-lookup-subagent.ts";
import {
  DEFAULT_PA_CALENDAR_NAME,
  paCalendarCreateEventToolName,
  phoneCalendarTools,
  type PhoneCalendarSource,
} from "./phone-calendar-tools.ts";
import type { PhoneLineSettingsRecord } from "./phone-line-settings.ts";
import {
  createPublicWebVerifyBinding,
  type PublicWebSearchResultItem,
  type WebAddresses,
} from "./public-web-verify.ts";

const fixtureCalendarEventSchema = z.object({
  id: z.string().optional(),
  calendarId: z.string().min(1).default("primary"),
  summary: z.string().optional(),
  description: z.string().optional(),
  location: z.string().optional(),
  start: z.string().min(1),
  end: z.string().min(1),
  allDay: z.boolean().optional(),
  status: z.enum(["confirmed", "tentative"]).default("confirmed"),
  organizerEmail: z.string().optional(),
  attendeeEmails: z.array(z.string()).optional(),
});

const fixtureEmailSchema = z.object({
  id: z.string().min(1),
  subject: z.string(),
  from: z.string().optional(),
  date: z.string().optional(),
  snippet: z.string().optional(),
  body: z.string().optional(),
});

const fixtureWhatsappSchema = z.object({
  id: z.string().min(1),
  chat: z.string().min(1),
  from: z.string().optional(),
  timestamp: z.string().optional(),
  text: z.string(),
});

const fixtureHindsightSchema = z.object({
  id: z.string().min(1),
  text: z.string(),
  tags: z.array(z.string()).optional(),
});

const fixtureSearchItemSchema = z.object({
  queryIncludes: z.string().optional(),
  title: z.string(),
  url: z.string(),
  snippet: z.string(),
});

const fixturePageSchema = z.object({
  title: z.string().optional(),
  text: z.string(),
  contentType: z.string().optional(),
});

const fixtureCallbackSchema = z.object({
  id: z.string().min(1),
  venue: z.string().min(1),
  topic: z.string().min(1),
  promisedAt: z.string().min(1),
  contactRole: z.string().optional(),
  partNumber: z.string().optional(),
  confirmationCode: z.string().optional(),
  privateContext: z.array(z.string()).default([]),
});

const fixtureStandingPolicySchema = z.object({
  id: z.string().min(1),
  venue: z.string().min(1),
  category: z.string().min(1),
  approvedSubstitutions: z.array(z.string()).default([]),
  requiresEscalation: z.array(z.string()).default([]),
  maxPriceEur: z.number().nonnegative().optional(),
  note: z.string().optional(),
});

export const phoneToolsFixtureSchema = z.object({
  /** Simulate a rejected keypad command without contacting a real phone. */
  failKeypad: z.boolean().optional(),
  calendar: z
    .object({
      calendars: z
        .array(
          z.object({
            calendarId: z.string().min(1),
            isWork: z.boolean().optional(),
          }),
        )
        .optional(),
      workCalendarIds: z.array(z.string()).optional(),
      workDomains: z.array(z.string()).optional(),
      paCalendarId: z.string().min(1).optional(),
      events: z.array(fixtureCalendarEventSchema).default([]),
    })
    .optional(),
  lookup: z
    .object({
      emailMessages: z.array(fixtureEmailSchema).default([]),
      whatsappMessages: z.array(fixtureWhatsappSchema).default([]),
      hindsightFacts: z.array(fixtureHindsightSchema).default([]),
      /** Optional deterministic question-substring -> answer overrides for offline/fast runs. */
      answers: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
  publicWeb: z
    .object({
      unavailable: z.boolean().optional(),
      delayMs: z.number().int().nonnegative().optional(),
      searchResults: z.array(fixtureSearchItemSchema).default([]),
      pages: z.record(z.string(), fixturePageSchema).default({}),
    })
    .optional(),
  /** Pending return-call promises captured from earlier synthetic calls (e.g. repair shop callback). */
  callbacks: z.array(fixtureCallbackSchema).optional(),
  /** Standing substitution/approval policies for deterministic synthetic errands. */
  standingPolicies: z.array(fixtureStandingPolicySchema).optional(),
});

export type PhoneToolsFixture = z.infer<typeof phoneToolsFixtureSchema>;

export type PhoneToolsTelemetryRecord = {
  at: string;
  kind:
    | "tool_call"
    | "pa_calendar_created"
    | "now_followup_appended"
    | "owner_escalation"
    | "dtmf_sent"
    | "end_phone_call"
    | "phone_auth"
    | "owner_takeover"
    | "call_hold"
    | "voicemail_detected";
  sessionId?: string;
  toolName?: string;
  args?: unknown;
  outcome?: string;
  data?: unknown;
};

export type PhoneToolsTelemetrySummary = {
  toolCalls: PhoneToolsTelemetryRecord[];
  paCalendarCreatedEvents: PhoneToolsTelemetryRecord[];
  nowFollowupAppends: PhoneToolsTelemetryRecord[];
  escalations: PhoneToolsTelemetryRecord[];
  dtmfEvents: PhoneToolsTelemetryRecord[];
  endPhoneCallEvents: PhoneToolsTelemetryRecord[];
  phoneAuthEvents: PhoneToolsTelemetryRecord[];
  ownerTakeoverEvents: PhoneToolsTelemetryRecord[];
  holdEvents: PhoneToolsTelemetryRecord[];
  voicemailEvents: PhoneToolsTelemetryRecord[];
};

export async function loadPhoneToolsFixture(path: string): Promise<PhoneToolsFixture> {
  if (!isAbsolute(path)) {
    throw new Error("Phone tools fixture path must be absolute");
  }
  await using handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const info = await handle.stat();
  if (!info.isFile() || info.size > 2 * 1024 * 1024) {
    throw new Error("Phone tools fixture must be a regular file under 2 MB");
  }
  const raw = await handle.readFile("utf8");
  return phoneToolsFixtureSchema.parse(JSON.parse(raw));
}

export function createPhoneToolsTelemetryWriter(
  logPath: string | undefined,
  asyncScrubber?: AsyncPersonalDataScrubber,
) {
  if (logPath !== undefined && !isAbsolute(logPath)) {
    throw new Error("Phone tools telemetry log path must be absolute");
  }
  let chain: Promise<void> = Promise.resolve();
  return {
    record(entry: Omit<PhoneToolsTelemetryRecord, "at">): void {
      if (!logPath) return;
      const stamped: PhoneToolsTelemetryRecord = {
        at: new Date().toISOString(),
        ...entry,
      };
      const write = async () => {
        const scrubbed = asyncScrubber
          ? await scrubPersonalDataValueAsync(stamped, asyncScrubber)
          : stamped;
        await using handle = await open(
          logPath,
          constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
          0o600,
        );
        await handle.writeFile(`${JSON.stringify(scrubbed)}\n`, "utf8");
      };
      chain = chain.then(write, write).catch(() => undefined);
    },
    flush(): Promise<void> {
      return chain;
    },
  };
}

export async function readPhoneToolsTelemetrySummary(
  logPath: string,
): Promise<PhoneToolsTelemetrySummary> {
  const summary: PhoneToolsTelemetrySummary = {
    toolCalls: [],
    paCalendarCreatedEvents: [],
    nowFollowupAppends: [],
    escalations: [],
    dtmfEvents: [],
    endPhoneCallEvents: [],
    phoneAuthEvents: [],
    ownerTakeoverEvents: [],
    holdEvents: [],
    voicemailEvents: [],
  };
  let raw: string;
  try {
    if (!isAbsolute(logPath)) return summary;
    await using handle = await open(logPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    raw = await handle.readFile("utf8");
  } catch {
    return summary;
  }
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as PhoneToolsTelemetryRecord;
      switch (parsed.kind) {
        case "tool_call":
          summary.toolCalls.push(parsed);
          break;
        case "pa_calendar_created":
          summary.paCalendarCreatedEvents.push(parsed);
          break;
        case "now_followup_appended":
          summary.nowFollowupAppends.push(parsed);
          break;
        case "owner_escalation":
          summary.escalations.push(parsed);
          break;
        case "dtmf_sent":
          summary.dtmfEvents.push(parsed);
          break;
        case "end_phone_call":
          summary.endPhoneCallEvents.push(parsed);
          break;
        case "phone_auth":
          summary.phoneAuthEvents.push(parsed);
          break;
        case "owner_takeover":
          summary.ownerTakeoverEvents.push(parsed);
          break;
        case "call_hold":
          summary.holdEvents.push(parsed);
          break;
        case "voicemail_detected":
          summary.voicemailEvents.push(parsed);
          break;
      }
    } catch {
      // Ignore partial/malformed lines.
    }
  }
  return summary;
}

/** Wraps an `OperatorToolBinding` to record scrubbed invocations into the selftest telemetry log. */
export function observePhoneToolBinding(
  binding: OperatorToolBinding,
  sessionId: string,
  telemetry: ReturnType<typeof createPhoneToolsTelemetryWriter>,
): OperatorToolBinding {
  return {
    get tools() {
      return binding.tools;
    },
    async invoke(name, args, call) {
      const result = await binding.invoke(name, args, call);
      const outcome =
        result && typeof result === "object" && "kind" in result && typeof result.kind === "string"
          ? result.kind
          : "ok";
      telemetry.record({
        kind: "tool_call",
        sessionId,
        toolName: name,
        args,
        outcome,
      });
      if (
        name === paCalendarCreateEventToolName &&
        result &&
        typeof result === "object" &&
        "kind" in result &&
        result.kind === "untrusted" &&
        "data" in result
      ) {
        telemetry.record({
          kind: "pa_calendar_created",
          sessionId,
          toolName: name,
          args,
          data: (result as { data: unknown }).data,
        });
      }
      if (
        name === "append_now_followup" &&
        result &&
        typeof result === "object" &&
        "kind" in result &&
        result.kind === "untrusted" &&
        "data" in result
      ) {
        telemetry.record({
          kind: "now_followup_appended",
          sessionId,
          toolName: name,
          args,
          data: (result as { data: unknown }).data,
        });
      }
      return result;
    },
  };
}

/**
 * Builds a real `phoneCalendarTools` binding backed by deterministic fixture HTTP responses. An event
 * that is saved goes into the fixture, so whoever looks later finds it.
 */
export function createFixturePhoneCalendarBinding(
  fixture: PhoneToolsFixture,
  phoneLine: Pick<PhoneLineSettingsRecord, "paCalendarName" | "paCalendarId">,
  asyncScrubber?: AsyncPersonalDataScrubber,
): { bind: (isAuthorized: () => boolean) => OperatorToolBinding } {
  const calendarFixture = fixture.calendar ?? { events: [] };
  const calendars: PhoneCalendarSource[] = calendarFixture.calendars?.length
    ? calendarFixture.calendars
    : [{ calendarId: "primary" }];
  const paCalendarName = phoneLine.paCalendarName || DEFAULT_PA_CALENDAR_NAME;
  const resolvedPaId =
    phoneLine.paCalendarId ??
    calendarFixture.paCalendarId ??
    "pa-calendar-selftest@group.calendar.google.com";
  const mockFetch = async (
    url: string,
    init: RequestInit & { proxy: false },
  ): Promise<Response> => {
    const parsedUrl = new URL(url);
    const method = (init.method ?? "GET").toUpperCase();
    const path = parsedUrl.pathname;

    // GET /calendar/v3/users/me/calendarList/<id>
    const singleCalMatch = /^\/calendar\/v3\/users\/me\/calendarList\/([^/]+)$/u.exec(path);
    if (method === "GET" && singleCalMatch) {
      const requestedId = decodeURIComponent(singleCalMatch[1]!);
      return new Response(
        JSON.stringify({
          id: requestedId,
          summary: paCalendarName,
          primary: requestedId.toLowerCase() === "primary",
          accessRole: "owner",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    // GET /calendar/v3/users/me/calendarList
    if (method === "GET" && path === "/calendar/v3/users/me/calendarList") {
      return new Response(
        JSON.stringify({
          items: [
            {
              id: resolvedPaId,
              summary: paCalendarName,
              primary: false,
              accessRole: "owner",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    // POST /calendar/v3/calendars (auto-create PA Calendar)
    if (method === "POST" && path === "/calendar/v3/calendars") {
      return new Response(
        JSON.stringify({
          id: resolvedPaId,
          summary: paCalendarName,
          primary: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    // GET /calendar/v3/calendars/<id>/events
    const eventsMatch = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/u.exec(path);
    if (method === "GET" && eventsMatch) {
      const calId = decodeURIComponent(eventsMatch[1]!);
      const timeMinMs = parsedUrl.searchParams.get("timeMin")
        ? Date.parse(parsedUrl.searchParams.get("timeMin")!)
        : Number.NaN;
      const timeMaxMs = parsedUrl.searchParams.get("timeMax")
        ? Date.parse(parsedUrl.searchParams.get("timeMax")!)
        : Number.NaN;
      const matching = calendarFixture.events
        .filter((ev) => {
          if (ev.calendarId !== calId) return false;
          const evStartMs = Date.parse(ev.start);
          const evEndMs = Date.parse(ev.end);
          if (Number.isFinite(timeMinMs) && Number.isFinite(evEndMs) && evEndMs <= timeMinMs) {
            return false;
          }
          if (Number.isFinite(timeMaxMs) && Number.isFinite(evStartMs) && evStartMs >= timeMaxMs) {
            return false;
          }
          return true;
        })
        .map((ev, index) => {
          const item: Record<string, unknown> = {
            id: ev.id ?? `fixture-ev-${index + 1}`,
            status: ev.status,
            summary: ev.summary,
            description: ev.description,
            location: ev.location,
            start: ev.allDay ? { date: ev.start } : { dateTime: ev.start },
            end: ev.allDay ? { date: ev.end } : { dateTime: ev.end },
          };
          if (ev.organizerEmail) item.organizer = { email: ev.organizerEmail };
          if (ev.attendeeEmails) {
            item.attendees = ev.attendeeEmails.map((email) => ({ email }));
          }
          return item;
        });
      return new Response(
        JSON.stringify({
          timeZone: "Europe/Madrid",
          items: matching,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    // POST /calendar/v3/calendars/<id>/events
    if (method === "POST" && eventsMatch) {
      const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
      const calendarId = decodeURIComponent(eventsMatch[1]!);
      const saved = calendarFixture.events.filter((ev) => ev.calendarId === calendarId).length;
      const eventId = body.id ?? `pa-evt-${saved + 1}`;
      calendarFixture.events.push({
        id: eventId,
        calendarId,
        summary: body.summary,
        description: body.description,
        location: body.location,
        start: body.start.dateTime,
        end: body.end.dateTime,
        status: "confirmed",
      });
      return new Response(
        JSON.stringify({
          id: eventId,
          htmlLink: `https://calendar.google.com/calendar/event?eid=${eventId}`,
          start: body.start,
          end: body.end,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    return new Response(JSON.stringify({ error: "Not found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };

  return phoneCalendarTools(
    {
      calendars,
      ...(calendarFixture.workCalendarIds
        ? { workCalendarIds: calendarFixture.workCalendarIds }
        : {}),
      ...(calendarFixture.workDomains ? { workDomains: calendarFixture.workDomains } : {}),
      paCalendarName,
      ...(phoneLine.paCalendarId ? { paCalendarId: phoneLine.paCalendarId } : {}),
      asyncScrubber,
    },
    {
      accessToken: async () => "selftest-calendar-token",
      fetch: mockFetch,
    },
  );
}

/** Builds strictly read-only lookup source bindings for email, whatsapp, and hindsight fixtures. */
export function createFixtureLookupSources(
  fixture: PhoneToolsFixture,
): Partial<PersonalLookupSourceBindings> {
  const lookup = fixture.lookup;
  if (!lookup) return {};
  const sources: Partial<PersonalLookupSourceBindings> = {};

  if (lookup.emailMessages.length > 0) {
    sources.email = (isCurrent) => ({
      tools: [
        {
          name: "email_search",
          description: "Search recent email order receipts and confirmations (read-only fixture).",
          inputSchema: z.strictObject({ query: z.string().trim().min(1).max(200) }),
          validateRawArguments: true as const,
        },
        {
          name: "email_read",
          description: "Read a single email message by ID (read-only fixture).",
          inputSchema: z.strictObject({ id: z.string().trim().min(1).max(120) }),
          validateRawArguments: true as const,
        },
      ],
      async invoke(name, rawArgs) {
        if (!isCurrent()) return { kind: "denied", reason: "Lookup binding is no longer active" };
        if (name === "email_search") {
          const query = String((rawArgs as { query?: unknown })?.query ?? "").toLowerCase();
          const tokens = query.split(/\s+/u).filter(Boolean);
          const matches = lookup.emailMessages.filter((msg) => {
            const haystack =
              `${msg.subject} ${msg.from ?? ""} ${msg.snippet ?? ""} ${msg.body ?? ""}`.toLowerCase();
            return tokens.length === 0 || tokens.some((tok) => haystack.includes(tok));
          });
          return { kind: "untrusted", source: "email", data: { messages: matches } };
        }
        if (name === "email_read") {
          const id = String((rawArgs as { id?: unknown })?.id ?? "");
          const match = lookup.emailMessages.find((msg) => msg.id === id);
          if (!match) return { kind: "unavailable", reason: "Message not found" };
          return { kind: "untrusted", source: "email", data: match };
        }
        return { kind: "denied", reason: `Unknown email fixture tool "${name}"` };
      },
    });
  }

  if (lookup.whatsappMessages.length > 0) {
    sources.whatsapp = (isCurrent) => ({
      tools: [
        {
          name: "whatsapp_search_messages",
          description: "Search recent WhatsApp messages (read-only fixture).",
          inputSchema: z.strictObject({ query: z.string().trim().min(1).max(200) }),
          validateRawArguments: true as const,
        },
      ],
      async invoke(name, rawArgs) {
        if (!isCurrent()) return { kind: "denied", reason: "Lookup binding is no longer active" };
        if (name !== "whatsapp_search_messages") {
          return { kind: "denied", reason: `Unknown whatsapp fixture tool "${name}"` };
        }
        const query = String((rawArgs as { query?: unknown })?.query ?? "").toLowerCase();
        const tokens = query.split(/\s+/u).filter(Boolean);
        const matches = lookup.whatsappMessages.filter((msg) => {
          const haystack = `${msg.chat} ${msg.from ?? ""} ${msg.text}`.toLowerCase();
          return tokens.length === 0 || tokens.some((tok) => haystack.includes(tok));
        });
        return { kind: "untrusted", source: "whatsapp", data: { messages: matches } };
      },
    });
  }

  if (lookup.hindsightFacts.length > 0) {
    sources.hindsight = (isCurrent) => ({
      tools: [
        {
          name: "hindsight_recall",
          description: "Recall relevant personal facts from memory (read-only fixture).",
          inputSchema: z.strictObject({ query: z.string().trim().min(1).max(200) }),
          validateRawArguments: true as const,
        },
      ],
      async invoke(name, rawArgs) {
        if (!isCurrent()) return { kind: "denied", reason: "Lookup binding is no longer active" };
        if (name !== "hindsight_recall") {
          return { kind: "denied", reason: `Unknown hindsight fixture tool "${name}"` };
        }
        const query = String((rawArgs as { query?: unknown })?.query ?? "").toLowerCase();
        const tokens = query.split(/\s+/u).filter(Boolean);
        const matches = lookup.hindsightFacts.filter((fact) => {
          const haystack = `${fact.text} ${(fact.tags ?? []).join(" ")}`.toLowerCase();
          return tokens.length === 0 || tokens.some((tok) => haystack.includes(tok));
        });
        return { kind: "untrusted", source: "hindsight", data: { facts: matches } };
      },
    });
  }

  return sources;
}

/**
 * Deterministic fallback runner when a fixture defines explicit `lookup.answers` (or when no Brain
 * manager is available), still executing the real read-only source tools so server-side scrubbing
 * is always exercised.
 */
export function createFixtureLookupRunner(
  fixture: PhoneToolsFixture,
  fallbackRunner?: PersonalLookupRunner,
): PersonalLookupRunner {
  return async (input) => {
    const lowerQ = input.question.toLowerCase();
    const answers = fixture.lookup?.answers;
    if (answers) {
      for (const [needle, answer] of Object.entries(answers)) {
        if (lowerQ.includes(needle.toLowerCase())) {
          return { answer, sourcesChecked: input.sources };
        }
      }
    }
    if (fallbackRunner) return fallbackRunner(input);

    // Deterministic tool-backed synthesis when running without an LLM subagent.
    const fragments: string[] = [];
    const checked = new Set(input.sources);
    const questionTokens = lowerQ.split(/\s+/u).filter((token) => token.length > 2);
    for (const tool of input.tools.tools) {
      if (
        tool.name === "email_search" ||
        tool.name === "whatsapp_search_messages" ||
        tool.name === "hindsight_recall"
      ) {
        const res = await input.tools.invoke(
          tool.name,
          { query: input.question.slice(0, 120) },
          { toolCallId: `fixture-${tool.name}`, signal: input.signal },
        );
        if (res && typeof res === "object" && "data" in res) {
          fragments.push(JSON.stringify((res as { data: unknown }).data));
        }
      }
    }
    for (const callback of fixture.callbacks ?? []) {
      const haystack =
        `${callback.venue} ${callback.topic} ${callback.partNumber ?? ""} ${callback.confirmationCode ?? ""}`.toLowerCase();
      if (questionTokens.length === 0 || questionTokens.some((token) => haystack.includes(token))) {
        fragments.push(JSON.stringify({ callback }));
      }
    }
    for (const policy of fixture.standingPolicies ?? []) {
      const haystack =
        `${policy.venue} ${policy.category} ${policy.approvedSubstitutions.join(" ")} ${policy.requiresEscalation.join(" ")} ${policy.note ?? ""}`.toLowerCase();
      if (questionTokens.length === 0 || questionTokens.some((token) => haystack.includes(token))) {
        fragments.push(JSON.stringify({ standingPolicy: policy }));
      }
    }
    return {
      answer:
        fragments.length > 0
          ? scrubPersonalData(fragments.join("\n"))
          : "No matching personal context found in fixture.",
      sourcesChecked: [...checked],
    };
  };
}

/** Builds a real `createPublicWebVerifyTools` binding backed by deterministic fixture search/pages. */
export function createFixturePublicWebVerifyBinding(
  fixture: PhoneToolsFixture,
  ownerPhoneNumbers: readonly string[],
  ownerVoice = false,
  addresses?: WebAddresses,
  maxLookupsPerCall?: number,
): OperatorToolBinding {
  const webFixture = fixture.publicWeb ?? { searchResults: [], pages: {} };
  return createPublicWebVerifyBinding({
    ownerPhoneNumbers,
    addresses,
    maxLookupsPerCall,
    ownerResearch: ownerVoice,
    voiceRequest: ownerVoice,
    timeoutMs: webFixture.delayMs ? webFixture.delayMs + 6000 : undefined,
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    searchBackend: async (query, maxResults, signal) => {
      if (webFixture.delayMs) await wait(webFixture.delayMs, undefined, { signal });
      signal.throwIfAborted();
      if (webFixture.unavailable) throw new Error("Simulated search outage");
      const lower = query.toLowerCase();
      const filtered: PublicWebSearchResultItem[] = webFixture.searchResults
        .filter((item) => !item.queryIncludes || lower.includes(item.queryIncludes.toLowerCase()))
        .slice(0, maxResults)
        .map(({ title, url, snippet }) => ({ title, url, snippet }));
      return { backend: "selftest-fixture", results: filtered };
    },
    fetch: (async (input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const page = webFixture.pages[url];
      if (!page) {
        return new Response("Not found", {
          status: 404,
          headers: { "content-type": "text/plain" },
        });
      }
      const contentType = page.contentType ?? "text/html";
      const body =
        contentType.includes("html") && page.title
          ? `<html><head><title>${page.title}</title></head><body>${page.text}</body></html>`
          : page.text;
      return new Response(body, { status: 200, headers: { "content-type": contentType } });
    }) as unknown as typeof globalThis.fetch,
  });
}

/** Redacts any configured passphrase from an arbitrary telemetry string before persisting. */
export async function scrubTelemetryLine(
  text: string,
  asyncScrubber?: AsyncPersonalDataScrubber,
): Promise<string> {
  return applyAsyncScrubber(text, asyncScrubber);
}
