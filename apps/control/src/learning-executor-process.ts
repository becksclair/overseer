/**
 * A daemon process for scheduled learning tests that need separate OS processes: `run` starts the
 * claimed run and reports as it starts, runs and settles; `recover` boots beside it, and
 * `reconcile` reconciles once.
 * Each line on stdout is one JSON report. With `LEARNING_HOLD_START`, `run` holds the start's answer,
 * and with `LEARNING_HOLD_RUN` the admitted run's first tool call, until the test writes a line to
 * stdin. With `LEARNING_CRASH_BEFORE_RECEIPT` set to the name of a skill the run creates, the
 * process dies once that skill is published, before its record is acknowledged. Test support only;
 * the daemon never imports it.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { learningParts, type LearningPaths } from "./learning-executor-fixture.ts";
import type { RoutineExecutor } from "./routine-runs.ts";
import { currentOwner } from "./routine-transcripts.ts";

const paths = JSON.parse(process.env.LEARNING_PATHS!) as LearningPaths;
const mode = process.argv[2];

const crashAfter = process.env.LEARNING_CRASH_BEFORE_RECEIPT;
if (crashAfter) {
  // The first review state transaction once the named skill is published is the record's
  // acknowledgement. Dying there leaves the write without its receipt.
  const published = join(paths.workspace, ".agents/skills", crashAfter, "SKILL.md");
  const transaction = Database.prototype.transaction;
  Database.prototype.transaction = function (this: Database, ...args) {
    if (this.filename === paths.state && existsSync(published))
      process.kill(process.pid, "SIGKILL");
    return transaction.apply(this, args);
  } as typeof transaction;
}

const ledger = new Ledger(paths.ledger);
const owner = currentOwner();
const began = Date.now();
/** A timestamped diagnostic on stderr, which the test shows when this process fails. */
const trace = (message: string, detail?: unknown) =>
  console.error(
    `[${mode} ${process.pid} +${Date.now() - began}ms] ${message}`,
    ...(detail === undefined ? [] : [detail]),
  );

/** Resolves on the test's first stdin line, so a hold lasts exactly as long as the test needs. */
let release: Promise<void> | undefined;
function released(): Promise<void> {
  return (release ??= (async () => {
    const reader = Bun.stdin.stream().getReader();
    const timeout = setTimeout(() => {
      trace("timed out waiting for the test to release its hold");
      process.exit(1);
    }, 20_000);
    await reader.read();
    clearTimeout(timeout);
    reader.releaseLock();
  })());
}

const { manager, executor: learning } = learningParts(ledger, paths, owner, {
  ...(process.env.LEARNING_PROMPT && { prompt: process.env.LEARNING_PROMPT }),
  serveFirst: true,
  ...(process.env.LEARNING_HOLD_RUN && { beforeTool: released }),
});

// The runner records running only after the start answers, and admission then lets the run finish
// at once. Its outcome is passed on only after this process has seen it running, so `run` always
// reports that state however slowly it polls.
const { promise: sawRunning, resolve: seeRunning } = Promise.withResolvers<void>();
// Traces each start's answer, so a run that never records running shows how far it got.
const executor: RoutineExecutor = {
  async start(claim, run) {
    trace("executor start");
    try {
      const started = await learning.start(claim, run);
      if (process.env.LEARNING_HOLD_START) await released();
      trace("executor start returned");
      return {
        ...started,
        settled: started.settled.then((outcome) => sawRunning.then(() => outcome)),
      };
    } catch (error) {
      trace("executor start threw", error);
      throw error;
    }
  },
  reconcile: (claim, ref, runOwner) => learning.reconcile(claim, ref, runOwner),
};
// The runner reports what it cannot record, such as a failed write, only here.
const runner = ledger.reminders.routineRunner(
  { learning: executor },
  { owner, onError: (error) => trace("runner error", error) },
);
const execution = ledger.database.query(
  "SELECT run_id, state, ref, owner, error, claimed_at, started_at, settled_at FROM routine_executions",
);
const read = ledger.database.query<{ state: string; pausedBy: string | null }, []>(`
  SELECT e.state, r.paused_by_run AS pausedBy
  FROM routine_executions e JOIN routines r USING (routine_id)
`);
const report = (event: string) =>
  console.log(
    JSON.stringify({
      event,
      pid: process.pid,
      ...read.get(),
      notices: ledger.reminders.unacknowledged().length,
    }),
  );

async function until(label: string, done: () => boolean) {
  const deadline = Date.now() + 20_000;
  while (!done()) {
    if (Date.now() > deadline) {
      trace(`timed out waiting for ${label} at ${Date.now()} (began ${began})`, execution.all());
      throw new Error(`condition timeout: ${label}`);
    }
    await Bun.sleep(5);
  }
}

if (mode === "run") {
  runner.drain();
  report("starting");
  await until("running", () => read.get()!.state === "running");
  seeRunning();
  report("running");
  await until("settled", () => read.get()!.state !== "running");
  report("settled");
} else if (mode === "recover") {
  // A daemon booting beside this one: recovery, then its first reconcile, as at startup.
  runner.recover();
  await runner.stop();
  report("recovered");
} else if (mode === "reconcile") {
  await runner.reconcile();
  report("reconciled");
} else throw new Error(`Unknown mode ${mode}`);

await runner.stop();
await manager.close();
ledger.close();
