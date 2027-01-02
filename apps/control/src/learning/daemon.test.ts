import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { BRAIN_PROVIDER } from "@overseer/brain-operator";
import { Ledger } from "../ledger.ts";
import { scheduleLearning, seedWork } from "../learning-executor-fixture.ts";
import { LEARNING_EXECUTOR, type LearningExecutorOptions } from "../learning-executor.ts";
import { currentOwner } from "../routine-transcripts.ts";
import { configureDaemonLearning, daemonLearningExecutors } from "./daemon.ts";

const directories: string[] = [];
const ledgers: Ledger[] = [];

afterEach(() => {
  for (const ledger of ledgers.splice(0)) ledger.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function tempDir(prefix = "overseer-learn-daemon-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

function unusedBrain(): {
  brain: LearningExecutorOptions["brain"];
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    brain: {
      async catalog() {
        calls.push("catalog");
        return { providers: [] };
      },
      async createRoutine() {
        calls.push("createRoutine");
        throw new Error("No review should have started");
      },
      async discard() {
        calls.push("discard");
      },
    },
  };
}

function waitForSettled(ledger: Ledger, runId: string) {
  return until(() => {
    const row = ledger.database
      .query<{ state: string; error: string | null }, [string]>(
        "SELECT state, error FROM routine_executions WHERE run_id = ?",
      )
      .get(runId);
    return row && (row.state === "completed" || row.state === "failed") && row;
  }, `routine run ${runId} to settle`);
}

test("productionOwner: true uses the production paths", () => {
  const home = tempDir("overseer-home-");
  const appLedger = join(home, "Library", "Application Support", "Overseer", "overseer.sqlite");
  const customWorkspace = join(home, "custom-operator");
  const customState = join(home, "custom-state", "reviewed.sqlite");
  const errors: string[] = [];

  const config = configureDaemonLearning({
    env: {
      OVERSEER_T3_WORKSPACE: customWorkspace,
      OVERSEER_LEARNING_STATE: customState,
    },
    productionOwner: true,
    runtimeLedgerPath: appLedger,
    homeDirectory: home,
    onError: (message) => errors.push(message),
  });

  expect(errors).toEqual([]);
  expect(config.enabled).toBe(true);
  if (!config.enabled) throw new Error("Expected enabled config");
  expect(config.offersProcedures).toBe(true);
  expect(config.library.isolated).toBe(false);
  expect(config.paths).toEqual({
    workspace: customWorkspace,
    statePath: customState,
  });
  expect(config.procedureDiscovery).toBeDefined();
});

test("dev profile isolates workspace and state, and ignores production env", () => {
  const home = tempDir("overseer-home-");
  const devRoot = tempDir("overseer-dev-");
  const prodWorkspace = join(home, ".overseer", "operator");
  const prodState = join(prodWorkspace, ".overseer-learning", "reviewed.sqlite");
  const profileBase = join(devRoot, "profiles");
  const devLedgerPath = join(devRoot, "dev-overseer.sqlite");
  const config = configureDaemonLearning({
    env: {
      OVERSEER_LEARNING_PROFILE: "dev-wiring",
      OVERSEER_LEARNING_PROFILE_ROOT: profileBase,
      OVERSEER_T3_WORKSPACE: prodWorkspace,
      OVERSEER_LEARNING_STATE: prodState,
    },
    productionOwner: false,
    runtimeLedgerPath: devLedgerPath,
    homeDirectory: home,
  });

  expect(config.enabled).toBe(true);
  if (!config.enabled) throw new Error("Expected enabled config");
  expect(config.library.isolated).toBe(true);
  expect(config.paths).toEqual({
    workspace: join(profileBase, "dev-wiring", "workspace"),
    statePath: join(
      profileBase,
      "dev-wiring",
      "workspace",
      ".overseer-learning",
      "reviewed.sqlite",
    ),
  });
});

test("disabled profile disables discovery and the review", async () => {
  const home = tempDir("overseer-home-");
  const appLedger = join(home, "Library", "Application Support", "Overseer", "overseer.sqlite");
  const dbPath = join(tempDir("overseer-db-"), "runner.sqlite");
  const ledger = new Ledger(dbPath);
  ledgers.push(ledger);
  seedWork(ledger);
  const runId = scheduleLearning(ledger);

  // Dev daemon pointed at a production ledger disables learning cleanly without fallback.
  const disabledByLedger = configureDaemonLearning({
    env: {},
    productionOwner: false,
    runtimeLedgerPath: appLedger,
    homeDirectory: home,
  });
  expect(disabledByLedger).toMatchObject({
    enabled: false,
    paths: null,
    offersProcedures: false,
    procedureDiscovery: undefined,
  });

  const { brain, calls } = unusedBrain();
  const executors = daemonLearningExecutors(disabledByLedger, {
    brain,
    model: { instanceId: BRAIN_PROVIDER, model: "gpt-6.1-terra", options: [] },
    database: ledger.database,
    transcripts: ledger.routineTranscripts,
    owner: currentOwner(),
  });
  expect(executors).toEqual({});
  expect(LEARNING_EXECUTOR in executors).toBe(false);

  // A run that was claimed all the same fails for want of an executor.
  const runner = ledger.reminders.routineRunner(executors, { owner: currentOwner() });
  runner.drain();
  const row = await waitForSettled(ledger, runId);
  await runner.stop();
  expect(calls).toEqual([]);
  expect(row).toEqual({ state: "failed", error: `No executor named ${LEARNING_EXECUTOR}` });
});

test("invalid config or symlink escape fails closed with safe messages that expose no paths or settings", () => {
  const home = tempDir("overseer-home-");
  const work = tempDir("overseer-work-");
  const devLedger = join(work, "dev.sqlite");
  const prodWorkspace = join(home, ".overseer", "operator");
  mkdirSync(prodWorkspace, { recursive: true });

  const escapedBase = join(work, "profiles");
  mkdirSync(join(escapedBase, "secret-profile"), { recursive: true });
  symlinkSync(prodWorkspace, join(escapedBase, "secret-profile", "workspace"));

  const cases: Array<{ env: NodeJS.ProcessEnv; secretTokens: string[] }> = [
    {
      env: { OVERSEER_LEARNING_PROFILE: "production" },
      secretTokens: ["OVERSEER_LEARNING_PROFILE", home, devLedger],
    },
    {
      env: {
        OVERSEER_LEARNING_PROFILE: "secret-profile",
        OVERSEER_LEARNING_PROFILE_ROOT: "./relative-secret-root",
      },
      secretTokens: ["secret-profile", "relative-secret-root", "OVERSEER_LEARNING_PROFILE_ROOT"],
    },
    {
      env: {
        OVERSEER_LEARNING_PROFILE: "secret-profile",
        OVERSEER_LEARNING_PROFILE_ROOT: escapedBase,
      },
      secretTokens: ["secret-profile", escapedBase, prodWorkspace],
    },
  ];

  for (const entry of cases) {
    const errors: string[] = [];
    const config = configureDaemonLearning({
      env: entry.env,
      productionOwner: false,
      runtimeLedgerPath: devLedger,
      homeDirectory: home,
      onError: (message) => errors.push(message),
    });
    expect(config.enabled).toBe(false);
    expect(config.offersProcedures).toBe(false);
    expect(config.procedureDiscovery).toBeUndefined();
    expect(errors).toHaveLength(1);
    for (const token of entry.secretTokens) {
      expect(errors[0]!).not.toContain(token);
      if (!config.enabled) expect(config.disabledReason).not.toContain(token);
    }
  }
});
