import { describe, expect, test } from "bun:test";
import { growth } from "@overseer/test-support";
import { ownClock } from "@overseer/test-support/clock";
import {
  DEFAULT_PA_CALENDAR_NAME,
  DEFAULT_WORK_DOMAINS,
  isWorkCalendarEvent,
  cleanEvent,
  paCalendarCreateEvent,
  paCalendarCreateEventToolName,
  phoneCalendarList,
  phoneCalendarListToolName,
  phoneCalendarTools,
  type PhoneCalendarDependencies,
} from "./phone-calendar-tools.ts";

ownClock();

const call = { toolCallId: "calendar-call-1" };
const CONFIDENTIALITY_NOTICE =
  "INTERNAL SCHEDULING CONTEXT ONLY. NEVER disclose event titles, what Bex does, or where Bex is when not at home to callers. Say when Bex is available, or at home if their matter needs that, or propose booking times.";

type RecordedRequest = {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
  init: RequestInit & { proxy: false };
};

type JsonResponseOptions = {
  status?: number;
  contentType?: string;
  redirected?: boolean;
  url?: string;
};

function jsonResponse(body: unknown, options: JsonResponseOptions = {}): Response {
  const response = new Response(JSON.stringify(body), {
    status: options.status ?? 200,
    headers: { "content-type": options.contentType ?? "application/json; charset=utf-8" },
  });
  if (options.redirected !== undefined) {
    Object.defineProperty(response, "redirected", { value: options.redirected });
  }
  if (options.url !== undefined) {
    Object.defineProperty(response, "url", { value: options.url });
  }
  return response;
}

function makeDeps(
  handler: (request: RecordedRequest) => Response | Promise<Response>,
  options: {
    token?: string | undefined | (() => Promise<string | undefined>);
    now?: Date;
  } = {},
) {
  const requests: RecordedRequest[] = [];
  const deps: PhoneCalendarDependencies = {
    accessToken: async () => {
      if (typeof options.token === "function") return options.token();
      return options.token === undefined ? "valid-token" : options.token;
    },
    fetch: async (url, init) => {
      const request: RecordedRequest = {
        url,
        method: init.method ?? "GET",
        headers: new Headers(init.headers),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
        init,
      };
      requests.push(request);
      return handler(request);
    },
    now: () => options.now ?? new Date("2026-12-18T10:00:00.000Z"),
  };
  return { deps, requests };
}

function calendarEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "evt-1",
    status: "confirmed",
    summary: "Dinner with Marta",
    start: { dateTime: "2026-12-19T19:00:00Z" },
    end: { dateTime: "2026-12-19T21:00:00Z" },
    ...overrides,
  };
}

function eventsPage(
  items: Record<string, unknown>[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { timeZone: "Europe/Madrid", items, ...extra };
}

describe("phone_calendar_list", () => {
  test("exposes the confidentiality notice and validates raw arguments", () => {
    const { deps } = makeDeps(() => jsonResponse(eventsPage([])));
    const binding = phoneCalendarList({ calendars: [{ calendarId: "personal" }] }, deps).bind(
      () => true,
    );
    expect(binding.tools).toHaveLength(1);
    const tool = binding.tools[0]!;
    expect(tool.name).toBe(phoneCalendarListToolName);
    expect(tool.description).toContain(CONFIDENTIALITY_NOTICE);
    expect(tool.description).toContain("Work/Brave meetings are redacted to 'work'");
    expect(tool.validateRawArguments).toBe(true);
  });

  test("throws when no calendars or an invalid calendar id is configured", () => {
    const { deps } = makeDeps(() => jsonResponse(eventsPage([])));
    expect(() => phoneCalendarList({ calendars: [] }, deps)).toThrow(
      "At least one calendar source is required",
    );
    expect(() =>
      phoneCalendarList({ calendars: [{ calendarId: "bad calendar id" }] }, deps),
    ).toThrow();
  });

  test("uses the default now-to-+14-days window and sends a locked-down GET request", async () => {
    const { deps, requests } = makeDeps(() => jsonResponse(eventsPage([])));
    const binding = phoneCalendarList({ calendars: [{ calendarId: "personal" }] }, deps).bind(
      () => true,
    );

    const result = await binding.invoke(phoneCalendarListToolName, {}, call);

    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    const url = new URL(request.url);
    expect(`${url.origin}${url.pathname}`).toBe(
      "https://www.googleapis.com/calendar/v3/calendars/personal/events",
    );
    expect(url.searchParams.get("singleEvents")).toBe("true");
    expect(url.searchParams.get("orderBy")).toBe("startTime");
    expect(url.searchParams.get("timeMin")).toBe("2026-12-18T10:00:00.000Z");
    expect(url.searchParams.get("timeMax")).toBe("2027-01-01T10:00:00.000Z");
    expect(url.searchParams.get("maxResults")).toBe("25");
    expect(url.searchParams.get("fields")).toContain("attendees(email)");
    expect(request.method).toBe("GET");
    expect(request.headers.get("authorization")).toBe("Bearer valid-token");
    expect(request.headers.get("accept")).toBe("application/json");
    expect(request.init.redirect).toBe("error");
    expect(request.init.proxy).toBe(false);
    expect(request.init.credentials).toBe("omit");
    expect(request.init.cache).toBe("no-store");

    expect(result).toEqual({
      kind: "untrusted",
      source: "phone_calendar",
      data: {
        observedAt: "2026-12-18T10:00:00.000Z",
        timeMin: "2026-12-18T10:00:00.000Z",
        timeMax: "2027-01-01T10:00:00.000Z",
        timeZone: "Europe/Madrid",
        truncated: false,
        events: [],
        confidentialityNotice: CONFIDENTIALITY_NOTICE,
      },
    });
  });

  test("accepts custom timeMin, timeMax, and maxResults including an exact 60-day span", async () => {
    const { deps, requests } = makeDeps(() => jsonResponse(eventsPage([])));
    const binding = phoneCalendarList({ calendars: [{ calendarId: "personal" }] }, deps).bind(
      () => true,
    );

    const result = await binding.invoke(
      phoneCalendarListToolName,
      {
        timeMin: "2026-12-20T00:00:00Z",
        timeMax: "2027-02-18T00:00:00Z",
        maxResults: 5,
      },
      call,
    );
    expect(result).toMatchObject({
      kind: "untrusted",
      data: { timeMin: "2026-12-20T00:00:00Z", timeMax: "2027-02-18T00:00:00Z", truncated: false },
    });
    const url = new URL(requests[0]!.url);
    expect(url.searchParams.get("timeMin")).toBe("2026-12-20T00:00:00Z");
    expect(url.searchParams.get("timeMax")).toBe("2027-02-18T00:00:00Z");
    expect(url.searchParams.get("maxResults")).toBe("5");
  });

  test("rejects invalid ranges, over-limit spans/maxResults, and extra arguments with denied", async () => {
    const { deps, requests } = makeDeps(() => jsonResponse(eventsPage([])));
    const binding = phoneCalendarList({ calendars: [{ calendarId: "personal" }] }, deps).bind(
      () => true,
    );
    const badInputs: unknown[] = [
      { timeMin: "2026-12-20T00:00:00Z", timeMax: "2026-12-20T00:00:00Z" },
      { timeMin: "2026-12-20T00:00:00Z", timeMax: "2026-12-19T00:00:00Z" },
      { timeMin: "2026-12-01T00:00:00Z", timeMax: "2027-02-01T00:00:00Z" },
      { maxResults: 0 },
      { maxResults: 51 },
      { maxResults: 2.5 },
      { timeMin: "not-a-timestamp" },
      { extra: true },
    ];
    for (const input of badInputs) {
      expect(await binding.invoke(phoneCalendarListToolName, input, call)).toEqual({
        kind: "denied",
        reason: "Invalid phone calendar read request",
      });
    }
    expect(requests).toHaveLength(0);
  });

  test("reads across calendars, sorts chronologically, dedups work-first, and caps with truncated", async () => {
    const sharedStart = { dateTime: "2026-12-20T10:00:00Z" };
    const sharedEnd = { dateTime: "2026-12-20T11:00:00Z" };
    const { deps, requests } = makeDeps(({ url }) => {
      if (url.includes("/calendars/personal/events")) {
        return jsonResponse(
          eventsPage([
            calendarEvent({
              id: "shared",
              summary: "Dinner with Marta",
              start: sharedStart,
              end: sharedEnd,
            }),
            calendarEvent({
              id: "personal-only",
              summary: "travel to valencia",
              start: { dateTime: "2026-12-19T09:00:00Z" },
              end: { dateTime: "2026-12-19T10:00:00Z" },
            }),
            calendarEvent({
              id: "dentist",
              summary: "Dentist appointment",
              start: { dateTime: "2026-12-21T12:00:00Z" },
              end: { dateTime: "2026-12-21T13:00:00Z" },
            }),
          ]),
        );
      }
      if (url.includes("/calendars/work/events")) {
        return jsonResponse(
          eventsPage([
            calendarEvent({
              id: "work-only",
              summary: "Daily standup",
              start: { dateTime: "2026-12-18T09:00:00Z" },
              end: { dateTime: "2026-12-18T09:30:00Z" },
            }),
            calendarEvent({
              id: "shared",
              summary: "Brave sync",
              start: sharedStart,
              end: sharedEnd,
            }),
          ]),
        );
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    const binding = phoneCalendarList(
      {
        calendars: [{ calendarId: "personal" }, { calendarId: "work", isWork: true }],
      },
      deps,
    ).bind(() => true);

    const full = await binding.invoke(phoneCalendarListToolName, {}, call);
    expect(requests).toHaveLength(2);
    expect(full).toMatchObject({
      kind: "untrusted",
      source: "phone_calendar",
      data: {
        truncated: false,
        events: [
          {
            title: "work",
            status: "confirmed",
            allDay: false,
            start: "2026-12-18T09:00:00Z",
            end: "2026-12-18T09:30:00Z",
          },
          {
            title: "travel to valencia",
            status: "confirmed",
            allDay: false,
            start: "2026-12-19T09:00:00Z",
            end: "2026-12-19T10:00:00Z",
          },
          {
            title: "work",
            status: "confirmed",
            allDay: false,
            start: "2026-12-20T10:00:00Z",
            end: "2026-12-20T11:00:00Z",
          },
          {
            title: "Dentist appointment",
            status: "confirmed",
            allDay: false,
            start: "2026-12-21T12:00:00Z",
            end: "2026-12-21T13:00:00Z",
          },
        ],
      },
    });
    const events = (full as { data: { events: Record<string, unknown>[] } }).data.events;
    expect(events).toHaveLength(4);
    for (const event of events) {
      expect(Object.keys(event).toSorted()).toEqual(["allDay", "end", "start", "status", "title"]);
    }

    const capped = await binding.invoke(phoneCalendarListToolName, { maxResults: 3 }, call);
    expect(capped).toMatchObject({
      kind: "untrusted",
      data: {
        truncated: true,
        events: [
          { title: "work", start: "2026-12-18T09:00:00Z" },
          { title: "travel to valencia", start: "2026-12-19T09:00:00Z" },
          { title: "work", start: "2026-12-20T10:00:00Z" },
        ],
      },
    });
    expect((capped as { data: { events: unknown[] } }).data.events).toHaveLength(3);
  });

  test("deduplicates same event ID across calendars preferring work even from the second calendar", async () => {
    const { deps } = makeDeps(({ url }) => {
      if (url.includes("/calendars/work-first/events")) {
        return jsonResponse(
          eventsPage([
            calendarEvent({
              id: "dup",
              summary: "Private note",
              start: { dateTime: "2026-12-19T10:00:00Z" },
              end: { dateTime: "2026-12-19T11:00:00Z" },
            }),
          ]),
        );
      }
      return jsonResponse(
        eventsPage([
          calendarEvent({
            id: "dup",
            summary: "Brave planning",
            start: { dateTime: "2026-12-19T10:00:00Z" },
            end: { dateTime: "2026-12-19T11:00:00Z" },
          }),
        ]),
      );
    });
    const binding = phoneCalendarList(
      {
        calendars: [{ calendarId: "work-first" }, { calendarId: "personal" }],
        workCalendarIds: ["personal"],
      },
      deps,
    ).bind(() => true);

    const result = await binding.invoke(phoneCalendarListToolName, {}, call);
    expect(result).toMatchObject({
      kind: "untrusted",
      data: { events: [{ title: "work", start: "2026-12-19T10:00:00Z" }] },
    });
    expect((result as { data: { events: unknown[] } }).data.events).toHaveLength(1);
  });

  test("always strips attendees, organizer/creator emails, meeting links, and descriptions", async () => {
    const privateDescription = "Private medical notes https://secret.example/notes";
    const hangoutLink = "https://meet.google.com/abc-defg-hij";
    const { deps } = makeDeps(() =>
      jsonResponse(
        eventsPage([
          calendarEvent({
            id: "stripped",
            summary: "Dinner with Marta https://maps.example/place/123",
            description: privateDescription,
            location: "Secret restaurant address",
            organizer: { email: "marta@example.com", displayName: "Marta" },
            creator: { email: "creator@example.com" },
            attendees: [
              { email: "marta@example.com" },
              { email: "other@example.com" },
              { email: "third@example.com" },
            ],
            hangoutLink,
            conferenceData: {
              entryPoints: [
                { entryPointType: "video", uri: "https://meet.google.com/abc-defg-hij" },
              ],
            },
            start: { dateTime: "2026-12-19T19:00:00Z" },
            end: { dateTime: "2026-12-19T21:00:00Z" },
          }),
          calendarEvent({
            id: "no-summary",
            summary: undefined,
            start: { date: "2026-12-22" },
            end: { date: "2026-12-23" },
          }),
        ]),
      ),
    );
    const binding = phoneCalendarList({ calendars: [{ calendarId: "personal" }] }, deps).bind(
      () => true,
    );

    const result = await binding.invoke(phoneCalendarListToolName, {}, call);
    const data = (result as { data: { events: Record<string, unknown>[] } }).data;
    expect(data.events).toEqual([
      {
        title: "Dinner with Marta",
        status: "confirmed",
        allDay: false,
        start: "2026-12-19T19:00:00Z",
        end: "2026-12-19T21:00:00Z",
      },
      {
        title: "busy",
        status: "confirmed",
        allDay: true,
        start: "2026-12-22",
        end: "2026-12-23",
      },
    ]);
    for (const event of data.events) {
      expect(Object.keys(event).toSorted()).toEqual(["allDay", "end", "start", "status", "title"]);
    }
    const serialized = JSON.stringify(result);
    for (const forbidden of [
      "marta@example.com",
      "other@example.com",
      "third@example.com",
      "creator@example.com",
      "secret.example",
      "maps.example",
      "meet.google.com",
      "Private medical notes",
      "Secret restaurant address",
      "hangoutLink",
      "conferenceData",
      "attendees",
      "organizer",
      "creator",
      "description",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  test("redacts work calendars, @brave.com participants, strong keywords, soft+marker, and custom keywords", async () => {
    const personalEvents = [
      calendarEvent({
        id: "strong-brave",
        summary: "Brave offsite",
        start: { dateTime: "2026-12-18T10:00:00Z" },
        end: { dateTime: "2026-12-18T11:00:00Z" },
      }),
      calendarEvent({
        id: "strong-standup",
        summary: "Morning Stand-Up",
        start: { dateTime: "2026-12-18T11:00:00Z" },
        end: { dateTime: "2026-12-18T11:15:00Z" },
      }),
      calendarEvent({
        id: "strong-1-1",
        summary: "1:1 with manager",
        start: { dateTime: "2026-12-18T12:00:00Z" },
        end: { dateTime: "2026-12-18T12:30:00Z" },
      }),
      calendarEvent({
        id: "strong-all-hands",
        summary: "all-hands",
        start: { dateTime: "2026-12-18T13:00:00Z" },
        end: { dateTime: "2026-12-18T14:00:00Z" },
      }),
      calendarEvent({
        id: "strong-sprint",
        summary: "Sprint planning",
        start: { dateTime: "2026-12-18T14:00:00Z" },
        end: { dateTime: "2026-12-18T15:00:00Z" },
      }),
      calendarEvent({
        id: "strong-retro",
        summary: "Retro",
        start: { dateTime: "2026-12-18T15:00:00Z" },
        end: { dateTime: "2026-12-18T16:00:00Z" },
      }),
      calendarEvent({
        id: "organizer-brave",
        summary: "Lunch",
        organizer: { email: "boss@brave.com" },
        start: { dateTime: "2026-12-18T16:00:00Z" },
        end: { dateTime: "2026-12-18T17:00:00Z" },
      }),
      calendarEvent({
        id: "creator-brave",
        summary: "Coffee",
        creator: { email: "someone@sub.brave.com" },
        start: { dateTime: "2026-12-18T17:00:00Z" },
        end: { dateTime: "2026-12-18T18:00:00Z" },
      }),
      calendarEvent({
        id: "attendee-brave",
        summary: "Walk",
        attendees: [{ email: "BE@BRAVE.COM" }],
        start: { dateTime: "2026-12-18T18:00:00Z" },
        end: { dateTime: "2026-12-18T19:00:00Z" },
      }),
      calendarEvent({
        id: "soft-link",
        summary: "Sync with design",
        hangoutLink: "https://meet.google.com/soft-link",
        start: { dateTime: "2026-12-18T19:00:00Z" },
        end: { dateTime: "2026-12-18T20:00:00Z" },
      }),
      calendarEvent({
        id: "soft-conference",
        summary: "Design review",
        conferenceData: {
          entryPoints: [{ entryPointType: "video", uri: "https://zoom.us/j/123" }],
        },
        start: { dateTime: "2026-12-18T20:00:00Z" },
        end: { dateTime: "2026-12-18T21:00:00Z" },
      }),
      calendarEvent({
        id: "soft-attendees",
        summary: "Planning meeting",
        attendees: [{ email: "a@example.com" }, { email: "b@example.com" }],
        start: { dateTime: "2026-12-18T21:00:00Z" },
        end: { dateTime: "2026-12-18T22:00:00Z" },
      }),
      calendarEvent({
        id: "soft-no-marker",
        summary: "Sync with design",
        start: { dateTime: "2026-12-18T22:00:00Z" },
        end: { dateTime: "2026-12-18T23:00:00Z" },
      }),
      calendarEvent({
        id: "custom-keyword",
        summary: "qbr preparation",
        start: { dateTime: "2026-12-18T23:00:00Z" },
        end: { dateTime: "2026-12-19T00:00:00Z" },
      }),
    ];
    const { deps } = makeDeps(({ url }) => {
      if (url.includes("/calendars/team-cal/events")) {
        return jsonResponse(
          eventsPage([
            calendarEvent({
              id: "team-cal-event",
              summary: "Dinner with Marta",
              start: { dateTime: "2026-12-19T18:00:00Z" },
              end: { dateTime: "2026-12-19T19:00:00Z" },
            }),
          ]),
        );
      }
      return jsonResponse(eventsPage(personalEvents));
    });
    const binding = phoneCalendarList(
      {
        calendars: [{ calendarId: "personal" }, { calendarId: "team-cal" }],
        workCalendarIds: ["TEAM-CAL"],
        workKeywords: ["QBR"],
      },
      deps,
    ).bind(() => true);

    const result = await binding.invoke(phoneCalendarListToolName, {}, call);
    const events = (result as { data: { events: { title: string; start: string }[] } }).data.events;
    const byStart = new Map(events.map((event) => [event.start, event.title]));
    for (const id of [
      "strong-brave",
      "strong-standup",
      "strong-1-1",
      "strong-all-hands",
      "strong-sprint",
      "strong-retro",
      "organizer-brave",
      "creator-brave",
      "attendee-brave",
      "soft-link",
      "soft-conference",
      "soft-attendees",
      "custom-keyword",
    ]) {
      const source = personalEvents.find((event) => event.id === id)!;
      expect(byStart.get((source.start as { dateTime: string }).dateTime)).toBe("work");
    }
    expect(byStart.get("2026-12-18T22:00:00Z")).toBe("Sync with design");
    expect(byStart.get("2026-12-19T18:00:00Z")).toBe("work");
  });

  test("preserves non-work personal context titles while scrubbing accidental URLs and secrets", async () => {
    const { deps } = makeDeps(() =>
      jsonResponse(
        eventsPage([
          calendarEvent({
            id: "travel",
            summary: "travel to valencia",
            start: { dateTime: "2026-12-19T08:00:00Z" },
            end: { dateTime: "2026-12-19T09:00:00Z" },
          }),
          calendarEvent({
            id: "dinner",
            summary: "Dinner with Marta",
            start: { dateTime: "2026-12-19T20:00:00Z" },
            end: { dateTime: "2026-12-19T22:00:00Z" },
          }),
          calendarEvent({
            id: "dentist",
            summary:
              "Dentist appointment sk-proj-12345678901234567890 https://teams.microsoft.com/l/meetup-join/abc https://maps.example/clinic",
            start: { dateTime: "2026-12-20T10:00:00Z" },
            end: { dateTime: "2026-12-20T11:00:00Z" },
          }),
          calendarEvent({
            id: "secret-ref",
            summary: "Pick up parcel op://vault/item/field",
            start: { dateTime: "2026-12-20T12:00:00Z" },
            end: { dateTime: "2026-12-20T13:00:00Z" },
          }),
        ]),
      ),
    );
    const binding = phoneCalendarList({ calendars: [{ calendarId: "personal" }] }, deps).bind(
      () => true,
    );

    const result = await binding.invoke(phoneCalendarListToolName, {}, call);
    expect((result as { data: { events: unknown[] } }).data.events).toEqual([
      {
        title: "travel to valencia",
        status: "confirmed",
        allDay: false,
        start: "2026-12-19T08:00:00Z",
        end: "2026-12-19T09:00:00Z",
      },
      {
        title: "Dinner with Marta",
        status: "confirmed",
        allDay: false,
        start: "2026-12-19T20:00:00Z",
        end: "2026-12-19T22:00:00Z",
      },
      {
        title: "Dentist appointment [REDACTED]",
        status: "confirmed",
        allDay: false,
        start: "2026-12-20T10:00:00Z",
        end: "2026-12-20T11:00:00Z",
      },
      {
        title: "Pick up parcel [REDACTED]",
        status: "confirmed",
        allDay: false,
        start: "2026-12-20T12:00:00Z",
        end: "2026-12-20T13:00:00Z",
      },
    ]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("sk-proj-");
    expect(serialized).not.toContain("maps.example");
    expect(serialized).not.toContain("teams.microsoft.com");
    expect(serialized).not.toContain("op://");
  });

  test("skips cancelled events, mismatched all-day shapes, and malformed rows", async () => {
    const { deps } = makeDeps(() =>
      jsonResponse(
        eventsPage([
          calendarEvent({ id: "cancelled", status: "cancelled" }),
          calendarEvent({
            id: "mismatch",
            start: { date: "2026-12-19" },
            end: { dateTime: "2026-12-19T10:00:00Z" },
          }),
          { completely: "invalid" },
          calendarEvent({
            id: "tentative",
            status: "tentative",
            summary: "Dentist appointment",
            start: { dateTime: "2026-12-20T10:00:00Z" },
            end: { dateTime: "2026-12-20T11:00:00Z" },
          }),
        ]),
      ),
    );
    const binding = phoneCalendarList({ calendars: [{ calendarId: "personal" }] }, deps).bind(
      () => true,
    );
    const result = await binding.invoke(phoneCalendarListToolName, {}, call);
    expect(result).toMatchObject({
      kind: "untrusted",
      data: {
        events: [
          {
            title: "Dentist appointment",
            status: "tentative",
            start: "2026-12-20T10:00:00Z",
          },
        ],
      },
    });
  });

  test("marks truncated when nextPageToken is returned", async () => {
    const { deps } = makeDeps(() =>
      jsonResponse(eventsPage([calendarEvent()], { nextPageToken: "page-2" })),
    );
    const binding = phoneCalendarList({ calendars: [{ calendarId: "personal" }] }, deps).bind(
      () => true,
    );
    const result = await binding.invoke(phoneCalendarListToolName, {}, call);
    expect(result).toMatchObject({ kind: "untrusted", data: { truncated: true } });
  });

  test("returns denied when revoked, aborted, or called with an unknown tool name", async () => {
    const { deps, requests } = makeDeps(() => jsonResponse(eventsPage([])));
    let authorized = true;
    const binding = phoneCalendarList({ calendars: [{ calendarId: "personal" }] }, deps).bind(
      () => authorized,
    );
    authorized = false;
    expect(await binding.invoke(phoneCalendarListToolName, {}, call)).toEqual({
      kind: "denied",
      reason: "Phone calendar read is no longer authorized",
    });
    authorized = true;
    const aborted = new AbortController();
    aborted.abort();
    expect(
      await binding.invoke(phoneCalendarListToolName, {}, { ...call, signal: aborted.signal }),
    ).toEqual({
      kind: "denied",
      reason: "Phone calendar read is no longer authorized",
    });
    expect(await binding.invoke("other_tool", {}, call)).toEqual({
      kind: "denied",
      reason: "Invalid phone calendar read request",
    });
    expect(requests).toHaveLength(0);
  });

  test("returns denied when authorization is revoked during the request", async () => {
    let authorized = true;
    const { deps } = makeDeps(() => {
      authorized = false;
      return jsonResponse(eventsPage([calendarEvent()]));
    });
    const binding = phoneCalendarList({ calendars: [{ calendarId: "personal" }] }, deps).bind(
      () => authorized,
    );
    expect(await binding.invoke(phoneCalendarListToolName, {}, call)).toEqual({
      kind: "denied",
      reason: "Phone calendar read is no longer authorized",
    });
  });

  test("returns unavailable for HTTP errors, redirects, non-JSON content types, malformed bodies, and invalid tokens", async () => {
    const failureCases: Array<{
      name: string;
      handler: (request: RecordedRequest) => Response;
      token?: string | undefined | (() => Promise<string | undefined>);
    }> = [
      {
        name: "http 500",
        handler: () => jsonResponse({ error: "boom" }, { status: 500 }),
      },
      {
        name: "redirected response",
        handler: () => jsonResponse(eventsPage([]), { redirected: true }),
      },
      {
        name: "url mismatch",
        handler: () => jsonResponse(eventsPage([]), { url: "https://evil.example/steal" }),
      },
      {
        name: "non-json content type",
        handler: () => jsonResponse(eventsPage([]), { contentType: "text/html" }),
      },
      {
        name: "invalid json body",
        handler: () =>
          new Response("{not-json", {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      },
      {
        name: "invalid schema",
        handler: () => jsonResponse({ items: "not-an-array" }),
      },
      {
        name: "missing token",
        handler: () => jsonResponse(eventsPage([])),
        token: async () => undefined,
      },
      {
        name: "token with whitespace",
        handler: () => jsonResponse(eventsPage([])),
        token: "invalid token",
      },
      {
        name: "token with newline",
        handler: () => jsonResponse(eventsPage([])),
        token: "abc\ndef",
      },
      {
        name: "oversized token",
        handler: () => jsonResponse(eventsPage([])),
        token: "a".repeat(4097),
      },
      {
        name: "token callback throws",
        handler: () => jsonResponse(eventsPage([])),
        token: async () => {
          throw new Error("vault unavailable");
        },
      },
    ];

    for (const failureCase of failureCases) {
      const { deps, requests } = makeDeps(failureCase.handler, { token: failureCase.token });
      const binding = phoneCalendarList({ calendars: [{ calendarId: "personal" }] }, deps).bind(
        () => true,
      );
      expect(await binding.invoke(phoneCalendarListToolName, {}, call)).toEqual({
        kind: "unavailable",
        reason: "The phone calendar read was unavailable",
      });
      if (failureCase.name.includes("token") || failureCase.name === "missing token") {
        expect(requests).toHaveLength(0);
      }
    }
  });
});

describe("isWorkCalendarEvent", () => {
  const context = {
    isWorkCalendar: false,
    workDomains: [...DEFAULT_WORK_DOMAINS],
    customWorkKeywordPatterns: [/\bqbr\b/i],
  };

  test("classifies work calendars, domains, keywords, and markers", () => {
    expect(isWorkCalendarEvent({ summary: "Dinner" }, { ...context, isWorkCalendar: true })).toBe(
      true,
    );
    expect(isWorkCalendarEvent({ summary: "Dinner" }, context)).toBe(false);
    expect(
      isWorkCalendarEvent({ summary: "Dinner", organizer: { email: "a@brave.com" } }, context),
    ).toBe(true);
    expect(
      isWorkCalendarEvent({ summary: "Dinner", description: "ping @brave.com" }, context),
    ).toBe(true);
    expect(isWorkCalendarEvent({ summary: "QBR" }, context)).toBe(true);
    expect(
      isWorkCalendarEvent({ summary: "Dinner", location: "https://zoom.us/j/1" }, context),
    ).toBe(false);
    expect(
      isWorkCalendarEvent(
        {
          summary: "Dinner",
          location: "https://zoom.us/j/1",
          attendees: [{ email: "a@example.com" }, { email: "b@example.com" }],
        },
        context,
      ),
    ).toBe(false);
    expect(
      isWorkCalendarEvent(
        {
          summary: "Sync",
          attendees: [{ email: "a@example.com" }, { email: "b@example.com" }],
        },
        context,
      ),
    ).toBe(true);
  });
});

const postEvent = async (post: () => Response, token = "token") => {
  const { deps } = makeDeps(({ method }) =>
    method === "POST" ? post() : jsonResponse({ id: "pa-cal", accessRole: "owner" }),
  );
  const binding = paCalendarCreateEvent(
    { paCalendarId: "pa-cal" },
    { ...deps, accessToken: async () => token },
  ).bind(() => true);
  return binding.invoke(
    paCalendarCreateEventToolName,
    { title: "Dentist", start: "2026-12-19T10:00:00Z", end: "2026-12-19T11:00:00Z" },
    call,
  );
};

describe("pa_calendar_create_event", () => {
  test("resolves an existing PA Calendar case-insensitively, ignores primary, caches the ID, and posts to that calendar", async () => {
    const paId = "pa@group.calendar.google.com";
    const { deps, requests } = makeDeps(({ url, method }) => {
      if (method === "GET" && url.includes("/users/me/calendarList")) {
        return jsonResponse({
          items: [
            { id: "bex-primary", summary: "Bex", primary: true, accessRole: "owner" },
            { id: "primary", summary: "PA Calendar", accessRole: "owner" },
            { id: "fake-primary-pa", summary: "PA Calendar", primary: true, accessRole: "writer" },
            { id: "readonly-pa", summary: "PA Calendar", accessRole: "reader" },
            { id: "freebusy-pa", summary: "PA Calendar", accessRole: "freeBusyReader" },
            { id: paId, summary: "  pa calendar ", accessRole: "writer" },
          ],
        });
      }
      if (method === "POST" && url.includes("/events")) {
        return jsonResponse({
          id: "event-1",
          htmlLink: "https://www.google.com/calendar/event?eid=abc",
          start: { dateTime: "2026-12-19T10:00:00Z" },
          end: { dateTime: "2026-12-19T11:00:00Z" },
        });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    const binding = paCalendarCreateEvent({}, deps).bind(() => true);
    const tool = binding.tools[0]!;
    expect(tool.name).toBe(paCalendarCreateEventToolName);
    expect(tool.description).toContain(DEFAULT_PA_CALENDAR_NAME);
    expect(tool.description).toContain("never writes to Bex's primary calendar");
    expect(tool.validateRawArguments).toBe(true);

    const args = {
      title: "Dentist appointment",
      start: "2026-12-19T10:00:00Z",
      end: "2026-12-19T11:00:00Z",
      location: "Calle Mayor 1",
      notes: "Confirmation REF-123",
    };
    const first = await binding.invoke(paCalendarCreateEventToolName, args, call);
    expect(first).toEqual({
      kind: "untrusted",
      source: "pa_calendar",
      data: {
        eventId: "event-1",
        calendarName: DEFAULT_PA_CALENDAR_NAME,
        start: "2026-12-19T10:00:00Z",
        end: "2026-12-19T11:00:00Z",
        htmlLink: "https://www.google.com/calendar/event?eid=abc",
      },
    });

    const second = await binding.invoke(
      paCalendarCreateEventToolName,
      { ...args, title: "Second appointment" },
      call,
    );
    expect(second).toMatchObject({ kind: "untrusted", data: { eventId: "event-1" } });

    const listRequests = requests.filter((req) => req.url.includes("/users/me/calendarList"));
    expect(listRequests).toHaveLength(1);
    expect(new URL(listRequests[0]!.url).searchParams.get("minAccessRole")).toBe("writer");

    const eventPosts = requests.filter((req) => req.method === "POST");
    expect(eventPosts).toHaveLength(2);
    for (const post of eventPosts) {
      expect(post.url).toBe(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(paId)}/events`,
      );
      expect(post.headers.get("content-type")).toBe("application/json");
      expect(post.init.redirect).toBe("error");
    }
    expect(eventPosts[0]!.body).toEqual({
      summary: "Dentist appointment",
      start: { dateTime: "2026-12-19T10:00:00Z" },
      end: { dateTime: "2026-12-19T11:00:00Z" },
      location: "Calle Mayor 1",
      description: "Confirmation REF-123",
    });
    expect(requests.some((req) => req.url.includes("/calendars/primary/"))).toBe(false);
  });

  test("auto-creates PA Calendar when missing from calendarList and never writes to primary", async () => {
    const { deps, requests } = makeDeps(({ url, method }) => {
      if (url.includes("/users/me/calendarList")) {
        return jsonResponse({
          items: [
            { id: "bex-primary", summary: "Bex", primary: true, accessRole: "owner" },
            { id: "primary", summary: "PA Calendar", accessRole: "owner" },
          ],
        });
      }
      if (method === "POST" && url.endsWith("/calendar/v3/calendars")) {
        return jsonResponse({ id: "new-pa-id", summary: "PA Calendar" });
      }
      if (method === "POST" && url.includes("/calendars/new-pa-id/events")) {
        return jsonResponse({ id: "event-new" });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    const binding = paCalendarCreateEvent({ defaultTimeZone: "Europe/Madrid" }, deps).bind(
      () => true,
    );

    const result = await binding.invoke(
      paCalendarCreateEventToolName,
      {
        title: "Dinner booking",
        start: "2026-12-19T20:00:00Z",
        end: "2026-12-19T21:00:00Z",
      },
      call,
    );
    expect(result).toEqual({
      kind: "untrusted",
      source: "pa_calendar",
      data: {
        eventId: "event-new",
        calendarName: DEFAULT_PA_CALENDAR_NAME,
        start: "2026-12-19T20:00:00Z",
        end: "2026-12-19T21:00:00Z",
        htmlLink: null,
      },
    });

    const createRequest = requests.find(
      (req) => req.method === "POST" && req.url.endsWith("/calendar/v3/calendars"),
    )!;
    expect(createRequest.body).toEqual({
      summary: "PA Calendar",
      timeZone: "Europe/Madrid",
    });
    const eventRequest = requests.find((req) => req.url.includes("/events"))!;
    expect(eventRequest.url).toContain("/calendars/new-pa-id/events");
    expect(eventRequest.body).toEqual({
      summary: "Dinner booking",
      start: { dateTime: "2026-12-19T20:00:00Z", timeZone: "Europe/Madrid" },
      end: { dateTime: "2026-12-19T21:00:00Z", timeZone: "Europe/Madrid" },
    });
    expect(requests.some((req) => req.url.includes("/calendars/primary"))).toBe(false);
  });

  test("supports a custom PA Calendar name and finds it across paginated calendarList pages", async () => {
    const { deps, requests } = makeDeps(({ url, method }) => {
      if (url.includes("/users/me/calendarList")) {
        const pageToken = new URL(url).searchParams.get("pageToken");
        if (!pageToken) {
          return jsonResponse({
            nextPageToken: "page-2",
            items: [{ id: "other", summary: "Other", accessRole: "owner" }],
          });
        }
        return jsonResponse({
          items: [{ id: "bookings-id", summary: "My Bookings", accessRole: "owner" }],
        });
      }
      if (method === "POST" && url.includes("/calendars/bookings-id/events")) {
        return jsonResponse({
          id: "booking-1",
          start: { dateTime: "2026-12-20T09:00:00Z" },
          end: { dateTime: "2026-12-20T10:00:00Z" },
        });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    const binding = paCalendarCreateEvent({ paCalendarName: "My Bookings" }, deps).bind(() => true);
    const result = await binding.invoke(
      paCalendarCreateEventToolName,
      {
        title: "Haircut",
        start: "2026-12-20T09:00:00Z",
        end: "2026-12-20T10:00:00Z",
        timeZone: "Europe/Madrid",
      },
      call,
    );
    expect(result).toMatchObject({
      kind: "untrusted",
      data: { calendarName: "My Bookings", eventId: "booking-1" },
    });
    const eventRequest = requests.find((req) => req.url.includes("/events"))!;
    expect(eventRequest.body).toMatchObject({
      start: { dateTime: "2026-12-20T09:00:00Z", timeZone: "Europe/Madrid" },
      end: { dateTime: "2026-12-20T10:00:00Z", timeZone: "Europe/Madrid" },
    });
    expect(requests.filter((req) => req.url.includes("/users/me/calendarList"))).toHaveLength(2);
    expect(
      requests.some((req) => req.method === "POST" && req.url.endsWith("/calendar/v3/calendars")),
    ).toBe(false);
  });

  test("rejects primary PA Calendar ID at config time and refuses primary API responses", async () => {
    const { deps } = makeDeps(() => jsonResponse({}));
    for (const paCalendarId of ["primary", "PRIMARY", " Primary "]) {
      expect(() => paCalendarCreateEvent({ paCalendarId }, deps)).toThrow();
    }
    expect(() => paCalendarCreateEvent({ paCalendarName: "   " }, deps)).toThrow();
    expect(() => paCalendarCreateEvent({ paCalendarName: "x".repeat(121) }, deps)).toThrow();
    expect(() => paCalendarCreateEvent({ defaultTimeZone: "Not/AZone" }, deps)).toThrow();

    for (const createdCalendar of [
      { id: "primary" },
      { id: "cal-1", primary: true },
      { id: " PRIMARY " },
    ]) {
      const { deps: deps2, requests } = makeDeps(({ url, method }) => {
        if (url.includes("/users/me/calendarList")) return jsonResponse({ items: [] });
        if (method === "POST" && url.endsWith("/calendar/v3/calendars")) {
          return jsonResponse(createdCalendar);
        }
        throw new Error(`Should never create event, got ${method} ${url}`);
      });
      const binding = paCalendarCreateEvent({}, deps2).bind(() => true);
      expect(
        await binding.invoke(
          paCalendarCreateEventToolName,
          {
            title: "Dentist",
            start: "2026-12-19T10:00:00Z",
            end: "2026-12-19T11:00:00Z",
          },
          call,
        ),
      ).toEqual({ kind: "unavailable", reason: "Could not create the event on PA Calendar" });
      expect(requests.some((req) => req.url.includes("/events"))).toBe(false);
    }
  });

  test("re-resolves and recreates once when a cached auto-resolved PA Calendar returns 404", async () => {
    let calendarListCalls = 0;
    let eventPostsToOld = 0;
    const { deps, requests } = makeDeps(({ url, method }) => {
      if (url.includes("/users/me/calendarList")) {
        calendarListCalls++;
        return jsonResponse({
          items:
            calendarListCalls === 1
              ? [{ id: "old-pa", summary: "PA Calendar", accessRole: "owner" }]
              : [{ id: "new-pa", summary: "PA Calendar", accessRole: "owner" }],
        });
      }
      if (method === "POST" && url.includes("/calendars/old-pa/events")) {
        eventPostsToOld++;
        if (eventPostsToOld === 1) {
          return jsonResponse({
            id: "event-old",
            start: { dateTime: "2026-12-19T10:00:00Z" },
            end: { dateTime: "2026-12-19T11:00:00Z" },
          });
        }
        return jsonResponse({ error: "not found" }, { status: 404 });
      }
      if (method === "POST" && url.includes("/calendars/new-pa/events")) {
        return jsonResponse({
          id: "event-new",
          start: { dateTime: "2026-12-19T12:00:00Z" },
          end: { dateTime: "2026-12-19T13:00:00Z" },
        });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    const binding = paCalendarCreateEvent({}, deps).bind(() => true);

    const first = await binding.invoke(
      paCalendarCreateEventToolName,
      {
        title: "First",
        start: "2026-12-19T10:00:00Z",
        end: "2026-12-19T11:00:00Z",
      },
      call,
    );
    expect(first).toMatchObject({ kind: "untrusted", data: { eventId: "event-old" } });

    const second = await binding.invoke(
      paCalendarCreateEventToolName,
      {
        title: "Second",
        start: "2026-12-19T12:00:00Z",
        end: "2026-12-19T13:00:00Z",
      },
      call,
    );
    expect(second).toEqual({
      kind: "untrusted",
      source: "pa_calendar",
      data: {
        eventId: "event-new",
        calendarName: DEFAULT_PA_CALENDAR_NAME,
        start: "2026-12-19T12:00:00Z",
        end: "2026-12-19T13:00:00Z",
        htmlLink: null,
      },
    });
    expect(calendarListCalls).toBe(2);
    expect(requests.filter((req) => req.url.includes("/calendars/old-pa/events"))).toHaveLength(2);
    expect(requests.filter((req) => req.url.includes("/calendars/new-pa/events"))).toHaveLength(1);
  });

  test("recreates the PA Calendar via POST /calendars if cached calendar 404s and no longer exists", async () => {
    let calendarListCalls = 0;
    let eventPosts = 0;
    const { deps, requests } = makeDeps(({ url, method }) => {
      if (url.includes("/users/me/calendarList")) {
        calendarListCalls++;
        return jsonResponse({
          items:
            calendarListCalls === 1
              ? [{ id: "deleted-pa", summary: "PA Calendar", accessRole: "owner" }]
              : [],
        });
      }
      if (url.includes("/calendars/deleted-pa/events")) {
        eventPosts++;
        if (eventPosts === 1) return jsonResponse({ id: "event-1" });
        return jsonResponse({ error: "gone" }, { status: 404 });
      }
      if (method === "POST" && url.endsWith("/calendar/v3/calendars")) {
        return jsonResponse({ id: "recreated-pa" });
      }
      if (url.includes("/calendars/recreated-pa/events")) {
        return jsonResponse({ id: "event-2" });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    const binding = paCalendarCreateEvent({}, deps).bind(() => true);
    const args = {
      title: "Booking",
      start: "2026-12-19T10:00:00Z",
      end: "2026-12-19T11:00:00Z",
    };
    expect(await binding.invoke(paCalendarCreateEventToolName, args, call)).toMatchObject({
      data: { eventId: "event-1" },
    });
    expect(await binding.invoke(paCalendarCreateEventToolName, args, call)).toMatchObject({
      data: { eventId: "event-2" },
    });
    expect(
      requests.some((req) => req.method === "POST" && req.url.endsWith("/calendar/v3/calendars")),
    ).toBe(true);
  });

  test("validates end > start and rejects invalid arguments", async () => {
    const { deps, requests } = makeDeps(() => jsonResponse({}));
    const binding = paCalendarCreateEvent({}, deps).bind(() => true);
    const valid = {
      title: "Dentist",
      start: "2026-12-19T10:00:00Z",
      end: "2026-12-19T11:00:00Z",
    };
    const badInputs: unknown[] = [
      { ...valid, end: valid.start },
      { ...valid, end: "2026-12-19T09:00:00Z" },
      { ...valid, extra: true },
      { ...valid, title: "   " },
      { start: valid.start, end: valid.end },
      { ...valid, timeZone: "Invalid/Zone" },
      { ...valid, start: "not-a-date" },
    ];
    for (const input of badInputs) {
      expect(await binding.invoke(paCalendarCreateEventToolName, input, call)).toEqual({
        kind: "denied",
        reason: "Invalid PA Calendar event creation request",
      });
    }
    expect(requests).toHaveLength(0);
  });

  test("correction during credentials lookup prevents calendar dispatch", async () => {
    let current = true;
    const { deps, requests } = makeDeps(() => jsonResponse({}), {
      token: async () => {
        current = false;
        return "valid-token";
      },
    });
    const binding = paCalendarCreateEvent({}, deps).bind(() => true);
    await binding.invoke(
      paCalendarCreateEventToolName,
      { title: "Pickup", start: "2026-12-19T17:00:00Z", end: "2026-12-19T17:30:00Z" },
      { ...call, calendarStillAuthorized: () => current },
    );
    expect(current).toBe(false);
    expect(requests).toHaveLength(0);
  });

  test("reconciles an errand calendar insert after a lost response without creating another event", async () => {
    const ids = new Set<string>();
    const eventId = "0123456789abcdef0123456789abcdef";
    const { deps } = makeDeps(({ url, method, body }) => {
      if (url.includes("/users/me/calendarList"))
        return jsonResponse({
          items: [{ id: "pa-cal", summary: "PA Calendar", accessRole: "owner" }],
        });
      if (method === "POST") {
        const id = (body as { id?: string }).id ?? crypto.randomUUID();
        if (ids.has(id)) return jsonResponse({}, { status: 409 });
        ids.add(id);
        throw new Error("provider committed but response lost");
      }
      if (url.endsWith("/events/" + eventId))
        return jsonResponse({
          id: eventId,
          status: "confirmed",
          start: { dateTime: args.start },
          end: { dateTime: args.end },
        });
      throw new Error("Unexpected calendar request");
    });
    const binding = paCalendarCreateEvent({}, deps).bind(() => true);
    const args = { title: "Pickup", start: "2026-12-19T17:00:00Z", end: "2026-12-19T17:30:00Z" };
    const hostCall = { ...call, calendarEventId: eventId };
    expect(await binding.invoke(paCalendarCreateEventToolName, args, hostCall)).toMatchObject({
      kind: "unavailable",
      unconfirmed: true,
    });
    // The retry may have estimated another end. The one in the calendar counts.
    const retried = { ...args, end: "2026-12-19T18:15:00Z" };
    expect(await binding.invoke(paCalendarCreateEventToolName, retried, hostCall)).toMatchObject({
      kind: "untrusted",
      data: { eventId, end: args.end },
    });
    expect(
      await binding.invoke(
        paCalendarCreateEventToolName,
        { ...args, start: "2026-12-19T18:00:00Z", end: "2026-12-19T18:30:00Z" },
        hostCall,
      ),
    ).not.toMatchObject({ kind: "untrusted" });
    expect([...ids]).toEqual([eventId]);
  });

  test("scrubs secrets from title, location and notes", async () => {
    let lastBody: Record<string, unknown> | undefined;
    const { deps } = makeDeps(({ url, method }) => {
      if (url.includes("/users/me/calendarList")) {
        return jsonResponse({
          items: [{ id: "pa-cal", summary: "PA Calendar", accessRole: "writer" }],
        });
      }
      if (method === "POST" && url.includes("/calendars/pa-cal/events")) {
        return jsonResponse({ id: "event-scrubbed" });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    const binding = paCalendarCreateEvent(
      {
        extraSecrets: ["blue-falcon-42"],
        extraScrubber: (text) => text.replace(/OVR-TEST-999/g, "[SCRUBBED]"),
      },
      deps,
    ).bind(() => true);

    const longNotes = ("confirmation blue-falcon-42 OVR-TEST-999 " + "x".repeat(10)).repeat(9);
    expect(longNotes.length).toBeLessThanOrEqual(500);

    const result = await binding.invoke(
      paCalendarCreateEventToolName,
      {
        title: "Dinner sk-proj-12345678901234567890 blue-falcon-42",
        start: "2026-12-19T20:00:00Z",
        end: "2026-12-19T21:00:00Z",
        location: "Calle op://vault/item/field OVR-TEST-999",
        notes: longNotes,
      },
      call,
    );
    expect(result).toMatchObject({ kind: "untrusted", data: { eventId: "event-scrubbed" } });

    // Capture the request body through a fresh invocation with a body-recording handler.
    const captured: Record<string, unknown>[] = [];
    const { deps: deps2 } = makeDeps(({ url, method, body }) => {
      if (url.includes("/users/me/calendarList")) {
        return jsonResponse({
          items: [{ id: "pa-cal", summary: "PA Calendar", accessRole: "writer" }],
        });
      }
      if (method === "POST" && url.includes("/calendars/pa-cal/events")) {
        captured.push(body as Record<string, unknown>);
        return jsonResponse({ id: "event-scrubbed" });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    const binding2 = paCalendarCreateEvent(
      {
        extraSecrets: ["blue-falcon-42"],
        extraScrubber: (text) => text.replace(/OVR-TEST-999/g, "[SCRUBBED]"),
      },
      deps2,
    ).bind(() => true);
    await binding2.invoke(
      paCalendarCreateEventToolName,
      {
        title: "Dinner sk-proj-12345678901234567890 blue-falcon-42",
        start: "2026-12-19T20:00:00Z",
        end: "2026-12-19T21:00:00Z",
        location: "Calle op://vault/item/field OVR-TEST-999",
        notes: longNotes,
      },
      call,
    );
    lastBody = captured[0]!;
    const serialized = JSON.stringify(lastBody);
    expect(serialized).not.toContain("sk-proj-");
    expect(serialized).not.toContain("blue-falcon-42");
    expect(serialized).not.toContain("op://");
    expect(serialized).not.toContain("OVR-TEST-999");
    expect(lastBody.summary).toContain("[REDACTED]");
    expect(lastBody.location).toContain("[REDACTED]");
    expect(lastBody.location).toContain("[SCRUBBED]");
    expect(typeof lastBody.description).toBe("string");
    expect((lastBody.description as string).length).toBeLessThanOrEqual(500);
  });

  test("writes the door PIN that the owner needs there", async () => {
    const event = { title: "Flat", location: "Calle Mayor 3, PIN 4821", notes: "Door PIN: 4821" };
    expect(await cleanEvent(event, {})).toEqual(event);
    const notes = "Card 4111111111111111, PIN 9137, CVV 522.";
    const { notes: kept } = (await cleanEvent({ ...event, notes }, {}))!;
    for (const secret of ["4111111111111111", "9137", "522"]) expect(kept).not.toContain(secret);
  });

  test("keeps the DNI, IBAN and door code after a long note while removing card details", async () => {
    let payload: Record<string, unknown> | undefined;
    const { deps } = makeDeps(({ url, method, body }) => {
      if (url.includes("/users/me/calendarList")) {
        return jsonResponse({
          items: [{ id: "pa-cal", summary: "PA Calendar", accessRole: "writer" }],
        });
      }
      if (method === "POST" && url.includes("/calendars/pa-cal/events")) {
        payload = body as Record<string, unknown>;
        return jsonResponse({ id: "event-bounded" });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    const binding = paCalendarCreateEvent({ extraSecrets: ["cat"] }, deps).bind(() => true);
    const notes =
      "cat ".repeat(130) +
      "DNI 12345678Z. IBAN ES9121000418450200051332. Door code 4019. Card 4111111111111111.";
    const result = await binding.invoke(
      paCalendarCreateEventToolName,
      {
        title: "Booking",
        start: "2026-12-19T10:00:00Z",
        end: "2026-12-19T11:00:00Z",
        notes,
      },
      call,
    );
    expect(result).toMatchObject({ kind: "untrusted", data: { eventId: "event-bounded" } });
    expect(typeof payload?.description).toBe("string");
    for (const detail of ["12345678Z", "ES9121000418450200051332", "4019"])
      expect(payload!.description).toContain(detail);
    expect(payload!.description).not.toContain("4111111111111111");
    expect(payload!.description).not.toContain("cat");
    expect(payload!.description).toContain("[REDACTED]");
  });

  test("returns denied when unauthorized, aborted, or invoked with an unknown tool", async () => {
    const { deps, requests } = makeDeps(() => jsonResponse({}));
    let authorized = true;
    const binding = paCalendarCreateEvent({}, deps).bind(() => authorized);
    const args = {
      title: "Dentist",
      start: "2026-12-19T10:00:00Z",
      end: "2026-12-19T11:00:00Z",
    };
    authorized = false;
    expect(await binding.invoke(paCalendarCreateEventToolName, args, call)).toEqual({
      kind: "denied",
      reason: "PA Calendar event creation is no longer authorized",
    });
    authorized = true;
    const controller = new AbortController();
    controller.abort();
    expect(
      await binding.invoke(paCalendarCreateEventToolName, args, {
        ...call,
        signal: controller.signal,
      }),
    ).toEqual({
      kind: "denied",
      reason: "PA Calendar event creation is no longer authorized",
    });
    expect(await binding.invoke("wrong_tool", args, call)).toEqual({
      kind: "denied",
      reason: "Invalid PA Calendar event creation request",
    });
    expect(requests).toHaveLength(0);
  });

  test("an event that was sent is reported even if the authority ends before its answer", async () => {
    let authorized = true;
    const answered = Promise.withResolvers<void>();
    const { deps, requests } = makeDeps(async ({ method, body }) => {
      if (method !== "POST") return jsonResponse({ id: "pa-cal", accessRole: "owner" });
      authorized = false;
      await answered.promise;
      return jsonResponse({ ...(body as object), id: "event-sent" });
    });
    const binding = paCalendarCreateEvent({ paCalendarId: "pa-cal" }, deps).bind(() => authorized);
    const args = {
      title: "Dentist",
      start: "2026-12-19T10:00:00Z",
      end: "2026-12-19T11:00:00Z",
    };
    const saving = binding.invoke(paCalendarCreateEventToolName, args, call);
    answered.resolve();
    expect(await saving).toMatchObject({ kind: "untrusted", data: { eventId: "event-sent" } });

    const sent = requests.length;
    expect(await binding.invoke(paCalendarCreateEventToolName, args, call)).toMatchObject({
      kind: "denied",
    });
    expect(requests).toHaveLength(sent);
  });

  test("a save the calendar refused is told apart from one it never answered", async () => {
    const refused = { kind: "unavailable", reason: "Could not create the event on PA Calendar" };
    expect(await postEvent(() => jsonResponse({}, { status: 403 }))).toEqual(refused);
    // Nothing was sent.
    expect(await postEvent(() => jsonResponse({ id: "event" }), "")).toEqual(refused);
    for (const unanswered of [
      () => jsonResponse({}, { status: 503 }),
      () => jsonResponse({ nothing: "useful" }),
      () => new Response("saved", { status: 200 }),
      () => {
        throw new Error("connection lost");
      },
    ])
      expect(await postEvent(unanswered)).toMatchObject({ unconfirmed: true });
  });

  test("returns unavailable on API errors and uses requested times when the created event omits them", async () => {
    const { deps } = makeDeps(({ url, method }) => {
      if (url.includes("/users/me/calendarList")) {
        return jsonResponse({
          items: [{ id: "pa-cal", summary: "PA Calendar", accessRole: "owner" }],
        });
      }
      if (method === "POST" && url.includes("/events")) {
        return jsonResponse({ error: "bad request" }, { status: 400 });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    const binding = paCalendarCreateEvent({}, deps).bind(() => true);
    expect(
      await binding.invoke(
        paCalendarCreateEventToolName,
        {
          title: "Dentist",
          start: "2026-12-19T10:00:00Z",
          end: "2026-12-19T11:00:00Z",
        },
        call,
      ),
    ).toEqual({ kind: "unavailable", reason: "Could not create the event on PA Calendar" });

    const { deps: okDeps } = makeDeps(({ url, method }) => {
      if (url.includes("/users/me/calendarList")) {
        return jsonResponse({
          items: [{ id: "pa-cal", summary: "PA Calendar", accessRole: "owner" }],
        });
      }
      if (method === "POST" && url.includes("/events")) {
        return jsonResponse({ id: "event-no-times" });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    const okBinding = paCalendarCreateEvent({}, okDeps).bind(() => true);
    expect(
      await okBinding.invoke(
        paCalendarCreateEventToolName,
        {
          title: "Dentist",
          start: "2026-12-19T10:00:00Z",
          end: "2026-12-19T11:00:00Z",
        },
        call,
      ),
    ).toEqual({
      kind: "untrusted",
      source: "pa_calendar",
      data: {
        eventId: "event-no-times",
        calendarName: DEFAULT_PA_CALENDAR_NAME,
        start: "2026-12-19T10:00:00Z",
        end: "2026-12-19T11:00:00Z",
        htmlLink: null,
      },
    });
  });
});

describe("phoneCalendarTools combined binding", () => {
  test("dispatches both tools and denies unknown tool names", async () => {
    const { deps } = makeDeps(({ url, method }) => {
      if (url.includes("/calendars/personal/events")) {
        return jsonResponse(
          eventsPage([
            calendarEvent({
              id: "personal-event",
              summary: "Dinner with Marta",
              start: { dateTime: "2026-12-19T20:00:00Z" },
              end: { dateTime: "2026-12-19T21:00:00Z" },
            }),
          ]),
        );
      }
      if (url.includes("/users/me/calendarList")) {
        return jsonResponse({
          items: [{ id: "pa-cal", summary: "PA Calendar", accessRole: "owner" }],
        });
      }
      if (method === "POST" && url.includes("/calendars/pa-cal/events")) {
        return jsonResponse({
          id: "created-1",
          htmlLink: "https://www.google.com/calendar/event?eid=created",
          start: { dateTime: "2026-12-20T10:00:00Z" },
          end: { dateTime: "2026-12-20T10:30:00Z" },
        });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    const binding = phoneCalendarTools({ calendars: [{ calendarId: "personal" }] }, deps).bind(
      () => true,
    );
    expect(binding.tools.map((tool) => tool.name)).toEqual([
      phoneCalendarListToolName,
      paCalendarCreateEventToolName,
    ]);

    const listed = await binding.invoke(phoneCalendarListToolName, {}, call);
    expect(listed).toMatchObject({
      kind: "untrusted",
      source: "phone_calendar",
      data: {
        events: [
          {
            title: "Dinner with Marta",
            start: "2026-12-19T20:00:00Z",
          },
        ],
      },
    });

    const created = await binding.invoke(
      paCalendarCreateEventToolName,
      {
        title: "Booking",
        start: "2026-12-20T10:00:00Z",
        end: "2026-12-20T10:30:00Z",
      },
      call,
    );
    expect(created).toEqual({
      kind: "untrusted",
      source: "pa_calendar",
      data: {
        eventId: "created-1",
        calendarName: DEFAULT_PA_CALENDAR_NAME,
        start: "2026-12-20T10:00:00Z",
        end: "2026-12-20T10:30:00Z",
        htmlLink: "https://www.google.com/calendar/event?eid=created",
      },
    });

    expect(await binding.invoke("phone_calendar_delete", {}, call)).toEqual({
      kind: "denied",
      reason: 'Unknown phone calendar tool "phone_calendar_delete"',
    });
  });
});

describe("Neon security hardening regressions", () => {
  test("verifies explicitly configured paCalendarId via calendarList and refuses primary email calendars", async () => {
    let postAttempted = false;
    const { deps } = makeDeps(async ({ url, init }) => {
      if (init.method === "GET" && url.includes("/users/me/calendarList/bex%40gmail.com")) {
        return jsonResponse({
          id: "bex@gmail.com",
          primary: true,
          accessRole: "owner",
        });
      }
      if (init.method === "POST") postAttempted = true;
      return jsonResponse({ id: "unexpected" });
    });

    const binding = paCalendarCreateEvent({ paCalendarId: "bex@gmail.com" }, deps).bind(() => true);
    const result = await binding.invoke(
      paCalendarCreateEventToolName,
      {
        title: "Dentist",
        start: "2026-12-20T10:00:00Z",
        end: "2026-12-20T10:30:00Z",
      },
      call,
    );
    expect(result).toEqual({
      kind: "unavailable",
      reason: "Could not create the event on PA Calendar",
    });
    expect(postAttempted).toBe(false);
  });

  test("coalesces concurrent PA Calendar resolutions so only one calendar is created and sanitizes htmlLink", async () => {
    let createCalendarCalls = 0;
    let eventCalls = 0;
    const { deps } = makeDeps(async ({ url, init }) => {
      if (init.method === "GET" && url.includes("/users/me/calendarList")) {
        await new Promise((r) => setTimeout(r, 10));
        return jsonResponse({ items: [] });
      }
      if (init.method === "POST" && url.endsWith("/calendars")) {
        createCalendarCalls++;
        await new Promise((r) => setTimeout(r, 10));
        return jsonResponse({ id: "pa-cal-once", summary: DEFAULT_PA_CALENDAR_NAME });
      }
      if (init.method === "POST" && url.includes("/calendars/pa-cal-once/events")) {
        eventCalls++;
        return jsonResponse({
          id: `evt-${eventCalls}`,
          htmlLink: eventCalls === 1 ? "javascript:alert(1)" : "https://evil.example/calendar",
          start: { dateTime: "2026-12-20T10:00:00Z" },
          end: { dateTime: "2026-12-20T10:30:00Z" },
        });
      }
      throw new Error(`Unexpected ${init.method} ${url}`);
    });

    const binding = paCalendarCreateEvent({}, deps).bind(() => true);
    const [a, b] = await Promise.all([
      binding.invoke(
        paCalendarCreateEventToolName,
        { title: "Booking A", start: "2026-12-20T10:00:00Z", end: "2026-12-20T10:30:00Z" },
        call,
      ),
      binding.invoke(
        paCalendarCreateEventToolName,
        { title: "Booking B", start: "2026-12-20T11:00:00Z", end: "2026-12-20T11:30:00Z" },
        call,
      ),
    ]);
    expect(createCalendarCalls).toBe(1);
    expect(eventCalls).toBe(2);
    expect((a as { data: { htmlLink: string | null } }).data.htmlLink).toBeNull();
    expect((b as { data: { htmlLink: string | null } }).data.htmlLink).toBeNull();
  });

  test("rejects traversal calendarIds, handles nullable fields, redacts work from description/location, validates timeZone, strips whereby/around, and avoids ReDoS", async () => {
    expect(() =>
      phoneCalendarList(
        { calendars: [{ calendarId: ".." }] },
        makeDeps(async () => jsonResponse({})).deps,
      ),
    ).toThrow();
    expect(() =>
      phoneCalendarList(
        { calendars: [{ calendarId: "." }] },
        makeDeps(async () => jsonResponse({})).deps,
      ),
    ).toThrow();

    const written = JSON.stringify({
      timeZone: "Not/A/Zone <script>",
      items: [
        {
          id: "nullable-busy",
          status: "confirmed",
          summary: "Dinner whereby.com/secret around.co/r/123",
          attendees: [{ email: null }],
          organizer: { email: null },
          start: { dateTime: "2026-12-19T18:00:00Z" },
          end: { dateTime: "2026-12-19T19:00:00Z" },
        },
        {
          id: "work-in-desc",
          status: "confirmed",
          summary: "Leo Architecture",
          description: "Brave internal engineering sprint planning",
          start: { dateTime: "2026-12-19T20:00:00Z" },
          end: { dateTime: "2026-12-19T21:00:00Z" },
        },
        {
          id: "custom-nonword",
          status: "confirmed",
          summary: "Discuss #eng roadmap",
          start: { dateTime: "2026-12-19T21:00:00Z" },
          end: { dateTime: "2026-12-19T22:00:00Z" },
        },
        {
          id: "redos-summary",
          status: "confirmed",
          summary: "LONG",
          start: { dateTime: "2026-12-20T09:00:00Z" },
          end: { dateTime: "2026-12-20T10:00:00Z" },
        },
      ],
    });
    const page = (dots: number) => written.replace("LONG", "a.".repeat(dots));
    let served = page(40_000);
    const { deps } = makeDeps(
      async () => new Response(served, { headers: { "content-type": "application/json" } }),
    );

    const binding = phoneCalendarList(
      { calendars: [{ calendarId: "personal" }], workKeywords: ["#eng"] },
      deps,
    ).bind(() => true);

    const list = () => binding.invoke(phoneCalendarListToolName, {}, call);
    const result = await list();
    const listed = (next: string) => {
      served = next;
      return list();
    };
    expect(await growth(10_000, page, listed)).toBeLessThan(8);

    const data = (
      result as {
        data: { timeZone: string | null; events: Array<{ title: string }> };
      }
    ).data;
    expect(data.timeZone).toBeNull();
    expect(data.events[0]!.title).toBe("Dinner");
    expect(data.events[1]!.title).toBe("work");
    expect(data.events[2]!.title).toBe("work");
    expect(data.events[3]!.title.length).toBeLessThanOrEqual(120);
  });
});
