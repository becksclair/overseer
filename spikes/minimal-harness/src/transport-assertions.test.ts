import { expect, test } from "bun:test";
import { sessionAssertions } from "./transport-assertions.ts";

const answer = () => ({ stopReason: "stop", answered: true, lookedUp: true });
const counters = (requests: number, connectionsReused: number) => ({
  requests,
  connectionsReused,
  deltaRequests: connectionsReused,
  websocketFailures: 0,
  sseFallbacks: 0,
});

function cleanRun() {
  return {
    turns: [answer(), answer()],
    afterFirstTurn: counters(2, 1),
    afterReuse: counters(4, 3),
    abort: {
      first: answer(),
      afterFirst: counters(2, 1),
      fired: true,
      aborted: { stopReason: "aborted", answered: false },
      afterAbort: counters(3, 2),
      followUp: answer(),
      counters: counters(5, 3),
    },
    heldTimersAfterShutdown: 0,
    statsLeftAfterShutdown: 0,
  };
}

const passes = (run: ReturnType<typeof cleanRun>) =>
  Object.values(sessionAssertions(run)).every(Boolean);

test("the two clean sessions pass with tool calls on the warm-up and follow-up", () => {
  expect(passes(cleanRun())).toBe(true);
});

test("the first turn must look up the fact and send it back over WebSocket", () => {
  const laterOnly = cleanRun();
  laterOnly.turns[0]!.lookedUp = false;
  expect(passes(laterOnly)).toBe(false);

  const partial = cleanRun();
  partial.afterFirstTurn = counters(1, 0);
  expect(passes(partial)).toBe(false);

  const recalled = cleanRun();
  recalled.turns[1]!.lookedUp = false;
  recalled.afterReuse = counters(3, 2);
  expect(passes(recalled)).toBe(true);
});

test("one tool turn cannot supply WebSocket evidence for both turns", () => {
  const firstOnSse = cleanRun();
  firstOnSse.afterFirstTurn = counters(0, 0);
  firstOnSse.afterReuse = counters(2, 1);
  expect(passes(firstOnSse)).toBe(false);

  const secondOnSse = cleanRun();
  secondOnSse.afterReuse = secondOnSse.afterFirstTurn;
  expect(passes(secondOnSse)).toBe(false);
});

test("an answered turn over SSE cannot establish WebSocket abort or recovery", () => {
  const fallback = cleanRun();
  fallback.abort.counters = { ...counters(0, 0), websocketFailures: 1, sseFallbacks: 5 };
  fallback.abort.afterFirst = counters(0, 0);
  fallback.abort.afterAbort = counters(0, 0);
  expect(passes(fallback)).toBe(false);

  // Direct SSE does not increment Pi's fallback counters. Warm-up and follow-up
  // can each reuse a WebSocket for their own tool result.
  const skippedAbort = cleanRun();
  skippedAbort.abort.afterAbort = skippedAbort.abort.afterFirst;
  expect(passes(skippedAbort)).toBe(false);

  const skippedFollowUp = cleanRun();
  skippedFollowUp.abort.counters = skippedFollowUp.abort.afterAbort;
  expect(passes(skippedFollowUp)).toBe(false);
});

test("each session must finish cleanly and release its stats", () => {
  const mutations: Array<(run: ReturnType<typeof cleanRun>) => void> = [
    (r) => (r.turns = []),
    (r) => (r.turns[1]!.answered = false),
    (r) => (r.afterReuse.requests = r.afterFirstTurn.requests),
    (r) => (r.afterReuse.connectionsReused = r.afterFirstTurn.connectionsReused),
    (r) => (r.afterReuse.deltaRequests = r.afterFirstTurn.deltaRequests),
    (r) => (r.afterReuse.websocketFailures = 1),
    (r) => (r.afterReuse.sseFallbacks = 1),
    (r) => (r.abort.first.answered = false),
    (r) => (r.abort.first.stopReason = "length"),
    (r) => (r.abort.afterFirst.requests = 0),
    (r) => (r.abort.fired = false),
    (r) => (r.abort.aborted.stopReason = "stop"),
    (r) => (r.abort.afterAbort.connectionsReused = r.abort.afterFirst.connectionsReused),
    (r) => (r.abort.followUp.stopReason = "length"),
    (r) => (r.abort.followUp.answered = false),
    (r) => (r.abort.counters.websocketFailures = 1),
    (r) => (r.abort.counters.sseFallbacks = 1),
    (r) => (r.heldTimersAfterShutdown = 1),
    (r) => (r.statsLeftAfterShutdown = 1),
  ];
  for (const mutate of mutations) {
    const run = cleanRun();
    mutate(run);
    expect(passes(run), String(mutate)).toBe(false);
  }
});
