import { describe, expect, test } from "bun:test";
import {
  AmbientSlots,
  type AmbientMemory,
  type AmbientMessage,
  type AmbientSource,
  type AmbientState,
  type AmbientTotals,
} from "./ambient-context.ts";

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
  extra: Partial<AmbientState> = {},
): AmbientState => ({
  source,
  outcome: Object.keys(items).length ? "fresh" : "empty",
  items: Object.entries(items).map(([key, text]) => ({ key, text })),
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
    expect(update).toContain("Now: Lunch at 15:00 (was: Lunch at 14:00)");
    expect(update).toContain("New: Gym at 18:00");
    expect(update).toContain("No longer current: Review at 16:00");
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
    expect(take()).toBe("");
    expect(slots.snapshot().sources.groceries?.itemsDelivered).toBe(1);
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
    expect(moved).toContain("Now: 15:00 – ends later · Lunch (was: 14:00");
    expect(moved).toContain("No longer current: 16:00 – 17:00 · Review");
    slots.update(google("15:00", false));
    flush();
    expect(take()).toBe("");
    expect(slots.knowledge().complete).toEqual(["calendar", "deviceCalendar"]);
    slots.compacted();
    flush();
    expect(take().split("\n---\n")).toHaveLength(1);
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
    expect(restored[0]).not.toContain("14:00");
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
    expect(said.match(/Now: 15:00: Lunch \(was: 14:00: Lunch\)/gu)).toHaveLength(1);
    expect(said.match(/No longer current: 16:00/gu)).toHaveLength(1);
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
    expect(said).toContain("- New: Dentist");
    expect(said).toContain("- Friday");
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
