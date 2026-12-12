import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brainRunReceipt } from "@overseer/brain-operator";
import {
  fixtureOllamaCredentials,
  startCompletionsFixture,
} from "@overseer/brain-operator/testing/completions";
import { Ledger } from "./ledger.ts";
import { OLLAMA_ROUTINE_SYSTEM_PROMPT } from "./ollama-routine-executor.ts";
import { routineThreadId } from "./routine-transcripts.ts";

// The flags scripts/build-mac-app.ts compiles overseerd with.
const COMPILE_FLAGS = [
  "--no-env-file",
  "build",
  "--compile",
  "--env=disable",
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
];
const NOW = Date.UTC(2026, 11, 10, 8);
/** A disposable, synthetic owner-authored prompt. */
const PROMPT = "List three generic stretching exercises for a desk break.";

// One binary of about 90 MB for the file, laid out as overseerd ships beside its personas, in its
// own directory and removed with it.
const work = await mkdtemp(join(tmpdir(), "overseer-ollama-routine-compiled-"));
const binary = join(work, "Contents/Helpers/ollama-routine-smoke");
beforeAll(async () => {
  await cp(
    join(import.meta.dir, "../../../packages/personas/personas"),
    join(work, "Contents/Resources/overseerd/personas"),
    { recursive: true },
  );
  const compiled = Bun.spawnSync([
    process.execPath,
    ...COMPILE_FLAGS,
    "--outfile",
    binary,
    join(import.meta.dir, "ollama-routine-compiled-smoke.ts"),
  ]);
  expect(compiled.stderr.toString()).not.toContain("error:");
  expect(compiled.exitCode).toBe(0);
}, 120_000);
afterAll(() => rm(work, { recursive: true, force: true }));

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.toReversed()) await cleanup();
  cleanups = [];
});

/** A fresh ledger with one claimed glm-5.3 routine run, and the fixture it may reach. */
async function harness() {
  const directory = await mkdtemp(join(work, "run-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const fixture = startCompletionsFixture();
  cleanups.push(() => fixture.stop());
  const path = join(directory, "ledger.sqlite");
  const ledger = new Ledger(path);
  ledger.reminders.createRoutine(
    {
      title: "Desk break",
      cron: "0 8 * * *",
      timezone: "UTC",
      action: { executor: "ollama", input: { prompt: PROMPT, model: "glm-5.3", effort: "high" } },
    },
    NOW - 2 * 60 * 60_000,
  );
  ledger.reminders.fireDue(NOW, NOW - 2 * 60 * 60_000);
  const runId = ledger.database
    .query<{ run_id: string }, []>("SELECT run_id FROM routine_executions")
    .get()!.run_id;
  ledger.close();
  const credentialsFile = await fixtureOllamaCredentials();

  /** What the ledger holds once no binary has it open. */
  const read = () => {
    const reopened = new Ledger(path);
    try {
      return {
        execution: reopened.database
          .query<{ state: string; ref: string | null; error: string | null }, []>(
            "SELECT state, ref, error FROM routine_executions",
          )
          .get()!,
        pausedBy: reopened.database
          .query<{ by: string | null }, []>("SELECT paused_by_run AS by FROM routines")
          .get()!.by,
        receipt: brainRunReceipt(reopened.routineTranscripts.records(runId)),
      };
    } finally {
      reopened.close();
    }
  };

  /** Starts the binary in `mode` in the run's directory, with nothing else in its environment. */
  const start = (mode: "run" | "reconcile", withKey = true) =>
    Bun.spawn([binary, mode], {
      cwd: directory,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: directory,
        ROUTINE_LEDGER: path,
        OLLAMA_BASE_URL: fixture.baseUrl,
        // An ambient key is never used: the run reads only its own file.
        OLLAMA_API_KEY: "ambient",
        ...(withKey && { OLLAMA_CREDENTIALS: credentialsFile }),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
  const finish = async (child: ReturnType<typeof start>) => {
    const killer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    clearTimeout(killer);
    expect(stderr).toBe("");
    expect(status).toBe(0);
    return JSON.parse(
      stdout
        .split("\n")
        .find((line) => line.startsWith("RESULT "))!
        .slice(7),
    ) as { state: string; error: string | null };
  };
  const run = (mode: "run" | "reconcile", withKey = true) => finish(start(mode, withKey));
  return { fixture, runId, read, start, run };
}

test("the compiled routine runner sends one capped toolless request and keeps its receipt", async () => {
  const h = await harness();
  expect(await h.run("run")).toEqual({ state: "completed", error: null });

  expect(h.fixture.requests).toHaveLength(1);
  expect(h.fixture.requests[0]).toMatchObject({
    model: "glm-5.3",
    reasoningEffort: "high",
    authorization: "Bearer fixture-ollama-key",
    tools: 0,
    maxTokens: 16_000,
    lastUserText: PROMPT,
  });
  expect(h.fixture.requests[0]!.systemText).toStartWith(OLLAMA_ROUTINE_SYSTEM_PROMPT);
  expect(h.read()).toEqual({
    execution: { state: "completed", ref: routineThreadId(h.runId), error: null },
    pausedBy: null,
    receipt: { admitted: [h.runId], terminal: { kind: "completed" }, open: false },
  });

  // A later boot reconciles from the receipt and sends nothing.
  expect(await h.run("reconcile")).toMatchObject({ state: "completed" });
  expect(h.fixture.requests).toHaveLength(1);
}, 60_000);

test("the compiled routine runner sends nothing without its own key", async () => {
  const h = await harness();
  const result = await h.run("run", false);
  expect(result.state).toBe("failed");
  expect(h.fixture.requests).toHaveLength(0);
  expect(h.read().receipt.admitted).toEqual([]);
}, 60_000);

test("a compiled run killed mid-request is recovered as indeterminate and never resent", async () => {
  const h = await harness();
  // Paced so the run is still streaming when it is killed.
  h.fixture.pace(1_000);
  const arrived = h.fixture.nextRequest();
  const child = h.start("run");
  await Promise.race([arrived, child.exited]);
  expect(h.fixture.requests).toHaveLength(1);
  child.kill("SIGKILL");
  await child.exited;
  expect(h.read()).toMatchObject({
    execution: { state: "running" },
    receipt: { admitted: [h.runId], open: true },
  });

  expect(await h.run("reconcile")).toEqual({
    state: "indeterminate",
    error: "The Ollama routine run stopped before it finished; its request may have been sent",
  });
  expect(h.read().pausedBy).toBe(h.runId);

  // Draining again claims nothing new and resends nothing.
  expect(await h.run("run")).toMatchObject({ state: "indeterminate" });
  expect(h.fixture.requests).toHaveLength(1);
}, 60_000);
