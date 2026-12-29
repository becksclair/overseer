import { afterEach, expect, test } from "bun:test";
import { BRAIN_PROVIDER, BrainOperatorManager } from "@overseer/brain-operator";
import { fixtureCredentials, startCodexSseFixture } from "@overseer/brain-operator/testing";
import { until } from "@overseer/test-support";
import { fakeMac } from "./desktop-fixture.ts";
import { BRAIN_PROJECT_ID, DEFAULT_BRAIN_MODEL } from "./operator-drivers.ts";
import { skyDesktop } from "./sky-desktop.ts";
import { bindUseComputer, ComputerTurns } from "./use-computer.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

type Steps = Parameters<ReturnType<typeof startCodexSseFixture>["script"]>[0];
const look = [{ name: "desktop_observe", args: "{}" }];

/** One request of the owner's on a computer with one window. The model follows `steps`. */
async function request(steps: (ReturnType<Steps> | (() => ReturnType<Steps>))[]) {
  const server = startCodexSseFixture();
  cleanups.push(() => server.stop());
  server.script(() => {
    const step = steps.shift() ?? "Nothing left.";
    return typeof step === "function" ? step() : step;
  });
  const brain = new BrainOperatorManager({
    credentialsFile: await fixtureCredentials(),
    baseUrl: server.baseUrl,
    systemPrompt: "Not the helper's",
    projectId: BRAIN_PROJECT_ID,
  });
  const { mac, native } = fakeMac();
  const turns = new ComputerTurns();
  const state = { isCurrent: true, hasAdded: false, hasDesktop: true };
  const discarded: string[] = [];
  const binding = bindUseComputer(
    () => ({
      brain: {
        createSubagent: brain.createSubagent.bind(brain),
        async discard(operator) {
          await brain.discard(operator);
          discarded.push(operator.target.threadId);
        },
      },
      model: { instanceId: BRAIN_PROVIDER, model: DEFAULT_BRAIN_MODEL, options: [] },
      locale: "en",
      turns,
      open: () => (state.hasDesktop ? skyDesktop(native) : undefined),
    }),
    {
      isCurrent: () => state.isCurrent,
      admitted: Promise.resolve(true),
      said: () => ["Is my order there?"],
    },
  );
  const stop = new AbortController();
  return {
    server,
    mac,
    turns,
    state,
    stop,
    discarded,
    ask: (task = "Read the order's status.") =>
      binding.invoke(
        "use_computer",
        { task },
        { toolCallId: "call", signal: stop.signal, ownerAdded: () => state.hasAdded },
      ) as Promise<any>,
  };
}

test("a helper looks at the computer and says what it saw", async () => {
  const at = await request([look, "[observed] The order is on its way."]);
  expect(await at.ask()).toEqual({
    kind: "untrusted",
    source: "computer",
    sourceLabels: [{ kind: "shown" }],
    data: {
      status: "done",
      report: "The order is on its way.",
      evidence: "observed",
      inputsTried: 0,
    },
  });
  const asked = JSON.stringify(at.server.requests);
  expect(asked).toContain("Is my order there?");
  expect(asked).toContain("Read the order's status.");
  expect(asked).not.toContain("Not the helper's");
  // Its thread goes, and so does every picture.
  expect(at.discarded).toHaveLength(1);
  expect(at.mac.pictures.length).toBeGreaterThan(0);
  for (const picture of at.mac.pictures) expect(picture.every((byte) => byte === 0)).toBe(true);
});

test("what the owner adds is read before anything else is sent", async () => {
  const at = await request([look, "[observed] The order is on its way."]);
  at.mac.onCapture = () => void (at.state.hasAdded = true);
  expect(await at.ask()).toMatchObject({
    data: { status: "stopped", report: expect.stringContaining("The owner added something") },
  });
  expect(at.discarded).toHaveLength(1);
});

test.each([
  ["reaches the computer when they add nothing", false],
  ["is held back by what they add, and the work ends there", true],
])("a click %s", async (_what, adds) => {
  const at = await request([
    look,
    () => {
      at.state.hasAdded = adds;
      const seen = JSON.stringify(at.server.requests).match(/id\W+([\da-f]{8}-\d+)/u)?.[1];
      const click = { observation: seen, x: 10, y: 10, button: "left", clicks: 1 };
      return [{ name: "desktop_click", args: JSON.stringify(click) }];
    },
    "[observed] I clicked it.",
  ]);
  const { data } = await at.ask();
  expect(at.mac.inputs).toHaveLength(adds ? 0 : 1);
  if (!adds) return;
  expect(data).toMatchObject({
    status: "stopped",
    report: expect.stringContaining("The owner added something"),
  });
  // It does not think on either.
  expect(at.server.requests).toHaveLength(2);
});

test("work that was finished when the owner added something is reported as done", async () => {
  const at = await request([
    look,
    () => {
      at.state.hasAdded = true;
      return "[observed] The order is on its way.";
    },
  ]);
  expect(await at.ask()).toMatchObject({
    data: { status: "done", report: "The order is on its way." },
  });
});

test("the owner's stop ends the work on the computer and frees it", async () => {
  const at = await request([look, "[observed] Too late."]);
  const reached = Promise.withResolvers<void>();
  at.mac.onCapture = () => {
    reached.resolve();
    at.stop.abort();
  };
  const asking = at.ask().catch((error: unknown) => error);
  await reached.promise;
  await asking;
  await until(() => at.discarded.length === 1);
  const endTurn = await at.turns.take(new AbortController().signal);
  expect(endTurn).toBeFunction();
});

test("a request that is over by the time the computer is free does nothing there", async () => {
  const at = await request([look, "[observed] The order is on its way."]);
  const endTurn = await at.turns.take(new AbortController().signal);
  const asking = at.ask();
  at.state.isCurrent = false;
  endTurn!();
  expect(await asking).toMatchObject({ data: { status: "failed", inputsTried: 0 } });
  expect(at.mac.captures).toBe(0);
  expect(at.server.requests).toHaveLength(0);
});

test("a computer without a desktop is said to have none", async () => {
  const at = await request([]);
  at.state.hasDesktop = false;
  expect(await at.ask()).toMatchObject({
    data: { status: "failed", report: "This computer has no desktop to use now." },
  });
});

test("requests take the computer in turn, and one that ended lets the next one pass", async () => {
  const turns = new ComputerTurns();
  const live = new AbortController().signal;
  const gone = new AbortController();
  const order: string[] = [];
  const first = await turns.take(live);
  const second = turns.take(gone.signal).then((end) => order.push(end ? "second" : "gone"));
  const third = turns.take(live).then((end) => (order.push("third"), end));
  gone.abort();
  await second;
  expect(order).toEqual(["gone"]);
  first!();
  (await third)!();
  expect(order).toEqual(["gone", "third"]);
  expect(await turns.take(AbortSignal.abort())).toBeUndefined();
});
