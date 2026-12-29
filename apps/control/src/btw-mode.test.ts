import { afterEach, describe, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { BRAIN_PROVIDER, BrainOperatorManager } from "@overseer/brain-operator";
import { OwnersManager } from "@overseer/brain-operator/testing/owners-manager";
import { fixtureCredentials, startCodexSseFixture } from "@overseer/brain-operator/testing";
import {
  BtwCoordinator,
  buildBtwSystemPrompt,
  readBtwContextSnapshot,
  type BtwBrainFactory,
} from "./btw-mode.ts";
import { Ledger } from "./ledger.ts";
import { append, exchange, startSession } from "./main-conversation-fixture.ts";

const MODEL = { instanceId: BRAIN_PROVIDER, model: "gpt-6.1-terra", options: [] };
const TERMINAL = new Set(["completed", "failed", "cancelled"]);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function trackBrain(manager: BrainOperatorManager) {
  const created: Array<{
    childId: string;
    prompt: string;
    options: Parameters<BrainOperatorManager["createEphemeral"]>[3];
  }> = [];
  const discarded: string[] = [];
  const factory: BtwBrainFactory = {
    createEphemeral(childId, model, systemPrompt, options) {
      created.push({ childId, prompt: systemPrompt, options });
      return manager.createEphemeral(childId, model, systemPrompt, options);
    },
    async discard(operator) {
      discarded.push(operator.target.threadId);
      return manager.discard(operator);
    },
  };
  return { factory, created, discarded };
}

async function mainTurn(
  manager: OwnersManager,
  sessionId: string,
  text: string,
  commandId: string,
) {
  const main = await manager.create(sessionId, 1, MODEL);
  const events = await main.events();
  const accepted = await main.dispatch({
    kind: "prompt",
    text,
    commandId,
    ingestionPolicy: "eligible",
  });
  expect(accepted.kind).toBe("accepted");
  let answer = "";
  let terminal = "";
  for await (const event of events) {
    if (event.kind === "assistant-text") answer = event.text;
    if (TERMINAL.has(event.kind)) {
      terminal = event.kind;
      break;
    }
  }
  return { main, answer, terminal };
}

describe("BtwCoordinator", () => {
  test("answers on an ephemeral toolless Brain child with zero transcript, event, or Hindsight writes and discards the child", async () => {
    const fixture = startCodexFixture();
    const ledger = new Ledger(":memory:");
    const capturedTurns: unknown[] = [];
    ledger.brainTranscripts.onCommitted((turn) => capturedTurns.push(turn));
    const sessionId = "btw-session/test";
    ledger.startSessionConnection(sessionId, "openai", "desktop");
    const manager = new OwnersManager({
      credentialsFile: await fixtureCredentials(true),
      systemPrompt: "You are Kate's foreground Brain.",
      baseUrl: fixture.baseUrl,
      transcripts: ledger.brainTranscripts.transcripts,
    });
    const { factory, created, discarded } = trackBrain(manager);
    const coordinator = new BtwCoordinator(factory, { model: MODEL });
    cleanups.push(async () => {
      await coordinator.close();
      await manager.close();
      ledger.close();
      fixture.stop();
    });

    const main = await mainTurn(manager, sessionId, "Hello main brain", "main-1");
    expect(main.answer).toBe("Echo: Hello main brain");
    expect(main.terminal).toBe("completed");

    const rowsBefore = ledger.database
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM brain_transcript_entries")
      .get()!.count;
    const eventsBefore = ledger.database
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM session_events")
      .get()!.count;
    const capturedBefore = capturedTurns.length;
    expect(rowsBefore).toBeGreaterThan(0);
    expect(capturedBefore).toBeGreaterThan(0);

    const result = await coordinator.ask({
      sessionId,
      requestId: "req-1",
      question: "  What changed?  ",
      getContextSnapshot: () => [
        { role: "user", text: "Earlier question" },
        { role: "assistant", text: "Earlier answer" },
      ],
    });
    expect(result).toMatchObject({
      ok: true,
      requestId: "req-1",
      question: "What changed?",
      answer: "Echo: What changed?",
    });
    if (result.ok) expect(result.durationMs).toBeGreaterThanOrEqual(0);

    expect(created).toHaveLength(1);
    expect(created[0]!.childId).toBe("btw-btw-session_test-1");
    expect(created[0]!.options?.allowTools).toBe(false);
    expect(created[0]!.prompt).toContain("ephemeral `/btw` side-question");
    expect(created[0]!.prompt).toContain("read-only");
    expect(created[0]!.prompt).toContain("Never claim or imply");
    expect(created[0]!.prompt).toContain("User: Earlier question");
    expect(created[0]!.prompt).toContain("Assistant: Earlier answer");

    const request = fixture.requests.at(-1)!;
    expect(request.userTexts).toEqual(["What changed?"]);
    expect(request.tools).toEqual([]);
    expect(request.instructions.join("\n")).toContain("ephemeral `/btw` side-question");

    const rowsAfter = ledger.database
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM brain_transcript_entries")
      .get()!.count;
    const eventsAfter = ledger.database
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM session_events")
      .get()!.count;
    expect(rowsAfter).toBe(rowsBefore);
    expect(eventsAfter).toBe(eventsBefore);
    expect(capturedTurns.length).toBe(capturedBefore);
    expect(discarded).toEqual(["ephemeral:btw-btw-session_test-1"]);
    expect(coordinator.isActive(sessionId)).toBe(false);

    // The main foreground thread and transcript remain intact after the side question.
    const followUp = await mainTurn(manager, sessionId, "Back to normal", "main-2");
    expect(followUp.answer).toBe("Echo: Back to normal");
    expect(followUp.terminal).toBe("completed");
  });

  test("answers mid-run without interrupting, cancelling, or blocking the active foreground turn", async () => {
    const fixture = startCodexFixture();
    const ledger = new Ledger(":memory:");
    const sessionId = "btw-mid-run";
    ledger.startSessionConnection(sessionId, "openai", "desktop");
    const manager = new OwnersManager({
      credentialsFile: await fixtureCredentials(true),
      systemPrompt: "You are Kate's foreground Brain.",
      baseUrl: fixture.baseUrl,
      transcripts: ledger.brainTranscripts.transcripts,
    });
    const coordinator = new BtwCoordinator(manager, { model: MODEL });
    cleanups.push(async () => {
      await coordinator.close();
      await manager.close();
      ledger.close();
      fixture.stop();
    });

    fixture.pause({ count: 1 });
    const main = await manager.create(sessionId, 1, MODEL);
    const mainEvents = await main.events();
    const longPrompt = "M".repeat(180);
    const requestArrived = fixture.nextRequest();
    const mainSeen = (async () => {
      let answer = "";
      let terminal = "";
      for await (const event of mainEvents) {
        if (event.kind === "assistant-text") answer = event.text;
        if (TERMINAL.has(event.kind)) {
          terminal = event.kind;
          break;
        }
      }
      return { answer, terminal };
    })();
    const accepted = await main.dispatch({
      kind: "prompt",
      text: longPrompt,
      commandId: "main-long",
      ingestionPolicy: "eligible",
    });
    expect(accepted.kind).toBe("accepted");
    await requestArrived;

    const side = await coordinator.ask({
      sessionId,
      requestId: "req-mid",
      question: "quick side?",
    });
    expect(side.ok).toBe(true);
    if (side.ok) expect(side.answer).toBe("Echo: quick side?");

    fixture.resume();
    const foreground = await mainSeen;
    expect(foreground).toEqual({ answer: `Echo: ${longPrompt}`, terminal: "completed" });
    expect(fixture.cancelled).toBe(0);
    expect(coordinator.isActive()).toBe(false);
  });

  test("cancels an in-flight side question, marks it cancelled, and discards its ephemeral child", async () => {
    const fixture = startCodexFixture();
    const ledger = new Ledger(":memory:");
    const sessionId = "btw-cancel";
    ledger.startSessionConnection(sessionId, "openai", "desktop");
    const manager = new OwnersManager({
      credentialsFile: await fixtureCredentials(true),
      systemPrompt: "You are Kate's foreground Brain.",
      baseUrl: fixture.baseUrl,
      transcripts: ledger.brainTranscripts.transcripts,
    });
    const { factory, discarded } = trackBrain(manager);
    const coordinator = new BtwCoordinator(factory, { model: MODEL });
    cleanups.push(async () => {
      await coordinator.close();
      await manager.close();
      ledger.close();
      fixture.stop();
    });

    fixture.holdUntilDisconnect("slow side?");
    const requestArrived = fixture.nextRequest();
    const pending = coordinator.ask({
      sessionId,
      requestId: "req-cancel",
      question: "slow side?",
    });
    await requestArrived;
    expect(coordinator.isActive(sessionId)).toBe(true);
    expect(coordinator.cancel(sessionId, "wrong-request")).toBe(false);
    expect(coordinator.cancel(sessionId, "req-cancel")).toBe(true);

    const result = await pending;
    expect(result).toEqual({
      ok: false,
      requestId: "req-cancel",
      reason: "Side question was cancelled.",
      cancelled: true,
    });
    expect(coordinator.isActive(sessionId)).toBe(false);
    expect(discarded).toHaveLength(1);
    expect(discarded[0]).toMatch(/^ephemeral:btw-btw-cancel-\d+$/u);
    await until(() => fixture.cancelled, "the provider to see the cancellation");
    expect(fixture.cancelled).toBe(1);
  });

  test("times out a hung side question safely, keeps ingestion excluded, and always discards its operator", async () => {
    const actions: unknown[] = [];
    let discarded = 0;
    const fakeOperator = {
      target: { projectId: "brain", threadId: "ephemeral:btw-fake-1", model: MODEL },
      events() {
        return Promise.resolve({
          [Symbol.asyncIterator]() {
            return {
              next: () => new Promise<IteratorResult<never>>(() => {}),
              return: () => Promise.resolve({ done: true as const, value: undefined }),
            };
          },
        });
      },
      async dispatch(action: unknown) {
        actions.push(action);
        return {
          kind: "accepted" as const,
          commandId: (action as { commandId: string }).commandId,
        };
      },
    };
    const coordinator = new BtwCoordinator(
      {
        createEphemeral: async () => fakeOperator as never,
        discard: async () => {
          discarded += 1;
        },
      },
      { model: MODEL, timeoutMs: 20 },
    );
    cleanups.push(() => coordinator.close());

    const result = await coordinator.ask({
      sessionId: "btw-timeout",
      requestId: "req-timeout",
      question: "stay there?",
    });
    expect(result).toEqual({
      ok: false,
      requestId: "req-timeout",
      reason: "Side question timed out.",
    });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ kind: "prompt", ingestionPolicy: "exclude" });
    expect(discarded).toBe(1);
    expect(coordinator.isActive()).toBe(false);

    const empty = await coordinator.ask({
      sessionId: "btw-timeout",
      requestId: "req-empty",
      question: "  ",
    });
    expect(empty.ok).toBe(false);
  });

  test("builds a concise read-only prompt with or without context", () => {
    const bare = buildBtwSystemPrompt();
    expect(bare).toContain("ephemeral `/btw` side-question");
    expect(bare).toContain("no tools");
    expect(bare).not.toContain("Read-only context from");
    const withContext = buildBtwSystemPrompt([
      { role: "user", text: "What did we decide?" },
      { role: "assistant", text: "Use the patch release." },
    ]);
    expect(withContext).toContain("Read-only context from the ongoing conversation");
    expect(withContext).toContain("User: What did we decide?");
    expect(withContext).toContain("Assistant: Use the patch release.");
  });

  test("readBtwContextSnapshot includes typed TaskAccepted submissions, respects Reset boundary, and excludes private turns", () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    const sessionId = "btw-context-session";
    ledger.startSessionConnection(sessionId, "openai", "desktop");

    // Pre-reset voice and typed turns.
    ledger.appendEvent(sessionId, 1, {
      eventId: "evt-pre-voice",
      source: "openai",
      ingestionPolicy: "eligible",
      createdAt: "2026-01-01T00:00:01.000Z",
      type: "UserTurnFinal",
      payload: { turnId: "turn-pre-voice", text: "Old spoken turn before reset" },
    });
    ledger.commitCommand(
      {
        protocolVersion: 1,
        commandId: "cmd-pre-typed",
        eventId: "evt-pre-typed",
        sessionId,
        provider: "openai",
        connectionEpoch: 1,
        source: "desktop",
        ingestionPolicy: "eligible",
        taskId: "task-pre",
        createdAt: "2026-01-01T00:00:02.000Z",
        type: "TaskSteer",
        payload: { instruction: "Old typed prompt before reset" },
      },
      (command) => [
        {
          eventId: "evt-pre-typed-accepted",
          source: "operator",
          ingestionPolicy: "eligible",
          taskId: command.taskId,
          createdAt: "2026-01-01T00:00:02.000Z",
          type: "TaskAccepted",
          payload: {},
        },
      ],
    );
    ledger.appendEvent(sessionId, 1, {
      eventId: "evt-pre-assistant",
      source: "operator",
      ingestionPolicy: "eligible",
      createdAt: "2026-01-01T00:00:03.000Z",
      type: "AssistantTurnFinal",
      payload: { turnId: "turn-pre-assistant", text: "Old assistant answer before reset" },
    });
    ledger.appendTaskEvent("cmd-pre-typed", {
      eventId: "evt-pre-completed",
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: "task-pre",
      createdAt: "2026-01-01T00:00:03.500Z",
      type: "TaskCompleted",
      payload: { summary: "Done" },
    });
    expect(readBtwContextSnapshot(ledger.database, sessionId, 12)).toEqual([
      { role: "user", text: "Old spoken turn before reset" },
      { role: "user", text: "Old typed prompt before reset" },
      { role: "assistant", text: "Old assistant answer before reset" },
    ]);

    // Reset clears context boundary so pre-reset turns never leak into /btw.
    ledger.commitSessionReset({
      protocolVersion: 1,
      commandId: "cmd-reset",
      eventId: "evt-reset",
      sessionId,
      provider: "openai",
      connectionEpoch: 1,
      source: "desktop",
      ingestionPolicy: "eligible",
      createdAt: "2026-01-01T00:00:04.000Z",
      type: "SessionReset",
      payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
    });
    expect(readBtwContextSnapshot(ledger.database, sessionId, 12)).toEqual([]);

    // Post-reset: typed desktop message, excluded turn, and assistant reply.
    ledger.commitCommand(
      {
        protocolVersion: 1,
        commandId: "cmd-post-typed",
        eventId: "evt-post-typed",
        sessionId,
        provider: "openai",
        connectionEpoch: 1,
        source: "desktop",
        ingestionPolicy: "eligible",
        taskId: "task-post",
        createdAt: "2026-01-01T00:00:05.000Z",
        type: "TaskSteer",
        payload: { instruction: "Refactor the retry logic" },
      },
      (command) => [
        {
          eventId: "evt-post-typed-accepted",
          source: "operator",
          ingestionPolicy: "eligible",
          taskId: command.taskId,
          createdAt: "2026-01-01T00:00:05.000Z",
          type: "TaskAccepted",
          payload: {},
        },
      ],
    );
    ledger.appendEvent(sessionId, 1, {
      eventId: "evt-post-excluded",
      source: "openai",
      ingestionPolicy: "exclude",
      createdAt: "2026-01-01T00:00:06.000Z",
      type: "UserTurnFinal",
      payload: { turnId: "turn-post-excluded", text: "Secret excluded turn" },
    });
    ledger.appendEvent(sessionId, 1, {
      eventId: "evt-post-assistant",
      source: "operator",
      ingestionPolicy: "eligible",
      createdAt: "2026-01-01T00:00:07.000Z",
      type: "AssistantTurnFinal",
      payload: { turnId: "turn-post-assistant", text: "Working on the retry logic now." },
    });
    // Mid-run: /btw already sees the in-flight typed instruction before TaskCompleted.
    expect(readBtwContextSnapshot(ledger.database, sessionId, 12)).toEqual([
      { role: "user", text: "Refactor the retry logic" },
      { role: "assistant", text: "Working on the retry logic now." },
    ]);

    ledger.appendTaskEvent("cmd-post-typed", {
      eventId: "evt-post-completed",
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: "task-post",
      createdAt: "2026-01-01T00:00:07.500Z",
      type: "TaskCompleted",
      payload: { summary: "Refactored" },
    });

    // Voice-originated TaskSteer has no submission field (voice turn is already UserTurnFinal).
    ledger.commitCommand(
      {
        protocolVersion: 1,
        commandId: "cmd-post-voice-task",
        eventId: "evt-post-voice-task",
        sessionId,
        provider: "openai",
        connectionEpoch: 1,
        source: "openai",
        ingestionPolicy: "eligible",
        taskId: "task-voice",
        createdAt: "2026-01-01T00:00:08.000Z",
        type: "TaskSteer",
        payload: { instruction: "Duplicate spoken delegation" },
      },
      (command) => [
        {
          eventId: "evt-post-voice-accepted",
          source: "operator",
          ingestionPolicy: "eligible",
          taskId: command.taskId,
          createdAt: "2026-01-01T00:00:08.000Z",
          type: "TaskAccepted",
          payload: {},
        },
      ],
    );

    expect(readBtwContextSnapshot(ledger.database, sessionId, 12)).toEqual([
      { role: "user", text: "Refactor the retry logic" },
      { role: "assistant", text: "Working on the retry logic now." },
    ]);
    expect(readBtwContextSnapshot(ledger.database, sessionId, 1)).toEqual([
      { role: "assistant", text: "Working on the retry logic now." },
    ]);
  });
});

test("a side question knows where words of the owner are not shown", () => {
  const ledger = new Ledger(":memory:");
  startSession(ledger, "side");
  const sayAs = (id: string, text: string, ingestionPolicy: "eligible" | "exclude" = "eligible") =>
    append(ledger, "side", {
      eventId: `voice:first:user:${id}`,
      source: "openai",
      ingestionPolicy,
      type: "UserTurnFinal",
      payload: { turnId: `voice:first:user:${id}`, text },
    });
  ledger.usage.upsertVoiceUsage({
    voiceSessionId: "side",
    providerSessionId: "first",
    logicalCallId: "call",
    seconds: 1,
  });
  sayAs("1", "The paint is in locker lilac.");
  sayAs("2", "No, it is in locker nine.", "exclude");
  sayAs("3", "Thank you.");
  exchange(ledger, "side", "Water the ferns.", "Done.");
  sayAs("4", "And the palm.", "exclude");

  const SIGN = "(Something was said after this that is not shown here.)";
  expect(readBtwContextSnapshot(ledger.database, "side")).toEqual([
    { role: "user", text: `The paint is in locker lilac. ${SIGN}` },
    { role: "user", text: "Thank you." },
    { role: "user", text: `Water the ferns. ${SIGN}` },
    { role: "assistant", text: "Done." },
  ]);
  ledger.close();
});

function startCodexFixture() {
  return startCodexSseFixture();
}
