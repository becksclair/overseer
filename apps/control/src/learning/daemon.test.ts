import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stoppedClock } from "@overseer/test-support/clock";
import { until } from "@overseer/test-support";
import { BRAIN_PROVIDER } from "@overseer/brain-operator";
import { task } from "../brain-driver-fixture.ts";
import { Ledger } from "../ledger.ts";
import { scheduleLearning, seedEvidence } from "../learning-executor-fixture.ts";
import { LEARNING_EXECUTOR, type LearningExecutorOptions } from "../learning-executor.ts";
import { currentOwner } from "../routine-transcripts.ts";
import { startBoundSession } from "../test-support.ts";
import { bindBrainEvidence } from "./brain-evidence.ts";
import { health, ownerId, results, sessionId, voice } from "./brain-test-fixture.ts";
import { configureDaemonLearning, daemonLearningExecutors } from "./daemon.ts";
import { findProceduresToolName, readProcedureToolName } from "./discovery.ts";
import { reviewBrainTask } from "./native-review.ts";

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
        throw new Error("Legacy routine should not have started");
      },
      async discard() {
        calls.push("discard");
      },
    },
  };
}

async function seedConfirmedBrainTask(ledger: Ledger, instruction: string, tools: string[]) {
  ledger.operatorDriver = "brain";
  const connectionEpoch = startBoundSession(ledger, sessionId, "openai", "desktop", {
    voiceSessionId: sessionId,
    threadGeneration: 1,
    contextEpoch: 1,
    opencodeSessionId: `${sessionId}/1`,
    directory: "brain",
    agent: "brain",
    providerId: "codex",
    modelId: "gpt-synthetic",
    variant: "[]",
  });
  const dispatchId = "synthetic-command-1";
  const command = task(sessionId, connectionEpoch, dispatchId, instruction);
  const base = { source: "operator", ingestionPolicy: "eligible" } as const;
  ledger.commitCommand(command, () => [
    {
      ...base,
      type: "TaskAccepted",
      eventId: `accepted:${dispatchId}`,
      taskId: command.taskId,
      payload: {},
    },
  ]);
  const binding = bindBrainEvidence(
    ledger.database,
    {
      sessionId,
      dispatchId,
      connectionEpoch,
      taskId: command.taskId,
      ownerId,
      threadGeneration: 1,
      contextEpoch: 1,
    },
    {
      tools: [],
      async invoke(name) {
        return results[name];
      },
    },
    () => true,
  );
  for (const [index, name] of tools.entries()) {
    const itemId = `synthetic-call-${index}`;
    ledger.appendTaskEvent(dispatchId, {
      ...base,
      type: "TaskProgress",
      eventId: `${dispatchId}:${index}`,
      payload: { message: name, itemId },
    });
    await binding.invoke(name, {}, { toolCallId: itemId });
  }
  ledger.appendTaskEvent(dispatchId, {
    ...base,
    type: "TaskCompleted",
    eventId: `terminal:${dispatchId}`,
    payload: { summary: "synthetic summary" },
  });
  return { dispatchId, sessionId, ownerId, threadGeneration: 1 };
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

test("productionOwner: true wires production paths identically across discovery, nativeLearning, and executor", () => {
  const home = tempDir("overseer-home-");
  const appLedger = join(home, "Library", "Application Support", "Overseer", "overseer.sqlite");
  const customWorkspace = join(home, "custom-operator");
  const customState = join(home, "custom-state", "reviewed.sqlite");
  const shutdown = new AbortController();
  const errors: string[] = [];

  const config = configureDaemonLearning({
    env: {
      OVERSEER_T3_WORKSPACE: customWorkspace,
      OVERSEER_LEARNING_STATE: customState,
    },
    productionOwner: true,
    runtimeLedgerPath: appLedger,
    signal: shutdown.signal,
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
    ledgerPath: appLedger,
    statePath: customState,
  });
  expect(config.nativeLearning).toEqual({
    paths: config.paths,
    signal: shutdown.signal,
  });
  expect(config.procedureDiscovery).toBeDefined();
});

test("dev profile isolates workspace and checkpoint, ignores production env, and creates workspace on first review", async () => {
  const home = tempDir("overseer-home-");
  const devRoot = tempDir("overseer-dev-");
  const prodWorkspace = join(home, ".overseer", "operator");
  const prodState = join(prodWorkspace, ".overseer-learning", "reviewed.sqlite");
  const profileBase = join(devRoot, "profiles");
  const devLedgerPath = join(devRoot, "dev-overseer.sqlite");
  const ledger = new Ledger(devLedgerPath);
  ledgers.push(ledger);

  const shutdown = new AbortController();
  const config = configureDaemonLearning({
    env: {
      OVERSEER_LEARNING_PROFILE: "dev-wiring",
      OVERSEER_LEARNING_PROFILE_ROOT: profileBase,
      OVERSEER_T3_WORKSPACE: prodWorkspace,
      OVERSEER_LEARNING_STATE: prodState,
    },
    productionOwner: false,
    runtimeLedgerPath: devLedgerPath,
    signal: shutdown.signal,
    homeDirectory: home,
  });

  expect(config.enabled).toBe(true);
  if (!config.enabled) throw new Error("Expected enabled config");
  expect(config.library.isolated).toBe(true);
  expect(config.paths).toEqual({
    workspace: join(profileBase, "dev-wiring", "workspace"),
    ledgerPath: devLedgerPath,
    statePath: join(
      profileBase,
      "dev-wiring",
      "workspace",
      ".overseer-learning",
      "reviewed.sqlite",
    ),
  });
  // Startup is non-mutating: the isolated workspace is created on demand by the first review.
  expect(existsSync(config.paths.workspace)).toBe(false);

  // Seed one confirmed Brain task in the dev ledger and run the first review.
  const seeded = await seedConfirmedBrainTask(
    ledger,
    "Check the saved session voice and daemon health",
    [voice, health],
  );
  const review = await reviewBrainTask(
    config.nativeLearning.paths,
    {
      kind: "explicit",
      sessionId: seeded.sessionId,
      ownerId: seeded.ownerId,
      threadGeneration: seeded.threadGeneration,
    },
    () => !config.nativeLearning.signal.aborted,
  );
  expect(review.status).toBe("saved");
  expect(existsSync(config.paths.workspace)).toBe(true);
  expect(existsSync(config.paths.statePath)).toBe(true);
  expect(existsSync(prodWorkspace)).toBe(false);

  // procedureDiscovery reads from the exact same isolated workspace.
  const binding = config.procedureDiscovery.bind(() => true);
  const found = (await binding.invoke(
    findProceduresToolName,
    { task: "check saved session voice and daemon health" },
    { toolCallId: "find-1" },
  )) as { kind: string; data?: { procedures: Array<{ name: string }> } };
  expect(found.kind).toBe("untrusted");
  expect(found.data?.procedures.map((item) => item.name)).toEqual([
    "check-daemon-health-and-session-voice",
  ]);
  const read = (await binding.invoke(
    readProcedureToolName,
    { name: "check-daemon-health-and-session-voice" },
    { toolCallId: "read-1" },
  )) as { kind: string; data?: { procedure: string } };
  expect(read.kind).toBe("untrusted");
  expect(read.data?.procedure).toContain("get_session_voice");
  expect(read.data?.procedure).toContain("get_daemon_health");
});

test("disabled profile disables discovery, nativeLearning, and learning executor so legacy review cannot run", async () => {
  const home = tempDir("overseer-home-");
  const appLedger = join(home, "Library", "Application Support", "Overseer", "overseer.sqlite");
  const dbPath = join(tempDir("overseer-db-"), "runner.sqlite");
  const ledger = new Ledger(dbPath);
  ledgers.push(ledger);
  seedEvidence(ledger);
  const runId = scheduleLearning(ledger, 1);
  const shutdown = new AbortController();

  // Dev daemon pointed at a production ledger disables learning cleanly without fallback.
  const disabledByLedger = configureDaemonLearning({
    env: {},
    productionOwner: false,
    runtimeLedgerPath: appLedger,
    signal: shutdown.signal,
    homeDirectory: home,
  });
  expect(disabledByLedger).toMatchObject({
    enabled: false,
    paths: null,
    offersProcedures: false,
    procedureDiscovery: undefined,
    nativeLearning: undefined,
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

  // Even with eligible legacy T3 evidence and a claimed learning run, the runner settles it as
  // missing executor without invoking any native or legacy review.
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
      signal: new AbortController().signal,
      homeDirectory: home,
      onError: (message) => errors.push(message),
    });
    expect(config.enabled).toBe(false);
    expect(config.offersProcedures).toBe(false);
    expect(config.procedureDiscovery).toBeUndefined();
    expect(config.nativeLearning).toBeUndefined();
    expect(errors).toHaveLength(1);
    for (const token of entry.secretTokens) {
      expect(errors[0]!).not.toContain(token);
      if (!config.enabled) expect(config.disabledReason).not.toContain(token);
    }
  }
});

test("scheduled executor creates an absent isolated workspace on demand and honors daemon shutdown abort", async () => {
  // However long the machine takes, the review is no closer to its time limit.
  using _ = stoppedClock();
  const home = tempDir("overseer-home-");
  const devRoot = tempDir("overseer-dev-");
  const devLedgerPath = join(devRoot, "dev.sqlite");
  const profileBase = join(devRoot, "profiles");
  const ledger = new Ledger(devLedgerPath);
  ledgers.push(ledger);
  await seedConfirmedBrainTask(ledger, "Check the saved session voice and daemon health", [
    voice,
    health,
  ]);
  const runId = scheduleLearning(ledger, 1);

  const shutdown = new AbortController();
  const config = configureDaemonLearning({
    env: {
      OVERSEER_LEARNING_PROFILE: "sched-test",
      OVERSEER_LEARNING_PROFILE_ROOT: profileBase,
    },
    productionOwner: false,
    runtimeLedgerPath: devLedgerPath,
    signal: shutdown.signal,
    homeDirectory: home,
  });
  expect(config.enabled).toBe(true);
  if (!config.enabled) throw new Error("Expected enabled config");
  expect(existsSync(config.paths.workspace)).toBe(false);

  const { brain, calls } = unusedBrain();
  const owner = currentOwner();
  const executors = daemonLearningExecutors(config, {
    brain,
    model: { instanceId: BRAIN_PROVIDER, model: "gpt-6.1-terra", options: [] },
    database: ledger.database,
    transcripts: ledger.routineTranscripts,
    owner,
  });

  // First scheduled run creates the isolated workspace on demand and saves the procedure locally.
  const runner = ledger.reminders.routineRunner(executors, { owner });
  runner.drain();
  expect(await waitForSettled(ledger, runId)).toEqual({ state: "completed", error: null });
  await runner.stop();
  expect(calls).toEqual([]);
  expect(
    existsSync(
      join(config.paths.workspace, ".agents/skills/check-daemon-health-and-session-voice/SKILL.md"),
    ),
  ).toBe(true);

  // Aborting the shared daemon shutdown signal stops a new run cleanly before work begins.
  const abortLedgerPath = join(devRoot, "dev-abort.sqlite");
  const abortLedger = new Ledger(abortLedgerPath);
  ledgers.push(abortLedger);
  await seedConfirmedBrainTask(abortLedger, "Check the saved session voice and daemon health", [
    voice,
    health,
  ]);
  const abortRunId = scheduleLearning(abortLedger, 1);
  const abortController = new AbortController();
  const abortConfig = configureDaemonLearning({
    env: {
      OVERSEER_LEARNING_PROFILE: "sched-abort",
      OVERSEER_LEARNING_PROFILE_ROOT: profileBase,
    },
    productionOwner: false,
    runtimeLedgerPath: abortLedgerPath,
    signal: abortController.signal,
    homeDirectory: home,
  });
  expect(abortConfig.enabled).toBe(true);
  if (!abortConfig.enabled) throw new Error("Expected enabled config");
  abortController.abort();

  const abortExecutors = daemonLearningExecutors(abortConfig, {
    brain,
    model: { instanceId: BRAIN_PROVIDER, model: "gpt-6.1-terra", options: [] },
    database: abortLedger.database,
    transcripts: abortLedger.routineTranscripts,
    owner,
  });
  const abortRunner = abortLedger.reminders.routineRunner(abortExecutors, { owner });
  abortRunner.drain();
  expect(await waitForSettled(abortLedger, abortRunId)).toEqual({
    state: "failed",
    error: "The learning run is no longer active",
  });
  await abortRunner.stop();
  expect(calls).toEqual([]);
  expect(existsSync(abortConfig.paths.workspace)).toBe(false);
});
