import { afterEach, expect, spyOn, test } from "bun:test";
import { stoppedClock } from "../packages/test-support/src/clock.ts";
import { GIVE_UP_MS } from "../packages/test-support/src/index.ts";
import {
  OLLAMA_CLOUD_PROVIDER,
  OllamaCloudChildManager,
} from "../packages/brain-operator/src/index.ts";
import { holdCredentialRead } from "../packages/brain-operator/src/testing/credential-reads.ts";
import {
  fixtureOllamaCredentials,
  startCompletionsFixture,
} from "../packages/brain-operator/src/testing/completions-fixture.ts";
import {
  compareQuietPrep,
  QUIET_PREP_TRIAL_CONVERSATION,
  QUIET_PREP_TRIAL_QUOTE,
} from "./trial-ollama-quiet-prep.ts";

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.toReversed()) await cleanup();
  cleanups = [];
});

/** A real Ollama Cloud manager on a fresh loopback fixture, answering each request in turn. */
async function harness(answers: string[] = []) {
  const fixture = startCompletionsFixture();
  cleanups.push(() => fixture.stop());
  const manager = new OllamaCloudChildManager({
    credentialsFile: await fixtureOllamaCredentials(),
    baseUrl: fixture.baseUrl,
  });
  cleanups.push(() => manager.close());
  fixture.answer(() => answers[fixture.requests.length - 1]);
  return { fixture, manager };
}

/** A clock that advances 25 ms on each read. */
function steppingClock() {
  let at = 0;
  return () => (at += 25);
}

const quote = (text: string) => `"${text}"`;

test("times each model once at low effort, in the order given, on the same excerpt", async () => {
  const h = await harness([quote(QUIET_PREP_TRIAL_QUOTE), quote(QUIET_PREP_TRIAL_QUOTE)]);
  const legs = await compareQuietPrep(
    h.manager,
    { order: ["deepseek-v4.1-flash", "glm-5.3"], timeoutMs: GIVE_UP_MS },
    steppingClock(),
  );

  expect(legs).toEqual([
    { model: "deepseek-v4.1-flash", outcome: "matched", completeMs: 25 },
    { model: "glm-5.3", outcome: "matched", completeMs: 25 },
  ]);
  expect(
    h.fixture.requests.map(({ model, reasoningEffort, tools }) => ({
      model,
      reasoningEffort,
      tools,
    })),
  ).toEqual([
    { model: "deepseek-v4.1-flash", reasoningEffort: "low", tools: 0 },
    { model: "glm-5.3", reasoningEffort: "low", tools: 0 },
  ]);
  for (const request of h.fixture.requests)
    expect(request.lastUserText).toContain(QUIET_PREP_TRIAL_CONVERSATION);
  // Results name the model and timing only, never the excerpt or the answer.
  expect(JSON.stringify(legs)).not.toContain("B12");
});

test("an answer without the expected quote, or with none, is not timed", async () => {
  const h = await harness([quote("User: Can you help me plan the week?"), "Nothing relevant"]);
  expect(
    await compareQuietPrep(h.manager, {
      order: ["glm-5.3", "deepseek-v4.1-flash"],
      timeoutMs: GIVE_UP_MS,
    }),
  ).toEqual([
    { model: "glm-5.3", outcome: "mismatch" },
    { model: "deepseek-v4.1-flash", outcome: "empty" },
  ]);
  expect(h.fixture.requests).toHaveLength(2);
});

test("a provider error fails the leg without exposing it, and the next model still runs", async () => {
  const h = await harness();
  h.fixture.fail(500, "provider detail 7f3a");
  const legs = await compareQuietPrep(h.manager, {
    order: ["glm-5.3", "deepseek-v4.1-flash"],
    timeoutMs: GIVE_UP_MS,
  });
  expect(legs).toEqual([
    { model: "glm-5.3", outcome: "failed" },
    { model: "deepseek-v4.1-flash", outcome: "failed" },
  ]);
  expect(JSON.stringify(legs)).not.toContain("7f3a");
  // Never retried: one request per model.
  expect(h.fixture.requests.map((request) => request.model)).toEqual([
    "glm-5.3",
    "deepseek-v4.1-flash",
  ]);
});

test("a leg past its timeout is abandoned and its answer ignored", async () => {
  using timers = stoppedClock();
  const h = await harness([quote(QUIET_PREP_TRIAL_QUOTE), quote(QUIET_PREP_TRIAL_QUOTE)]);
  h.fixture.hold();
  const [first, second] = [h.fixture.nextRequest(), h.fixture.nextRequest()];
  const comparing = compareQuietPrep(h.manager, {
    order: ["glm-5.3", "deepseek-v4.1-flash"],
    timeoutMs: 200,
  });
  await first;
  await timers.pass(200);
  await second;
  await timers.pass(200);
  expect(await comparing).toEqual([
    { model: "glm-5.3", outcome: "timeout" },
    { model: "deepseek-v4.1-flash", outcome: "timeout" },
  ]);
  expect(h.fixture.requests).toHaveLength(2);
  expect(h.fixture.completed).toBe(0);
});

test("a caller abort cancels the current leg and starts no other", async () => {
  const h = await harness([quote(QUIET_PREP_TRIAL_QUOTE)]);
  h.fixture.hold();
  const controller = new AbortController();
  void h.fixture.nextRequest().then(() => controller.abort());
  expect(
    await compareQuietPrep(h.manager, {
      order: ["glm-5.3", "deepseek-v4.1-flash"],
      timeoutMs: GIVE_UP_MS,
      signal: controller.signal,
    }),
  ).toEqual([{ model: "glm-5.3", outcome: "cancelled" }]);
  expect(h.fixture.requests.map((request) => request.model)).toEqual(["glm-5.3"]);
});

test("an answer that completes as its leg ends is not timed", async () => {
  const h = await harness([quote(QUIET_PREP_TRIAL_QUOTE), quote(QUIET_PREP_TRIAL_QUOTE)]);
  // Each leg reads the clock at its start and its end: the end lands exactly on the deadline.
  let reads = 0;
  const atDeadline = () => (reads++ % 2) * GIVE_UP_MS;
  expect(
    await compareQuietPrep(
      h.manager,
      { order: ["glm-5.3", "deepseek-v4.1-flash"], timeoutMs: GIVE_UP_MS },
      atDeadline,
    ),
  ).toEqual([
    { model: "glm-5.3", outcome: "timeout" },
    { model: "deepseek-v4.1-flash", outcome: "timeout" },
  ]);
  expect(h.fixture.completed).toBe(2);
});

for (const [label, end] of [
  ["its deadline", "timeout"],
  ["a caller abort", "cancelled"],
] as const)
  test(`a leg waiting on its credential ends at ${label}, and the child sends nothing after`, async () => {
    const h = await harness([quote(QUIET_PREP_TRIAL_QUOTE)]);
    // The first child is discarded once when its leg ends and again when its own run settles.
    const settled = Promise.withResolvers<void>();
    const discard = h.manager.discard.bind(h.manager);
    let first: unknown;
    let discards = 0;
    const spy = spyOn(h.manager, "discard").mockImplementation(async (operator) => {
      first ??= operator;
      await discard(operator);
      if (operator === first && ++discards === 2) settled.resolve();
    });
    cleanups.push(() => spy.mockRestore());
    const hold = holdCredentialRead(OLLAMA_CLOUD_PROVIDER, 1);
    cleanups.push(() => hold.restore());
    const controller = new AbortController();
    void hold.reached.then(() => end === "cancelled" && controller.abort());
    const legs = await compareQuietPrep(h.manager, {
      order: ["glm-5.3", "deepseek-v4.1-flash"],
      timeoutMs: end === "timeout" ? 100 : 60_000,
      signal: controller.signal,
    });
    expect(legs[0]).toEqual({ model: "glm-5.3", outcome: end });
    // The first leg ended while its credential read was still held.
    await hold.reached;
    const glm = () => h.fixture.requests.filter((request) => request.model === "glm-5.3");
    expect(glm()).toHaveLength(0);
    hold.release();
    await settled.promise;
    expect(glm()).toHaveLength(0);
  });

test("the order is fixed when the trial starts", async () => {
  const h = await harness([quote(QUIET_PREP_TRIAL_QUOTE), quote(QUIET_PREP_TRIAL_QUOTE)]);
  const order: string[] = ["glm-5.3", "deepseek-v4.1-flash"];
  const legs = compareQuietPrep(h.manager, { order: order as never, timeoutMs: GIVE_UP_MS });
  order.reverse();
  order.push("glm-5.3");
  order[1] = "glm-5.3";
  expect((await legs).map((leg) => leg.model)).toEqual(["glm-5.3", "deepseek-v4.1-flash"]);
  expect(h.fixture.requests.map((request) => request.model)).toEqual([
    "glm-5.3",
    "deepseek-v4.1-flash",
  ]);
});

test("an already aborted trial sends nothing", async () => {
  const h = await harness();
  expect(
    await compareQuietPrep(h.manager, {
      order: ["glm-5.3", "deepseek-v4.1-flash"],
      timeoutMs: GIVE_UP_MS,
      signal: AbortSignal.abort(),
    }),
  ).toEqual([]);
  expect(h.fixture.requests).toHaveLength(0);
});

test("a trial that names a model twice, another model or a bad timeout is refused unsent", async () => {
  const h = await harness();
  for (const trial of [
    { order: ["glm-5.3", "glm-5.3"], timeoutMs: GIVE_UP_MS },
    { order: [], timeoutMs: GIVE_UP_MS },
    { order: ["glm-5.3"], timeoutMs: GIVE_UP_MS },
    { order: ["glm-5.3", "deepseek-v4.1-flash", "glm-5.3"], timeoutMs: GIVE_UP_MS },
    // oxlint-disable-next-line no-sparse-arrays
    { order: [, "glm-5.3"], timeoutMs: GIVE_UP_MS },
    { order: ["glm-5.3", "deepseek-v4.1-flash"], timeoutMs: 2_147_483_648 },
    { order: ["glm-5.3", "gpt-oss:120b"], timeoutMs: GIVE_UP_MS },
    { order: ["glm-5.3", "deepseek-v4.1-flash"], timeoutMs: 0 },
    { order: ["glm-5.3", "deepseek-v4.1-flash"], timeoutMs: 1.5 },
  ])
    await expect(compareQuietPrep(h.manager, trial as never)).rejects.toThrow("times each model");
  expect(h.fixture.requests).toHaveLength(0);
});
