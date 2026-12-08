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
 * and a sixth, a recovery that ignores a Cancel acknowledged before a crash,
 * must send work she was told was cancelled. The traces below then run those
 * crash states through the real ledger and the real runtime startup gate.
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
} from "../packages/t3-operator/src/index.ts";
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

class CountingManager implements OperatorManagerContract {
  readonly projectId = "/project";
  /** False while T3 Code is down: creating and binding fail as the lazy manager's do. */
  available = true;
  /** How many times the session's thread was created. */
  creates = 0;

  constructor(private readonly operator: CountingOperator) {}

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

function fail(title: string, output: string): never {
  process.stderr.write(`${title}\n${output}\n`);
  process.exit(1);
}

const jar = await tlaJar();
const [sound, broken, unbound, unchecked, requeued, lost] = await Promise.all([
  tlc(jar, "TaskDispatch.cfg"),
  tlc(jar, "TaskDispatchBroken.cfg"),
  tlc(jar, "TaskDispatchSendBeforeBind.cfg"),
  tlc(jar, "TaskDispatchNoRecheck.cfg"),
  tlc(jar, "TaskDispatchRequeueAfterSend.cfg"),
  tlc(jar, "TaskDispatchCancelLost.cfg"),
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
await realTraces();

process.stdout.write(
  `Task dispatch is handed to the operator at most once (${stateCount(sound.output)} model states). A crash after the claim quarantines the task, or fails it unsent when its thread was never bound and queues it again when it was held, a Cancel that lands first stops the send, a Cancel acknowledged before a crash ends the unsent task at startup, a held task is queued again only when nothing was sent, and removing any of those guards makes the model fail.\n`,
);
