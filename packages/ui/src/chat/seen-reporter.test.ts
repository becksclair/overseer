import { expect, test } from "bun:test";
import { createSeenReporter } from "./seen-reporter.ts";

function setup() {
  const paints: Array<() => void> = [];
  const reports: Array<[string, number]> = [];
  const view = { showing: true, isConnected: true };
  const seen = createSeenReporter({
    showing: () => view.showing,
    async report(...report) {
      if (!view.isConnected) throw new Error("Not connected");
      reports.push(report);
      return true;
    },
    afterPaint: (run) => paints.push(run),
  });
  return { seen, view, reports, paint: () => paints.splice(0).forEach((run) => run()) };
}

test("reports an event only after it was painted", () => {
  const { seen, reports, paint } = setup();
  seen.received("a", 4);
  expect(reports).toEqual([]);
  paint();
  expect(reports).toEqual([["a", 4]]);
  seen.check();
  paint();
  expect(reports).toEqual([["a", 4]]);
});

test("reports nothing while the owner reads further up, and the newest once they are back", () => {
  const { seen, view, reports, paint } = setup();
  view.showing = false;
  seen.received("a", 4);
  seen.received("a", 5);
  paint();
  expect(reports).toEqual([]);
  view.showing = true;
  seen.check();
  paint();
  expect(reports).toEqual([["a", 5]]);
});

test("an event that arrives before the paint waits for its own", () => {
  const { seen, view, reports, paint } = setup();
  seen.received("a", 4);
  seen.received("a", 5);
  paint();
  expect(reports).toEqual([["a", 4]]);
  view.showing = false;
  paint();
  expect(reports).toEqual([["a", 4]]);
});

test("each leg is reported once, and nothing that the chat does not show any more", () => {
  const { seen, view, reports, paint } = setup();
  seen.received("a", 9);
  seen.received("b", 2);
  paint();
  paint();
  expect(reports).toEqual([
    ["a", 9],
    ["b", 2],
  ]);
  view.showing = false;
  seen.received("a", 10);
  seen.clear();
  view.showing = true;
  seen.check();
  paint();
  expect(reports).toHaveLength(2);
});

test("what could not be delivered is reported over the next connection, unless it is gone", async () => {
  const { seen, view, reports, paint } = setup();
  view.isConnected = false;
  seen.received("a", 4);
  paint();
  await Bun.sleep(0);
  expect(reports).toEqual([]);

  view.isConnected = true;
  seen.check();
  paint();
  expect(reports).toEqual([["a", 4]]);

  view.isConnected = false;
  seen.received("a", 5);
  paint();
  seen.clear();
  await Bun.sleep(0);
  view.isConnected = true;
  seen.check();
  paint();
  expect(reports).toHaveLength(1);
});
