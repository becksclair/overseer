import { afterEach, describe, expect, test } from "bun:test";
import { chmod, stat, writeFile } from "node:fs/promises";
import {
  idleAbortEventId,
  type OperatorContract,
  type OperatorEvent,
} from "@overseer/operator-contract";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai/session-resources";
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
    () => void manager.close(),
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

  test("concurrent repeats of a command share one admission while auth is pending", async () => {
    const { fixture, operator } = await setup();
    const events = await subscribe(operator);
    const action = { kind: "prompt", text: "twice", commandId: "c1" } as const;
    const [first, second] = await Promise.all([
      operator.dispatch(action),
      operator.dispatch(action),
    ]);
    // One admission: both callers hold the very same result object.
    expect(second).toBe(first);
    expect(await operator.reconcile("c1")).toBe(first);
    expect(texts(await untilTerminal(events))).toEqual(["Echo: twice"]);
    await operator.dispatch({ kind: "abort", commandId: "c2" });
    expect(fixture.requests).toHaveLength(1);
  });

  test("closing one thread settles it and leaves another thread's turn intact", async () => {
    const { fixture, manager, operator: closing } = await setup();
    const other = await manager.create("voice-2", 1, MODEL, "full-access");
    fixture.pace(20);
    const closingEvents = await subscribe(closing);
    const otherEvents = await subscribe(other);
    const bothStarted = Promise.all([fixture.nextRequest(), fixture.nextRequest()]);
    await closing.dispatch({ kind: "prompt", text: "dropped", commandId: "a1" });
    await other.dispatch({ kind: "prompt", text: "kept", commandId: "b1" });
    await bothStarted;
    await manager.discard(closing);
    expect((await untilTerminal(closingEvents)).at(-1)?.kind).toBe("cancelled");
    const run = await untilTerminal(otherEvents);
    expect(texts(run)).toEqual(["Echo: kept"]);
    expect(run.at(-1)?.kind).toBe("completed");
  });

  test("the endpoint override is loopback only", async () => {
    const credentialsFile = await fixtureCredentials();
    for (const baseUrl of ["https://chatgpt.com/backend-api", "http://10.0.0.5/x", "not a url"]) {
      expect(
        () => new BrainOperatorManager({ credentialsFile, systemPrompt: "", baseUrl }),
      ).toThrow("loopback");
    }
    for (const baseUrl of ["http://127.0.0.1:1/x", "http://localhost:1/x", "http://[::1]:1/x"]) {
      const manager = new BrainOperatorManager({ credentialsFile, systemPrompt: "", baseUrl });
      cleanup.push(() => void manager.close());
    }
  });

  test("concurrent creates while a thread closes share one new operator", async () => {
    const { manager, operator } = await setup();
    const closing = manager.discard(operator);
    const [a, b] = await Promise.all([
      manager.create("voice-1", 1, MODEL, "full-access"),
      manager.create("voice-1", 1, MODEL, "full-access"),
    ]);
    await closing;
    expect(a).toBe(b);
    expect(a).not.toBe(operator);
    expect(await manager.bind(a.target)).toBe(a);
  });

  test("an abort cancels prompts dispatched before it that are still being admitted", async () => {
    const { fixture, operator } = await setup();
    fixture.pace(30);
    const events = await subscribe(operator);
    const started = fixture.nextRequest();
    await operator.dispatch({ kind: "prompt", text: "running", commandId: "c1" });
    await started;
    const pending = operator.dispatch({ kind: "prompt", text: "pending", commandId: "c2" });
    const abort = operator.dispatch({ kind: "abort", commandId: "a1" });
    expect(await abort).toEqual({ kind: "accepted", commandId: "a1" });
    expect(await pending).toMatchObject({ kind: "rejected", reason: "cancelled by a later abort" });
    expect((await untilTerminal(events)).at(-1)?.kind).toBe("cancelled");
    expect(fixture.requests.map((r) => r.lastUserText)).toEqual(["running"]);
  });

  test("each queued prompt fails on its own when the credential disappears", async () => {
    const { fixture, credentialsFile, operator } = await setup();
    fixture.pace(20);
    const events = await subscribe(operator);
    const started = fixture.nextRequest();
    await operator.dispatch({ kind: "prompt", text: "first", commandId: "c1" });
    await started;
    await operator.dispatch({ kind: "prompt", text: "second", commandId: "c2" });
    await operator.dispatch({ kind: "prompt", text: "third", commandId: "c3" });
    await writeFile(credentialsFile, "{}");
    expect((await untilTerminal(events)).at(-1)?.kind).toBe("completed");
    expect((await untilTerminal(events)).at(-1)).toMatchObject({ kind: "failed" });
    expect((await untilTerminal(events)).at(-1)).toMatchObject({ kind: "failed" });
    expect(fixture.requests).toHaveLength(1);
  });

  test("a stream read while its thread closes still delivers the cancellation", async () => {
    const { fixture, manager, operator } = await setup();
    fixture.pace(30);
    const events = await subscribe(operator);
    const started = fixture.nextRequest();
    await operator.dispatch({ kind: "prompt", text: "long", commandId: "c1" });
    await started;
    const closing = manager.discard(operator);
    expect((await untilTerminal(events)).at(-1)?.kind).toBe("cancelled");
    await closing;
    expect(await events.next()).toEqual({ done: true, value: undefined });
  });

  test("the loopback override does not follow redirects", async () => {
    const { fixture, operator } = await setup();
    let hits = 0;
    const elsewhere = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        hits++;
        return new Response("no");
      },
    });
    cleanup.push(() => elsewhere.stop(true));
    fixture.redirect(`http://127.0.0.1:${elsewhere.port}/backend-api/codex/responses`);
    const events = await subscribe(operator);
    await operator.dispatch({ kind: "prompt", text: "hi", commandId: "c1" });
    expect((await untilTerminal(events)).at(-1)?.kind).toBe("failed");
    expect(hits).toBe(0);
  });

  test("a late discard of an old instance leaves its replacement bound and usable", async () => {
    const { manager, operator: old } = await setup();
    await manager.discard(old);
    const replacement = await manager.create("voice-1", 1, MODEL, "full-access");
    expect(replacement).not.toBe(old);
    await manager.discard(old);
    expect(await manager.bind(replacement.target)).toBe(replacement);
    const events = await subscribe(replacement);
    await replacement.dispatch({ kind: "prompt", text: "still here", commandId: "c1" });
    expect(texts(await untilTerminal(events))).toEqual(["Echo: still here"]);
  });

  test("delete and settle ignore targets from another backend", async () => {
    const { manager, operator } = await setup();
    const foreign = { ...operator.target, projectId: "t3-project" };
    expect(await manager.deleteTarget(foreign)).toMatchObject({
      kind: "failed",
      phase: "pre-delete",
    });
    const cleaned: Array<string | undefined> = [];
    cleanup.push(registerSessionResourceCleanup((sessionId) => cleaned.push(sessionId)));
    manager.settleWhenIdle(foreign);
    expect(cleaned).toEqual([]);
    manager.settleWhenIdle(operator.target);
    expect(cleaned).toHaveLength(1);
    expect(await manager.bind(operator.target)).toBe(operator);
    expect(await manager.deleteTarget(operator.target)).toEqual({
      kind: "verified-absent",
      target: operator.target,
    });
    expect(manager.bind(operator.target)).rejects.toThrow("not active");
  });

  test("discard ignores an operator this manager did not create", async () => {
    const { manager, operator } = await setup();
    const other = await setup();
    await manager.discard(other.operator);
    expect(await other.manager.bind(other.operator.target)).toBe(other.operator);
    expect(await manager.bind(operator.target)).toBe(operator);
  });

  test("closing a manager leaves another manager's turn running", async () => {
    const first = await setup();
    const second = await setup();
    second.fixture.pace(20);
    const events = await subscribe(second.operator);
    const started = second.fixture.nextRequest();
    await second.operator.dispatch({ kind: "prompt", text: "survives", commandId: "c1" });
    await started;
    await first.manager.close();
    const run = await untilTerminal(events);
    expect(texts(run)).toEqual(["Echo: survives"]);
    expect(run.at(-1)?.kind).toBe("completed");
  });

  test("managers reusing a thread ID stream and clean up under their own Pi session", async () => {
    const a = await setup();
    const b = await setup();
    expect(b.operator.target).toEqual(a.operator.target);
    const turn = async (side: typeof a, text: string, commandId: string) => {
      const events = await subscribe(side.operator);
      await side.operator.dispatch({ kind: "prompt", text, commandId });
      expect(texts(await untilTerminal(events))).toEqual([`Echo: ${text}`]);
      return side.fixture.requests.at(-1)?.promptCacheKey;
    };
    const keyA = await turn(a, "from a", "a1");
    const keyB = await turn(b, "from b", "b1");
    expect(keyA).toBeString();
    expect(keyB).toBeString();
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe(a.operator.target.threadId);

    const cleaned: Array<string | undefined> = [];
    cleanup.push(registerSessionResourceCleanup((sessionId) => cleaned.push(sessionId)));
    a.manager.settleWhenIdle(a.operator.target);
    await a.manager.discard(a.operator);
    expect(cleaned).toEqual([keyA, keyA]);

    // B keeps its session: settling it releases only its own key, and it streams on the same one.
    expect(await turn(b, "b again", "b2")).toBe(keyB);
    b.manager.settleWhenIdle(b.operator.target);
    expect(await turn(b, "after settle", "b3")).toBe(keyB);
    expect(cleaned).toEqual([keyA, keyA, keyB]);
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

  test("settling waits for queued work and leaves the thread usable", async () => {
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

    expect(await manager.bind(operator.target)).toBe(operator);
    await operator.dispatch({ kind: "prompt", text: "after settle", commandId: "c3" });
    expect(texts(await untilTerminal(events))).toEqual(["Echo: after settle"]);
  });

  test("queued prompts run one at a time, in order", async () => {
    const { fixture, operator } = await setup();
    fixture.pace(10);
    const events = await subscribe(operator);
    const started = fixture.nextRequest();
    await operator.dispatch({ kind: "prompt", text: "first", commandId: "c1" });
    await started;
    await operator.dispatch({ kind: "prompt", text: "second", commandId: "c2" });
    await operator.dispatch({ kind: "prompt", text: "third", commandId: "c3" });
    for (const text of ["first", "second", "third"]) {
      const run = await untilTerminal(events);
      expect(texts(run)).toEqual([`Echo: ${text}`]);
      expect(run.at(-1)?.kind).toBe("completed");
    }
    expect(fixture.requests.map((r) => r.lastUserText)).toEqual(["first", "second", "third"]);
  });

  test("an abort while the next queued run awaits its credential check sends nothing", async () => {
    const { fixture, operator } = await setup();
    fixture.pace(10);
    const events = await subscribe(operator);
    const started = fixture.nextRequest();
    await operator.dispatch({ kind: "prompt", text: "first", commandId: "c1" });
    await started;
    await operator.dispatch({ kind: "prompt", text: "queued", commandId: "c2" });
    expect((await untilTerminal(events)).at(-1)?.kind).toBe("completed");
    // The queued run is now waiting on its credential check.
    await operator.dispatch({ kind: "abort", commandId: "a1" });
    expect((await untilTerminal(events)).at(-1)).toMatchObject({
      kind: "cancelled",
      eventId: idleAbortEventId("a1"),
    });
    await operator.dispatch({ kind: "prompt", text: "probe", commandId: "c3" });
    expect(texts(await untilTerminal(events))).toEqual(["Echo: probe"]);
    expect(fixture.requests.map((r) => r.lastUserText)).toEqual(["first", "probe"]);
  });

  test("a prompt racing a close is rejected and never sent", async () => {
    const { fixture, manager, operator } = await setup();
    const pending = operator.dispatch({ kind: "prompt", text: "racing", commandId: "c1" });
    await manager.discard(operator);
    expect(await pending).toMatchObject({ kind: "rejected", reason: "brain thread is closed" });
    expect(fixture.requests).toHaveLength(0);
  });

  test("a stored credential without an access token is rejected before sending", async () => {
    const { fixture, credentialsFile, operator } = await setup();
    const credential = { type: "oauth", access: "", refresh: "r", expires: Date.now() + 3_600_000 };
    await writeFile(credentialsFile, JSON.stringify({ "openai-codex": credential }));
    expect(await operator.dispatch({ kind: "prompt", text: "hi", commandId: "c1" })).toMatchObject({
      kind: "rejected",
      unavailable: "credential-invalid",
    });
    expect(fixture.requests).toHaveLength(0);
  });

  test("text cut short by an abort is not reported as a finalized answer", async () => {
    const { fixture, operator } = await setup();
    fixture.pace(40);
    const events = await subscribe(operator);
    const started = fixture.nextRequest();
    await operator.dispatch({
      kind: "prompt",
      text: "a long answer, streamed slowly",
      commandId: "c1",
    });
    await started;
    // Past the first text deltas (one event every 40 ms), before the answer is done.
    await Bun.sleep(150);
    await operator.dispatch({ kind: "abort", commandId: "a1" });
    const run = await untilTerminal(events);
    expect(run.at(-1)?.kind).toBe("cancelled");
    expect(texts(run)).toEqual([]);
  });

  test("a run that ends without a reply fails", async () => {
    const { operator } = await setup();
    const events = await subscribe(operator);
    await operator.dispatch({ kind: "prompt", text: "(no reply)", commandId: "c1" });
    const run = await untilTerminal(events);
    expect(run.at(-1)).toMatchObject({
      kind: "failed",
      message: "The brain finished without a reply",
    });
  });

  test("an existing credential store is made owner-only", async () => {
    const { credentialsFile, operator } = await setup();
    await chmod(credentialsFile, 0o644);
    const events = await subscribe(operator);
    await operator.dispatch({ kind: "prompt", text: "hi", commandId: "c1" });
    await untilTerminal(events);
    expect((await stat(credentialsFile)).mode & 0o777).toBe(0o600);
  });

  test("shutdown aborts a running turn and closes every thread", async () => {
    const { fixture, manager, operator } = await setup();
    fixture.pace(30);
    const events = await subscribe(operator);
    const started = fixture.nextRequest();
    await operator.dispatch({ kind: "prompt", text: "long", commandId: "c1" });
    await started;
    await manager.close();
    const tail = await untilTerminal(events);
    expect(tail.at(-1)?.kind).toBe("cancelled");
    expect(manager.create("voice-3", 1, MODEL, "full-access")).rejects.toThrow("closed");
  });

  test("the catalog lists codex models with reasoning effort", async () => {
    const { manager } = await setup();
    const catalog = await manager.catalog("terra");
    expect(catalog.providers[0]?.instanceId).toBe(BRAIN_PROVIDER);
    expect(catalog.providers[0]?.models.map((m) => m.id)).toContain("gpt-6.1-terra");
  });
});
