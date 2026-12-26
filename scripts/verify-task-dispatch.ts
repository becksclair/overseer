/**
 * Check that a task dispatch is handed to the operator at most once, including
 * across a crash after the claim is saved.
 *
 * TLC 1.7.4 explores every order of the steps in specs/task-dispatch. A second
 * run of that model, with the quarantine removed, must find a second handoff,
 * a third, sending before the session's thread is recorded, must fail work the
 * operator took, a fourth, sending without looking again after the thread is
 * resolved, must send work a Cancel already stopped, a fifth, queueing a
 * held request again after its send was answered, must find a second handoff,
 * a sixth, a recovery that ignores a Cancel acknowledged before a crash, must
 * send work she was told was cancelled, a seventh, a Cancel that interrupts
 * while its prompt is still on its way, and an eighth, one that interrupts
 * after an ambiguous send without a receipt proving delivery, must leave a
 * run nobody tracks, and a ninth, a slot that lets go of an interrupt T3
 * answered ambiguously, must leave it able to land on the next task's run. With
 * one thread for both lanes a Cancel must stop the other lane's run, and a
 * recovery that looks for the other lane's thread must fail work the operator
 * took. The
 * traces below then run those crash states through the real ledger and the
 * real runtime startup gate, and run the operator slot's Cancel races live.
 *
 * Usage: bun run verify:task-dispatch
 */
import { createHash } from "node:crypto";
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  OperatorUnavailableError,
  type OperatorAction,
  type OperatorCatalog,
  type OperatorContract,
  type OperatorEvent,
  type OperatorManagerContract,
  type OperatorModelSelection,
  type OperatorResult,
  type OperatorTarget,
  type OperatorThreadMode,
} from "../packages/operator-contract/src/index.ts";
import { Ledger, type EventDraft, type OperatorBinding } from "../apps/control/src/ledger.ts";
import { createOperatorRuntime } from "../apps/control/src/runtime.ts";

const TLA_VERSION = "1.7.4";
const TLA_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";
const TLA_URL = `https://github.com/tlaplus/tlaplus/releases/download/v${TLA_VERSION}/tla2tools.jar`;

const SESSION = "voice-1";
const COMMAND = "dispatch-command";
const TASK = "task-1";
const THREAD = "operator-session";

const root = resolve(import.meta.dir, "..");
const specDir = join(root, "specs/task-dispatch");

function binding(): OperatorBinding {
  return {
    voiceSessionId: SESSION,
    threadGeneration: 1,
    contextEpoch: 1,
    opencodeSessionId: THREAD,
    directory: "/project",
    agent: "t3",
    providerId: "codex",
    modelId: "gpt-6.1-terra",
    variant: "[]",
  };
}

function steer(commandId: string, taskId: string, epoch: number) {
  return {
    protocolVersion: 1 as const,
    sessionId: SESSION,
    provider: "openai" as const,
    connectionEpoch: epoch,
    eventId: `event-${commandId}`,
    commandId,
    taskId,
    source: "desktop" as const,
    ingestionPolicy: "eligible" as const,
    createdAt: "2026-07-27T12:00:00.000Z",
    type: "TaskSteer" as const,
    payload: { instruction: "Check the gate" },
  };
}

function accepted(commandId: string, taskId: string): EventDraft {
  return {
    eventId: `accepted:${commandId}`,
    source: "operator",
    ingestionPolicy: "eligible",
    taskId,
    type: "TaskAccepted",
    payload: { title: "Check the gate" },
  };
}

class CountingOperator implements OperatorContract {
  readonly prompts: OperatorAction[] = [];
  /** Sends that reached the thread before the ledger recorded it as the session's. */
  sentBeforeBind = 0;
  /** Whether each event subscription asked T3 to replay the latest run. */
  readonly resumes: boolean[] = [];
  readonly target: OperatorTarget = {
    projectId: "/project",
    threadId: THREAD,
    model: { instanceId: "codex", model: "gpt-6.1-terra", options: [] },
  };

  constructor(
    private readonly kind: OperatorResult["kind"],
    private readonly ledger: Ledger,
  ) {}

  async dispatch(action: OperatorAction): Promise<OperatorResult> {
    // Recovery fails an unbound claim as never sent, which is sound only if no send precedes the bind.
    if (this.ledger.operatorBinding(SESSION)?.opencodeSessionId !== this.target.threadId)
      this.sentBeforeBind += 1;
    this.prompts.push(action);
    if (this.kind === "accepted") return { kind: "accepted", commandId: action.commandId };
    if (this.kind === "rejected")
      return { kind: "rejected", commandId: action.commandId, reason: "refused" };
    return {
      kind: "indeterminate",
      commandId: action.commandId,
      reason: "lost the reply",
    };
  }

  async reconcile(): Promise<OperatorResult | undefined> {
    return undefined;
  }

  async events(
    signal?: AbortSignal,
    options?: { resume?: boolean },
  ): Promise<AsyncIterable<OperatorEvent>> {
    this.resumes.push(options?.resume === true);
    return {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<OperatorEvent>> {
            if (signal && !signal.aborted)
              await new Promise<void>((resolveWake) => {
                signal.addEventListener("abort", () => resolveWake(), { once: true });
              });
            return { done: true, value: undefined };
          },
        };
      },
    };
  }
}

/**
 * A thread whose prompts wait until the trace answers them. It records every send and
 * interrupt in the order they reached it, answers each interrupt with `abortAnswer`, and
 * answers a repeated request from `reconciliations`.
 */
class SlotOperator implements OperatorContract {
  readonly log: string[] = [];
  abortAnswer: OperatorResult["kind"] = "accepted";
  readonly reconciliations = new Map<string, OperatorResult>();
  readonly target: OperatorTarget = {
    projectId: "/project",
    threadId: THREAD,
    model: { instanceId: "codex", model: "gpt-6.1-terra", options: [] },
  };
  readonly #prompts = new Map<string, (result: OperatorResult) => void>();
  readonly #events: OperatorEvent[] = [];
  #wake: (() => void) | undefined;

  async dispatch(action: OperatorAction): Promise<OperatorResult> {
    this.log.push(`${action.kind}:${action.commandId}`);
    if (action.kind === "abort")
      return this.abortAnswer === "accepted"
        ? { kind: "accepted", commandId: action.commandId }
        : { kind: this.abortAnswer, commandId: action.commandId, reason: "no answer" };
    if (action.kind !== "prompt") return { kind: "accepted", commandId: action.commandId };
    return await new Promise<OperatorResult>((resolveSend) => {
      this.#prompts.set(action.commandId, resolveSend);
    });
  }

  answer(commandId: string, kind: OperatorResult["kind"]): void {
    const answer = this.#prompts.get(commandId);
    if (!answer) throw new Error(`the prompt ${commandId} is not waiting for an answer`);
    this.#prompts.delete(commandId);
    answer(kind === "accepted" ? { kind, commandId } : { kind, commandId, reason: "refused" });
  }

  async reconcile(commandId: string): Promise<OperatorResult | undefined> {
    return this.reconciliations.get(commandId);
  }

  emit(event: OperatorEvent): void {
    this.#events.push(event);
    this.#wake?.();
  }

  async events(signal?: AbortSignal): Promise<AsyncIterable<OperatorEvent>> {
    const events = this.#events;
    const wait = () =>
      new Promise<void>((resolveWake) => {
        this.#wake = resolveWake;
        signal?.addEventListener("abort", () => resolveWake(), { once: true });
      });
    return (async function* () {
      for (;;) {
        if (signal?.aborted) return;
        const event = events.shift();
        if (event) yield event;
        else await wait();
      }
    })();
  }
}

class CountingManager implements OperatorManagerContract {
  readonly projectId = "/project";
  /** False while T3 Code is down: creating and binding fail as the lazy manager's do. */
  available = true;
  /** How many times the session's thread was created. */
  creates = 0;

  constructor(private readonly operator: OperatorContract) {}

  async create(
    _voiceSessionId: string,
    _threadGeneration: number,
    _model: OperatorModelSelection,
    _runtimeMode: OperatorThreadMode,
  ): Promise<OperatorContract> {
    if (!this.available) throw new OperatorUnavailableError("unreachable");
    this.creates += 1;
    return this.operator;
  }

  async probe(): Promise<void> {
    if (!this.available) throw new OperatorUnavailableError("unreachable");
  }

  async bind(target: OperatorTarget): Promise<OperatorContract> {
    if (!this.available) throw new OperatorUnavailableError("unreachable");
    if (target.projectId !== this.projectId || target.threadId !== THREAD)
      throw new Error(`recovered binding ${target.projectId} ${target.threadId} is not this task`);
    return this.operator;
  }

  async deleteTarget(target: OperatorTarget) {
    return { kind: "verified-absent" as const, target };
  }

  async discard(): Promise<void> {}

  settleWhenIdle(): void {}

  async catalog(): Promise<OperatorCatalog> {
    return { providers: [] };
  }
}

async function sha256(path: string): Promise<string> {
  const data = await readFile(path);
  return createHash("sha256").update(data).digest("hex");
}

async function tlaJar(): Promise<string> {
  const jar = join(homedir(), ".cache", "overseer", `tla2tools-${TLA_VERSION}.jar`);
  let present = false;
  try {
    await access(jar);
    present = (await sha256(jar)) === TLA_SHA256;
  } catch {
    present = false;
  }
  if (!present) {
    await mkdir(join(homedir(), ".cache", "overseer"), { recursive: true });
    const response = await fetch(TLA_URL);
    if (!response.ok) throw new Error(`could not download TLC ${TLA_VERSION}: ${response.status}`);
    await writeFile(jar, Buffer.from(await response.arrayBuffer()));
    const got = await sha256(jar);
    if (got !== TLA_SHA256) throw new Error(`TLC jar hash ${got} does not match ${TLA_SHA256}`);
  }
  return jar;
}

async function tlc(jar: string, config: string): Promise<{ code: number; output: string }> {
  // TLC writes its state and counterexample artifacts relative to the spec.
  const directory = await mkdtemp(join(tmpdir(), "overseer-tlc-"));
  try {
    await copyFile(join(specDir, "TaskDispatch.tla"), join(directory, "TaskDispatch.tla"));
    await copyFile(join(specDir, config), join(directory, config));

    const result = Bun.spawn({
      cmd: [
        "java",
        "-XX:+UseParallelGC",
        `-Djava.io.tmpdir=${directory}`,
        "-cp",
        jar,
        "tlc2.TLC",
        "-workers",
        "1",
        "-config",
        config,
        "TaskDispatch.tla",
      ],
      cwd: directory,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      result.exited,
      new Response(result.stdout).text(),
      new Response(result.stderr).text(),
    ]);
    return { code, output: `${stdout}\n${stderr}` };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function stateCount(output: string): string {
  const match = output.match(/(\d+) distinct states found/);
  return match?.[1] ?? "an unknown number of";
}

/**
 * A stopped daemon's ledger with one pending task; `bound` when its thread already exists, and
 * `queued` when she chose to hold it until T3 answers.
 */
async function seed(path: string, bound = true, queued = false): Promise<void> {
  const ledger = new Ledger(path);
  ledger.operatorDriver = "t3";
  try {
    const epoch = ledger.startSessionConnection(SESSION, "openai", "desktop");
    if (bound && !ledger.bindOperatorThread(binding()))
      throw new Error("the session's thread could not be bound");
    const state = queued ? "queued" : "pending";
    ledger.commitCommand(
      steer(COMMAND, TASK, epoch),
      () => [accepted(COMMAND, TASK)],
      undefined,
      undefined,
      undefined,
      { queued },
    );
    const stored = ledger.taskDispatchForCommand(COMMAND);
    if (stored?.state !== state) throw new Error(`accepting the task did not leave it ${state}`);
    // A held task does not take the slot, so only a pending one refuses a second.
    if (queued) return;
    let refused = false;
    try {
      ledger.commitCommand(steer("other-command", "task-2", epoch), () => [
        accepted("other-command", "task-2"),
      ]);
    } catch {
      refused = true;
    }
    if (!refused || ledger.taskDispatchForCommand("other-command"))
      throw new Error("a second task was stored while the first was still pending");
  } finally {
    ledger.close();
  }
}

/**
 * She cancelled the stored task and was told it succeeded, and the daemon stopped after the
 * Cancel's action was claimed but before the task was recorded as cancelled.
 */
function cancelWithoutRecording(path: string): void {
  const ledger = new Ledger(path);
  try {
    const epoch = ledger.taskDispatchForCommand(COMMAND)?.connectionEpoch;
    if (epoch === undefined) throw new Error("the task to cancel is missing");
    const cancel = {
      ...steer("cancel-command", TASK, epoch),
      type: "TaskCancel" as const,
      payload: { reason: "Stop" },
    };
    if (ledger.commitCommand(cancel, () => []).outcome.status !== "succeeded")
      throw new Error("the Cancel was not acknowledged as succeeded");
    if (ledger.claimOperatorAction("cancel-command")?.state !== "dispatching")
      throw new Error("the Cancel's action was not claimed before the crash");
  } finally {
    ledger.close();
  }
}

function claimWithoutSending(path: string): void {
  const ledger = new Ledger(path);
  try {
    const claimed = ledger.claimTaskDispatch(COMMAND);
    if (claimed?.state !== "dispatching")
      throw new Error("the claim did not become dispatching before the crash");
  } finally {
    ledger.close();
  }
}

async function boot(path: string, kind: OperatorResult["kind"], available: boolean) {
  // The operator reads the runtime's own ledger, so it sees exactly what was recorded before a send.
  const ledger = new Ledger(path);
  ledger.operatorDriver = "t3";
  const operator = new CountingOperator(kind, ledger);
  const manager = new CountingManager(operator);
  manager.available = available;
  const errors: unknown[] = [];
  const runtime = await createOperatorRuntime({
    ledger,
    operators: manager,
    recoveryRetryMs: 10,
    onError: (error) => errors.push(error),
  });
  return { runtime, ledger, operator, manager, errors };
}

/**
 * Start the runtime on a stopped daemon's ledger and wait for the dispatch to settle. With
 * `outage`, T3 is unavailable at startup: nothing may move until it returns. With `down`, it
 * stays unavailable. `creates` counts the session threads created.
 */
async function expectHandoffs(
  path: string,
  kind: OperatorResult["kind"],
  expected: {
    state: string;
    prompts: number;
    resumes?: boolean[];
    outage?: boolean;
    down?: boolean;
    creates?: number;
  },
): Promise<void> {
  const { runtime, ledger, operator, manager, errors } = await boot(
    path,
    kind,
    !expected.outage && !expected.down,
  );
  try {
    if (expected.outage) {
      const before = runtime.ledger.taskDispatchForCommand(COMMAND)?.state;
      await Bun.sleep(50);
      const after = runtime.ledger.taskDispatchForCommand(COMMAND)?.state;
      if (operator.prompts.length > 0 || operator.resumes.length > 0 || after !== before)
        throw new Error(
          `while T3 was unavailable the dispatch went from ${before} to ${after} after ${operator.prompts.length} handoffs`,
        );
      manager.available = true;
    }
    const subscriptions = expected.resumes?.length ?? 0;
    const deadline = Date.now() + 2000;
    let state: string | undefined;
    for (;;) {
      state = runtime.ledger.taskDispatchForCommand(COMMAND)?.state;
      if (operator.sentBeforeBind > 0)
        throw new Error("the operator was sent the task before the session's thread was recorded");
      if (operator.prompts.length > expected.prompts)
        throw new Error(
          `the operator was handed the task ${operator.prompts.length} times; expected ${expected.prompts}`,
        );
      if (
        state === expected.state &&
        operator.prompts.length === expected.prompts &&
        operator.resumes.length >= subscriptions
      )
        break;
      if (Date.now() > deadline) {
        const detail = errors.map((error) =>
          error instanceof Error ? error.message : String(error),
        );
        throw new Error(
          `dispatch ended ${state ?? "missing"} after ${operator.prompts.length} handoffs; expected ${expected.state} after ${expected.prompts}${detail.length ? ` (${detail.join("; ")})` : ""}`,
        );
      }
      await Bun.sleep(10);
    }
    if (expected.resumes && operator.resumes.join() !== expected.resumes.join())
      throw new Error(
        `the operator was subscribed with resume [${operator.resumes.join()}]; expected [${expected.resumes.join()}]`,
      );
    if (expected.creates !== undefined && manager.creates !== expected.creates)
      throw new Error(
        `the session's thread was created ${manager.creates} times; expected ${expected.creates}`,
      );
    const held = new Set(["pending", "dispatching", "active", "indeterminate"]);
    if (!held.has(expected.state)) return;
    const epoch = runtime.ledger.taskDispatchForCommand(COMMAND)?.connectionEpoch;
    if (epoch === undefined) throw new Error("the dispatch has no connection epoch");
    let refused = false;
    try {
      runtime.ledger.commitCommand(steer("other-command", "task-2", epoch), () => [
        accepted("other-command", "task-2"),
      ]);
    } catch {
      refused = true;
    }
    if (!refused) throw new Error(`a second task was stored while the first was ${expected.state}`);
  } finally {
    await runtime.close();
    ledger.close();
  }
}

async function realTraces(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "overseer-task-dispatch-"));
  try {
    const pending = join(directory, "pending.sqlite");
    await seed(pending);
    await expectHandoffs(pending, "accepted", { state: "active", prompts: 1 });
    await expectHandoffs(pending, "accepted", { state: "active", prompts: 0 });

    const claimed = join(directory, "claimed.sqlite");
    await seed(claimed);
    claimWithoutSending(claimed);
    await expectHandoffs(claimed, "accepted", { state: "indeterminate", prompts: 0 });
    await expectHandoffs(claimed, "accepted", { state: "indeterminate", prompts: 0 });

    const ambiguous = join(directory, "ambiguous.sqlite");
    await seed(ambiguous);
    await expectHandoffs(ambiguous, "indeterminate", { state: "indeterminate", prompts: 1 });
    await expectHandoffs(ambiguous, "accepted", { state: "indeterminate", prompts: 0 });

    const refused = join(directory, "refused.sqlite");
    await seed(refused);
    await expectHandoffs(refused, "rejected", { state: "failed", prompts: 1 });
    await expectHandoffs(refused, "accepted", { state: "failed", prompts: 0 });

    // T3 is down at startup: a pending task waits, then is handed off once when T3 returns.
    // After the next crash its active run is replayed, and nothing is sent again.
    const outage = join(directory, "outage.sqlite");
    await seed(outage);
    await expectHandoffs(outage, "accepted", {
      state: "active",
      prompts: 1,
      resumes: [false],
      outage: true,
    });
    await expectHandoffs(outage, "accepted", {
      state: "active",
      prompts: 0,
      resumes: [true],
      outage: true,
    });

    // The session's thread was never created. A pending task creates it, then is sent once;
    // after the next crash the thread exists and its run is replayed.
    const unbound = join(directory, "unbound.sqlite");
    await seed(unbound, false);
    await expectHandoffs(unbound, "accepted", {
      state: "active",
      prompts: 1,
      resumes: [false],
      creates: 1,
    });
    await expectHandoffs(unbound, "accepted", {
      state: "active",
      prompts: 0,
      resumes: [true],
      creates: 0,
    });

    // A claim on a session with no thread was never sent, because the thread is recorded
    // before any send. Recovery fails it as not sent, and nothing is created or sent.
    const unboundClaim = join(directory, "unbound-claim.sqlite");
    await seed(unboundClaim, false);
    claimWithoutSending(unboundClaim);
    await expectHandoffs(unboundClaim, "accepted", { state: "failed", prompts: 0, creates: 0 });
    await expectHandoffs(unboundClaim, "accepted", { state: "failed", prompts: 0, creates: 0 });

    // With T3 down, a pending task on a session with no thread cannot create one, so it fails
    // as not sent, like a new task would.
    const unboundOutage = join(directory, "unbound-outage.sqlite");
    await seed(unboundOutage, false);
    await expectHandoffs(unboundOutage, "accepted", {
      state: "failed",
      prompts: 0,
      creates: 0,
      down: true,
    });

    // She chose to hold a request until T3 answers. It waits unsent across a restart with T3
    // still down, is sent once T3 returns, and after the next crash its run is replayed.
    const queued = join(directory, "queued.sqlite");
    await seed(queued, false, true);
    await expectHandoffs(queued, "accepted", { state: "queued", prompts: 0, down: true });
    await expectHandoffs(queued, "accepted", {
      state: "active",
      prompts: 1,
      resumes: [false],
      outage: true,
      creates: 1,
    });
    await expectHandoffs(queued, "accepted", {
      state: "active",
      prompts: 0,
      resumes: [true],
      creates: 0,
    });

    // A claim of a held request on a session with no thread was never sent, so recovery queues
    // it again, and it is sent once.
    const queuedClaim = join(directory, "queued-claim.sqlite");
    await seed(queuedClaim, false, true);
    claimWithoutSending(queuedClaim);
    await expectHandoffs(queuedClaim, "accepted", {
      state: "active",
      prompts: 1,
      resumes: [false],
      creates: 1,
    });

    // A claim of a held request whose thread exists may have been sent: it is quarantined.
    const queuedBoundClaim = join(directory, "queued-bound-claim.sqlite");
    await seed(queuedBoundClaim, true, true);
    claimWithoutSending(queuedBoundClaim);
    await expectHandoffs(queuedBoundClaim, "accepted", { state: "indeterminate", prompts: 0 });

    // A Cancel she was told succeeded, of a held or a pending task, whose cancellation was not
    // recorded before the crash: startup ends the task, and nothing is sent.
    for (const held of [true, false]) {
      const cancelled = join(directory, `cancelled-${held ? "queued" : "pending"}.sqlite`);
      await seed(cancelled, true, held);
      cancelWithoutRecording(cancelled);
      await expectHandoffs(cancelled, "accepted", { state: "cancelled", prompts: 0 });
      await expectHandoffs(cancelled, "accepted", { state: "cancelled", prompts: 0 });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Each lane recovers by its own thread, whichever of the two has one. */
async function laneTraces(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "overseer-task-lanes-"));
  try {
    for (const boundLane of ["work", "chat"] as const) {
      const path = join(directory, `${boundLane}.sqlite`);
      const before = new Ledger(path);
      before.operatorDriver = "t3";
      try {
        const epoch = before.startSessionConnection(SESSION, "openai", "desktop");
        for (const lane of ["work", "chat"] as const) {
          before.commitCommand(
            steer(lane, `task-${lane}`, epoch),
            () => [accepted(lane, `task-${lane}`)],
            undefined,
            undefined,
            undefined,
            { lane },
          );
          if (before.claimTaskDispatch(lane)?.state !== "dispatching")
            throw new Error(`the ${lane} lane could not claim its task beside the other one`);
        }
        const { threadGeneration, contextEpoch } = before.operatorGeneration(SESSION, boundLane)!;
        if (!before.bindOperatorThread({ ...binding(), threadGeneration, contextEpoch }))
          throw new Error(`the thread of the ${boundLane} lane could not be bound`);
      } finally {
        before.close();
      }

      const after = new Ledger(path);
      try {
        after.recoverTaskDispatches();
        for (const lane of ["work", "chat"] as const) {
          const state = after.taskDispatchForCommand(lane)?.state;
          const expected = lane === boundLane ? "indeterminate" : "failed";
          if (state !== expected)
            throw new Error(
              `with a thread only in the ${boundLane} lane, the ${lane} task is ${state}, not ${expected}`,
            );
        }
      } finally {
        after.close();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function until(what: string, ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await Bun.sleep(5);
  }
}

/** A live runtime with one voice session on its control socket. */
async function liveSession(ledgerPath?: string, mode: "start" | "resume" = "start") {
  const operator = new SlotOperator();
  const errors: unknown[] = [];
  const runtime = await createOperatorRuntime({
    operators: new CountingManager(operator),
    ledgerPath,
    recoveryRetryMs: 10,
    onError: (error) => errors.push(error),
  });
  runtime.ledger.operatorDriver = "t3";
  const socket = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`);
  const messages: Array<Record<string, unknown>> = [];
  socket.addEventListener("message", (event) => messages.push(JSON.parse(String(event.data))));
  await new Promise<void>((opened) => socket.addEventListener("open", () => opened()));
  socket.send(
    JSON.stringify({
      type: mode,
      sessionId: SESSION,
      provider: "openai",
      owner: "desktop",
      afterSequence: 0,
    }),
  );
  await until("the session started", () => messages.some(({ type }) => type === "session"));
  const epoch = messages.find(({ type }) => type === "session")!.connectionEpoch as number;
  const state = (commandId: string) => runtime.ledger.taskDispatchForCommand(commandId)?.state;
  /** Sends a TaskSteer, or a TaskCancel of `TASK`, and returns the socket's answer to it. */
  const command = async (commandId: string, cancel = false) => {
    socket.send(
      JSON.stringify(
        cancel
          ? { ...steer(commandId, TASK, epoch), type: "TaskCancel", payload: { reason: "Stop" } }
          : steer(commandId, commandId === COMMAND ? TASK : `task-${commandId}`, epoch),
      ),
    );
    await until(`the control socket answered ${commandId}`, () =>
      messages.some((message) => message.commandId === commandId),
    );
    return messages.find((message) => message.commandId === commandId)!.type as string;
  };
  const expectLog = (expected: string[], when: string) => {
    if (operator.log.join() !== expected.join())
      throw new Error(
        `${when}, the thread got [${operator.log.join(", ")}]; expected [${expected.join(", ")}]`,
      );
  };
  const close = async () => {
    socket.close();
    await runtime.close();
  };
  const actionState = (id: string) =>
    runtime.ledger.database
      .query<{ state: string }, [string]>("SELECT state FROM operator_actions WHERE command_id = ?")
      .get(id)?.state;
  return { operator, runtime, state, actionState, command, expectLog, close, errors };
}

/**
 * The operator slot's Cancel races (#11), on the real runtime. A Cancel while the prompt is on
 * its way interrupts only after T3 answered the send; one whose prompt T3 refused sends no
 * interrupt at all; and an interrupt T3 left ambiguous holds the slot after its task ends until
 * T3 answers it again for certain.
 */
async function slotTraces(): Promise<void> {
  const overtaking = await liveSession();
  try {
    await overtaking.command(COMMAND);
    await until("the prompt is on its way", () => overtaking.operator.log.length === 1);
    await overtaking.command("cancel", true);
    await Bun.sleep(50);
    overtaking.expectLog([`prompt:${COMMAND}`], "while the prompt was on its way");
    overtaking.operator.answer(COMMAND, "accepted");
    await until("the task is cancelled", () => overtaking.state(COMMAND) === "cancelled");
    overtaking.expectLog([`prompt:${COMMAND}`, "abort:cancel"], "after T3 took the prompt");
  } finally {
    await overtaking.close();
  }

  const refused = await liveSession();
  try {
    refused.operator.abortAnswer = "indeterminate";
    await refused.command(COMMAND);
    await until("the prompt is on its way", () => refused.operator.log.length === 1);
    await refused.command("cancel", true);
    refused.operator.answer(COMMAND, "rejected");
    await until("the refused task is cancelled", () => refused.state(COMMAND) === "cancelled");
    await refused.command("next");
    await until("the next task runs", () => refused.state("next") === "dispatching");
    refused.operator.answer("next", "accepted");
    await until("the next task is active", () => refused.state("next") === "active");
    refused.expectLog([`prompt:${COMMAND}`, "prompt:next"], "after a Cancel of a refused prompt");
  } finally {
    await refused.close();
  }

  const directory = await mkdtemp(join(tmpdir(), "overseer-unknown-send-"));
  const path = join(directory, "ledger.sqlite");
  try {
    const first = await liveSession(path);
    try {
      await first.command(COMMAND);
      await until("the prompt is on its way", () => first.operator.log.length === 1);
      await first.command("cancel", true);
      first.operator.answer(COMMAND, "indeterminate");
      await until("Cancel is indeterminate", () => first.actionState("cancel") === "indeterminate");
      if ((await first.command("early")) !== "error")
        throw new Error("ambiguous send freed the slot");
      first.expectLog([`prompt:${COMMAND}`], "after an ambiguous send and Cancel");
    } finally {
      await first.close();
    }

    const recovered = await liveSession(path, "resume");
    try {
      await recovered.command("retry-cancel", true);
      await until(
        "the recovered Cancel is indeterminate",
        () => recovered.actionState("retry-cancel") === "indeterminate",
      );
      if (
        recovered.state(COMMAND) !== "indeterminate" ||
        (await recovered.command("early-again")) !== "error"
      )
        throw new Error("restarting lost an ambiguous send");
      recovered.expectLog([], "after restart and a second Cancel");
    } finally {
      await recovered.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }

  const followupDir = await mkdtemp(join(tmpdir(), "overseer-unknown-followup-"));
  const followupPath = join(followupDir, "ledger.sqlite");
  let followup = await liveSession(followupPath);
  try {
    await followup.command(COMMAND);
    await until("first prompt in transit", () => followup.operator.log.length === 1);
    followup.operator.answer(COMMAND, "accepted");
    await until("first prompt admitted", () => followup.state(COMMAND) === "active");
    followup.operator.emit({
      kind: "failed",
      threadId: THREAD,
      eventId: "first-failure",
      message: "Failed",
    });
    await until("retry in transit", () =>
      followup.operator.log.includes(`prompt:${COMMAND}:retry`),
    );
    await followup.command("cancel-retry", true);
    // Stop with the retry still in flight. The new operator knows only the first prompt was admitted.
    await followup.close();
    followup = await liveSession(followupPath, "resume");
    followup.operator.reconciliations.set(COMMAND, { kind: "accepted", commandId: COMMAND });
    await followup.command("cancel-after-restart", true);
    await until(
      "recovered Cancel stays indeterminate",
      () => followup.actionState("cancel-after-restart") === "indeterminate",
    );
    if (
      followup.state(COMMAND) !== "indeterminate" ||
      (await followup.command("early")) !== "error"
    )
      throw new Error("restart lost a follow-up that could still land");
    followup.expectLog([], "after restart with an unconfirmed follow-up");
  } finally {
    await followup.close();
    await rm(followupDir, { recursive: true, force: true });
  }

  const abortDir = await mkdtemp(join(tmpdir(), "overseer-unknown-abort-"));
  const abortPath = join(abortDir, "ledger.sqlite");
  let unresolved = await liveSession(abortPath);
  try {
    await unresolved.command(COMMAND);
    await until("the prompt is on its way", () => unresolved.operator.log.length === 1);
    unresolved.operator.answer(COMMAND, "accepted");
    await until("the task is active", () => unresolved.state(COMMAND) === "active");
    unresolved.operator.abortAnswer = "indeterminate";
    await unresolved.command("cancel", true);
    await until("the interrupt was sent", () => unresolved.operator.log.includes("abort:cancel"));
    unresolved.operator.emit({
      kind: "assistant-text",
      threadId: THREAD,
      eventId: "reply-1",
      messageID: "final",
      text: "Done.",
      finalized: true,
    });
    unresolved.operator.emit({ kind: "completed", eventId: "run-1", threadId: THREAD });
    await until("the task completes", () => unresolved.state(COMMAND) === "completed");
    if ((await unresolved.command("early")) !== "error")
      throw new Error("a task was accepted while an ambiguous interrupt could still land on it");
    await unresolved.close();
    unresolved = await liveSession(abortPath, "resume");
    if ((await unresolved.command("early-after-restart")) !== "error")
      throw new Error("restart lost the unresolved interrupt");
    unresolved.operator.reconciliations.set("cancel", { kind: "accepted", commandId: "cancel" });
    for (let attempt = 0; ; attempt += 1) {
      if ((await unresolved.command(`next-${attempt}`)) === "command") {
        unresolved.operator.answer(`next-${attempt}`, "accepted");
        break;
      }
      if (attempt > 50) throw new Error("the slot stayed held after T3 answered the interrupt");
      await Bun.sleep(20);
    }
    unresolved.expectLog(
      [`prompt:${unresolved.operator.log.at(-1)!.slice(7)}`],
      "after the interrupt was answered",
    );
  } finally {
    await unresolved.close();
    await rm(abortDir, { recursive: true, force: true });
  }
}

function fail(title: string, output: string): never {
  process.stderr.write(`${title}\n${output}\n`);
  process.exit(1);
}

const jar = await tlaJar();
const [
  sound,
  broken,
  unbound,
  unchecked,
  requeued,
  lost,
  overtaken,
  unreconciled,
  forgotten,
  resent,
  shared,
  crossed,
] = await Promise.all([
  tlc(jar, "TaskDispatch.cfg"),
  tlc(jar, "TaskDispatchBroken.cfg"),
  tlc(jar, "TaskDispatchSendBeforeBind.cfg"),
  tlc(jar, "TaskDispatchNoRecheck.cfg"),
  tlc(jar, "TaskDispatchRequeueAfterSend.cfg"),
  tlc(jar, "TaskDispatchCancelLost.cfg"),
  tlc(jar, "TaskDispatchInterruptOvertakesSend.cfg"),
  tlc(jar, "TaskDispatchInterruptUnknownSend.cfg"),
  tlc(jar, "TaskDispatchForgetUnresolvedAbort.cfg"),
  tlc(jar, "TaskDispatchResendOnCancel.cfg"),
  tlc(jar, "TaskDispatchSharedThread.cfg"),
  tlc(jar, "TaskDispatchWrongLane.cfg"),
]);
if (sound.code !== 0 || !sound.output.includes("No error has been found"))
  fail("the dispatch model failed", sound.output);
if (broken.code === 0 || !broken.output.includes("Invariant AtMostOneSend is violated"))
  fail("removing the quarantine did not fail the check", broken.output);
if (unbound.code === 0 || !unbound.output.includes("Invariant FailedMeansNotTaken is violated"))
  fail("sending before the thread is bound did not fail the check", unbound.output);
if (unchecked.code === 0 || !unchecked.output.includes("Invariant NoSendAfterCancel is violated"))
  fail("sending without a recheck after Cancel did not fail the check", unchecked.output);
if (requeued.code === 0 || !requeued.output.includes("Invariant AtMostOneSend is violated"))
  fail("queueing a held request again after its send did not fail the check", requeued.output);
if (lost.code === 0 || !lost.output.includes("Invariant NoSendAfterCancel is violated"))
  fail("recovering without an acknowledged Cancel did not fail the check", lost.output);
if (overtaken.code === 0 || !overtaken.output.includes("Invariant NoUntrackedRun is violated"))
  fail("an interrupt that overtakes its send did not fail the check", overtaken.output);
if (
  unreconciled.code === 0 ||
  !unreconciled.output.includes("Invariant NoUntrackedRun is violated")
)
  fail("interrupting after an ambiguous send unasked did not fail the check", unreconciled.output);
if (forgotten.code === 0 || !forgotten.output.includes("Invariant NoInterruptLeak is violated"))
  fail("letting go of an ambiguous interrupt did not fail the check", forgotten.output);
if (resent.code === 0 || !resent.output.includes("Invariant NoSendAfterCancel is violated"))
  fail("resending a lost prompt on Cancel did not fail the check", resent.output);
if (shared.code === 0 || !shared.output.includes("Invariant OtherLaneGoesOn is violated"))
  fail("one thread for both lanes did not fail the check", shared.output);
if (crossed.code === 0 || !crossed.output.includes("Invariant FailedMeansNotTaken is violated"))
  fail("recovering by the other lane's thread did not fail the check", crossed.output);
await realTraces();
await laneTraces();
await slotTraces();

process.stdout.write(
  `Task dispatch is handed to the operator at most once (${stateCount(sound.output)} model states). A crash after the claim quarantines the task, or fails it unsent when its thread was never bound and queues it again when it was held, a Cancel that lands first stops the send, a Cancel acknowledged before a crash ends the unsent task at startup, a held task is queued again only when nothing was sent, a Cancel interrupts only after T3 answered the send with proof it took the prompt, an ambiguous interrupt holds the operator until T3 answers it, neither lane stops or recovers the other's task, and removing any of those guards makes the model fail.\n`,
);
