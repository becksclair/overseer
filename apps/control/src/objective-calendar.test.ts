import { expect, test } from "bun:test";
import { goalCalendar } from "./objective-calendar.ts";
import { paCalendarCreateEvent, paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";

const current = () => true;
function diary(owner = "Europe/Madrid") {
  const events: unknown[] = [];
  const calendar = paCalendarCreateEvent(
    { paCalendarId: "dinner" },
    {
      accessToken: async () => "fixture",
      async fetch(_, request) {
        if (request.method !== "POST")
          return Response.json({ id: "dinner", accessRole: "owner", summary: "Dinner" });
        const event = JSON.parse(String(request.body));
        events.push(event);
        return Response.json(event);
      },
    },
  );
  const { binding } = goalCalendar("dinner", calendar.bind(current), current, owner);
  return {
    events,
    book: (on: string, offset: string, timeZone?: string) =>
      binding.invoke(
        paCalendarCreateEventToolName,
        {
          title: "Dinner with Ana",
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
  expect(events).toHaveLength(2);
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
