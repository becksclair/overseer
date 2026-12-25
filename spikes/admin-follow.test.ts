import { expect, test } from "bun:test";
import { ownClock } from "../packages/test-support/src/clock.ts";
import { replay, summarize, summarizeTakeovers } from "./admin-follow.ts";

ownClock();

test("synthetic replay separates delayed feedback, reversal, crossing and total loss", async () => {
  for (const delay of [15, 60, 120])
    for (const zoom of [1, 2])
      for (const inverted of [false, true]) {
        const result = await replay(delay, zoom, inverted);
        expect(result.transfers).toBe(0);
        expect(result.missed).toBe(0);
        expect(result.reacquisitions).toBeGreaterThan(1);
        expect(result.stats?.totalMs.worst).toBe(delay + 134);
      }
  expect((await replay(300, 1, false)).stats).toBeNull();
});
test("rejects measurements from reversed clocks", () => {
  expect(() =>
    summarize([
      {
        captured: 1,
        processed: 0,
        received: 2,
        matched: 3,
        command: 4,
        firstMotion: 5,
        settled: 6,
        intended: 1,
        peak: 1,
        final: 1,
      },
    ]),
  ).toThrow("Reversed clock");
});

test("takeover measurements flag unwanted motion, lost restoration and commands after cancellation", () => {
  const base = {
    requested: 10,
    acknowledged: 50,
    before: 0.25,
    after: 0.25,
    readback: 0.25,
    held: 0.25,
    restored: true,
    commandsAfterCancel: 0,
  };
  const result = summarizeTakeovers([
    { ...base, end: "normal", restored: false },
    { ...base, end: "stop", commandsAfterCancel: 2 },
    { ...base, end: "manual", after: 0.5 },
    { ...base, end: "disconnected", restored: false },
  ]);
  expect(result.ackMs.median).toBe(40);
  expect(result.displacement.worst).toBe(0.25);
  expect(result.drift.worst).toBe(0.25);
  expect(result.positionError.worst).toBe(0.25);
  expect(result.restoreFailures).toBe(3);
  expect(result.lateCommands).toBe(2);
});
