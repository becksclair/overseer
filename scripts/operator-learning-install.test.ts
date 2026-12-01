import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../apps/control/src/ledger.ts";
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

// The installed reader attaches the ledger by file: URI, which only the macOS system SQLite build accepts.
test.skipIf(process.platform !== "darwin")(
  "installed scheduled reader reviews and checkpoints a completed task outside the checkout",
  async () => {
    const database = join(directory, "daemon.sqlite");
    const ledger = new Ledger(database);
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

    const instructions = await installOperatorLearning(workspace, database);
    expect(await Bun.file(instructions).text()).toContain("history.js next");
    async function history(...args: string[]) {
      const child = Bun.spawn([process.execPath, ".overseer-learning/history.js", ...args], {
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
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      return stdout;
    }
    const packet = JSON.parse(await history("next"));
    expect(packet).toEqual({
      sourceRef,
      threadId: "thread",
      completedAt: expect.any(String),
      status: "completed",
      request: "Check playback",
      outcome: "Playback verified",
      actions: [{ kind: "command_execution", status: "completed" }],
    });
    await history("done", packet.sourceRef);
    expect(JSON.parse(await history("next"))).toBeNull();
    expect(calls).toEqual(["t3_thread_read"]);
    expect(await Bun.file(join(workspace, ".overseer-learning/reviewed.sqlite")).exists()).toBe(
      true,
    );
  },
);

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
