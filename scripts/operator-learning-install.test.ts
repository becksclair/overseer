import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, type EventDraft } from "../apps/control/src/ledger.ts";
import { startBoundSession } from "../apps/control/src/test-support.ts";
import { createT3OperatorManager } from "../apps/control/src/t3-operator-manager.ts";
import { installOperatorLearning } from "./operator-learning-install.ts";

let directory: string;
let workspace: string;
let credentialPath: string;
let server: ReturnType<typeof Bun.serve>;
const sourceRef = "t3:run-1:completed:completed";
const calls: string[] = [];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "overseer-learning-install-"));
  workspace = join(directory, "operator workspace");
  credentialPath = join(directory, "credential.json");
  calls.length = 0;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { id, method, params } = await request.json();
      if (id === undefined) return new Response(null, { status: 202 });
      let result = {};
      if (method === "tools/call") {
        calls.push(params.name);
        const args = params.arguments;
        if (params.name === "t3_project_read" && args.projectId === "project") {
          result = { structuredContent: { id: "project", workspaceRoot: workspace } };
        } else if (params.name === "t3_project_list") {
          result = { structuredContent: { projects: [], nextCursor: null } };
        } else if (params.name === "t3_project_create") {
          result = { structuredContent: { projectId: "project" } };
        } else if (
          params.name === "t3_thread_read" &&
          args.threadId === "thread" &&
          args.view === "activity"
        ) {
          result = {
            structuredContent: {
              thread: {
                threadId: "thread",
                projectId: "project",
                archived: false,
                parentThreadId: null,
              },
              items: [
                {
                  itemId: "action",
                  sourceThreadId: "thread",
                  runId: "run-1",
                  visibility: "local",
                  type: "command_execution",
                  status: "completed",
                  text: "private shell command",
                },
              ],
              hasMore: false,
              nextPosition: null,
            },
          };
        } else return new Response("Unexpected tool call", { status: 400 });
      }
      return Response.json(
        { jsonrpc: "2.0", id, result },
        { headers: { "mcp-session-id": "test" } },
      );
    },
  });
  await writeFile(
    credentialPath,
    JSON.stringify({
      origin: server.url.origin,
      clientId: "fixture",
      accessToken: "fixture",
      expiresAt: Date.now() + 60_000,
    }),
  );
});

afterEach(async () => {
  await server.stop(true);
  await rm(directory, { recursive: true, force: true });
});

test("new project startup installs learning and music skills alongside project instructions", async () => {
  await createT3OperatorManager({ credentialPath, workspaceRoot: workspace });
  expect(calls).toEqual(["t3_project_list", "t3_project_create"]);
  expect(await Bun.file(join(workspace, "AGENTS.md")).text()).toContain("# Overseer operator");
  for (const name of ["kate-learn", "music-playback"])
    expect(await Bun.file(join(workspace, ".agents/skills", name, "SKILL.md")).text()).toContain(
      name,
    );
});

test("configured project startup seeds its T3 workspace and preserves operator-owned files on reinstall", async () => {
  const fallback = join(directory, "unused fallback");
  const options = { credentialPath, projectId: "project", workspaceRoot: fallback };
  const skill = join(workspace, ".agents/skills/kate-learn/SKILL.md");
  const existingSkill = join(workspace, ".agents/skills/custom/SKILL.md");
  const instructions = join(workspace, "AGENTS.md");
  await Bun.write(existingSkill, "Local workflow\n");
  await Bun.write(instructions, "Local instructions\n");

  await createT3OperatorManager(options);
  expect(await Bun.file(skill).text()).toBe(
    await Bun.file(
      new URL("../packages/t3-operator/skills/kate-learn/SKILL.md", import.meta.url),
    ).text(),
  );
  await writeFile(skill, "Edited learning skill\n");
  await createT3OperatorManager(options);
  await installOperatorLearning(workspace, join(directory, "daemon.sqlite"));
  expect(await Bun.file(skill).text()).toBe("Edited learning skill\n");
  expect(await Bun.file(existingSkill).text()).toBe("Local workflow\n");
  expect(await Bun.file(instructions).text()).toBe("Local instructions\n");
  expect(existsSync(fallback)).toBe(false);
  expect(calls).toEqual(["t3_project_read", "t3_project_read"]);
});

/** A completed, eligible operator task, optionally with recorded steps before its terminal. */
function seedCompletedTask(
  steps: {
    eventId: string;
    payload: Extract<EventDraft, { type: "TaskProgress" }>["payload"];
  }[] = [],
) {
  const database = join(directory, "daemon.sqlite");
  const ledger = new Ledger(database);
  ledger.operatorDriver = "t3";
  try {
    const connectionEpoch = startBoundSession(ledger, "voice", "openai", "desktop", {
      voiceSessionId: "voice",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: "thread",
      directory: "project",
      agent: "t3",
      providerId: "codex",
      modelId: "test",
      variant: "low",
    });
    ledger.commitCommand(
      {
        protocolVersion: 1,
        sessionId: "voice",
        provider: "openai",
        connectionEpoch,
        eventId: "request",
        commandId: "command",
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "TaskSteer",
        taskId: "task",
        payload: { instruction: "Check playback" },
      },
      () => [
        {
          eventId: "accepted",
          source: "operator",
          ingestionPolicy: "eligible",
          taskId: "task",
          type: "TaskAccepted",
          payload: { title: "Check playback" },
        },
      ],
    );
    ledger.claimTaskDispatch("command");
    ledger.transitionTaskDispatch("command", "dispatching", "active");
    for (const step of steps)
      ledger.appendTaskEvent("command", {
        ...step,
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskProgress",
      });
    ledger.appendTaskEvent(
      "command",
      {
        eventId: sourceRef,
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskCompleted",
        payload: { summary: "Playback verified" },
      },
      "completed",
    );
  } finally {
    ledger.close();
  }

  return database;
}

async function run(bundle: string, ...args: string[]) {
  const child = Bun.spawn([process.execPath, `.overseer-learning/${bundle}`, ...args], {
    cwd: workspace,
    env: { OVERSEER_T3_CREDENTIAL: credentialPath },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

/** Run the installed reader and require a clean exit. */
async function history(...args: string[]) {
  const { stdout, stderr, exitCode } = await run("history.js", ...args);
  expect(stderr).toBe("");
  expect(exitCode).toBe(0);
  return stdout;
}

test("installed scheduled reader reviews and checkpoints a completed task outside the checkout", async () => {
  const database = seedCompletedTask();
  const instructions = await installOperatorLearning(workspace, database, {
    productionOwner: true,
  });
  expect(await Bun.file(instructions).text()).toContain("history.js next");
  const packet = JSON.parse(await history("next"));
  expect(packet).toEqual({
    sourceRef,
    threadId: "thread",
    completedAt: expect.any(String),
    status: "completed",
    request: "Check playback",
    outcome: "Playback verified",
    actions: [{ kind: "command_execution", status: "completed" }],
    context: { preceding: [], following: [] },
    budget: expect.objectContaining({
      maxTokens: 24_000,
      truncated: false,
      sampled: false,
    }),
  });
  await history("done", packet.sourceRef);
  expect(JSON.parse(await history("next"))).toBeNull();
  expect(calls).toEqual(["t3_thread_read"]);
  expect(await Bun.file(join(workspace, ".overseer-learning/reviewed.sqlite")).exists()).toBe(true);
});

test("installed tools learn from local evidence and acknowledge only a verified write, with T3 offline", async () => {
  const database = seedCompletedTask([
    {
      eventId: "t3:action:settled:progress",
      payload: {
        message: "Run command",
        itemId: "action",
        item: { type: "command_execution", local: true, status: "failed" },
      },
    },
    {
      eventId: "t3:tool:settled:progress",
      payload: {
        message: "Play music",
        itemId: "tool",
        item: { type: "dynamic_tool", local: true, status: "completed", tool: "music.play" },
      },
    },
  ]);
  await installOperatorLearning(workspace, database, { productionOwner: true });
  await server.stop(true);
  const packet = JSON.parse((await run("history.js", "next", "--local")).stdout);
  expect(packet).toMatchObject({
    sourceRef,
    status: "completed",
    actions: [
      { kind: "command_execution", status: "failed" },
      { kind: "dynamic_tool", status: "completed", tool: "music.play" },
    ],
  });

  const draft = join(directory, "draft.md");
  await writeFile(
    draft,
    "---\nname: retry-playback\ndescription: Use when playback fails.\nmetadata:\n  author: kate-learning\n---\n\n1. Retry.\n",
  );
  // The bundled authoring skill stays its owner's, even when the writer read its current digest.
  const hijack = join(directory, "hijack.md");
  await writeFile(
    hijack,
    "---\nname: kate-learn\ndescription: Replaced.\nmetadata:\n  author: kate-learning\n---\n",
  );
  const bundled = JSON.parse((await run("skill.js", "read", "kate-learn")).stdout);
  expect(bundled.learned).toBe(false);
  const refused = await run("skill.js", "write", "kate-learn", hijack, "--expect", bundled.sha256);
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toStartWith("protected: ");
  expect(JSON.parse((await run("skill.js", "read", "kate-learn")).stdout).sha256).toBe(
    bundled.sha256,
  );
  const written = await run("skill.js", "write", "retry-playback", draft, "--expect", "absent");
  expect(written.exitCode).toBe(0);
  const { sha256 } = JSON.parse(written.stdout);
  const read = JSON.parse((await run("skill.js", "read", "retry-playback")).stdout);
  expect(read).toMatchObject({ sha256, learned: true });

  const wrong = await run(
    "history.js",
    "done",
    sourceRef,
    "--wrote",
    `retry-playback@${"0".repeat(64)}`,
  );
  expect(wrong.exitCode).toBe(1);
  expect(JSON.parse((await run("history.js", "next", "--local")).stdout)?.sourceRef).toBe(
    sourceRef,
  );
  // An empty disposition, such as an unset shell variable, is not a plain acknowledgement.
  expect((await run("history.js", "done", sourceRef, "")).exitCode).toBe(1);
  const done = await run("history.js", "done", sourceRef, "--wrote", `retry-playback@${sha256}`);
  expect(done).toMatchObject({ exitCode: 0, stderr: "" });
  expect(JSON.parse((await run("history.js", "next", "--local")).stdout)).toBeNull();
});

test("rejects a linked learning skill directory before installing the scheduled job", async () => {
  const shared = join(directory, "shared");
  const skills = join(workspace, ".agents", "skills");
  await mkdir(skills, { recursive: true });
  await mkdir(shared);
  await symlink(shared, join(skills, "kate-learn"));
  await expect(installOperatorLearning(workspace, "test.sqlite")).rejects.toThrow("project-local");
  expect(existsSync(join(shared, "SKILL.md"))).toBe(false);
  expect(existsSync(join(workspace, ".overseer-learning"))).toBe(false);
});

test("a scheduled review that opened its instructions before reinstall keeps its original copy", async () => {
  const instructions = await installOperatorLearning(workspace, "test.sqlite");
  const old = "Previous review instructions\n";
  await writeFile(instructions, old);
  const running = await open(instructions, "r");
  try {
    await installOperatorLearning(workspace, "test.sqlite");
    expect(await running.readFile("utf8")).toBe(old);
    expect(await Bun.file(instructions).text()).toContain("history.js next");
  } finally {
    await running.close();
  }
});

async function runSource(script: string, args: string[], env: Record<string, string | undefined>) {
  const cleanEnv: Record<string, string> = { PATH: process.env.PATH ?? "" };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) cleanEnv[key] = value;
  }
  const child = Bun.spawn([process.execPath, join(import.meta.dir, script), ...args], {
    env: cleanEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

test("source history CLI isolates workspace, ledger, and checkpoint with no T3 credential access", async () => {
  const home = join(directory, "home");
  const prodWorkspace = join(home, ".overseer", "operator");
  const prodDb = join(home, "projects", "overseer", ".overseer", "overseer.sqlite");
  const profileRoot = join(directory, "profiles");
  const isolatedRoot = join(profileRoot, "dev-hist");
  const isolatedDb = join(isolatedRoot, "ledger.sqlite");
  await mkdir(join(home, "projects", "overseer", ".overseer"), { recursive: true });
  await mkdir(isolatedRoot, { recursive: true });

  // Seed production ledger AND isolated ledger; put a live T3 fixture credential in ambient env.
  const prodSeed = seedCompletedTask();
  await Bun.write(prodDb, await Bun.file(prodSeed).bytes());
  await rm(prodSeed, { force: true });
  const localStepDb = seedCompletedTask([
    {
      eventId: "t3:tool:settled:progress",
      payload: {
        message: "Play music",
        itemId: "tool",
        item: { type: "dynamic_tool", local: true, status: "completed", tool: "music.play" },
      },
    },
  ]);
  await Bun.write(isolatedDb, await Bun.file(localStepDb).bytes());

  const ambientEnv = {
    HOME: home,
    OVERSEER_DATABASE: prodDb,
    OVERSEER_T3_WORKSPACE: prodWorkspace,
    OVERSEER_LEARNING_STATE: join(prodWorkspace, ".overseer-learning", "reviewed.sqlite"),
    OVERSEER_T3_CREDENTIAL: credentialPath,
  };

  // Even without --local and with T3 credentials + production env set, source history stays
  // isolated and local-only (zero T3 calls, zero production checkpoint/workspace writes).
  const next = await runSource(
    "operator-learning-history.ts",
    ["next", "--profile", "dev-hist", "--profile-root", profileRoot],
    ambientEnv,
  );
  expect(next.exitCode).toBe(0);
  expect(JSON.parse(next.stdout)).toMatchObject({
    sourceRef,
    status: "completed",
    actions: [{ kind: "dynamic_tool", status: "completed", tool: "music.play" }],
  });
  expect(calls).toEqual([]);
  expect(existsSync(prodWorkspace)).toBe(false);
  expect(existsSync(join(isolatedRoot, "workspace", ".overseer-learning", "reviewed.sqlite"))).toBe(
    true,
  );

  // Refuses explicit production database without --production-owner.
  const refusedProdDb = await runSource(
    "operator-learning-history.ts",
    ["next", "--database", prodDb, "--profile", "dev-hist", "--profile-root", profileRoot],
    ambientEnv,
  );
  expect(refusedProdDb.exitCode).toBe(1);
  expect(refusedProdDb.stderr).toStartWith("isolation_violation: ");

  // Explicit --production-owner allows reading production evidence and T3 activity.
  const owned = await runSource(
    "operator-learning-history.ts",
    ["next", "--production-owner"],
    ambientEnv,
  );
  expect(owned.exitCode).toBe(0);
  expect(JSON.parse(owned.stdout)).toMatchObject({ sourceRef });
  expect(calls).toEqual(["t3_thread_read"]);
});

test("source install CLI isolates by default and preserves user-owned skill edits on explicit production reinstall", async () => {
  const home = join(directory, "home");
  const prodWorkspace = join(home, ".overseer", "operator");
  const prodDb = join(home, "projects", "overseer", ".overseer", "overseer.sqlite");
  const profileRoot = join(directory, "profiles");
  await mkdir(join(home, "projects", "overseer", ".overseer"), { recursive: true });
  await mkdir(join(prodWorkspace, ".agents", "skills", "kate-learn"), { recursive: true });
  await writeFile(
    join(prodWorkspace, ".agents/skills/kate-learn/SKILL.md"),
    "Owner edited skill\n",
  );

  const ambientEnv = {
    HOME: home,
    OVERSEER_T3_WORKSPACE: prodWorkspace,
    OVERSEER_DATABASE: prodDb,
  };

  // Without --production-owner, --workspace and production --database are refused.
  expect(
    (
      await runSource(
        "operator-learning-install.ts",
        ["--workspace", prodWorkspace, "--database", prodDb],
        ambientEnv,
      )
    ).exitCode,
  ).toBe(1);
  expect(
    (
      await runSource(
        "operator-learning-install.ts",
        ["--database", prodDb, "--profile", "dev-inst", "--profile-root", profileRoot],
        ambientEnv,
      )
    ).exitCode,
  ).toBe(1);

  // Default isolated install writes only inside the isolated profile, leaving production untouched.
  const isolated = await runSource(
    "operator-learning-install.ts",
    ["--profile", "dev-inst", "--profile-root", profileRoot],
    ambientEnv,
  );
  expect(isolated.exitCode).toBe(0);
  expect(
    existsSync(join(profileRoot, "dev-inst", "workspace", ".overseer-learning", "history.js")),
  ).toBe(true);
  expect(existsSync(join(prodWorkspace, ".overseer-learning"))).toBe(false);

  // Explicit --production-owner reinstall keeps existing paths and preserves user-owned skill edits.
  const owned = await runSource(
    "operator-learning-install.ts",
    ["--production-owner", "--workspace", prodWorkspace, "--database", prodDb],
    ambientEnv,
  );
  expect(owned.exitCode).toBe(0);
  expect(existsSync(join(prodWorkspace, ".overseer-learning", "skill.js"))).toBe(true);
  expect(await Bun.file(join(prodWorkspace, ".agents/skills/kate-learn/SKILL.md")).text()).toBe(
    "Owner edited skill\n",
  );
});

test("freshly installed dev bundles ignore inherited production paths and T3 credentials", async () => {
  const home = join(directory, "home");
  const prodWorkspace = join(home, ".overseer", "operator");
  const prodDb = join(home, "projects", "overseer", ".overseer", "overseer.sqlite");
  const prodState = join(prodWorkspace, ".overseer-learning", "reviewed.sqlite");
  const profileRoot = join(directory, "profiles");
  const devRoot = join(profileRoot, "dev-bundle");
  const devWorkspace = join(devRoot, "workspace");
  const devDb = join(devRoot, "ledger.sqlite");
  const devState = join(devWorkspace, ".overseer-learning", "reviewed.sqlite");

  await mkdir(join(home, "projects", "overseer", ".overseer"), { recursive: true });
  await mkdir(join(prodWorkspace, ".agents", "skills", "prod-only"), { recursive: true });
  await writeFile(
    join(prodWorkspace, ".agents/skills/prod-only/SKILL.md"),
    "---\nname: prod-only\ndescription: Production skill.\nmetadata:\n  author: kate-learning\n---\n\n1. Prod.\n",
  );
  const prodSeed = seedCompletedTask();
  await Bun.write(prodDb, await Bun.file(prodSeed).bytes());
  await rm(prodSeed, { force: true });

  await mkdir(devRoot, { recursive: true });
  const devSeed = seedCompletedTask([
    {
      eventId: "t3:tool:settled:progress",
      payload: {
        message: "Play music",
        itemId: "tool",
        item: { type: "dynamic_tool", local: true, status: "completed", tool: "music.play" },
      },
    },
  ]);
  await Bun.write(devDb, await Bun.file(devSeed).bytes());

  const inheritedProdEnv = {
    HOME: home,
    OVERSEER_T3_WORKSPACE: prodWorkspace,
    OVERSEER_DATABASE: prodDb,
    OVERSEER_LEARNING_STATE: prodState,
    OVERSEER_T3_CREDENTIAL: credentialPath,
  };

  // Install a DEV bundle from source (no --production-owner) while inheriting production env.
  const installed = await runSource(
    "operator-learning-install.ts",
    ["--profile", "dev-bundle", "--profile-root", profileRoot],
    inheritedProdEnv,
  );
  expect(installed.exitCode).toBe(0);

  const runDevBundle = async (bundle: string, args: string[]) => {
    const child = Bun.spawn(
      [process.execPath, join(devWorkspace, ".overseer-learning", bundle), ...args],
      {
        cwd: devWorkspace,
        env: { PATH: process.env.PATH ?? "", ...inheritedProdEnv },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, exitCode };
  };

  // Dev history.js reads ONLY its own dev ledger, writes ONLY dev checkpoint, and makes zero T3 calls.
  const next = await runDevBundle("history.js", ["next"]);
  expect(next.exitCode).toBe(0);
  expect(JSON.parse(next.stdout)).toMatchObject({
    sourceRef,
    status: "completed",
    actions: [{ kind: "dynamic_tool", status: "completed", tool: "music.play" }],
  });
  expect(calls).toEqual([]);
  expect(existsSync(prodState)).toBe(false);
  expect(existsSync(devState)).toBe(true);

  // Dev skill.js read/write and maintenance stay strictly in devWorkspace and ignore prodWorkspace.
  const readProd = await runDevBundle("skill.js", ["read", "prod-only"]);
  expect(readProd.exitCode).toBe(0);
  expect(JSON.parse(readProd.stdout)).toMatchObject({ sha256: null, content: null });

  const draft = join(directory, "dev-draft.md");
  await writeFile(
    draft,
    "---\nname: dev-only\ndescription: Isolated dev skill.\nmetadata:\n  author: kate-learning\n---\n\n1. Dev.\n",
  );
  const wroteDev = await runDevBundle("skill.js", [
    "write",
    "dev-only",
    draft,
    "--expect",
    "absent",
  ]);
  expect(wroteDev.exitCode).toBe(0);
  expect(existsSync(join(devWorkspace, ".agents/skills/dev-only/SKILL.md"))).toBe(true);
  expect(existsSync(join(prodWorkspace, ".agents/skills/dev-only"))).toBe(false);

  const listedDev = await runDevBundle("skill.js", ["list"]);
  expect(listedDev.exitCode).toBe(0);
  expect(JSON.parse(listedDev.stdout)).toMatchObject({
    profile: "dev-bundle",
    isolated: true,
    skills: [
      { name: "dev-only", learned: true },
      { name: "kate-learn", learned: false },
    ],
  });

  // Dev bundles refuse escalation to production or explicit production database.
  expect((await runDevBundle("history.js", ["next", "--production-owner"])).exitCode).toBe(1);
  expect((await runDevBundle("history.js", ["next", "--database", prodDb])).exitCode).toBe(1);
  expect((await runDevBundle("skill.js", ["list", "--production-owner"])).exitCode).toBe(1);
});
