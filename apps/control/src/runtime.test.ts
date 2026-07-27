import { describe, expect, test } from "bun:test";
import type {
  OpenCodeOperatorInterface,
  OperatorAction,
  OperatorEvent,
  OperatorResult,
} from "@overseer/opencode-operator";
import { Ledger } from "./ledger.ts";
import { createOperatorRuntime } from "./runtime.ts";

class FakeOperator {
  readonly target = {
    directory: "/project",
    sessionID: "operator-session",
    agent: "overseer",
    model: {
      providerID: "openai",
      modelID: "gpt-5.6-terra",
      variant: "low",
    },
  } as const;
  readonly client = {} as OpenCodeOperatorInterface["client"];
  readonly actions: OperatorAction[] = [];
  readonly #events: OperatorEvent[] = [];
  #wake: (() => void) | undefined;

  async dispatch(action: OperatorAction): Promise<OperatorResult> {
    this.actions.push(action);
    return { kind: "accepted", commandId: action.commandId };
  }

  async reconcile(): Promise<OperatorResult | undefined> {
    return undefined;
  }

  emit(event: OperatorEvent): void {
    this.#events.push(event);
    this.#wake?.();
    this.#wake = undefined;
  }

  async events(signal?: AbortSignal): Promise<AsyncIterable<OperatorEvent>> {
    const take = () => this.#events.shift();
    const wait = () =>
      new Promise<void>((resolve) => {
        this.#wake = resolve;
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    return (async function* () {
      for (;;) {
        if (signal?.aborted) return;
        const event = take();
        if (event) {
          yield event;
          continue;
        }
        await wait();
      }
    })();
  }
}

class DeferredAbortOperator extends FakeOperator {
  #resolveAbort: ((result: OperatorResult) => void) | undefined;

  override async dispatch(action: OperatorAction): Promise<OperatorResult> {
    this.actions.push(action);
    if (action.kind !== "abort") return { kind: "accepted", commandId: action.commandId };
    return await new Promise<OperatorResult>((resolve) => {
      this.#resolveAbort = resolve;
    });
  }

  resolveAbort(result: OperatorResult): void {
    if (!this.#resolveAbort) throw new Error("No pending abort dispatch");
    this.#resolveAbort(result);
    this.#resolveAbort = undefined;
  }
}

class DeferredPromptOperator extends FakeOperator {
  #resolvePrompt: ((result: OperatorResult) => void) | undefined;

  override async dispatch(action: OperatorAction): Promise<OperatorResult> {
    this.actions.push(action);
    if (action.kind !== "prompt") return { kind: "accepted", commandId: action.commandId };
    return await new Promise<OperatorResult>((resolve) => {
      this.#resolvePrompt = resolve;
    });
  }

  resolvePrompt(result: OperatorResult): void {
    if (!this.#resolvePrompt) throw new Error("No pending prompt dispatch");
    this.#resolvePrompt(result);
    this.#resolvePrompt = undefined;
  }
}

class BlockedSubscriptionOperator extends FakeOperator {
  #release: (() => void) | undefined;
  readonly #gate = new Promise<void>((resolve) => {
    this.#release = resolve;
  });

  override async events(signal?: AbortSignal): Promise<AsyncIterable<OperatorEvent>> {
    await this.#gate;
    return await super.events(signal);
  }

  releaseSubscription(): void {
    this.#release?.();
    this.#release = undefined;
  }
}

class AbortAwareOperator extends FakeOperator {
  subscriptionAborted = false;

  override async events(signal?: AbortSignal): Promise<AsyncIterable<OperatorEvent>> {
    signal?.addEventListener(
      "abort",
      () => {
        this.subscriptionAborted = true;
      },
      { once: true },
    );
    return await super.events(signal);
  }
}

async function nextMessage(socket: WebSocket): Promise<Record<string, any>> {
  return await Promise.race([
    new Promise<Record<string, any>>((resolve) => {
      socket.addEventListener(
        "message",
        (event) => resolve(JSON.parse(String(event.data)) as Record<string, any>),
        { once: true },
      );
    }),
    Bun.sleep(2_000).then(() => {
      throw new Error("websocket timeout");
    }),
  ]);
}

async function until(read: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!read()) {
    if (Date.now() >= deadline) throw new Error("condition timeout");
    await Bun.sleep(10);
  }
}

class Inbox {
  readonly socket: WebSocket;
  readonly #messages: Array<Record<string, any>> = [];
  #wake: (() => void) | undefined;

  private constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.addEventListener("message", (event) => {
      this.#messages.push(JSON.parse(String(event.data)) as Record<string, any>);
      this.#wake?.();
      this.#wake = undefined;
    });
  }

  static async open(url: string): Promise<Inbox> {
    const inbox = new Inbox(url);
    await new Promise<void>((resolve) =>
      inbox.socket.addEventListener("open", () => resolve(), { once: true }),
    );
    return inbox;
  }

  async type(type: string): Promise<Record<string, any>> {
    const deadline = Date.now() + 2_000;
    for (;;) {
      const index = this.#messages.findIndex((message) => message.type === type);
      if (index >= 0) return this.#messages.splice(index, 1)[0]!;
      if (Date.now() >= deadline) throw new Error(`timeout waiting for ${type}`);
      await Promise.race([
        new Promise<void>((resolve) => {
          this.#wake = resolve;
        }),
        Bun.sleep(10),
      ]);
    }
  }
}

function taskCommand(sessionId: string, connectionEpoch: number, commandId: string) {
  return {
    protocolVersion: 1,
    sessionId,
    provider: "openai",
    connectionEpoch,
    eventId: `event-${commandId}`,
    commandId,
    taskId: "task-1",
    source: "desktop",
    ingestionPolicy: "eligible",
    createdAt: "2026-07-27T12:00:00.000Z",
    type: "TaskSteer",
    payload: { instruction: "Report readiness" },
  } as const;
}

describe("operator runtime", () => {
  test("does not expose the control service before the operator subscription is ready", async () => {
    const operator = new BlockedSubscriptionOperator();
    let settled = false;
    const starting = createOperatorRuntime({ operator }).then((runtime) => {
      settled = true;
      return runtime;
    });
    await Bun.sleep(10);
    expect(settled).toBeFalse();
    operator.releaseSubscription();
    const runtime = await starting;
    try {
      expect(runtime.port).toBeGreaterThan(0);
    } finally {
      await runtime.close();
    }
  });

  test("aborts the operator subscription when control service startup fails", async () => {
    const occupied = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("occupied"),
    });
    const operator = new AbortAwareOperator();
    try {
      await expect(
        createOperatorRuntime({ operator, hostname: "127.0.0.1", port: occupied.port }),
      ).rejects.toThrow();
      await until(() => operator.subscriptionAborted);
    } finally {
      occupied.stop(true);
    }
  });

  test("commits acceptance before dispatch and persists normalized completion", async () => {
    const operator = new FakeOperator();
    const runtime = await createOperatorRuntime({ operator });
    try {
      const socket = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`);
      await new Promise<void>((resolve) =>
        socket.addEventListener("open", () => resolve(), { once: true }),
      );
      socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await nextMessage(socket);
      await until(() => runtime.ledger.replay("voice-1", 0).events.length === 1);
      socket.send(
        JSON.stringify({
          protocolVersion: 1,
          sessionId: "voice-1",
          provider: "openai",
          connectionEpoch: session.connectionEpoch,
          eventId: "steer-event",
          commandId: "steer-command",
          taskId: "task-1",
          source: "desktop",
          ingestionPolicy: "eligible",
          createdAt: new Date().toISOString(),
          type: "TaskSteer",
          payload: { instruction: "Report readiness" },
        }),
      );
      await until(() => operator.actions.length === 1);
      const accepted = runtime.ledger.replay("voice-1", 0).events;
      expect(accepted.map(({ type }) => type)).toEqual(["SessionReady", "TaskAccepted"]);
      expect(operator.actions[0]).toEqual({
        kind: "prompt",
        text: "Report readiness\n\nOverseer correlation ID: steer-command",
        commandId: "steer-command",
      });

      operator.emit({
        kind: "progress",
        eventId: "operator-progress",
        sessionID: "operator-session",
        messageID: "message-1",
        text: "running",
      });
      operator.emit({
        kind: "assistant-text",
        eventId: "operator-text",
        sessionID: "operator-session",
        messageID: "message-1",
        text: "Ready",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "operator-idle",
        sessionID: "operator-session",
      });
      await until(() => runtime.ledger.replay("voice-1", 0).events.length === 5);
      const events = runtime.ledger.replay("voice-1", 0).events;
      expect(events.map(({ type }) => type)).toEqual([
        "SessionReady",
        "TaskAccepted",
        "TaskProgress",
        "AssistantTurnFinal",
        "TaskCompleted",
      ]);
      expect(events.at(-1)?.payload).toEqual({ summary: "Ready" });
      socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("rejects cross-session cancellation of the active operator task", async () => {
    const operator = new FakeOperator();
    const runtime = await createOperatorRuntime({ operator });
    try {
      const first = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      first.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const firstSession = await first.type("session");
      first.socket.send(JSON.stringify(taskCommand("voice-1", firstSession.connectionEpoch, "c1")));
      await until(() => operator.actions.length === 1);
      first.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", firstSession.connectionEpoch, "cancel-without-task"),
          taskId: undefined,
          type: "TaskCancel",
          payload: {},
        }),
      );
      expect(await first.type("error")).toMatchObject({
        error: { message: expect.stringContaining("requires taskId") },
      });
      first.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", firstSession.connectionEpoch, "cancel-stale-task"),
          taskId: "stale-task",
          type: "TaskCancel",
          payload: {},
        }),
      );
      expect(await first.type("error")).toMatchObject({
        error: { message: expect.stringContaining("not stale-task") },
      });

      const second = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      second.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-2",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const secondSession = await second.type("session");
      second.socket.send(
        JSON.stringify({
          ...taskCommand("voice-2", secondSession.connectionEpoch, "cancel-c2"),
          type: "TaskCancel",
          payload: { reason: "wrong session" },
        }),
      );
      expect(await second.type("error")).toMatchObject({
        error: { message: expect.stringContaining("belongs to another session") },
      });
      expect(operator.actions).toHaveLength(1);
      first.socket.close();
      second.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("restores the durable active-task guard across runtime restart", async () => {
    const ledger = new Ledger(":memory:");
    const epoch = ledger.beginConnection("voice-1", "openai", "desktop");
    const command = taskCommand("voice-1", epoch, "persisted-command");
    ledger.commitCommand(command, () => [
      {
        eventId: "persisted-accepted",
        source: "operator",
        ingestionPolicy: "eligible",
        taskId: "task-1",
        type: "TaskAccepted",
        payload: {},
      },
    ]);
    ledger.claimTaskDispatch("persisted-command");
    ledger.transitionTaskDispatch("persisted-command", "dispatching", "active");

    const operator = new FakeOperator();
    const runtime = await createOperatorRuntime({ operator, ledger });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-2",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(
        JSON.stringify(taskCommand("voice-2", session.connectionEpoch, "new-command")),
      );
      expect(await inbox.type("error")).toMatchObject({
        error: { message: expect.stringContaining("already handling task") },
      });
      expect(operator.actions).toEqual([]);
      inbox.socket.close();
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("dispatches a durably pending cancellation after runtime restart", async () => {
    const ledger = new Ledger(":memory:");
    const epoch = ledger.beginConnection("voice-1", "openai", "desktop");
    ledger.commitCommand(taskCommand("voice-1", epoch, "persisted-command"), () => [
      {
        eventId: "persisted-accepted",
        source: "operator",
        ingestionPolicy: "eligible",
        taskId: "task-1",
        type: "TaskAccepted",
        payload: {},
      },
    ]);
    ledger.claimTaskDispatch("persisted-command");
    ledger.transitionTaskDispatch("persisted-command", "dispatching", "active");
    ledger.commitCommand({
      ...taskCommand("voice-1", epoch, "persisted-cancel"),
      type: "TaskCancel",
      payload: { reason: "Stop" },
    });

    const operator = new FakeOperator();
    const runtime = await createOperatorRuntime({ operator, ledger });
    try {
      await until(() => operator.actions.length === 1);
      expect(operator.actions[0]).toEqual({ kind: "abort", commandId: "persisted-cancel" });
      await until(() => ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCancelled");
      expect(ledger.recoverTaskDispatches()).toEqual([]);
      expect(ledger.recoverOperatorActions()).toEqual([]);
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("fences a new task until the cancelled OpenCode turn becomes idle", async () => {
    const operator = new FakeOperator();
    const runtime = await createOperatorRuntime({ operator });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "task-a")));
      await until(() => operator.actions.length === 1);
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, "cancel-a"),
          type: "TaskCancel",
          payload: {},
        }),
      );
      await until(
        () => runtime.ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCancelled",
      );

      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, "task-b-too-early"),
          taskId: "task-2",
        }),
      );
      expect(await inbox.type("error")).toMatchObject({
        error: { message: expect.stringContaining("settling the previous task") },
      });

      operator.emit({
        kind: "assistant-text",
        eventId: "late-a-text",
        sessionID: "operator-session",
        messageID: "message-a",
        text: "Late result from task A",
        finalized: true,
      });
      operator.emit({ kind: "completed", eventId: "idle-a", sessionID: "operator-session" });
      await Bun.sleep(10);
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, "task-b"),
          taskId: "task-2",
        }),
      );
      await until(() => operator.actions.length === 3);
      expect(operator.actions.at(-1)).toMatchObject({ kind: "prompt", commandId: "task-b" });
      expect(
        runtime.ledger
          .replay("voice-1", 0)
          .events.some(
            (event) =>
              event.type === "AssistantTurnFinal" &&
              event.payload.text === "Late result from task A",
          ),
      ).toBeFalse();
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("restores the cancellation settling fence across runtime restart", async () => {
    const ledger = new Ledger(":memory:");
    const firstOperator = new FakeOperator();
    const firstRuntime = await createOperatorRuntime({ operator: firstOperator, ledger });
    const firstInbox = await Inbox.open(`ws://127.0.0.1:${firstRuntime.port}/v1/control`);
    firstInbox.socket.send(
      JSON.stringify({
        type: "start",
        sessionId: "voice-1",
        provider: "openai",
        owner: "desktop",
      }),
    );
    const firstSession = await firstInbox.type("session");
    firstInbox.socket.send(
      JSON.stringify(taskCommand("voice-1", firstSession.connectionEpoch, "restart-task-a")),
    );
    await until(() => firstOperator.actions.length === 1);
    firstInbox.socket.send(
      JSON.stringify({
        ...taskCommand("voice-1", firstSession.connectionEpoch, "restart-cancel-a"),
        type: "TaskCancel",
        payload: {},
      }),
    );
    await until(() => ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCancelled");
    expect(ledger.operatorSettling()).toBeTrue();
    firstInbox.socket.close();
    await firstRuntime.close();

    const secondOperator = new FakeOperator();
    const secondRuntime = await createOperatorRuntime({ operator: secondOperator, ledger });
    try {
      const secondInbox = await Inbox.open(`ws://127.0.0.1:${secondRuntime.port}/v1/control`);
      secondInbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const secondSession = await secondInbox.type("session");
      secondInbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", secondSession.connectionEpoch, "restart-task-b-early"),
          taskId: "task-2",
        }),
      );
      expect(await secondInbox.type("error")).toMatchObject({
        error: { message: expect.stringContaining("settling the previous task") },
      });

      secondOperator.emit({
        kind: "assistant-text",
        eventId: "restart-late-a-text",
        sessionID: "operator-session",
        messageID: "message-a",
        text: "Late result after restart",
        finalized: true,
      });
      secondOperator.emit({
        kind: "completed",
        eventId: "restart-idle-a",
        sessionID: "operator-session",
      });
      await until(() => !ledger.operatorSettling());
      secondInbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", secondSession.connectionEpoch, "restart-task-b"),
          taskId: "task-2",
        }),
      );
      await until(() => secondOperator.actions.length === 1);
      expect(secondOperator.actions[0]).toMatchObject({
        kind: "prompt",
        commandId: "restart-task-b",
      });
      expect(
        ledger
          .replay("voice-1", 0)
          .events.some(
            (event) =>
              event.type === "AssistantTurnFinal" &&
              event.payload.text === "Late result after restart",
          ),
      ).toBeFalse();
      secondInbox.socket.close();
    } finally {
      await secondRuntime.close();
      ledger.close();
    }
  });

  test("ignores a stale control result after the task terminates", async () => {
    const operator = new DeferredAbortOperator();
    const errors: unknown[] = [];
    const runtime = await createOperatorRuntime({
      operator,
      onError: (error) => errors.push(error),
    });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "c1")));
      await until(() => operator.actions.length === 1);
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, "cancel-c1"),
          type: "TaskCancel",
          payload: {},
        }),
      );
      await until(() => operator.actions.length === 2);

      operator.emit({
        kind: "assistant-text",
        eventId: "operator-text",
        sessionID: "operator-session",
        messageID: "message-1",
        text: "Finished before cancellation returned",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "operator-idle",
        sessionID: "operator-session",
      });
      await until(
        () => runtime.ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCompleted",
      );
      operator.resolveAbort({ kind: "accepted", commandId: "cancel-c1" });
      await Bun.sleep(10);

      expect(errors).toEqual([]);
      expect(
        runtime.ledger
          .replay("voice-1", 0)
          .events.filter((event) => ["TaskCompleted", "TaskCancelled"].includes(event.type)),
      ).toHaveLength(1);
      expect(runtime.ledger.recoverTaskDispatches()).toEqual([]);
      expect(runtime.ledger.recoverOperatorActions()).toEqual([]);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("attributes an OpenCode failure emitted during an accepted abort to cancellation", async () => {
    const operator = new DeferredAbortOperator();
    const runtime = await createOperatorRuntime({ operator });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "c1")));
      await until(() => operator.actions.length === 1);
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, "cancel-c1"),
          type: "TaskCancel",
          payload: {},
        }),
      );
      await until(() => operator.actions.length === 2);
      operator.emit({
        kind: "failed",
        eventId: "abort-failure",
        sessionID: "operator-session",
        message: "Request aborted",
      });
      await Bun.sleep(10);
      expect(
        runtime.ledger.replay("voice-1", 0).events.some((event) => event.type === "TaskFailed"),
      ).toBeFalse();

      operator.resolveAbort({ kind: "accepted", commandId: "cancel-c1" });
      await until(
        () => runtime.ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCancelled",
      );

      expect(
        runtime.ledger
          .replay("voice-1", 0)
          .events.filter((event) => ["TaskFailed", "TaskCancelled"].includes(event.type))
          .map((event) => event.type),
      ).toEqual(["TaskCancelled"]);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("does not complete a task from an idle event before its finalized assistant turn", async () => {
    const operator = new DeferredPromptOperator();
    const runtime = await createOperatorRuntime({ operator });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "c1")));
      await until(() => operator.actions.length === 1);

      operator.emit({
        kind: "completed",
        eventId: "stale-idle",
        sessionID: "operator-session",
      });
      await Bun.sleep(10);
      expect(runtime.ledger.replay("voice-1", 0).events.map((event) => event.type)).toEqual([
        "SessionReady",
        "TaskAccepted",
      ]);

      operator.resolvePrompt({ kind: "accepted", commandId: "c1" });
      operator.emit({
        kind: "assistant-text",
        eventId: "current-text",
        sessionID: "operator-session",
        messageID: "message-1",
        text: "Ready",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "current-idle",
        sessionID: "operator-session",
      });
      await until(
        () => runtime.ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCompleted",
      );
      expect(runtime.ledger.replay("voice-1", 0).events.map((event) => event.type)).toEqual([
        "SessionReady",
        "TaskAccepted",
        "AssistantTurnFinal",
        "TaskCompleted",
      ]);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });
});
