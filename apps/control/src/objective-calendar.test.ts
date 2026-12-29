import { afterEach, expect, test } from "bun:test";
import { Ledger } from "./ledger.ts";
import { ObjectiveTool } from "./objective-tool.ts";
import { exchange, startSession } from "./main-conversation-fixture.ts";
import { goalCalendar, removeAppointment } from "./objective-calendar.ts";
import { paCalendarCreateEvent, paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";

const opened: Ledger[] = [];
afterEach(() => {
  for (const ledger of opened.splice(0)) ledger.close();
});
function diary(owner = "Europe/Madrid", supplied?: { ledger: Ledger; id: string }) {
  const ledger = supplied?.ledger ?? new Ledger(":memory:");
  if (!supplied) {
    opened.push(ledger);
    startSession(ledger, "owner");
  }
  const store = ledger.objectives;
  function create() {
    const turn = {
      sessionId: "owner",
      id: exchange(ledger, "owner", "Arrange dinner.", "All right."),
    };
    const result = store.create(
      {
        title: "Dinner",
        goal: "Arrange dinner",
        seenOpen: store.list({ isOpen: true }).map((g) => g.id),
        next: { kind: "wake" },
      },
      { by: "kate", turn, sources: [] },
    );
    if (!result.ok) throw new Error(result.reason);
    return result.objective.id;
  }
  let goalId = supplied?.id ?? create();
  let active = true;
  const current = () => active;
  const events: { id: string; extendedProperties?: unknown; status?: string }[] = [];
  const cancel = (event: (typeof events)[number]) => {
    events[events.indexOf(event)] = { id: event.id, status: "cancelled" };
  };
  const calendar = paCalendarCreateEvent(
    { paCalendarId: "dinner" },
    {
      accessToken: async () => "fixture",
      async fetch(url, request) {
        if (url.includes("/calendarList/"))
          return Response.json({ id: "dinner", accessRole: "owner", summary: "Dinner" });
        const id = url.split("/").at(-1);
        const item = events.find((e) => e.id === id);
        if (request.method === "POST") {
          const event = JSON.parse(String(request.body));
          if (events.some((e) => e.id === event.id)) return new Response(null, { status: 409 });
          events.push(event);
          return Response.json(event);
        }
        if (!item) return new Response(null, { status: 404 });
        if (request.method === "DELETE") {
          cancel(item);
          return new Response(null, { status: 204 });
        }
        if (request.method === "PATCH") Object.assign(item, JSON.parse(String(request.body)));
        return Response.json({ status: "confirmed", ...item });
      },
    },
  );
  const bind = (id = goalId) =>
    goalCalendar(id, calendar.bind(current), current, owner, store.grants).binding;
  return {
    events,
    calendar,
    create,
    cancel,
    stop: () => {
      active = false;
    },
    merge: () => {
      const into = create();
      const result = store.merge(
        {
          from: { id: goalId, expectedRevision: store.read(goalId)!.revision },
          into: { id: into, expectedRevision: store.read(into)!.revision },
        },
        { by: "user" },
      );
      if (!result.ok) throw new Error(result.reason);
      goalId = into;
    },
    remove: (goal?: string) => bind(goal).invoke(removeAppointment, {}, { toolCallId: "remove" }),
    book: (on: string, offset: string, timeZone?: string, location?: string, notes?: string) =>
      bind().invoke(
        paCalendarCreateEventToolName,
        {
          title: "Dinner with Ana",
          location,
          notes,
          start: on + "T20:00:00" + offset,
          end: on + "T21:00:00" + offset,
          timeZone,
        },
        { toolCallId: "save" },
      ),
  };
}

test("venue-local time follows the clock change between winter and summer", async () => {
  const { events, book } = diary();
  expect(await book("2026-12-31", "Z")).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("21:00"),
  });
  expect(await book("2026-03-29", "+01:00")).toMatchObject({ kind: "denied" });
  expect(events).toHaveLength(0);
  for (const [date, offset] of [
    ["2026-03-28", "+01:00"],
    ["2026-03-29", "+02:00"],
  ] as const) {
    expect(await book(date, offset)).toMatchObject({
      data: { localStart: expect.stringContaining("20:00 (Europe/Madrid)") },
    });
  }
  expect(events).toHaveLength(1);
});

test("the venue and the owner's clocks can differ", async () => {
  const { book } = diary("America/New_York");
  expect(await book("2026-12-31", "+01:00", "Europe/Madrid")).toMatchObject({
    data: {
      localStart: expect.stringContaining("20:00 (Europe/Madrid)"),
      ownerStart: expect.stringContaining("14:00 (America/New_York)"),
    },
  });
});

test("a corrected date replaces this goal's original appointment", async () => {
  const { events, book } = diary();
  await book("2026-12-30", "+01:00");
  await book("2026-12-31", "+01:00");
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ start: { dateTime: "2026-12-31T20:00:00+01:00" } });
});

test("a fresh binding can cancel only the entry created by this goal", async () => {
  const { events, book, remove, create } = diary();
  await book("2026-12-30", "+01:00");
  expect(await remove(create())).toMatchObject({ kind: "denied" });
  expect(events).toHaveLength(1);
  const marker = events[0]!.extendedProperties;
  delete events[0]!.extendedProperties;
  await book("2026-12-31", "+01:00");
  expect(await remove()).toMatchObject({ kind: "denied" });
  expect(events).toMatchObject([{ start: { dateTime: "2026-12-30T20:00:00+01:00" } }]);
  events[0]!.extendedProperties = marker;
  const eventId = events[0]!.id;
  expect(await remove()).toMatchObject({ data: { removed: eventId } });
  expect(events).toEqual([{ id: eventId, status: "cancelled" }]);
});

test.each(["owner", "goal"])(
  "a replacement after cancellation by the %s survives another move",
  async (who) => {
    const { events, book, remove, cancel } = diary();
    await book("2026-12-30", "+01:00", undefined, "Lime House");
    if (who === "owner") cancel(events[0]!);
    else await remove();
    expect(events[0]?.status).toBe("cancelled");
    expect(await book("2026-12-31", "+01:00", undefined, "Violet Mill", "Courtyard")).toMatchObject(
      { kind: "untrusted" },
    );
    expect(await book("2027-01-01", "+01:00")).toMatchObject({
      data: { retainedFromPreviousEntry: ["location", "notes"] },
    });
    expect(events).toMatchObject([
      { status: "cancelled" },
      { location: "Violet Mill", start: { dateTime: "2027-01-01T20:00:00+01:00" } },
    ]);
    await remove();
    expect(events.map((e) => e.status)).toEqual(["cancelled", "cancelled"]);
  },
);

test("a merged goal owns the original appointment after a move", async () => {
  const { book, events, merge, remove } = diary();
  await book("2026-12-30", "+01:00");
  merge();
  await book("2026-12-31", "+01:00");
  expect(events).toMatchObject([{ start: { dateTime: "2026-12-31T20:00:00+01:00" } }]);
  await remove();
  expect(events[0]?.status).toBe("cancelled");
});

test("a stop during calendar setup cancels the write", async () => {
  const { book, events, stop } = diary();
  const action = book("2026-12-30", "+01:00");
  stop();
  expect(await action).toMatchObject({ kind: "denied" });
  expect(events).toHaveLength(0);
});

test("the venue can change without changing the date", async () => {
  const { book, events } = diary();
  await book("2026-12-30", "+01:00", undefined, "Lime House");
  await book("2026-12-30", "+01:00", undefined, "The Violet Mill");
  expect(events).toMatchObject([{ location: "The Violet Mill" }]);
});

test("after a stop the owner can still remove the appointment in conversation", async () => {
  const ledger = new Ledger(":memory:");
  try {
    const sessionId = "owner";
    startSession(ledger, sessionId);
    const turn = { sessionId, id: exchange(ledger, sessionId, "Sort out dinner.", "Yes.") };
    const author = { by: "kate" as const, turn, sources: [] };
    const store = ledger.objectives;
    const made = store.create(
      { title: "Dinner", goal: "Arrange dinner", seenOpen: [], next: { kind: "wake" } },
      author,
    );
    if (!made.ok) throw new Error(made.reason);
    const { id, revision } = made.objective;
    const granted = store.allowGrant(
      id,
      {
        expectedRevision: revision,
        grant: { what: "Arrange dinner", actions: ["book"], contacts: [{ role: "restaurant" }] },
      },
      author,
    );
    if (!granted.ok) throw new Error(granted.reason);
    const { book, calendar, events } = diary("Europe/Madrid", { id, ledger });
    await book("2026-12-30", "+01:00");
    const paused = store.pause(
      id,
      { expectedRevision: granted.objective.revision },
      { by: "user" },
    );
    if (!paused.ok) throw new Error(paused.reason);
    expect(events).toHaveLength(1);
    const owner = {
      sessionId,
      id: exchange(ledger, sessionId, "Take dinner off my calendar.", "Of course."),
    };
    const tool = new ObjectiveTool(
      ledger,
      { sessionId, lane: "work" },
      () => owner,
      () => false,
      undefined,
      undefined,
      (_, check) => calendar.bind(check),
    );
    const args = {
      request: { action: "remove_appointment", id, expectedRevision: paused.objective.revision },
    };
    expect(await tool.invoke(args, [], true)).toMatchObject({ kind: "denied" });
    expect(await tool.invoke(args, [], false)).toMatchObject({
      data: { removed: expect.any(String) },
    });
    expect(events[0]?.status).toBe("cancelled");
    expect(store.grants.current(id)).toBeUndefined();
  } finally {
    ledger.close();
  }
});
