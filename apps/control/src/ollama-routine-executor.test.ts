import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brainRunReceipt, OllamaCloudChildManager } from "@overseer/brain-operator";
import {
  fixtureOllamaCredentials,
  startCompletionsFixture,
} from "@overseer/brain-operator/testing/completions";
import { Ledger } from "./ledger.ts";
import {
  OLLAMA_ROUTINE_SYSTEM_PROMPT,
  ollamaRoutineExecutor,
  type OllamaRoutineInput,
} from "./ollama-routine-executor.ts";
import type { RoutineClaim } from "./routine-runs.ts";
import { currentOwner, type RoutineOwner, routineThreadId } from "./routine-transcripts.ts";

const NOW = Date.UTC(2026, 11, 10, 8);
const MODEL = {
  instanceId: "ollama-cloud",
  model: "gpt-oss:120b",
  options: [{ id: "reasoningEffort", value: "low" }],
};
/** A disposable, synthetic owner-authored prompt. */
const PROMPT = "List three generic stretching exercises for a desk break.";
const INPUT: OllamaRoutineInput = { prompt: PROMPT, model: "gpt-oss:120b", effort: "low" };

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.toReversed()) await cleanup();
  cleanups = [];
});

async function until(done: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("condition timeout");
    await Bun.sleep(5);
  }
}

/** A process on this host that has exited. */
async function goneOwner(self: RoutineOwner): Promise<RoutineOwner> {
  const exited = Bun.spawn([process.execPath, "--eval", ""]);
  await exited.exited;
  return { ...self, instance: "gone", pid: exited.pid, started: "Thu Jan  1 00:00:00 2026" };
}

/** A fresh ledger with one claimed Ollama routine run, as the clock leaves it. */
async function harness(input: unknown = INPUT) {
  const directory = mkdtempSync(join(tmpdir(), "overseer-ollama-routine-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const fixture = startCompletionsFixture();
  cleanups.push(() => fixture.stop());
  const ledger = new Ledger(join(directory, "ledger.sqlite"));
  cleanups.push(() => ledger.close());
  ledger.reminders.createRoutine(
    {
      title: "Desk break",
      cron: "0 8 * * *",
      timezone: "UTC",
      action: { executor: "ollama", input },
    },
    NOW - 2 * 60 * 60_000,
  );
  ledger.reminders.fireDue(NOW, NOW - 2 * 60 * 60_000);
  const runId = ledger.database
    .query<{ run_id: string }, []>("SELECT run_id FROM routine_executions")
    .get()!.run_id;
  const credentialsFile = await fixtureOllamaCredentials();
  const execution = () =>
    ledger.database
      .query<{ state: string; ref: string | null; error: string | null }, []>(
        "SELECT state, ref, error FROM routine_executions",
      )
      .get()!;
  const pausedBy = () =>
    ledger.database
      .query<{ by: string | null }, []>("SELECT paused_by_run AS by FROM routines")
      .get()!.by;
  /** The executor a daemon with `owner` would build, on its own manager. */
  const parts = (owner: RoutineOwner) => {
    const manager = new OllamaCloudChildManager({
      credentialsFile,
      baseUrl: fixture.baseUrl,
      routineTranscripts: ledger.routineTranscripts.transcripts,
    });
    cleanups.push(() => manager.close());
    const executor = ollamaRoutineExecutor({
      manager,
      model: MODEL,
      database: ledger.database,
      transcripts: ledger.routineTranscripts,
      owner,
    });
    const runner = ledger.reminders.routineRunner({ ollama: executor }, { owner });
    cleanups.push(() => runner.stop());
    return { executor, runner };
  };
  const records = () => ledger.routineTranscripts.records(runId);
  return { fixture, ledger, runId, execution, pausedBy, parts, records };
}

type Harness = Awaited<ReturnType<typeof harness>>;

async function runToEnd(h: Harness) {
  const { runner } = h.parts(currentOwner());
  runner.drain();
  await until(() => ["completed", "failed"].includes(h.execution().state));
}

/** Leaves the run as a daemon that died mid-run would: running under a gone owner. */
async function orphan(h: Harness, keep: (records: ReturnType<Harness["records"]>) => number) {
  const kept = keep(h.records());
  h.ledger.database.exec(`DELETE FROM routine_transcript_entries WHERE sequence > ${kept}`);
  const gone = await goneOwner(currentOwner());
  h.ledger.database
    .query(
      `UPDATE routine_executions SET state = 'running', error = NULL, settled_at = NULL, owner = ?
        WHERE run_id = ?`,
    )
    .run(JSON.stringify(gone), h.runId);
}

const admissionIndex = (records: ReturnType<Harness["records"]>) =>
  records.findIndex((record) => record.kind === "admission") + 1;

describe("scheduled Ollama routine runs", () => {
  test("a claimed run sends the owner's prompt once, only after it is recorded running", async () => {
    const h = await harness();
    const statesAtSend: string[] = [];
    h.fixture.answer(() => {
      statesAtSend.push(h.execution().state);
      return "Neck rolls, shoulder shrugs, wrist circles.";
    });
    await runToEnd(h);
    expect(h.execution()).toEqual({
      state: "completed",
      ref: routineThreadId(h.runId),
      error: null,
    });
    expect(statesAtSend).toEqual(["running"]);
    expect(h.fixture.requests).toHaveLength(1);
    expect(h.fixture.requests[0]).toMatchObject({
      model: "gpt-oss:120b",
      reasoningEffort: "low",
      tools: 0,
      maxTokens: 16_000,
      lastUserText: PROMPT,
    });
    expect(h.fixture.requests[0]!.systemText).toStartWith(OLLAMA_ROUTINE_SYSTEM_PROMPT);
    expect(brainRunReceipt(h.records())).toEqual({
      admitted: [h.runId],
      terminal: { kind: "completed" },
      open: false,
    });
  });

  test("a run fails on absent usage without a second request", async () => {
    const h = await harness();
    h.fixture.end({ usage: false });
    await runToEnd(h);
    expect(h.execution()).toMatchObject({
      state: "failed",
      error: "Routine token usage unavailable",
    });
    expect(h.fixture.requests).toHaveLength(1);
  });

  for (const [label, input, error] of [
    ["another tandem", { ...INPUT, effort: "high" }, "set up for another Ollama tandem"],
    ["no prompt", { ...INPUT, prompt: " " }, "has no prompt"],
    ["an oversized prompt", { ...INPUT, prompt: "x".repeat(4_097) }, "prompt is too long"],
    ["no tandem", { prompt: PROMPT }, "names no tandem"],
  ] as const) {
    test(`a run pinned to ${label} is refused before anything is sent`, async () => {
      const h = await harness(input);
      await runToEnd(h);
      expect(h.execution().state).toBe("failed");
      expect(h.execution().error).toContain(error);
      expect(h.fixture.requests).toHaveLength(0);
      expect(h.records()).toEqual([]);
    });
  }

  for (const [label, state, ref, admitted, error] of [
    ["recorded running under another ref", "running", "routine:other", true, "no longer wanted"],
    ["not recorded running", "starting", null, true, "no longer wanted"],
    ["recorded running but not admitted", "running", null, false, "was not admitted"],
  ] as const) {
    test(`a run ${label} sends nothing`, async () => {
      const h = await harness();
      h.ledger.database
        .query("UPDATE routine_executions SET state = ?, ref = ? WHERE run_id = ?")
        .run(state, ref ?? routineThreadId(h.runId), h.runId);
      const { executor } = h.parts(currentOwner());
      const claim = { runId: h.runId, action: INPUT } as RoutineClaim;
      const { settled } = await executor.start(claim, { admitted: Promise.resolve(admitted) });
      const outcome = await settled;
      expect(outcome.status).toBe("failed");
      expect(outcome.status === "failed" && outcome.error).toContain(error);
      expect(h.fixture.requests).toHaveLength(0);
      expect(brainRunReceipt(h.records()).admitted).toEqual([]);
    });
  }
});

describe("Ollama routine runs across a restart", () => {
  test("a terminal receipt settles the run, and nothing is sent again", async () => {
    const h = await harness();
    await runToEnd(h);
    await orphan(h, (records) => records.length);
    const { runner } = h.parts(currentOwner());
    await runner.reconcile();
    expect(h.execution()).toMatchObject({ state: "completed" });
    expect(h.fixture.requests).toHaveLength(1);
  });

  test("an admitted run with no outcome is interrupted, pauses its routine and is never resent", async () => {
    const h = await harness();
    await runToEnd(h);
    await orphan(h, admissionIndex);
    expect(brainRunReceipt(h.records())).toEqual({ admitted: [h.runId], open: true });
    const { runner } = h.parts(currentOwner());
    await runner.reconcile();
    await runner.reconcile();
    expect(h.execution()).toMatchObject({
      state: "indeterminate",
      error: "The Ollama routine run stopped before it finished; its request may have been sent",
    });
    expect(h.pausedBy()).toBe(h.runId);
    expect(
      h.ledger.database
        .query("SELECT interrupted_at IS NOT NULL AS marked FROM routine_executions")
        .get(),
    ).toEqual({ marked: 1 });
    expect(h.fixture.requests).toHaveLength(1);
  });

  test("a run that stopped before admission fails, since nothing was sent", async () => {
    const h = await harness();
    await runToEnd(h);
    await orphan(h, (records) => admissionIndex(records) - 1);
    const { runner } = h.parts(currentOwner());
    await runner.reconcile();
    expect(h.execution()).toMatchObject({
      state: "failed",
      error: "The Ollama routine run stopped before it was admitted",
    });
    expect(h.pausedBy()).toBeNull();
  });

  test("a possibly live owner's run is left alone", async () => {
    const h = await harness();
    await runToEnd(h);
    await orphan(h, admissionIndex);
    const live = currentOwner();
    h.ledger.database
      .query("UPDATE routine_executions SET owner = ?")
      .run(JSON.stringify({ ...live, instance: "peer" }));
    const { runner } = h.parts(live);
    await runner.reconcile();
    expect(h.execution().state).toBe("running");
    expect(h.fixture.requests).toHaveLength(1);
  });
});
