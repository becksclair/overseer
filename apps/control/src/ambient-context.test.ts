import { describe, expect, test } from "bun:test";
import {
  AmbientSlots,
  type AmbientMessage,
  type AmbientSource,
  type AmbientState,
  type AmbientTotals,
} from "./ambient-context.ts";

/** Stands in for the gateway queue: a message leaves only when the test flushes it. */
function call(options: { locale?: "en" | "es-ES"; totals?: AmbientTotals } = {}) {
  let now = 0;
  const queue: AmbientMessage[] = [];
  const sent: string[] = [];
  const slots = new AmbientSlots({
    locale: options.locale ?? "en",
    device: "phone",
    totals: options.totals,
    clock: () => now,
    send: (message) => queue.push(message),
  });
  return {
    slots,
    sent,
    queue,
    at: (ms: number) => (now = ms),
    flush() {
      for (const message of queue.splice(0)) {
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
    expect(slots.snapshot().sources.card).toMatchObject({ outcome: "unchanged", deliveries: 1 });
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
    expect(slots.held()).toEqual([]);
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
    expect(slots.held()).toEqual(["card"]);
    valid = false;
    expect(slots.held()).toEqual([]);
    expect(slots.states()).toEqual([]);
  });

  test("a message abandoned halfway is followed by one that states everything", () => {
    const { slots, flush, take, queue } = call();
    slots.update(state("now", { a: "Call the garage", b: "Return the book" }));
    queue[0]!.onPartial();
    slots.update(state("now", { b: "Return the book" }));
    flush();
    const update = take();
    expect(update).toContain("replaces everything earlier");
    expect(update).not.toContain("Call the garage");
  });

  test("what did not fit into the instructions follows on its own", () => {
    const { slots, flush, take } = call();
    slots.started(new Map([["now", [{ key: "a", text: "Call the garage" }]]]));
    slots.update(state("now", { a: "Call the garage", b: "Return the book" }));
    flush();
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
    expect(slots.held()).toEqual(["deviceCalendar"]);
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
