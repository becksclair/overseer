/**
 * Work that ChatGPT refuses, through a real runtime, ledger and Brain over the loopback fixture:
 * what the owner is told, what is sent again, and that nothing is done twice.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAIN_FAILURES, BrainOperatorManager } from "@overseer/brain-operator";
import { fixtureCredentials, startCodexSseFixture } from "@overseer/brain-operator/testing";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { z } from "zod";
import { AnalysisModeCoordinator } from "./analysis-mode.ts";
import {
  connect,
  daemonParts,
  onCleanup,
  outcomes,
  SETTINGS,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { command, task } from "./brain-driver-fixture.ts";
import { spokenFailureReason } from "./brain-failure.ts";
import type { BrainSubagentRecord } from "./brain-subagent-store.ts";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { BtwCoordinator } from "./btw-mode.ts";
import { Ledger } from "./ledger.ts";
import { DEFAULT_BRAIN_MODEL } from "./operator-drivers.ts";
import { OwnerClock } from "./owner-clock.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";

useBrainDaemon();

const WATER = "water_plants";
const WATERING = `call:${WATER} {}`;
/** Nine in the morning in New York. */
const RESETS_AT = Date.parse("2100-01-03T14:00:00Z") / 1000;
const USED_UP =
  "The ChatGPT plan is used up, so this was not finished. It can be used again from Sunday, January 3, 9 in the morning";
/** A limit that says nothing of its end. */
const FULL = { status: 429, error: { type: "usage_limit_reached" } };

type Clock = ReturnType<typeof stoppedClock>;
/** Waits as the clock's own `until` does, in larger steps, but none as long as a wait of the route. */
const after = (clock: Clock, read: () => unknown) =>
  until(async () => read() || (await clock.pass(25), undefined));

/** A running daemon whose Brain can water the plants, which `onWatered` hears of. */
async function setup(persona_id = "sky") {
  const { fixture, openLedger, start } = await daemonParts(() => ({ kind: "admin" }));
  const ledger = openLedger("brain");
  const ownerClock = new OwnerClock();
  ownerClock.seenIn("America/New_York");
  let watered = 0;
  let onWatered: (() => void) | undefined;
  const portableRead: OperatorRuntimeOptions["portableRead"] = {
    bind: () => ({
      tools: [{ name: WATER, description: "Waters", inputSchema: z.strictObject({}) }],
      async invoke() {
        watered++;
        onWatered?.();
        return { kind: "result", value: { trust: "untrusted", plugin: "garden", data: {} } };
      },
    }),
  };
  const { runtime } = await start(ledger, undefined, true, undefined, undefined, {
    portableRead,
    ownerClock,
  });
  ledger.startSessionConnection("s", "openai", "desktop", { ...SETTINGS, persona_id });
  const socket = await connect(runtime.port!, "s");
  return {
    fixture,
    ledger,
    socket,
    watered: () => watered,
    afterWatering: (hook: () => void) => void (onWatered = hook),
    ask: (text: string) => socket.send(task("s", socket.epoch, "c1", text)),
    ended: () => outcomes(ledger, "s"),
    async [Symbol.asyncDispose]() {
      socket.close();
      await runtime.close();
      ledger.close();
    },
  };
}

test.each([
  ["sky", USED_UP],
  [
    "marta",
    "El plan de ChatGPT está agotado, así que esto no se ha terminado. Se podrá volver a usar a partir de esta fecha: domingo, 3 de enero, las 9 de la mañana",
  ],
])("a used-up plan ends the work once, and %s says until when", async (persona, message) => {
  await using daemon = await setup(persona);
  daemon.afterWatering(() =>
    daemon.fixture.refuseNext({ ...FULL, error: { ...FULL.error, resets_at: RESETS_AT } }),
  );
  daemon.ask(WATERING);
  await until(() => daemon.ended().length);
  expect(daemon.ended()).toMatchObject([{ type: "TaskFailed", payload: { message } }]);
  expect(daemon.watered()).toBe(1);
  // The request with the tool's result is the one refused, and no second attempt follows it.
  expect(daemon.fixture.requests).toHaveLength(2);
});

test("a long wait that ChatGPT asks for is told, without a second attempt", async () => {
  await using daemon = await setup();
  daemon.fixture.refuseNext({ status: 503, headers: { "retry-after": "3600" } });
  daemon.ask("hello");
  await until(() => daemon.ended().length);
  expect(daemon.ended()[0]!.payload).toMatchObject({
    message: expect.stringMatching(
      /^ChatGPT turned the request down for now, so this was not finished\. Worth asking again in about 60 minutes$/u,
    ),
  });
  expect(daemon.fixture.requests).toHaveLength(1);
});

test("the second attempt after a refusal that lasted knows what is already done", async () => {
  using clock = stoppedClock();
  await using daemon = await setup();
  daemon.afterWatering(() => daemon.fixture.refuseNext(FULL, FULL, FULL, FULL));
  daemon.ask(WATERING);
  await after(clock, () => daemon.ended().length);
  expect(daemon.ended()).toMatchObject([{ type: "TaskCompleted" }]);
  expect(daemon.watered()).toBe(1);

  // The first request, the four refused ones, and the second attempt.
  const { requests } = daemon.fixture;
  expect(requests).toHaveLength(6);
  const again = requests.at(-1)!;
  expect(again.toolOutputs).toEqual(requests[1]!.toolOutputs);
  expect(again.toolOutputs).toHaveLength(1);
  expect(again.lastUserText).toContain("so that nothing is done twice");
});

test("a refusal that outlasts both attempts is told plainly", async () => {
  using clock = stoppedClock();
  await using daemon = await setup();
  daemon.fixture.fail(503, "{}");
  daemon.ask("hello");
  await after(clock, () => daemon.ended().length);
  expect(daemon.ended()[0]!.payload).toMatchObject({
    message:
      "ChatGPT turned the request down for now, so this was not finished. You can ask again shortly",
  });
  expect(daemon.fixture.requests).toHaveLength(8);
});

test.each([
  ["the first attempt", 1],
  ["the second attempt", 5],
])("a stop from the owner during a wait of %s ends all of it", async (_, sends) => {
  using clock = stoppedClock();
  await using daemon = await setup();
  const { fixture, ledger, socket } = daemon;
  fixture.fail(503, "{}");
  daemon.ask("hello");
  await after(clock, () => fixture.requests.length === sends);
  socket.send({
    ...command("s", socket.epoch, "stop"),
    taskId: "task-c1",
    type: "TaskCancel",
    payload: {},
  });
  await until(() => ledger.taskDispatchForCommand("c1")?.state === "cancelled");
  await clock.pass(10_000);
  expect(fixture.requests).toHaveLength(sends);
  expect(daemon.ended()).toEqual([]);
});

test("a plan without this use, and a plan without a time, are told as they are", () => {
  const { chatGptNotIncluded, chatGptUsedUp } = BRAIN_FAILURES;
  expect(spokenFailureReason({ message: chatGptNotIncluded })).toBe(
    "The ChatGPT plan does not include this kind of use, so this was not finished",
  );
  expect(spokenFailureReason({ message: chatGptUsedUp })).toBe(
    "The ChatGPT plan is used up, so this was not finished",
  );
});

/** One question to a worker, a side question or Analysis Mode, each beside the main chat. */
async function besideTheChat() {
  const fixture = startCodexSseFixture();
  const ledger = new Ledger(":memory:");
  const directory = mkdtempSync(join(tmpdir(), "chatgpt-refused-"));
  const pool = new PortableMcpPool({
    grants: new PortableMcpGrants(ledger.database),
    stateStore: ledger.plugins,
    stateDirectory: directory,
    roots: [],
  });
  const manager = new BrainOperatorManager({
    credentialsFile: await fixtureCredentials(),
    systemPrompt: "Synthetic chat",
    baseUrl: fixture.baseUrl,
  });
  const model = { instanceId: "openai-codex", model: DEFAULT_BRAIN_MODEL, options: [] };
  const timeZone = "America/New_York";
  const workers = new BrainSubagentCoordinator({
    brain: manager,
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool,
    stateDirectory: directory,
    pluginsRoots: [],
    resolveModel: () => model,
    timeZone: () => timeZone,
  });
  const side = new BtwCoordinator(manager, { model, timeZone: () => timeZone });
  const analysis = new AnalysisModeCoordinator(manager);
  onCleanup(async () => {
    await analysis.close();
    await side.close();
    await workers.close();
    await manager.close();
    await pool.close();
    ledger.close();
    fixture.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  ledger.startSessionConnection("s", "openai", "desktop");
  analysis.enter("s", model);
  let asked = 0;
  const ask = {
    async worker(question: string) {
      await workers
        .bind({ sessionId: "s", threadGeneration: 1, isCurrent: () => true })
        .invoke(
          "spawn_agent",
          { task_name: `Worker ${++asked}`, message: question },
          { toolCallId: `spawn-${asked}` },
        );
      const [{ summary, lastError }] = ledger.subagents
        .listForSession("s")
        .filter(({ taskName }) => taskName === `Worker ${asked}`) as [BrainSubagentRecord];
      return lastError ?? summary;
    },
    async "side question"(question: string) {
      const answer = await side.ask({ sessionId: "s", requestId: `r${++asked}`, question });
      return answer.ok ? answer.answer : answer.reason;
    },
    async "question in Analysis Mode"(question: string) {
      const answer = await analysis.ask("s", question, {
        model,
        timeZone,
        getSessionState: () => ({}) as never,
      });
      return answer.ok ? answer.text : answer.reason;
    },
  };
  return { fixture, ask };
}

test.each(["worker", "side question", "question in Analysis Mode"] as const)(
  "a %s is asked again too, and says until when the plan is used up",
  async (route) => {
    const { fixture, ask } = await besideTheChat();
    fixture.refuseNext({ status: 429 });
    expect(await ask[route]("first")).toBe("Echo: first");
    expect(fixture.requests).toHaveLength(2);

    fixture.refuseNext({ ...FULL, error: { ...FULL.error, resets_at: RESETS_AT } });
    expect(await ask[route]("second")).toBe(USED_UP);
    expect(fixture.requests).toHaveLength(3);
  },
);
