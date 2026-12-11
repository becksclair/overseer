/**
 * A daemon process for scheduled learning tests that need separate OS processes: `run` starts the
 * claimed run and reports as it starts, runs and settles; `recover` boots beside it, and
 * `reconcile` reconciles once.
 * Each line on stdout is one JSON report. Test support only; the daemon never imports it.
 */
import { Database } from "bun:sqlite";
import { Ledger } from "./ledger.ts";
import { learningParts, type LearningPaths } from "./learning-executor-fixture.ts";
import { currentOwner } from "./routine-transcripts.ts";

const paths = JSON.parse(process.env.LEARNING_PATHS!) as LearningPaths;
const mode = process.argv[2];

if (process.env.LEARNING_CRASH_BEFORE_RECEIPT) {
  // The review state's only transaction is a record's acknowledgement, which a skill write makes
  // after publishing the skill. Dying there leaves the write without its receipt.
  const transaction = Database.prototype.transaction;
  Database.prototype.transaction = function (this: Database, ...args) {
    if (this.filename === paths.state) process.kill(process.pid, "SIGKILL");
    return transaction.apply(this, args);
  } as typeof transaction;
}

const ledger = new Ledger(paths.ledger);
const owner = currentOwner();
const { manager, executor } = learningParts(ledger, paths, owner, {
  ...(process.env.LEARNING_PROMPT && { prompt: process.env.LEARNING_PROMPT }),
  serveFirst: true,
  ...(process.env.LEARNING_HOLD_START_MS && {
    holdStartMs: Number(process.env.LEARNING_HOLD_START_MS),
  }),
});
const runner = ledger.reminders.routineRunner({ learning: executor }, { owner });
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

async function until(done: () => boolean) {
  const deadline = Date.now() + 20_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("condition timeout");
    await Bun.sleep(5);
  }
}

if (mode === "run") {
  runner.drain();
  report("starting");
  await until(() => read.get()!.state === "running");
  report("running");
  await until(() => read.get()!.state !== "running");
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
