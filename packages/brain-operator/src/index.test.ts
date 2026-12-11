import { afterEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import type { OperatorContract, OperatorEvent } from "@overseer/operator-contract";
import { BRAIN_PROVIDER, BrainOperatorManager } from "./index.ts";
import {
  fakeCodexToken,
  fixtureCredentials,
  startCodexSseFixture,
} from "./testing/codex-sse-fixture.ts";

const MODEL = { instanceId: BRAIN_PROVIDER, model: "gpt-6.1-terra", options: [] };
const TERMINAL = new Set(["completed", "failed", "cancelled"]);

let cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup.forEach((fn) => fn());
  cleanup = [];
});

async function setup(options: { withCredential?: boolean } = {}) {
  const fixture = startCodexSseFixture();
  const credentialsFile = await fixtureCredentials(options.withCredential ?? true);
  const manager = new BrainOperatorManager({
    credentialsFile,
    systemPrompt: "You are a test brain.",
    baseUrl: fixture.baseUrl,
  });
  cleanup.push(
    () => manager.close(),
    () => fixture.stop(),
  );
  const operator = await manager.create("voice-1", 1, MODEL, "full-access");
  return { fixture, credentialsFile, manager, operator };
}

/** Collects events until the next terminal event. */
async function untilTerminal(iterator: AsyncIterator<OperatorEvent>, timeoutMs = 5_000) {
  const events: OperatorEvent[] = [];
  const deadline = AbortSignal.timeout(timeoutMs);
  while (true) {
    const next = await Promise.race([
      iterator.next(),
      new Promise<never>((_, reject) =>
        deadline.addEventListener("abort", () => reject(new Error("no terminal event"))),
      ),
    ]);
    if (next.done) return events;
    events.push(next.value);
    if (TERMINAL.has(next.value.kind)) return events;
  }
}

async function subscribe(operator: OperatorContract, options?: { resume?: boolean }) {
  const controller = new AbortController();
  cleanup.push(() => controller.abort());
  const events = await operator.events(controller.signal, options);
  return events[Symbol.asyncIterator]();
}

const texts = (events: OperatorEvent[]) =>
  events.flatMap((e) => (e.kind === "assistant-text" ? [e.text] : []));

describe("brain operator", () => {
  test("a text turn streams its finalized answer, then completes", async () => {
    const { fixture, operator } = await setup();
    const events = await subscribe(operator);
    const result = await operator.dispatch({ kind: "prompt", text: "hello", commandId: "c1" });
    expect(result).toEqual({ kind: "accepted", commandId: "c1" });
    const run = await untilTerminal(events);
    expect(texts(run)).toEqual(["Echo: hello"]);
    expect(run.at(-1)).toMatchObject({ kind: "completed", messageID: "resp_1" });
    expect(fixture.requests).toHaveLength(1);
    expect(new Set(run.map((e) => e.eventId)).size).toBe(run.length);
  });

  test("a repeated command id is answered once", async () => {
    const { fixture, operator } = await setup();
    const events = await subscribe(operator);
    const first = await operator.dispatch({ kind: "prompt", text: "once", commandId: "c1" });
    const again = await operator.dispatch({ kind: "prompt", text: "once", commandId: "c1" });
    expect(again).toEqual(first);
    await untilTerminal(events);
    expect(await operator.reconcile("c1")).toEqual(first);
    expect(fixture.requests).toHaveLength(1);
  });

  test("without a credential nothing is sent, and the command can be retried", async () => {
    const { fixture, credentialsFile, manager, operator } = await setup({ withCredential: false });
    const rejected = await operator.dispatch({ kind: "prompt", text: "hi", commandId: "c1" });
    expect(rejected).toMatchObject({ kind: "rejected", unavailable: "credential-missing" });
    expect(manager.availability()).toEqual({
      status: "unavailable",
      reason: "credential-missing",
    });
    expect(manager.probe()).rejects.toThrow("credential-missing");
    expect(fixture.requests).toHaveLength(0);

    const credential = {
      type: "oauth",
      access: fakeCodexToken(),
      refresh: "fixture-refresh",
      expires: Date.now() + 3_600_000,
    };
    await writeFile(credentialsFile, JSON.stringify({ "openai-codex": credential }));
    const events = await subscribe(operator);
    const retried = await operator.dispatch({ kind: "prompt", text: "hi", commandId: "c1" });
    expect(retried.kind).toBe("accepted");
    expect(texts(await untilTerminal(events))).toEqual(["Echo: hi"]);
    expect(manager.availability()).toEqual({ status: "available" });
  });

  test("a steer during a run is answered in the same run", async () => {
    const { fixture, operator } = await setup();
    fixture.pace(30);
    const events = await subscribe(operator);
    const started = fixture.nextRequest();
    await operator.dispatch({ kind: "prompt", text: "first", commandId: "c1" });
    await started;
    const steer = await operator.dispatch({
      kind: "prompt",
      text: "actually, second",
      commandId: "c2",
      delivery: "steer",
    });
    expect(steer.kind).toBe("accepted");
    const run = await untilTerminal(events);
    expect(texts(run)).toEqual(["Echo: first", "Echo: actually, second"]);
    expect(run.at(-1)?.kind).toBe("completed");
    expect(fixture.requests.map((r) => r.lastUserText)).toEqual(["first", "actually, second"]);
  });

  test("abort cancels the run, and the thread takes the next prompt", async () => {
    const { fixture, operator } = await setup();
    fixture.pace(30);
    const events = await subscribe(operator);
    const started = fixture.nextRequest();
    await operator.dispatch({ kind: "prompt", text: "long", commandId: "c1" });
    await started;
    expect(await operator.dispatch({ kind: "abort", commandId: "a1" })).toEqual({
      kind: "accepted",
      commandId: "a1",
    });
    expect((await untilTerminal(events)).at(-1)?.kind).toBe("cancelled");

    fixture.pace(0);
    await operator.dispatch({ kind: "prompt", text: "next", commandId: "c2" });
    const next = await untilTerminal(events);
    expect(texts(next)).toEqual(["Echo: next"]);
    expect(next.at(-1)?.kind).toBe("completed");
  });

  test("a queued prompt runs as its own turn after the current one", async () => {
    const { fixture, operator } = await setup();
    fixture.pace(20);
    const events = await subscribe(operator);
    const started = fixture.nextRequest();
    await operator.dispatch({ kind: "prompt", text: "first", commandId: "c1" });
    await started;
    await operator.dispatch({ kind: "prompt", text: "second", commandId: "c2" });
    const first = await untilTerminal(events);
    expect(texts(first)).toEqual(["Echo: first"]);
    expect(first.at(-1)?.kind).toBe("completed");
    const second = await untilTerminal(events);
    expect(texts(second)).toEqual(["Echo: second"]);
    expect(fixture.requests.at(-1)?.userTexts).toEqual(["first", "second"]);
  });

  test("a prompt sent right after completed starts a new turn in order", async () => {
    const { fixture, operator } = await setup();
    const events = await subscribe(operator);
    await operator.dispatch({ kind: "prompt", text: "one", commandId: "c1" });
    await untilTerminal(events);
    await operator.dispatch({ kind: "prompt", text: "two", commandId: "c2" });
    await operator.dispatch({ kind: "prompt", text: "three", commandId: "c3", delivery: "steer" });
    const run = await untilTerminal(events);
    expect(run.at(-1)?.kind).toBe("completed");
    expect(fixture.requests.at(-1)?.userTexts).toEqual(["one", "two", "three"]);
  });

  test("a prompt sent after an abort still runs", async () => {
    const { fixture, operator } = await setup();
    fixture.pace(20);
    const events = await subscribe(operator);
    const started = fixture.nextRequest();
    await operator.dispatch({ kind: "prompt", text: "long", commandId: "c1" });
    await started;
    await operator.dispatch({ kind: "abort", commandId: "a1" });
    await operator.dispatch({ kind: "prompt", text: "instead", commandId: "c2" });
    expect((await untilTerminal(events)).at(-1)?.kind).toBe("cancelled");
    const next = await untilTerminal(events);
    expect(texts(next)).toEqual(["Echo: instead"]);
    expect(next.at(-1)?.kind).toBe("completed");
  });

  test("abort with no run reports a cancelled event at once", async () => {
    const { operator } = await setup();
    const events = await subscribe(operator);
    await operator.dispatch({ kind: "abort", commandId: "a1" });
    const [event] = await untilTerminal(events);
    expect(event).toMatchObject({ kind: "cancelled", eventId: "a1:no-active-run" });
  });

  test("resume replays the latest run", async () => {
    const { operator } = await setup();
    const live = await subscribe(operator);
    await operator.dispatch({ kind: "prompt", text: "replay me", commandId: "c1" });
    const original = await untilTerminal(live);
    const replayed = await untilTerminal(await subscribe(operator, { resume: true }));
    expect(replayed).toEqual(original);
  });

  test("bind finds live threads only", async () => {
    const { manager, operator } = await setup();
    expect(await manager.bind(operator.target)).toBe(operator);
    expect(manager.create("voice-1", 1, MODEL, "full-access")).resolves.toBe(operator);
    expect(manager.bind({ ...operator.target, threadId: "voice-1/9" })).rejects.toThrow(
      "not active",
    );
    expect(
      manager.create("voice-2", 1, { ...MODEL, instanceId: "codex" }, "full-access"),
    ).rejects.toThrow("cannot run codex models");
  });

  test("closing a thread ends its event streams and rejects later actions", async () => {
    const { manager, operator } = await setup();
    const events = await subscribe(operator);
    await manager.discard(operator);
    expect(await events.next()).toEqual({ done: true, value: undefined });
    expect(
      await operator.dispatch({ kind: "prompt", text: "late", commandId: "c9" }),
    ).toMatchObject({ kind: "rejected", reason: "brain thread is closed" });
    expect(manager.bind(operator.target)).rejects.toThrow("not active");
  });

  test("settling waits for queued work, then closes the thread", async () => {
    const { fixture, manager, operator } = await setup();
    fixture.pace(10);
    const events = await subscribe(operator);
    const started = fixture.nextRequest();
    await operator.dispatch({ kind: "prompt", text: "first", commandId: "c1" });
    await started;
    await operator.dispatch({ kind: "prompt", text: "second", commandId: "c2" });
    manager.settleWhenIdle(operator.target);
    expect(texts(await untilTerminal(events))).toEqual(["Echo: first"]);
    expect(texts(await untilTerminal(events))).toEqual(["Echo: second"]);
    expect(await events.next()).toEqual({ done: true, value: undefined });
    expect(manager.bind(operator.target)).rejects.toThrow("not active");
  });

  test("shutdown aborts a running turn and closes every thread", async () => {
    const { fixture, manager, operator } = await setup();
    fixture.pace(30);
    const events = await subscribe(operator);
    const started = fixture.nextRequest();
    await operator.dispatch({ kind: "prompt", text: "long", commandId: "c1" });
    await started;
    manager.close();
    const tail = await untilTerminal(events);
    expect(tail.at(-1)?.kind ?? "ended").toMatch(/cancelled|ended/);
    expect(manager.create("voice-3", 1, MODEL, "full-access")).rejects.toThrow("closed");
  });

  test("the catalog lists codex models with reasoning effort", async () => {
    const { manager } = await setup();
    const catalog = await manager.catalog("terra");
    expect(catalog.providers[0]?.instanceId).toBe(BRAIN_PROVIDER);
    expect(catalog.providers[0]?.models.map((m) => m.id)).toContain("gpt-6.1-terra");
  });
});
