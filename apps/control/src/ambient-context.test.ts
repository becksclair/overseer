import { describe, expect, test } from "bun:test";
import {
  AmbientSlots,
  type AmbientItem,
  type AmbientMemory,
  type AmbientMessage,
  type AmbientSource,
  type AmbientState,
  type AmbientTotals,
} from "./ambient-context.ts";

/** A calendar that says how far it was read. Here each of its items does. */
const isCalendar = (source: AmbientSource) => source === "calendar" || source === "deviceCalendar";

/** Stands in for the gateway queue: a message leaves only when the test flushes it. */
function call(
  options: {
    locale?: "en" | "es-ES";
    totals?: AmbientTotals;
    earlier?: ReadonlyMap<AmbientSource, AmbientMemory>;
  } = {},
) {
  let now = 0;
  const queue: AmbientMessage[] = [];
  const sent: string[] = [];
  const slots = new AmbientSlots({
    locale: options.locale ?? "en",
    device: "phone",
    totals: options.totals,
    earlier: options.earlier,
    clock: () => now,
    send: (message) => queue.push(message),
  });
  return {
    slots,
    sent,
    queue,
    at: (ms: number) => (now = ms),
    flush() {
      for (let message = queue.shift(); message; message = queue.shift()) {
        if (!message.isCurrent()) continue;
        sent.push(message.brief);
        message.onSent();
      }
    },
    take: () => sent.splice(0).join("\n---\n"),
  };
}
const state = (
  source: AmbientSource,
  items: Record<string, string>,
  { items: given, ...extra }: Partial<AmbientState> = {},
): AmbientState => ({
  source,
  outcome: Object.keys(items).length ? "fresh" : "empty",
  items: (given ?? Object.entries(items).map(([key, text]) => ({ key, text }))).map((item) =>
    isCalendar(source) ? Object.assign({ isReach: true as const }, item) : item,
  ),
  trust: "untrusted",
  observedAtMs: 0,
  ...extra,
});

const event = (
  key: string,
  text: string,
  version = text,
  untilMs?: number,
): AmbientState["items"][number] => ({ key, text, version, untilMs });
const agenda = (source: AmbientSource, items: AmbientState["items"]) =>
  state(source, {}, { outcome: "fresh", items });

const google = (lunch: string, review = true) =>
  agenda("calendar", [
    event("lunch", `${lunch}: Lunch`, `lunch@${lunch}`),
    ...(review ? [event("review", "16:00: Review", "review@16")] : []),
  ]);
const phone = (lunch: string, review = true) =>
  agenda("deviceCalendar", [
    event("lunch", `${lunch} – ends later · Lunch`, `lunch@${lunch}`),
    ...(review ? [event("review", "16:00 – 17:00 · Review", "review@16")] : []),
  ]);

/** The lunch in the main calendar, which knows that the owner declined it. */
const declinedLunch = (at: string, mark = " (declined)") =>
  agenda("calendar", [
    {
      ...event("lunch", `${at}: Lunch${mark}`, `lunch@${at}${mark}`),
      ...(mark && { fact: `lunch@${at}` }),
    },
  ]);
/** The same lunch on the phone, which does not. */
const plainLunch = (at: string) => phone(at, false);

/** Heads what she has to know again and need not say again. */
const toldBefore = "Moved or cancelled, as you were already told in this call.";

describe("private call context slots", () => {
  test("each source goes out alone and an unchanged refresh sends nothing", () => {
    const { slots, flush, take } = call();
    slots.update(state("card", { a: "Photographs birds" }, { outcome: "cached" }));
    slots.update(state("groceries", { milk: "Milk" }));
    flush();
    expect(take().split("\n---\n")).toHaveLength(2);
    slots.update(state("card", { a: "Photographs birds" }, { outcome: "unchanged" }));
    slots.update(state("groceries", { milk: "Milk" }));
    flush();
    expect(take()).toBe("");
    expect(slots.snapshot().sources.card).toMatchObject({
      outcome: "unchanged",
      sentOutcome: "cached",
      deliveries: 1,
    });
    expect(slots.snapshot().sources.groceries?.outcome).toBe("unchanged");
  });

  test("a moved, added and removed item reads as exactly that", () => {
    const { slots, flush, take } = call();
    slots.update(state("calendar", { lunch: "Lunch at 14:00", review: "Review at 16:00" }));
    flush();
    take();
    slots.update(state("calendar", { lunch: "Lunch at 15:00", gym: "Gym at 18:00" }));
    flush();
    const update = take();
    expect(update).toContain("Changed to: Lunch at 15:00 (was: Lunch at 14:00)");
    expect(update).toContain("New: Gym at 18:00");
    expect(update).toContain("Cancelled or taken off the calendar: Review at 16:00");
  });

  test("only the newest of several waiting updates is sent, and a reverted one not at all", () => {
    const { slots, flush, take } = call();
    slots.update(state("groceries", { milk: "Milk" }));
    flush();
    take();
    slots.update(state("groceries", { milk: "Oat milk" }));
    slots.update(state("groceries", { milk: "Soy milk" }));
    flush();
    expect(take()).not.toContain("Oat milk");
    slots.update(state("groceries", { milk: "Rice milk" }));
    slots.update(state("groceries", { milk: "Soy milk" }));
    flush();
    expect(take()).toBe("");
    expect(slots.snapshot().sources.groceries?.superseded).toBe(2);
  });

  test("an unchanged refresh keeps the cached copy that is still waiting", () => {
    const { slots, flush, take, queue } = call();
    slots.update(state("card", { a: "Photographs birds" }, { outcome: "cached" }));
    slots.update(state("card", { a: "Photographs birds" }, { outcome: "unchanged" }));
    expect(queue).toHaveLength(1);
    flush();
    expect(take()).toContain("Photographs birds");
  });

  test("a failed read never empties a source and is told apart from an empty one", () => {
    const { slots, flush, take } = call();
    slots.update(state("groceries", { milk: "Milk" }));
    flush();
    take();
    slots.update(state("groceries", {}, { outcome: "timeout" }));
    slots.update(state("recall", {}, { outcome: "unavailable" }));
    slots.update(state("shopping", {}));
    flush();
    expect(take()).toBe("");
    const { sources } = slots.snapshot();
    expect(sources.groceries).toMatchObject({ outcome: "offline", itemsDelivered: 1 });
    expect(sources.recall?.outcome).toBe("unavailable");
    expect(sources.shopping?.outcome).toBe("empty");
  });

  test("a withdrawal does not repeat the contents and stops a waiting update", () => {
    const { slots, flush, take } = call({ locale: "es-ES" });
    slots.update(state("card", { a: "Fotografía aves" }));
    flush();
    take();
    slots.update(state("card", { a: "Fotografía setas" }));
    slots.clear("card");
    flush();
    const withdrawal = take();
    expect(withdrawal).toContain("Ya no está disponible");
    expect(withdrawal).not.toMatch(/aves|setas/u);
    expect(slots.knowledge().complete).toEqual([]);
  });

  test("a source known only from the instructions can still be withdrawn", () => {
    const { slots, flush, take } = call();
    slots.started(new Map([["card", [{ key: "a", text: "Photographs birds" }]]]));
    slots.clear("card");
    flush();
    expect(take()).toContain("No longer available");
  });

  test("a revoked state is neither sent nor counted as held", () => {
    const { slots, flush, take } = call();
    let valid = true;
    slots.update(state("card", { a: "Photographs birds" }, { isCurrent: () => valid }));
    valid = false;
    flush();
    expect(take()).toBe("");
    valid = true;
    slots.update(state("card", { a: "Paints birds" }, { isCurrent: () => valid }));
    flush();
    expect(slots.knowledge().complete).toEqual(["card"]);
    valid = false;
    expect(slots.knowledge().complete).toEqual([]);
    expect(slots.states()).toEqual([]);
  });

  test("a message abandoned halfway is followed by one that states everything", () => {
    const { slots, flush, take, queue } = call();
    slots.update(state("now", { a: "Call the garage", b: "Return the book" }));
    queue[0]!.onPartial();
    slots.update(state("now", { b: "Return the book" }));
    expect(slots.snapshot().sources.now).toMatchObject({ partlySent: true, itemsUnsent: 1 });
    flush();
    expect(slots.snapshot().sources.now).not.toHaveProperty("partlySent");
    const update = take();
    expect(update).toContain("replaces everything earlier");
    expect(update).not.toContain("Call the garage");
  });

  test("what did not fit into the instructions follows on its own", () => {
    const { slots, flush, take } = call();
    slots.started(new Map([["now", [{ key: "a", text: "Call the garage" }]]]));
    slots.update(state("now", { a: "Call the garage", b: "Return the book" }));
    expect(slots.knowledge()).toEqual({ complete: [], partial: ["now"] });
    flush();
    expect(slots.knowledge()).toEqual({ complete: ["now"], partial: [] });
    const rest = take();
    expect(rest).toContain("Return the book");
    expect(rest).not.toContain("Call the garage");
  });

  test("an item is held once it was sent as it is now, until a change or a compaction", () => {
    const { slots, flush } = call();
    const isHeld = () => slots.holds("results", "a");
    expect(isHeld()).toBe(false);
    slots.update(state("results", { a: "Friday" }));
    expect(isHeld()).toBe(false);
    flush();
    expect(isHeld()).toBe(true);
    expect(slots.holds("results", "b")).toBe(false);
    slots.update(state("results", { a: "Monday" }));
    expect(isHeld()).toBe(false);
    flush();
    expect(isHeld()).toBe(true);
    slots.compacted();
    expect(isHeld()).toBe(false);
    flush();
    expect(isHeld()).toBe(true);
    slots.update(state("results", {}));
    expect(isHeld()).toBe(false);
  });

  test("compaction resends fresh copies at once and waits for a read of expired ones", () => {
    const { slots, flush, take, at } = call();
    slots.update(state("deviceCalendar", { lunch: "Lunch at 15:00" }));
    slots.update(state("recall", { a: "Planning a cottage" }, { freshUntilMs: 100 }));
    flush();
    take();
    at(200);
    slots.compacted();
    flush();
    expect(take()).toContain("Lunch at 15:00");
    expect(slots.knowledge().complete).toEqual(["deviceCalendar"]);
    expect(slots.snapshot().sources.recall?.outcome).toBe("stale");
    slots.update(state("recall", { a: "Planning a cottage" }, { freshUntilMs: 300 }));
    flush();
    expect(take()).toContain("Planning a cottage");
    expect(slots.snapshot().sources.recall).toMatchObject({
      path: "compaction",
      deliveries: 2,
      itemsRepeated: 1,
    });
  });

  test("changes during Analysis wait for the session that follows it", () => {
    const { slots, flush, take } = call();
    slots.update(state("groceries", { milk: "Milk", eggs: "Eggs" }));
    flush();
    take();
    slots.update(state("groceries", { milk: "Milk", eggs: "Eggs", tea: "Tea" }));
    slots.hold();
    slots.update(state("groceries", { eggs: "Eggs" }));
    flush();
    expect(take()).toBe("");
    slots.started(new Map(slots.states().map(({ source, items }) => [source, items])));
    flush();
    // Its instructions list the eggs, and the conversation may still count on the milk.
    const told = take();
    expect(told).toContain("Changed since you were last told of it in this call:");
    expect(told).toContain("- Done or removed: Milk");
    expect(told).not.toMatch(/Eggs|Tea/u);
    expect(slots.snapshot().sources.groceries?.itemsDelivered).toBe(1);
  });

  test("a new session waits for what has to be read again", () => {
    const { slots, flush, take, at } = call();
    slots.update(state("groceries", { milk: "Milk" }, { freshUntilMs: 0 }));
    slots.update(state("recall", { a: "Likes herons" }, { freshUntilMs: 100 }));
    slots.update(state("card", { a: "Photographs birds" }));
    flush();
    take();
    at(50);
    slots.hold();
    expect(slots.states().map(({ source }) => source)).toEqual(["recall", "card"]);
    slots.started(new Map());
    flush();
    expect(take()).not.toContain("Milk");
    expect(slots.snapshot().sources.groceries?.outcome).toBe("stale");
    slots.update(state("groceries", { eggs: "Eggs" }, { freshUntilMs: 0, observedAtMs: 50 }));
    flush();
    expect(take()).toContain("Eggs");
  });

  describe("an event that only one of two calendars knows to be declined", () => {
    test("is told, moved and cancelled once", () => {
      const { slots, flush, take } = call();
      slots.update(declinedLunch("14:00"));
      slots.update(plainLunch("14:00"));
      flush();
      expect(take()).toEndWith("- 14:00: Lunch (declined)");
      expect(slots.knowledge().complete).toEqual(["calendar", "deviceCalendar"]);

      slots.update(declinedLunch("15:00"));
      slots.update(plainLunch("15:00"));
      flush();
      const moved = take();
      expect(moved).toContain("15:00: Lunch (declined) (was: 14:00: Lunch (declined))");
      expect(moved).not.toContain("Device calendar");

      slots.update(agenda("deviceCalendar", []));
      flush();
      expect(take()).toBe("");
      slots.update(agenda("calendar", []));
      flush();
      expect(take().match(/Cancelled or taken off the calendar/gu)).toHaveLength(1);
    });

    test("is told again with that by the one that knows it", () => {
      const { slots, flush, take } = call();
      slots.update(plainLunch("14:00"));
      flush();
      expect(take()).not.toContain("declined");
      slots.update(declinedLunch("14:00"));
      flush();
      expect(take()).toContain("14:00: Lunch (declined)");
    });

    test("is told when the answer changes, either way", () => {
      const { slots, flush, take } = call();
      slots.update(declinedLunch("14:00", ""));
      slots.update(plainLunch("14:00"));
      flush();
      take();
      for (const mark of [" (declined)", ""]) {
        slots.update(declinedLunch("14:00", mark));
        slots.update(plainLunch("14:00"));
        flush();
        const told = take();
        expect(told).toContain(`Changed to: 14:00: Lunch${mark} (was`);
        expect(told).not.toContain("Device calendar");
      }
    });
  });

  test("a meeting in two calendars is told, moved and cancelled once", () => {
    const { slots, flush, take } = call();
    slots.update(google("14:00"));
    slots.update(phone("14:00"));
    flush();
    expect(take()).not.toContain("Device calendar");
    expect(slots.knowledge().complete).toEqual(["calendar", "deviceCalendar"]);
    expect(slots.snapshot().sources.deviceCalendar).toMatchObject({
      itemsShared: 2,
      deliveries: 0,
    });

    slots.update(phone("15:00", false));
    flush();
    const moved = take();
    expect(moved).toContain("Changed to: 15:00 – ends later · Lunch (was: 14:00");
    // The other calendar still lists it, so it is not called cancelled yet.
    expect(moved).not.toContain("Review");
    slots.update(google("15:00", false));
    flush();
    const cancelled = take();
    expect(cancelled).toContain("Cancelled or taken off the calendar: 16:00: Review");
    expect(cancelled).not.toContain("Lunch");
    expect(slots.knowledge().complete).toEqual(["calendar", "deviceCalendar"]);
    slots.compacted();
    flush();
    // One calendar states what stands. Each then adds what it had told of a change.
    const again = take().split("\n---\n");
    expect(again.filter((said) => said.includes("- 15:00: Lunch"))).toHaveLength(1);
    expect(again.flatMap((said) => said.split(toldBefore)[1] ?? [])).toEqual([
      expect.stringContaining("- Cancelled or taken off the calendar: 16:00: Review"),
      expect.stringContaining("- Changed to: 15:00 – ends later · Lunch (was: 14:00"),
    ]);
  });

  test("an event stands while one of two calendars lists it", () => {
    const { slots, flush, take } = call();
    slots.update(google("14:00"));
    slots.update(phone("14:00"));
    flush();
    take();
    slots.update(agenda("deviceCalendar", []));
    flush();
    expect(take()).toBe("");
    expect(slots.knowledge().complete).toEqual(["calendar"]);
    slots.update(phone("14:00"));
    slots.update(agenda("calendar", []));
    flush();
    expect(take()).toBe("");
    slots.update(agenda("deviceCalendar", []));
    flush();
    expect(take()).toContain("Nothing is left");
  });

  test("withdrawing another source does not bring back a time one calendar moved", () => {
    const { slots, flush, take } = call();
    slots.update(google("14:00"));
    slots.update(phone("14:00"));
    slots.update(state("whatsapp", { nora: "Nora: See you there" }));
    flush();
    slots.update(google("15:00"));
    flush();
    expect(take()).toContain("Changed to: 15:00: Lunch (was: 14:00: Lunch)");
    slots.clear("whatsapp");
    slots.update(phone("14:00"));
    flush();
    expect(take()).not.toContain("Lunch");
  });

  test("a worker result never vouches for a calendar event", () => {
    const { slots, flush, take } = call();
    slots.update(google("14:00"));
    flush();
    take();
    slots.update(agenda("results", [event("lunch", "14:00 – ends later · Lunch")]));
    slots.update(agenda("calendar", []));
    flush();
    expect(take()).toContain("Nothing is left");
  });

  test("a move is told in full when the other calendar already had the new time", () => {
    const { slots, flush, take } = call();
    slots.update(agenda("calendar", [event("lunch", "14:00: Lunch")]));
    slots.update(agenda("deviceCalendar", [event("later", "15:00: Lunch")]));
    flush();
    take();
    slots.update(agenda("calendar", [event("lunch", "15:00: Lunch")]));
    flush();
    expect(take()).toContain("Changed to: 15:00: Lunch (was: 14:00: Lunch)");
  });

  test("a calendar she stops sharing is dropped without naming its events", () => {
    const { slots, flush, take } = call();
    const work = event("sync", "11:00: Team sync");
    const gym = event("gym", "18:00: Gym");
    const shared = (scope: string, ...items: AmbientState["items"]) =>
      slots.update({ ...agenda("deviceCalendar", items), scope });
    shared("work+home", work, gym);
    flush();
    take();
    shared("home", gym);
    flush();
    const kept = take();
    expect(kept).toContain("This replaces everything earlier");
    expect(kept).toContain("Gym");
    expect(kept).not.toContain("Team sync");

    // Sharing more is not news about her plans.
    shared("work+home", work, gym);
    flush();
    expect(take()).toContain("\n- 11:00: Team sync");
    shared("work+home", gym);
    flush();
    expect(take()).toContain("Cancelled or taken off the calendar: 11:00: Team sync");
    shared("none");
    flush();
    const none = take();
    expect(none).toContain("Disregard everything earlier");
    expect(none).not.toContain("Gym");
  });

  test("a read that stops partway says nothing about what comes after", () => {
    const { slots, flush, take } = call();
    const [d22, d23, d24, d25, d26] = [22, 23, 24, 25, 26].map((day) => ({
      key: `d${day}`,
      text: `Event ${day}`,
      order: `2026-12-${day}`,
    })) as [AmbientItem, AmbientItem, AmbientItem, AmbientItem, AmbientItem];
    slots.update(agenda("calendar", [d23, d24, d26]));
    flush();
    take();
    // One was added and one was cancelled, so the page now ends earlier.
    const page = { ...agenda("calendar", [d22, d23, d25]), reaches: "2026-12-25" };
    slots.update(page);
    flush();
    const said = take();
    expect(said).toContain("Event 22");
    expect(said).toContain("Cancelled or taken off the calendar: Event 24");
    expect(said).not.toContain("Event 26");
    slots.update(agenda("calendar", [d22, d23, d25]));
    flush();
    expect(take()).toContain("Cancelled or taken off the calendar: Event 26");
  });

  test("compaction puts a shared event back once", () => {
    const { slots, flush, take } = call();
    const dentist = event("dentist", "17:00 – 18:00 · Dentist");
    slots.hold();
    slots.update(google("14:00", false));
    slots.update(agenda("deviceCalendar", [...phone("14:00", false).items, dentist]));
    slots.started(
      new Map<AmbientSource, AmbientState["items"]>([
        ["calendar", google("14:00", false).items],
        ["deviceCalendar", [dentist]],
      ]),
    );
    flush();
    expect(take()).toBe("");
    expect(slots.snapshot().sources.deviceCalendar).toMatchObject({
      itemsDelivered: 2,
      itemsShared: 1,
      deliveries: 1,
    });
    slots.compacted();
    flush();
    const said = take();
    expect(said.match(/Lunch/gu)).toHaveLength(1);
    expect(said).toContain("Dentist");
  });

  test("compaction names nothing twice when another source has already put it back", () => {
    const { slots, flush, take } = call();
    slots.hold();
    slots.update(phone("14:00"));
    slots.update(google("14:00"));
    slots.started(new Map(slots.states().map(({ source, items }) => [source, items])));
    slots.compacted();
    flush();
    const said = take();
    expect(said.match(/Lunch/gu)).toHaveLength(1);
    expect(said.match(/Review/gu)).toHaveLength(1);
    expect(said).toContain("Everything it lists is already stated by another source.");
  });

  test("a cancellation still waiting is dropped when another calendar lists the event", () => {
    const { slots, flush, take } = call();
    slots.update(google("14:00"));
    flush();
    slots.update(google("14:00", false));
    slots.update(phone("14:00"));
    flush();
    expect(take()).not.toContain("Cancelled");
    slots.update(phone("14:00", false));
    flush();
    expect(take()).toMatch(/Cancelled or taken off the calendar: .*Review/u);
  });

  test("a cancellation still waiting is dropped when its calendar is no longer shared", () => {
    const { slots, flush, take } = call();
    slots.update(state("deviceCalendar", { pottery: "Pottery at 18:00" }));
    flush();
    take();
    slots.update(state("deviceCalendar", {}));
    slots.clear("deviceCalendar");
    flush();
    const said = take();
    expect(said).toContain("No longer available");
    expect(said).not.toContain("Pottery");
  });

  test("a choice of calendars that changes while a session starts names no dropped event", () => {
    const { slots, flush, take } = call();
    slots.hold();
    slots.update(state("deviceCalendar", { pottery: "Pottery at 18:00" }, { scope: "a" }));
    const composed = new Map(slots.states().map(({ source, items }) => [source, items]));
    slots.update(state("deviceCalendar", { choir: "Choir at 20:00" }, { scope: "b" }));
    slots.started(composed);
    flush();
    const said = take();
    expect(said).toContain("Choir");
    expect(said).not.toMatch(/Pottery|New: /u);
  });

  test("what a partial read could not confirm is not told as current once it is out of date", () => {
    const { slots, flush, take, at } = call();
    const lunch = { ...event("lunch", "14:00: Lunch"), order: "14:00" };
    const gym = { ...event("gym", "18:00: Gym"), order: "18:00" };
    slots.update({ ...agenda("calendar", [lunch, gym]), freshUntilMs: 100 });
    flush();
    expect(take()).toContain("Gym");
    at(200);
    slots.compacted();
    slots.update({ ...agenda("calendar", [lunch]), reaches: "15:00", freshUntilMs: 300 });
    flush();
    const said = take();
    expect(said).toContain("Lunch");
    expect(said).not.toContain("Gym");
    expect(slots.knowledge().partial).toEqual(["calendar"]);
  });

  test("an event outlives the calendar that told it while another one still lists it", () => {
    const { slots, flush, take } = call();
    slots.update(phone("14:00"));
    flush();
    slots.update(google("14:00", false));
    flush();
    expect(take().match(/Lunch/gu)).toHaveLength(1);
    slots.clear("deviceCalendar");
    flush();
    const said = take();
    expect(said).toMatch(/^Device calendar.* No longer available/u);
    expect(said).toMatch(/Upcoming calendar.*\n- 14:00: Lunch/u);
    expect(said).not.toContain("Review");
    slots.update(google("14:00", false));
    flush();
    expect(take()).toBe("");
  });

  test("an event goes with the last calendar that listed it, though another one told it", () => {
    const { slots, flush, take } = call();
    slots.update(google("14:00"));
    slots.update(phone("14:00"));
    flush();
    slots.update(google("14:00", false));
    flush();
    expect(take()).not.toContain("Cancelled");
    slots.clear("deviceCalendar");
    flush();
    expect(take()).toMatch(/Upcoming calendar\..* This replaces everything earlier[^]*Lunch$/u);
  });

  test("a move told by a calendar that is then withdrawn no longer counts", () => {
    const { slots, flush, take } = call();
    slots.update(google("14:00", false));
    slots.update(phone("14:00", false));
    flush();
    slots.update(phone("15:00", false));
    flush();
    expect(take()).toContain("was: ");
    slots.clear("deviceCalendar");
    flush();
    expect(take()).toMatch(/Upcoming calendar.*\n- 14:00: Lunch/u);
  });

  test("a new session hears of a move that the last one had already heard", () => {
    const { slots, flush, take } = call();
    slots.update(google("14:00", false));
    slots.update(phone("14:00", false));
    flush();
    slots.update(google("15:00", false));
    flush();
    slots.hold();
    slots.started(new Map(slots.states().map(({ source, items }) => [source, items])));
    flush();
    expect(take()).toContain("was: 14:00");
    // The other calendar only confirms it.
    slots.update(phone("15:00", false));
    flush();
    expect(take()).toBe("");
  });

  test("a source waiting on another's message goes ahead when that message is dropped", () => {
    const { slots, flush, take } = call();
    slots.update(agenda("calendar", [event("lunch", "14:00: Lunch")]));
    slots.update(agenda("deviceCalendar", [event("lunch", "14:00: Lunch")]));
    slots.recheck(["calendar"]);
    flush();
    expect(take()).toContain("Device calendar");
  });

  test("an event that ended is dropped without being called cancelled", () => {
    const { slots, flush, take, at } = call();
    const standup = event("a", "09:00: Standup", undefined, 100);
    slots.update(agenda("calendar", [standup, event("b", "14:00: Lunch")]));
    flush();
    take();
    at(200);
    slots.update(agenda("calendar", [event("b", "14:00: Lunch")]));
    flush();
    expect(take()).toBe("");
    // The text of a past event may change while the event stays the same.
    slots.update(agenda("calendar", [event("b", "Past · 14:00: Lunch", "14:00: Lunch")]));
    flush();
    expect(take()).toBe("");
  });

  test("a restored source replaces the copy that instructions still carry", () => {
    const { slots, flush, take } = call();
    slots.started(
      new Map([
        ["calendar", [{ key: "lunch", text: "Lunch at 14:00" }]],
        ["groceries", [{ key: "milk", text: "Milk" }]],
      ]),
    );
    slots.update(state("calendar", { lunch: "Lunch at 15:00" }));
    slots.update(state("groceries", {}));
    slots.update(state("shopping", {}));
    flush();
    take();
    slots.compacted();
    flush();
    const restored = take().split("\n---\n");
    expect(restored).toHaveLength(2);
    expect(restored[0]).toContain("replaces everything earlier");
    expect(restored[0]).toContain("Lunch at 15:00");
    expect(restored[0]!.split(toldBefore)[0]).not.toContain("14:00");
    expect(restored[1]).toContain("Nothing is left");
  });

  test("a recheck holds a source back until a new read confirms it", () => {
    const { slots, flush, take } = call();
    slots.update(state("groceries", { milk: "Milk" }));
    slots.update(state("shopping", { lamp: "Lamp" }));
    flush();
    take();
    slots.update(state("groceries", { milk: "Milk", tea: "Tea" }));
    slots.recheck(["groceries", "shopping"]);
    flush();
    expect(take()).toBe("");
    expect(slots.knowledge().complete).toEqual([]);
    expect(slots.states()).toEqual([]);
    slots.update(state("groceries", { milk: "Milk" }));
    slots.update(state("shopping", {}, { outcome: "disabled" }));
    flush();
    expect(take()).toContain("Open shopping. No longer available");
    expect(slots.knowledge().complete).toEqual(["groceries"]);
  });

  test("a calendar known to be empty stays covered until a new session or a withdrawal", () => {
    const { slots, flush } = call();
    slots.update(state("calendar", {}));
    flush();
    // She has heard nothing about it yet.
    expect(slots.knowledge().complete).toEqual([]);
    slots.update(google("14:00"));
    flush();
    slots.update(state("calendar", {}));
    flush();
    slots.update(state("calendar", {}));
    expect(slots.knowledge().complete).toEqual(["calendar"]);
    slots.compacted();
    expect(slots.knowledge().complete).toEqual([]);
    flush();
    expect(slots.knowledge().complete).toEqual(["calendar"]);
    slots.clear("calendar");
    flush();
    expect(slots.knowledge()).toEqual({ complete: [], partial: [] });
  });

  test("an overflow is said once and never passes for knowledge", () => {
    const { slots, flush, take } = call();
    const overflow = state("deviceCalendar", {}, { outcome: "overflow" });
    slots.update(overflow);
    slots.update(overflow);
    flush();
    slots.update(overflow);
    flush();
    expect(take().split("\n---\n")).toHaveLength(1);
    expect(slots.knowledge()).toEqual({ complete: [], partial: ["deviceCalendar"] });
    expect(slots.snapshot().sources.deviceCalendar).toMatchObject({
      outcome: "overflow",
      itemsDelivered: 0,
    });
  });

  describe.each(["deviceCalendar", "groceries"] as const)("once %s fits again", (source) => {
    const [bread, milk, eggs] = [{ a: "Bread" }, { b: "Milk" }, { c: "Eggs" }];
    const tooMuch = state(source, {}, { outcome: "overflow" });
    /** She knew the first two, and then it was too much. */
    function overfull() {
      const day = call();
      for (const next of [state(source, { ...bread, ...milk }), tooMuch]) {
        day.slots.update(next);
        day.flush();
      }
      expect(day.take()).toContain("Too much to include here");
      return day;
    }

    test("all of it is listed again, and nothing of it is news", () => {
      const { slots, flush, take } = overfull();
      slots.update(state(source, { ...bread, ...milk }));
      flush();
      const said = take();
      expect(said.match(/^- .*/gmu)).toEqual(["- Bread", "- Milk"]);
      expect(said).not.toContain("Too much");
      expect(slots.knowledge().complete).toEqual([source]);
    });

    test("what changed meanwhile is told", () => {
      const { slots, flush, take } = overfull();
      slots.update(state(source, { ...bread, ...eggs }));
      flush();
      const said = take();
      expect(said).toMatch(/^- (Cancelled or taken off the calendar|Done or removed): Milk$/mu);
      expect(said).toMatch(/^- New: Eggs$/mu);
      expect(said).not.toContain("Too much");
    });

    test("an empty one is told as that", () => {
      const { slots, flush, take } = overfull();
      slots.update(state(source, {}));
      flush();
      expect(take()).toContain("Nothing is left.");
    });

    test("the next call compares it with what she knew before", () => {
      const next = call({
        earlier: overfull().slots.memory() as Map<AmbientSource, AmbientMemory>,
      });
      next.slots.update(tooMuch);
      next.flush();
      next.take();
      next.slots.update(state(source, bread));
      next.flush();
      const said = next.take();
      expect(said).toContain("- Bread");
      expect(said).toMatch(/: Milk$/mu);
      expect(said).not.toMatch(/New: |Too much/u);
    });
  });

  test("a day that never fitted in a call stays known to the one after", () => {
    const first = call();
    first.slots.update(phone("13:00"));
    first.flush();
    const second = call({ earlier: first.slots.memory() as Map<AmbientSource, AmbientMemory> });
    second.slots.update(state("deviceCalendar", {}, { outcome: "overflow" }));
    second.flush();
    const third = call({ earlier: second.slots.memory() as Map<AmbientSource, AmbientMemory> });
    third.slots.update(phone("13:00", false));
    third.flush();
    const said = third.take();
    expect(said).toContain("Cancelled or taken off the calendar: 16:00");
    expect(said).not.toMatch(/New: |Too much/u);
  });

  test("a plan that moved twice around an overflow is told each time", () => {
    const first = call();
    first.slots.update(phone("13:00"));
    first.flush();
    const next = call({ earlier: first.slots.memory() as Map<AmbientSource, AmbientMemory> });
    next.slots.update(phone("14:00"));
    next.flush();
    expect(next.take()).toContain("(was: 13:00");
    next.slots.update(state("deviceCalendar", {}, { outcome: "overflow" }));
    next.flush();
    next.take();
    next.slots.update(phone("15:00"));
    next.flush();
    expect(next.take()).toContain("(was: 14:00");
  });

  test("the card counts for a device only when it was sent before the first word", () => {
    const totals: AmbientTotals = {};
    const early = call({ totals });
    early.slots.update(state("card", { a: "Photographs birds" }));
    early.flush();
    early.slots.firstSpeech();
    early.slots.firstSpeech();
    const late = call({ totals });
    late.slots.update(state("card", { a: "Photographs birds" }));
    late.at(50);
    late.slots.firstSpeech();
    late.at(60);
    late.flush();
    expect(totals).toEqual({ phone: { spokenCalls: 2, cardBeforeFirstSpeech: 1 } });
    expect(late.slots.snapshot().sources.card).toMatchObject({
      sentMs: 60,
      sentBeforeFirstSpeech: false,
    });
    expect(JSON.stringify(late.slots.snapshot())).not.toContain("birds");
  });
});

describe("reads that overlap a change", () => {
  test("an earlier read that took longer never replaces a later one", () => {
    const { slots, flush, take } = call();
    slots.update(state("recall", { sara: "Sara lives in Porto" }, { observedAtMs: 20 }));
    slots.update(state("recall", { sara: "Sara moved to Lisbon" }, { observedAtMs: 10 }));
    flush();
    expect(take()).toContain("Porto");
    slots.update(state("recall", { sara: "Sara moved to Lisbon" }, { observedAtMs: 10 }));
    flush();
    expect(take()).toBe("");
  });

  test("a revoked source is withdrawn without repeating it, and the others stay", () => {
    const { slots, flush, take } = call();
    let granted = true;
    slots.update(state("card", { a: "Photographs birds" }, { isCurrent: () => granted }));
    slots.update(state("groceries", { milk: "Milk" }));
    flush();
    take();
    slots.prune();
    flush();
    expect(take()).toBe("");
    granted = false;
    slots.prune();
    flush();
    const withdrawal = take();
    expect(withdrawal).toContain("Disregard everything earlier from this source");
    expect(withdrawal).not.toContain("birds");
    expect(slots.states().map(({ source }) => source)).toEqual(["groceries"]);
  });

  test("only what compaction dropped is marked as restored", () => {
    const { slots, queue, flush } = call();
    slots.update(state("groceries", { milk: "Milk" }));
    expect(queue.at(-1)?.restores).toBeFalse();
    flush();
    slots.compacted();
    expect(queue.at(-1)?.restores).toBeTrue();
    flush();
    slots.update(state("groceries", { milk: "Milk", bread: "Bread" }));
    expect(queue.at(-1)?.restores).toBeFalse();
  });

  test("speech that came before the call was reported still counts what opened the call", () => {
    const totals: AmbientTotals = {};
    const { slots, flush } = call({ totals });
    slots.hold();
    slots.update(state("groceries", { milk: "Milk" }));
    slots.started(new Map([["card", [{ key: "a", text: "Photographs birds" }]]]), true);
    flush();
    expect(slots.snapshot().sources).toMatchObject({
      card: { sentBeforeFirstSpeech: true },
      groceries: { sentBeforeFirstSpeech: false, path: "late" },
    });
    expect(totals).toEqual({ phone: { spokenCalls: 1, cardBeforeFirstSpeech: 1 } });
  });
});

const evening = () => {
  const { slots, flush } = call();
  slots.update(google("14:00"));
  slots.update(phone("14:00"));
  slots.update(state("groceries", { milk: "Milk", eggs: "Eggs" }));
  slots.update(state("whatsapp", { nora: "Nora: bring wine" }));
  flush();
  return new Map([...slots.memory()].flatMap(([key, held]) => (held ? [[key, held]] : [])));
};
const startWith = (
  { slots }: ReturnType<typeof call>,
  states: readonly AmbientState[],
  included = states,
) => {
  slots.hold();
  for (const each of states) slots.update(each);
  slots.started(new Map(included.map(({ source, items }) => [source, items])));
};

const dated = (key: string, sinceMs: number) => ({ key, text: key, sinceMs });

describe("between two calls", () => {
  test("the next call is told once what moved, was cancelled or got done", () => {
    const next = call({ earlier: evening() });
    startWith(next, [google("15:00", false), phone("15:00", false)]);
    next.slots.update(state("groceries", { eggs: "Eggs", bread: "Bread" }));
    next.flush();
    const said = next.take();
    expect(said).toContain("Changed since Bex's last call:");
    expect(said.match(/Changed to: 15:00: Lunch \(was: 14:00: Lunch\)/gu)).toHaveLength(1);
    expect(said.match(/Cancelled or taken off the calendar: 16:00/gu)).toHaveLength(1);
    expect(said).toContain("Done or removed: Milk");
    expect(said).toContain("New: Bread");
    expect(said).not.toContain("Nora");

    next.slots.update({ ...google("15:00", false), observedAtMs: 1 });
    next.slots.update(state("groceries", { eggs: "Eggs", bread: "Bread" }, { observedAtMs: 1 }));
    next.flush();
    expect(next.take()).toBe("");
  });

  test("a list that is done is reported, and one that never changed says nothing", () => {
    const next = call({ earlier: evening(), locale: "es-ES" });
    startWith(next, [google("14:00"), state("groceries", {})], [google("14:00")]);
    next.flush();
    const said = next.take();
    expect(said).toContain("Cambios desde la última llamada con Bex:");
    expect(said).toContain("Hecho o quitado: Milk");
    expect(said).not.toContain("Lunch");
  });

  test("a source that cannot be read claims no change", () => {
    const next = call({ earlier: evening() });
    startWith(next, [state("calendar", {}, { outcome: "unavailable" })], []);
    next.flush();
    expect(next.take()).toBe("");
    // The next call after that can still compare with what she knew before.
    expect(next.slots.memory().has("calendar")).toBe(false);
  });

  test("an event that came into range is not called new, one that was added is", () => {
    const first = call();
    first.slots.update(agenda("calendar", [dated("Standup", 0)]));
    first.flush();
    first.take();
    first.slots.update({
      ...agenda("calendar", [dated("Standup", 0), dated("Dentist", 0), dated("Friday", 500)]),
      observedAtMs: 1_000,
    });
    first.flush();
    const said = first.take();
    expect(said).toContain("Bex may not know yet");
    expect(said).toContain("- New: Dentist");
    expect(said).toContain("- Friday");
    const kept = ["Standup", "Dentist"].map((title) => dated(title, 0));
    first.slots.update({
      ...agenda("calendar", [...kept, dated("Friday", 500), dated("Saturday", 1_500)]),
      observedAtMs: 2_000,
    });
    first.flush();
    const inRange = first.take();
    expect(inRange).toContain("- Saturday");
    expect(inRange).not.toContain("Bex may not know yet");
  });

  test("an event is not called cancelled while the other calendar has yet to report", () => {
    const next = call({ earlier: evening() });
    startWith(next, [phone("14:00", false)]);
    next.flush();
    expect(next.take()).toBe("");
    next.slots.update(google("14:00", false));
    next.flush();
    expect(next.take()).toContain("Cancelled or taken off the calendar: 16:00: Review");
  });

  test("another choice of calendars is not compared with the last call", () => {
    const { slots, flush } = call();
    slots.update({ ...phone("14:00"), scope: "work+home" });
    flush();
    const earlier = new Map([["deviceCalendar" as const, slots.memory().get("deviceCalendar")!]]);
    const next = call({ earlier });
    startWith(next, [{ ...phone("14:00", false), scope: "home" }]);
    next.flush();
    expect(next.take()).toBe("");
  });

  test("a calendar change goes on to the next call until it is undone or its calendar is gone", () => {
    const changesAfter = (...then: AmbientState[]) => {
      const { slots, flush } = call();
      for (const each of [google("14:00"), phone("14:00"), google("14:00", false), ...then]) {
        slots.update(each);
        flush();
      }
      return ["calendar" as const, "deviceCalendar" as const].flatMap((source) =>
        (slots.memory().get(source)?.changes ?? []).map(({ line }) => line),
      );
    };
    expect(changesAfter()).toEqual([]);
    expect(changesAfter(phone("14:00", false))).toEqual([
      expect.stringContaining("Cancelled or taken off the calendar: 16:00"),
    ]);
    expect(changesAfter(phone("14:00", false), google("14:00"))).toEqual([]);
    expect(
      changesAfter(phone("14:00", false), google("15:00", false), phone("15:00", false)),
    ).toHaveLength(2);
    // The rest of the day is the same, but these are other calendars.
    const other = [
      { ...google("14:00", false), scope: "work" },
      { ...phone("14:00", false), scope: "work" },
    ];
    expect(changesAfter(phone("14:00", false), ...other)).toEqual([]);
  });

  test("a call that ends before it was told keeps the changes for the one after", () => {
    const first = call();
    for (const each of [google("14:00"), google("14:00", false)]) {
      first.slots.update(each);
      first.flush();
    }
    const calendar = "calendar" as const;
    const { changes } = first.slots.memory().get(calendar)!;
    expect(changes).toHaveLength(1);
    const next = call({ earlier: new Map([[calendar, first.slots.memory().get(calendar)!]]) });
    startWith(next, [google("14:00", false)]);
    expect(next.slots.memory().get(calendar)?.changes).toEqual(changes);
    next.flush();
    expect(next.take()).toContain("Moved or cancelled earlier today, before this call:");
    expect(next.slots.memory().get(calendar)?.changes).toEqual(changes);
  });

  test("a plan that was put back between two calls is not called cancelled in the second", () => {
    for (const order of [
      [google, phone],
      [phone, google],
    ] as const) {
      const first = call();
      for (const each of [
        google("14:00"),
        phone("14:00"),
        ...order.map((of) => of("14:00", false)),
      ]) {
        first.slots.update(each);
        first.flush();
      }
      const earlier = new Map(
        [...first.slots.memory()].flatMap(([source, held]) =>
          held ? [[source, held] as const] : [],
        ),
      );
      expect([...earlier.values()].flatMap(({ changes = [] }) => changes)).toHaveLength(1);
      for (const back of [order, order.toReversed()]) {
        const next = call({ earlier });
        startWith(next, [], []);
        for (const of of back) {
          next.slots.update(of("14:00"));
          next.flush();
        }
        expect(next.take()).not.toContain("Cancelled");
      }
    }
  });

  test("a new media session that starts before the calendar is back keeps the changes", () => {
    const { slots, flush } = call();
    for (const each of [phone("14:00"), phone("14:00", false)]) {
      slots.update({ ...each, scope: "work" });
      flush();
    }
    slots.recheck(["deviceCalendar"]);
    slots.hold();
    slots.states();
    slots.started(new Map());
    slots.update({ ...phone("14:00", false), scope: "work" });
    flush();
    expect(slots.memory().get("deviceCalendar")?.changes).toHaveLength(1);
  });

  test("hanging up keeps what she knew", () => {
    const { slots, flush } = call();
    let ended = false;
    slots.update({ ...phone("14:00"), isCurrent: () => !ended });
    flush();
    ended = true;
    expect(slots.memory().get("deviceCalendar")?.contents.size).toBe(2);
  });

  test("withdrawn contents are not kept for the next call", () => {
    const { slots, flush } = call();
    slots.update(phone("14:00"));
    flush();
    slots.clear("deviceCalendar");
    const memory = slots.memory();
    expect(memory.has("deviceCalendar")).toBe(true);
    expect(memory.get("deviceCalendar")).toBeUndefined();
  });
});

test("a source waiting on another goes ahead when that one turns out to have nothing to say", () => {
  const { slots, flush, take } = call();
  slots.update(google("14:00"));
  slots.update(phone("14:00"));
  flush();
  take();
  // Both would announce the new time. Google then takes it back before anything was sent.
  slots.update({ ...google("15:00"), observedAtMs: 1 });
  slots.update({ ...phone("15:00"), observedAtMs: 1 });
  slots.update({ ...google("14:00"), observedAtMs: 2 });
  flush();
  expect(take()).toContain("15:00 – ends later · Lunch");
});

const withdrawal = (from: AmbientState, to?: AmbientState) => {
  const { slots, queue, flush } = call();
  slots.update(from);
  flush();
  if (to) slots.update(to);
  else slots.clear(from.source);
  const [{ withdraws, brief }] = queue as [AmbientMessage];
  flush();
  return { withdraws, brief, covers: slots.knowledge().complete };
};

test("a source that is gone is withdrawn, also when only its calendars were changed", () => {
  const told = "What you already told Bex";
  const ended = withdrawal(phone("14:00"));
  expect(ended).toMatchObject({ withdraws: true, brief: expect.stringContaining(told) });
  const other = withdrawal(phone("14:00"), state("deviceCalendar", {}, { scope: "home" }));
  expect(other).toMatchObject({ withdraws: true, brief: expect.stringContaining(told) });
  expect(other.covers).toEqual([]);
  expect(withdrawal(phone("14:00"), phone("15:00")).withdraws).toBe(false);
  // Work the text operator does has no call to speak of.
  expect(withdrawal(state("results", { a: "Report" })).brief).not.toContain("call");
});

test("compaction does not turn calendars she no longer has into an empty day", () => {
  const { slots, queue, flush } = call();
  const other = state("deviceCalendar", {}, { scope: "home" });
  slots.update(phone("14:00"));
  flush();
  slots.update(other);
  flush();
  slots.compacted();
  expect(queue).toMatchObject([{ withdraws: true }]);
  flush();
  expect(slots.knowledge().complete).toEqual([]);
  slots.update({ ...phone("15:00"), scope: "home" });
  flush();
  expect(slots.knowledge().complete).toEqual(["deviceCalendar"]);
});

const until = (freshUntilMs: number, given: AmbientState): AmbientState => ({
  ...given,
  freshUntilMs,
});

const times = (text: string, words: string) => text.split(words).length - 1;

/** Its session gives way to a new one, as with new media. */
const restart = ({ slots }: ReturnType<typeof call>) => {
  slots.hold();
  slots.started(new Map(slots.states().map(({ source, items }) => [source, items])));
};

describe("what she knew before a new session of the same call", () => {
  test("shows that a plan moved again that had moved since the last call", () => {
    const first = call();
    first.slots.update(google("14:00"));
    first.flush();
    const day = call({ earlier: first.slots.memory() as Map<AmbientSource, AmbientMemory> });
    const { slots, at, flush, take } = day;
    slots.update(until(100, google("15:00")));
    flush();
    expect(take()).toContain("Changed to: 15:00: Lunch (was: 14:00: Lunch)");
    at(200);
    restart(day);
    flush();
    expect(take()).toBe("");
    slots.update(until(300, google("14:00")));
    flush();
    expect(take()).toContain("Changed to: 14:00: Lunch (was: 15:00: Lunch)");
  });

  test("shows a move for one, though the other calendar then drops the plan", () => {
    const day = call();
    const { slots, flush, take } = day;
    slots.update(google("12:00", false));
    slots.update(phone("12:00", false));
    flush();
    slots.update(google("10:00", false));
    flush();
    take();
    restart(day);
    flush();
    expect(take().split(toldBefore)[1]).toContain("Changed to: 10:00: Lunch (was: 12:00: Lunch)");
    slots.update({ ...agenda("deviceCalendar", []), outcome: "empty" });
    flush();
    expect(take()).not.toContain("Cancelled");
  });

  test("shows a move once, though the instructions list the plan as it was too", () => {
    const day = call();
    const { slots, flush, take } = day;
    slots.update(google("14:00"));
    slots.update(phone("14:00"));
    flush();
    take();
    slots.hold();
    const included = new Map(slots.states().map(({ source, items }) => [source, items]));
    slots.update(google("15:00"));
    slots.started(included);
    flush();
    const told = take();
    expect(times(told, "- Changed to: 15:00: Lunch (was: 14:00: Lunch)")).toBe(1);
    expect(times(told, "Bex may not know yet.")).toBe(1);

    slots.update(phone("15:00"));
    flush();
    expect(take()).not.toContain("Changed to");
    expect(slots.memory().get("calendar")!.changes).toHaveLength(1);
  });

  test.each([
    ["cancelled", undefined, "- Cancelled or taken off the calendar: 15:00"],
    ["moved on", "16:30", "- Changed to: 16:30"],
  ])("repeats no move as current that the other calendar just %s", (_, time, last) => {
    const day = call();
    const { slots, flush, take } = day;
    const review = event("review", "16:00: Review", "review@16");
    slots.update(agenda("deviceCalendar", [review]));
    slots.update(google("14:00"));
    flush();
    slots.update(google("15:00"));
    slots.update(phone("15:00"));
    flush();
    take();
    slots.hold();
    const included = new Map(slots.states().map(({ source, items }) => [source, items]));
    slots.update(time ? phone(time) : agenda("deviceCalendar", [review]));
    slots.update(time ? google(time) : agenda("calendar", [review]));
    slots.started(included);
    flush();
    const told = take();
    expect(times(told, last)).toBe(2);
    expect(told.lastIndexOf(last)).toBeGreaterThan(told.lastIndexOf("- Changed to: 15:00: Lunch"));
    expect(told.split(toldBefore)[1]).toContain(last);
  });

  test("tells a move again once the plan had been put back, and repeats it as one", () => {
    const day = call();
    const { slots, flush, take } = day;
    const move = "- Changed to: 15:00: Lunch (was: 14:00: Lunch)";
    for (const time of ["14:00", "15:00", "14:00"]) {
      slots.update(google(time));
      flush();
    }
    take();
    slots.hold();
    const included = new Map(slots.states().map(({ source, items }) => [source, items]));
    slots.update(google("15:00"));
    slots.started(included);
    flush();
    const told = take();
    expect(times(told, move)).toBe(1);
    expect(told.split("Changed since you were last told of it in this call:")[1]).toContain(move);

    for (const time of ["14:00", "15:00"]) {
      slots.update(google(time));
      flush();
    }
    take();
    slots.compacted();
    flush();
    expect(times(take().split(toldBefore)[1]!, move)).toBe(1);
  });

  test("tells that a plan was cancelled which had only just lost its mark", () => {
    const day = call();
    const { slots, at, flush, take } = day;
    slots.update(until(300, declinedLunch("14:00")));
    slots.update(until(100, phone("14:00")));
    flush();
    slots.update(until(300, declinedLunch("14:00", "")));
    at(200);
    restart(day);
    flush();
    expect(take()).toContain("- Changed to: 14:00: Lunch (was: 14:00: Lunch (declined))");

    // One calendar alone does not cancel it.
    const cancelled = "- Cancelled or taken off the calendar: 14:00";
    const review = event("review", "16:00: Review", "review@16");
    slots.update(until(300, agenda("calendar", [review])));
    flush();
    expect(take()).not.toContain(cancelled);
    slots.update(until(300, agenda("deviceCalendar", [review])));
    flush();
    expect(times(take(), cancelled)).toBe(1);
  });

  test("does not tell a move again that the other calendar told since", () => {
    const day = call();
    const { slots, at, flush, take } = day;
    slots.update(until(300, google("14:00")));
    slots.update(until(100, phone("14:00")));
    flush();
    at(200);
    restart(day);
    flush();
    take();
    slots.update(until(300, google("15:00")));
    flush();
    expect(times(take(), "- Changed to: 15:00")).toBe(1);
    slots.update(until(300, phone("15:00")));
    flush();
    expect(take().split(toldBefore)[0]).not.toContain("Changed to");
  });

  test("repeats after a compaction a move that she was told of after the one before", () => {
    const { slots, at, flush, take } = call();
    slots.update(until(100, google("14:00")));
    flush();
    at(200);
    slots.compacted();
    slots.update(until(300, google("15:00")));
    flush();
    const move = "- Changed to: 15:00: Lunch (was: 14:00: Lunch)";
    expect(times(take(), move)).toBe(1);
    slots.compacted();
    flush();
    expect(take().split(toldBefore)[1]).toContain(move);
  });

  test("stays known over a second one that comes before the next read", () => {
    const day = call();
    const { slots, at, flush, take } = day;
    slots.update(until(100, google("14:00")));
    flush();
    take();
    at(200);
    restart(day);
    restart(day);
    slots.update(until(300, google("14:00", false)));
    flush();
    expect(times(take(), "Cancelled or taken off the calendar: 16:00: Review")).toBe(1);
  });
});

describe.each(["a new session", "a compaction"])("over %s, what she was told", (what) => {
  const lose = (day: ReturnType<typeof call>) =>
    what === "a compaction" ? day.slots.compacted() : restart(day);
  const gone = "- Cancelled or taken off the calendar: 16:00: Review";
  const cancelled = () => {
    const day = call();
    day.slots.update(google("14:00"));
    day.flush();
    day.slots.update(google("14:00", false));
    day.flush();
    expect(day.take()).toContain(gone);
    return day;
  };

  test("of a cancelled plan is told once more, as nothing new", () => {
    const day = cancelled();
    for (let round = 0; round < 2; round++) {
      lose(day);
      day.flush();
      const again = day.take();
      expect(again.split(toldBefore)[1]!.split("\n").slice(1)).toEqual([gone]);
      expect(again).not.toContain("Changed since you were last told of it");
      day.slots.update(google("14:00", false));
      day.flush();
      expect(day.take()).toBe("");
    }
    expect(
      day.slots
        .memory()
        .get("calendar")!
        .changes!.map(({ line }) => line),
    ).toEqual([gone]);
  });

  test("of a move comes before the news that the plan was cancelled since", () => {
    const day = call();
    const { slots, flush, take } = day;
    slots.update(google("14:00"));
    flush();
    slots.update(google("15:00"));
    flush();
    take();
    lose(day);
    slots.update(agenda("calendar", [event("review", "16:00: Review", "review@16")]));
    flush();
    const [before, since] = take()
      .split(toldBefore)[1]!
      .split("Changed since you were last told of it in this call:");
    expect(before).toContain("- Changed to: 15:00: Lunch (was: 14:00: Lunch)");
    expect(since).toContain("- Cancelled or taken off the calendar: 15:00: Lunch");
  });

  test("of a cancelled plan is not told again if it was put back", () => {
    const day = cancelled();
    day.slots.update(google("14:00"));
    day.flush();
    day.take();
    lose(day);
    day.flush();
    expect(day.take()).not.toContain("Cancelled");
  });

  test("of a cancelled plan stays known to the next call if the day is then too full", () => {
    const day = cancelled();
    lose(day);
    day.slots.update({ ...google("14:00", false), outcome: "overflow" });
    day.flush();
    day.slots.update(google("14:00", false));
    day.flush();
    const { changes } = day.slots.memory().get("calendar")!;
    expect(changes!.map(({ line }) => line)).toContain(gone);
  });

  test("of a move is no news from the other calendar once that is back", () => {
    const day = call();
    const { slots, flush, take } = day;
    slots.update(google("14:00", false));
    slots.update(phone("14:00", false));
    flush();
    slots.update(google("15:00", false));
    flush();
    take();
    slots.recheck(["deviceCalendar"]);
    lose(day);
    flush();
    expect(take()).toContain(toldBefore);
    slots.update(phone("15:00", false));
    flush();
    expect(take()).toBe("");
  });

  test("of a cancelled plan reaches the next call if it stood only in a calendar no longer shared", () => {
    const day = cancelled();
    const { slots, flush, take } = day;
    slots.update(phone("14:00"));
    flush();
    take();
    lose(day);
    flush();
    expect(take()).not.toContain(gone);
    slots.clear("deviceCalendar");
    flush();
    const { changes } = slots.memory().get("calendar")!;
    expect(changes!.map(({ line }) => line)).toEqual([gone]);
  });

  test("of a cancelled plan is told once, though another plan is too old to be told again", () => {
    const day = call();
    const { slots, at, flush, take } = day;
    const old = { ...event("gym", "18:00: Gym", "gym@18"), freshUntilMs: 100 };
    slots.update(agenda("calendar", [...google("14:00").items, old]));
    flush();
    slots.update(agenda("calendar", [...google("14:00", false).items, old]));
    flush();
    take();
    at(200);
    lose(day);
    flush();
    expect(times(take(), gone)).toBe(1);
    slots.update(google("14:00", false));
    flush();
    const next = take();
    expect(next).toContain("- Cancelled or taken off the calendar: 18:00: Gym");
    expect(next).not.toContain("Review");
  });
});

describe("what she knew before a compaction", () => {
  const review = "Cancelled or taken off the calendar: 16:00: Review";
  test("shows that a plan went while the news of it still waited", () => {
    const { slots, flush, take } = call();
    slots.update(google("14:00"));
    flush();
    take();
    slots.update(google("14:00", false));
    slots.compacted();
    flush();
    expect(take()).toContain(review);
  });

  test("shows that a plan went again that was back since the last call", () => {
    const first = call();
    first.slots.update(google("14:00"));
    first.flush();
    const { slots, at, flush, take } = call({
      earlier: new Map([["calendar", first.slots.memory().get("calendar")!]]),
    });
    slots.update(google("14:00", false));
    flush();
    expect(take()).toContain(review);
    slots.update(until(100, google("14:00")));
    flush();
    take();
    at(200);
    slots.compacted();
    slots.update(until(300, google("14:00", false)));
    flush();
    expect(take()).toContain(review);
  });

  test("stays known of a plan that is too old to be told again", () => {
    const { slots, at, flush, take } = call();
    const [lunch, later] = google("14:00").items;
    slots.update(agenda("calendar", [lunch!, { ...later!, freshUntilMs: 100 }]));
    flush();
    take();
    at(200);
    slots.compacted();
    flush();
    const back = take();
    expect(back).toContain("14:00: Lunch");
    expect(back).not.toContain("Review");
    expect([...slots.memory().get("calendar")!.contents.keys()].toSorted()).toEqual([
      "lunch",
      "review",
    ]);
    slots.update(google("14:00", false));
    flush();
    expect(take()).toContain(review);
  });

  describe("while a plan is too old to be told again", () => {
    const gym = event("gym", "18:00: Gym", "gym@18");
    const old = { ...event("review", "16:00: Review", "review@16"), freshUntilMs: 100 };
    const lunch = event("lunch", "14:00: Lunch", "lunch@14");
    const plans = (...items: AmbientItem[]) =>
      agenda("calendar", [event("dinner", "21:00: Dinner", "dinner@21"), ...items]);
    /** She was told of the plans, and a compaction came when one of them was too old. */
    const compacted = ({ isToldAgain = true } = {}) => {
      const day = call();
      day.slots.update(plans(lunch, old));
      day.flush();
      day.at(200);
      day.slots.compacted();
      if (isToldAgain) day.flush();
      day.take();
      return day;
    };

    test("a new and a moved plan are told once", () => {
      const { slots, flush, take } = compacted();
      slots.update(plans(event("lunch", "15:00: Lunch", "lunch@15"), old, gym));
      flush();
      const told = take();
      expect(times(told, "18:00: Gym")).toBe(1);
      expect(times(told, "15:00: Lunch")).toBe(1);
      slots.update(plans(old, gym));
      flush();
      expect(times(take(), "Lunch")).toBe(1);
    });

    test("another compaction forgets neither a new plan nor what was told since", () => {
      const { slots, flush, take } = compacted();
      slots.update(plans(event("lunch", "15:00: Lunch", "lunch@15"), old, gym));
      flush();
      take();
      slots.compacted();
      slots.update(plans(event("lunch", "15:00: Lunch", "lunch@15"), old));
      flush();
      const told = take();
      expect(told).toContain("Cancelled or taken off the calendar: 18:00: Gym");
      expect(times(told, "14:00: Lunch")).toBe(1);
      expect(told.split(toldBefore)[1]).toContain("(was: 14:00: Lunch)");
    });

    test.each([true, false])(
      "the next call does not hear again that a plan was cancelled (told again before: %p)",
      (isToldAgain) => {
        const { slots, flush, take } = compacted({ isToldAgain });
        slots.update(plans(old));
        flush();
        expect(take()).toContain("Cancelled or taken off the calendar: 14:00: Lunch");
        const { contents } = slots.memory().get("calendar")!;
        expect([...contents.keys()].toSorted()).toEqual(["dinner", "review"]);
      },
    );

    test("a plan that moved is not called cancelled", () => {
      const { slots, flush, take } = compacted();
      const moved = { ...event("review", "17:00: Review", "review@17"), freshUntilMs: 150 };
      slots.update(plans(lunch, moved));
      flush();
      expect(take()).not.toContain("Cancelled");
    });
  });
});
