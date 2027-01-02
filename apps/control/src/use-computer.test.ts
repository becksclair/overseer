import { afterEach, expect, test } from "bun:test";
import { BRAIN_PROVIDER, BrainOperatorManager } from "@overseer/brain-operator";
import { fixtureCredentials, startCodexSseFixture } from "@overseer/brain-operator/testing";
import { until } from "@overseer/test-support";
import { fakeMac } from "./desktop-fixture.ts";
import { BRAIN_PROJECT_ID, DEFAULT_BRAIN_MODEL } from "./operator-drivers.ts";
import type { DesktopFiles } from "./desktop-files.ts";
import { skyDesktop } from "./sky-desktop.ts";
import { bindUseComputer, ComputerTurns, type OwnComputer } from "./use-computer.ts";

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
  const files = { opened: 0, disposed: 0 };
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
      async files() {
        if (state.hasDesktop) return;
        files.opened++;
        return {
          tools: [],
          invoke: () => Promise.reject(new Error("No files here")),
          dispose: () => void files.disposed++,
        } as unknown as DesktopFiles;
      },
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
    files,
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
  expect(await at.turns.take(new AbortController().signal)).toMatchObject({ afterUnknown: false });
});

test("a request that is over by the time the computer is free does nothing there", async () => {
  const at = await request([look, "[observed] The order is on its way."]);
  const other = new AbortController();
  await at.turns.take(other.signal);
  const asking = at.ask();
  at.state.isCurrent = false;
  other.abort();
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
  expect(at.files).toEqual({ opened: 1, disposed: 1 });
});

test("a request that waits for the computer ends at once when the owner adds something", async () => {
  const at = await request([look, "[observed] The order is on its way."]);
  const other = new AbortController();
  await at.turns.take(other.signal);
  const asking = at.ask();
  const next = at.turns.take(new AbortController().signal);
  at.state.hasAdded = true;
  // The other request still has the computer.
  expect(await asking).toMatchObject({
    data: { status: "stopped", report: expect.stringContaining("The owner added something") },
  });
  expect(at.server.requests).toHaveLength(0);
  expect(await Promise.race([next, Bun.sleep(0)])).toBeUndefined();
  other.abort();
  expect(await next).toMatchObject({ afterUnknown: false });
});

test("whoever is next hears that nobody knows what came of the last step", async () => {
  const at = await request([look, "[observed] The order is on its way."]);
  const other = new AbortController();
  const step = Promise.withResolvers<{ kind: string; dispatched: boolean }>();
  void (await at.turns.take(other.signal))!.step(step.promise);
  other.abort();
  const asking = at.ask();
  step.resolve({ kind: "cancelled", dispatched: true });
  const told = "It may still take effect.";
  expect(await asking).toMatchObject({
    data: { status: "done", before: expect.stringContaining(told) },
  });
  expect(JSON.stringify(at.server.requests[0])).toContain(told);
  // It has seen the screen since.
  expect(await at.turns.take(new AbortController().signal)).toMatchObject({ afterUnknown: false });
});

test("requests take the computer in turn, and one that ended lets the next one pass", async () => {
  const turns = new ComputerTurns();
  const [first, gone, third] = [1, 2, 3].map(() => new AbortController());
  const order: string[] = [];
  await turns.take(first!.signal);
  const second = turns.take(gone!.signal).then((turn) => order.push(turn ? "second" : "gone"));
  const last = turns.take(third!.signal).then(() => order.push("third"));
  gone!.abort();
  await second;
  expect(order).toEqual(["gone"]);
  first!.abort();
  await last;
  third!.abort();
  expect(order).toEqual(["gone", "third"]);
  expect(await turns.take(AbortSignal.abort())).toBeUndefined();
});

test("a turn lasts until its last step has an answer", async () => {
  const turns = new ComputerTurns();
  const ended = new AbortController();
  const { step } = (await turns.take(ended.signal))!;
  const click = Promise.withResolvers<{ kind: string }>();
  const clicked = step(click.promise);
  ended.abort();
  let isFree = false;
  const next = turns.take(new AbortController().signal).then((turn) => ((isFree = true), turn));
  await Bun.sleep(0);
  expect(isFree).toBe(false);
  click.resolve({ kind: "action" });
  await clicked;
  expect(await next).toMatchObject({ afterUnknown: false });
});

test.each([
  ["was withdrawn after it was sent", [{ kind: "cancelled", dispatched: true }], true],
  ["was withdrawn before it was sent", [{ kind: "cancelled", dispatched: false }], false],
  ["got no confirmation", [{ kind: "action", completed: false }], true],
  ["got no confirmation, and a later one was refused", ["lost", { kind: "refused" }], true],
  ["got no confirmation, and the screen was seen since", ["lost", { kind: "observation" }], false],
  ["never came back", [new Error("The service is gone")], true],
] as const)("the last step %s", async (_what, steps, afterUnknown) => {
  const turns = new ComputerTurns();
  const ended = new AbortController();
  const { step } = (await turns.take(ended.signal))!;
  for (const result of steps)
    await step(
      result instanceof Error
        ? Promise.reject(result)
        : Promise.resolve(result === "lost" ? { kind: "action", completed: false } : result),
    ).catch(() => undefined);
  ended.abort();
  // One that gives up while it waits hands on what it would have been told.
  await turns.take(AbortSignal.abort());
  expect(await turns.take(new AbortController().signal)).toEqual({
    afterUnknown,
    step: expect.any(Function),
  });
});

test.each([true, false])("she knows whether it can log in: %p", (hasLogins) => {
  const binding = bindUseComputer(() => ({ hasLogins }) as OwnComputer, {
    isCurrent: () => true,
    admitted: Promise.resolve(true),
    said: () => [],
  });
  expect(binding.tools[0]!.description.includes("1Password")).toBe(hasLogins);
});
