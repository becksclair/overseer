/**
 * The brain as a daemon driver: a real runtime and ledger, the real brain operator over the
 * loopback SSE fixture, and a recording T3 double that is offline unless a test binds to it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type OperatorAction,
  type OperatorContract,
  type OperatorEvent,
  type OperatorManagerContract,
  type OperatorResult,
  type OperatorTarget,
  OperatorUnavailableError,
} from "@overseer/operator-contract";
import { DEFAULT_VOICE_SETTINGS, type VoiceSettings } from "@overseer/protocol";
import { fixtureCredentials, startCodexSseFixture } from "@overseer/brain-operator/testing";
import { Ledger, type OperatorDriverName } from "./ledger.ts";
import {
  BRAIN_PROJECT_ID,
  brainFromEnvironment,
  DEFAULT_BRAIN_MODEL,
  OperatorDrivers,
} from "./operator-drivers.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { startBoundSession } from "./test-support.ts";

/** The session's own operator setting names a T3 model; the driver comes from the daemon. */
const SETTINGS: VoiceSettings = {
  ...DEFAULT_VOICE_SETTINGS,
  operator: {
    ...DEFAULT_VOICE_SETTINGS.operator,
    options: [{ id: "reasoningEffort", value: "low" }],
  },
};

/** A T3 manager that is offline, except for threads a test bound to it beforehand. */
class RecordingT3 implements OperatorManagerContract {
  readonly created: string[] = [];
  readonly actions: OperatorAction[] = [];
  readonly #listeners = new Set<(event: OperatorEvent) => void>();

  async create(voiceSessionId: string): Promise<OperatorContract> {
    this.created.push(voiceSessionId);
    throw new OperatorUnavailableError("unreachable");
  }

  async bind(target: OperatorTarget): Promise<OperatorContract> {
    const listeners = this.#listeners;
    const actions = this.actions;
    return {
      target,
      async dispatch(action): Promise<OperatorResult> {
        actions.push(action);
        if (action.kind === "prompt") {
          queueMicrotask(() => {
            for (const emit of listeners) {
              emit({
                kind: "assistant-text",
                threadId: target.threadId,
                eventId: `t3:${action.commandId}:text`,
                messageID: "t3-answer",
                text: "T3 answered",
                finalized: true,
              });
              emit({
                kind: "completed",
                threadId: target.threadId,
                eventId: `t3:${action.commandId}`,
              });
            }
          });
        }
        return { kind: "accepted", commandId: action.commandId };
      },
      async reconcile() {
        return undefined;
      },
      async events(signal) {
        const queue: OperatorEvent[] = [];
        let wake: (() => void) | undefined;
        const listener = (event: OperatorEvent) => {
          queue.push(event);
          wake?.();
        };
        listeners.add(listener);
        signal?.addEventListener("abort", () => wake?.(), { once: true });
        return (async function* () {
          try {
            for (;;) {
              if (signal?.aborted) return;
              if (queue.length) yield queue.shift()!;
              else await new Promise<void>((resolve) => (wake = resolve));
            }
          } finally {
            listeners.delete(listener);
          }
        })();
      },
    };
  }

  async deleteTarget(target: OperatorTarget) {
    return { kind: "verified-absent" as const, target };
  }
  async discard() {}
  settleWhenIdle() {}
  async catalog() {
    return { providers: [] };
  }
  availability() {
    return { status: "unavailable" as const, reason: "unreachable" as const };
  }
  async probe() {
    throw new OperatorUnavailableError("unreachable");
  }
}

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.toReversed()) await cleanup();
  cleanups = [];
});

async function daemonParts() {
  const directory = mkdtempSync(join(tmpdir(), "brain-driver-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const fixture = startCodexSseFixture();
  cleanups.push(() => fixture.stop());
  const credentials = await fixtureCredentials();
  const path = join(directory, "ledger.sqlite");
  /** Opens the ledger as a daemon started with `OVERSEER_OPERATOR_DRIVER=<driver>` would. */
  const openLedger = (driver: OperatorDriverName, at = path) => {
    const ledger = new Ledger(at, SETTINGS);
    ledger.operatorDriver = driver;
    return ledger;
  };
  const start = async (ledger: Ledger, t3 = new RecordingT3(), brainEnabled = true) => {
    const brain = brainFromEnvironment(
      {
        ...(brainEnabled && { OVERSEER_BRAIN_CREDENTIALS: credentials }),
        OVERSEER_BRAIN_BASE_URL: fixture.baseUrl,
      },
      ledger.brainTranscripts.transcripts,
    );
    const runtime = await createOperatorRuntime({
      operators: new OperatorDrivers(t3, brain, (voiceSessionId, threadGeneration) =>
        ledger.operatorGenerationDriver(voiceSessionId, threadGeneration),
      ),
      ledger,
    });
    return { runtime, t3 };
  };
  return { directory, fixture, openLedger, start };
}

function command(sessionId: string, connectionEpoch: number, commandId: string) {
  return {
    protocolVersion: 1,
    sessionId,
    provider: "openai",
    connectionEpoch,
    eventId: `event-${commandId}`,
    commandId,
    source: "desktop",
    ingestionPolicy: "eligible",
    createdAt: "2026-12-11T08:00:00.000Z",
  } as const;
}

function task(sessionId: string, connectionEpoch: number, commandId: string, instruction: string) {
  return {
    ...command(sessionId, connectionEpoch, commandId),
    taskId: `task-${commandId}`,
    type: "TaskSteer",
    payload: { instruction },
  } as const;
}

function reset(sessionId: string, connectionEpoch: number, commandId: string, generation: number) {
  return {
    ...command(sessionId, connectionEpoch, commandId),
    type: "SessionReset",
    payload: { expectedThreadGeneration: generation, expectedContextEpoch: generation },
  } as const;
}

async function until(read: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!read()) {
    if (Date.now() >= deadline) throw new Error("condition timeout");
    await Bun.sleep(10);
  }
}

/** What memory capture may keep from a session's first brain generation. */
const captured = (ledger: Ledger, voiceSessionId: string) =>
  ledger.brainTranscripts
    .readPage({ voiceSessionId, threadGeneration: 1 }, 0, 1_000)
    .flatMap((row) => (row.capture ? [row.capture] : []));

const outcomes = (ledger: Ledger, sessionId: string) =>
  ledger
    .replay(sessionId, 0)
    .events.filter((event) => event.type === "TaskCompleted" || event.type === "TaskFailed");

describe("brain driver", () => {
  test("a generation created under the brain selector runs there, with T3 offline", async () => {
    const { fixture, openLedger, start } = await daemonParts();
    const ledger = openLedger("brain");
    const epoch = ledger.startSessionConnection("voice-1", "openai", "desktop", SETTINGS);
    ledger.commitCommand(task("voice-1", epoch, "c1", "Report readiness"));
    const { runtime, t3 } = await start(ledger);
    try {
      await until(() => outcomes(ledger, "voice-1").length === 1);
      expect(outcomes(ledger, "voice-1")[0]).toMatchObject({
        type: "TaskCompleted",
        payload: { summary: expect.stringContaining("Echo:") },
      });
      expect(ledger.operatorBinding("voice-1")).toMatchObject({
        agent: "brain",
        directory: BRAIN_PROJECT_ID,
        opencodeSessionId: "voice-1/1",
        providerId: "openai-codex",
        modelId: DEFAULT_BRAIN_MODEL,
      });
      // Memory reads only the finalized user and assistant turns, not the operator's records.
      expect(captured(ledger, "voice-1").map((t) => t.role)).toEqual(["user", "assistant"]);
      expect(fixture.requests).toHaveLength(1);
      expect(fixture.requests[0]!.promptCacheKey).toBeString();
      expect(t3.created).toEqual([]);
      expect(t3.actions).toEqual([]);
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("memory capture keeps only eligible tasks and their answers", async () => {
    const { fixture, openLedger, start } = await daemonParts();
    const ledger = openLedger("brain");
    const epoch = ledger.startSessionConnection("voice-1", "openai", "desktop", SETTINGS);
    ledger.commitCommand({
      ...task("voice-1", epoch, "c1", "SYNTHETIC-PRIVATE-7731"),
      ingestionPolicy: "exclude",
    });
    let { runtime } = await start(ledger);
    await until(() => outcomes(ledger, "voice-1").length === 1);
    await runtime.close();
    ledger.commitCommand(task("voice-1", epoch, "c2", "Public follow-up"));
    ({ runtime } = await start(ledger));
    try {
      await until(() => outcomes(ledger, "voice-1").length === 2);
      expect(outcomes(ledger, "voice-1").map((e) => e.type)).toEqual([
        "TaskCompleted",
        "TaskCompleted",
      ]);
      // The brain keeps the private turn in its own context; memory never sees it.
      expect(fixture.requests[1]!.userTexts).toEqual([
        "SYNTHETIC-PRIVATE-7731",
        "Public follow-up",
      ]);
      // The answer may draw on the private turn still in the context, so only the eligible
      // request itself is offered until a Reset starts a clean generation.
      expect(captured(ledger, "voice-1")).toEqual([{ role: "user", text: "Public follow-up" }]);
      expect(JSON.stringify(captured(ledger, "voice-1"))).not.toContain("7731");
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("an unbound generation keeps its driver across a restart that changes the selector", async () => {
    const { fixture, openLedger, start } = await daemonParts();
    // Created under the brain selector; the daemon stops before its first task.
    let ledger = openLedger("brain");
    let epoch = ledger.startSessionConnection("voice-1", "openai", "desktop", SETTINGS);
    ledger.close();

    ledger = openLedger("t3");
    epoch = ledger.resumeSessionConnection("voice-1", "openai", "desktop");
    expect(ledger.operatorGeneration("voice-1")?.driver).toBe("brain");
    ledger.commitCommand(task("voice-1", epoch, "c1", "Still the brain"));
    let { runtime, t3 } = await start(ledger);
    try {
      await until(() => outcomes(ledger, "voice-1").length === 1);
      expect(ledger.operatorBinding("voice-1")?.agent).toBe("brain");
      expect(fixture.requests).toHaveLength(1);
      expect(t3.created).toEqual([]);

      // Reset creates the next generation under the selector in force: T3.
      ledger.commitSessionReset(reset("voice-1", epoch, "r1", 1));
      expect(ledger.operatorGeneration("voice-1")).toMatchObject({
        threadGeneration: 2,
        driver: "t3",
      });
    } finally {
      await runtime.close();
      ledger.close();
    }

    // The reverse: a T3 generation stays on T3 once the brain is selected.
    ledger = openLedger("brain");
    epoch = ledger.resumeSessionConnection("voice-1", "openai", "desktop");
    ledger.commitCommand(task("voice-1", epoch, "c2", "Now T3"));
    ({ runtime, t3 } = await start(ledger));
    try {
      await until(() => outcomes(ledger, "voice-1").length === 2);
      expect(t3.created).toEqual(["voice-1"]);
      expect(fixture.requests).toHaveLength(1);
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("after a restart the brain resumes the generation from its transcript", async () => {
    const { fixture, openLedger, start } = await daemonParts();
    let ledger = openLedger("brain");
    let epoch = ledger.startSessionConnection("voice-1", "openai", "desktop", SETTINGS);
    ledger.commitCommand(task("voice-1", epoch, "c1", "Remember blue"));
    let { runtime } = await start(ledger);
    await until(() => outcomes(ledger, "voice-1").length === 1);
    await runtime.close();
    ledger.close();

    ledger = openLedger("t3");
    epoch = ledger.resumeSessionConnection("voice-1", "openai", "desktop");
    ledger.commitCommand(task("voice-1", epoch, "c2", "What colour?"));
    ({ runtime } = await start(ledger));
    try {
      await until(() => outcomes(ledger, "voice-1").length === 2);
      expect(outcomes(ledger, "voice-1").map((e) => e.type)).toEqual([
        "TaskCompleted",
        "TaskCompleted",
      ]);
      expect(fixture.requests).toHaveLength(2);
      expect(fixture.requests[1]!.userTexts).toEqual(["Remember blue", "What colour?"]);
      expect(ledger.operatorBinding("voice-1")?.opencodeSessionId).toBe("voice-1/1");
      expect(captured(ledger, "voice-1").map((t) => t.text)).toEqual([
        "Remember blue",
        "Echo: Remember blue",
        "What colour?",
        "Echo: What colour?",
      ]);
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("a daemon that dies mid-run recovers without sending the interrupted turn again", async () => {
    const { directory, fixture, openLedger, start } = await daemonParts();
    const ledger = openLedger("brain");
    const epoch = ledger.startSessionConnection("voice-1", "openai", "desktop", SETTINGS);
    ledger.commitCommand(task("voice-1", epoch, "c1", "Half way"));
    fixture.pace(200);
    const started = fixture.nextRequest();
    const { runtime } = await start(ledger);
    await started;
    // The crash image: the database exactly as it stood while the provider was answering.
    const crashed = join(directory, "crashed.sqlite");
    ledger.database.exec(`VACUUM INTO '${crashed}'`);
    await runtime.close();
    ledger.close();
    fixture.pace(0);

    const recovered = openLedger("t3", crashed);
    const { runtime: next, t3 } = await start(recovered);
    try {
      await until(() => outcomes(recovered, "voice-1").length === 1);
      // The brain closes the interrupted run as failed; the runtime's usual recovery then asks
      // once, under a new command, for the work to be checked and finished.
      expect(fixture.requests).toHaveLength(2);
      const [original, recovery, ...rest] = fixture.requests[1]!.userTexts;
      expect(original).toBe("Half way");
      expect(recovery).toContain("Your last attempt at this ended before it finished");
      expect(rest).toEqual([]);
      expect(outcomes(recovered, "voice-1")[0]).toMatchObject({ type: "TaskCompleted" });
      expect(
        captured(recovered, "voice-1").filter((turn) => turn.text === "Half way"),
      ).toHaveLength(1);
      expect(t3.actions).toEqual([]);
    } finally {
      await next.close();
      recovered.close();
    }
  });

  test("work interrupted on the brain ends after a restart without its credential, and T3 runs", async () => {
    const { directory, fixture, openLedger, start } = await daemonParts();
    const ledger = openLedger("brain");
    const epoch = ledger.startSessionConnection("voice-1", "openai", "desktop", SETTINGS);
    ledger.commitCommand(task("voice-1", epoch, "c1", "Half way"));
    fixture.pace(200);
    const started = fixture.nextRequest();
    const { runtime } = await start(ledger);
    await started;
    const crashed = join(directory, "crashed.sqlite");
    ledger.database.exec(`VACUUM INTO '${crashed}'`);
    await runtime.close();
    ledger.close();

    // Restarted with the brain's credential removed, and T3 as the default.
    const recovered = openLedger("t3", crashed);
    const t3Epoch = startBoundSession(recovered, "voice-t3", "openai", "desktop", {
      voiceSessionId: "voice-t3",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: "t3-thread",
      directory: "t3-project",
      agent: "t3",
      providerId: "codex",
      modelId: "gpt-5.6-terra",
      variant: "[]",
    });
    let next = await start(recovered, new RecordingT3(), false);
    try {
      await until(() => outcomes(recovered, "voice-1").length === 1);
      expect(outcomes(recovered, "voice-1")[0]).toMatchObject({ type: "TaskFailed" });
    } finally {
      await next.runtime.close();
    }
    recovered.commitCommand(task("voice-t3", t3Epoch, "c2", "Still T3"));
    next = await start(recovered, new RecordingT3(), false);
    try {
      await until(() => outcomes(recovered, "voice-t3").length === 1);
      expect(outcomes(recovered, "voice-t3")[0]).toMatchObject({ type: "TaskCompleted" });
      expect(fixture.requests).toHaveLength(1);
    } finally {
      await next.runtime.close();
      recovered.close();
    }
  });

  test("without a brain credential its generations are unavailable and T3 sessions still run", async () => {
    const { fixture, openLedger, start } = await daemonParts();
    const ledger = openLedger("t3");
    const t3Epoch = startBoundSession(
      ledger,
      "voice-t3",
      "openai",
      "desktop",
      {
        voiceSessionId: "voice-t3",
        threadGeneration: 1,
        contextEpoch: 1,
        opencodeSessionId: "t3-thread",
        directory: "t3-project",
        agent: "t3",
        providerId: "codex",
        modelId: "gpt-5.6-terra",
        variant: "[]",
      },
      SETTINGS,
    );
    ledger.operatorDriver = "brain";
    const brainEpoch = ledger.startSessionConnection("voice-brain", "openai", "desktop", SETTINGS);
    ledger.commitCommand(task("voice-brain", brainEpoch, "c1", "Nowhere to go"));
    let { runtime, t3 } = await start(ledger, new RecordingT3(), false);
    try {
      // Unavailable on dispatch: nothing is sent, and the task fails without holding the slot.
      await until(() => outcomes(ledger, "voice-brain").length === 1);
      expect(outcomes(ledger, "voice-brain")[0]).toMatchObject({
        type: "TaskFailed",
        payload: { code: "operator_unavailable", retryable: true },
      });
      expect(fixture.requests).toHaveLength(0);
      expect(t3.created).toEqual([]);
    } finally {
      await runtime.close();
    }
    ledger.commitCommand(task("voice-t3", t3Epoch, "c2", "Still T3"));
    ({ runtime, t3 } = await start(ledger, new RecordingT3(), false));
    try {
      await until(() => outcomes(ledger, "voice-t3").length === 1);
      expect(outcomes(ledger, "voice-t3")[0]).toMatchObject({ type: "TaskCompleted" });
      expect(t3.actions).toMatchObject([{ kind: "prompt" }]);
      expect(fixture.requests).toHaveLength(0);
    } finally {
      await runtime.close();
      ledger.close();
    }
  });
});
