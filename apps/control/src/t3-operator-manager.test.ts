import { expect, spyOn, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stoppedClock } from "@overseer/test-support/clock";
import { until } from "@overseer/test-support";
import {
  OperatorUnavailableError,
  type OperatorTarget,
  type OperatorUnavailableReason,
} from "@overseer/operator-contract";
import { CodingTargetRejected, T3McpClient, ensureLearningSkill } from "@overseer/t3-operator";
import { createControlService } from "./service.ts";
import {
  LazyT3OperatorManager,
  createT3OperatorManager,
  provisionMusicSkill,
} from "./t3-operator-manager.ts";

test("fresh agents see updated source content and existing project skills remain intact", async () => {
  const root = await mkdtemp(join(tmpdir(), "overseer-operator-skill-"));
  try {
    const source = join(root, "shipped");
    const workspace = join(root, "operator");
    await mkdir(source);
    await mkdir(workspace);
    await writeFile(join(source, "SKILL.md"), "first");
    await Promise.all([
      provisionMusicSkill(workspace, source),
      provisionMusicSkill(workspace, source),
    ]);
    const installed = join(workspace, ".agents", "skills", "music-playback");
    expect(await readFile(join(installed, "SKILL.md"), "utf8")).toBe("first");
    await writeFile(join(source, "SKILL.md"), "updated");
    expect(await readFile(join(installed, "SKILL.md"), "utf8")).toBe("updated");

    await rm(installed);
    await mkdir(installed);
    await writeFile(join(installed, "SKILL.md"), "user override");
    await provisionMusicSkill(workspace, source);
    expect(await readFile(join(installed, "SKILL.md"), "utf8")).toBe("user override");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a shared skills directory is outside the operator installation", async () => {
  const root = await mkdtemp(join(tmpdir(), "overseer-shared-skills-"));
  try {
    const shared = join(root, "shared");
    const workspace = join(root, "operator");
    await mkdir(shared);
    await mkdir(join(workspace, ".agents"), { recursive: true });
    await symlink(shared, join(workspace, ".agents", "skills"), "dir");
    await provisionMusicSkill(workspace);
    await expect(ensureLearningSkill(workspace)).rejects.toThrow("project-local");
    expect(await readdir(shared)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a link left by a removed checkout is repointed at the current one", async () => {
  const root = await mkdtemp(join(tmpdir(), "overseer-stale-skill-"));
  try {
    const removed = join(root, "removed");
    const current = join(root, "current");
    const workspace = join(root, "operator");
    await mkdir(removed);
    await mkdir(current);
    await mkdir(workspace);
    await writeFile(join(current, "SKILL.md"), "current");
    await provisionMusicSkill(workspace, removed);
    await rm(removed, { recursive: true });
    await provisionMusicSkill(workspace, current);
    const installed = join(workspace, ".agents", "skills", "music-playback");
    expect(await readFile(join(installed, "SKILL.md"), "utf8")).toBe("current");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the packaged app takes over the default checkout link and preserves a custom link", async () => {
  const root = await mkdtemp(join(tmpdir(), "overseer-packaged-skill-"));
  try {
    const packaged = join(root, "app", "music-playback");
    const legacy = join(root, "projects/overseer/.agents/skills/music-playback");
    const custom = join(root, "my-skills", "music-playback");
    for (const directory of [packaged, legacy, custom]) await mkdir(directory, { recursive: true });
    for (const [project, original, expected] of [
      ["migrated", legacy, packaged],
      ["custom", custom, custom],
    ] as const) {
      const workspace = join(root, project);
      const skills = join(workspace, ".agents", "skills");
      await mkdir(skills, { recursive: true });
      const link = join(skills, "music-playback");
      await symlink(original, link);
      await provisionMusicSkill(workspace, packaged, legacy);
      expect(await readlink(link)).toBe(expected);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a symlink lookup error preserves the operator's original entry", async () => {
  const root = await mkdtemp(join(tmpdir(), "overseer-skill-link-"));
  try {
    const skills = join(root, ".agents", "skills");
    await mkdir(skills, { recursive: true });
    const installed = join(skills, "music-playback");
    await symlink("music-playback", installed);
    await expect(provisionMusicSkill(root)).rejects.toMatchObject({ code: "ELOOP" });
    expect(await readlink(installed)).toBe("music-playback");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unavailable skills directory reports the installation failure and allows operator startup", async () => {
  const root = await mkdtemp(join(tmpdir(), "overseer-operator-skill-"));
  const workspaceRoot = join(root, "workspace");
  const credentialPath = join(root, "credential.json");
  const reports: unknown[] = [];
  const project = spyOn(T3McpClient.prototype, "call").mockResolvedValue({ workspaceRoot });
  try {
    await mkdir(workspaceRoot);
    await writeFile(join(workspaceRoot, ".agents"), "existing workspace file");
    await writeFile(
      credentialPath,
      JSON.stringify({
        origin: "http://127.0.0.1",
        clientId: "test",
        accessToken: "fixture",
        expiresAt: Date.now() + 60_000,
      }),
      { mode: 0o600 },
    );
    await createT3OperatorManager({
      projectId: "test",
      credentialPath,
      workspaceRoot,
      onError: (error) => reports.push(error),
    });
    expect(reports).toHaveLength(1);
  } finally {
    project.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

/** A local T3 Code stand-in that answers the project and thread reads the operator needs. */
function t3StandIn(workspaceRoot: string, port = 0) {
  const calls: string[] = [];
  let projectReads = 0;
  let hold: Promise<void> | undefined;
  let refuseProject = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(request) {
      const { id, method, params } = await request.json();
      if (method === "tools/call") calls.push(params.name);
      if (id === undefined) return new Response(null, { status: 202 });
      let structuredContent: unknown = {};
      if (method === "tools/call" && params.name === "t3_project_read") {
        projectReads += 1;
        await hold;
        if (refuseProject)
          return Response.json({ jsonrpc: "2.0", id, error: { message: "project not found" } });
        structuredContent = { workspaceRoot };
      }
      if (method === "tools/call" && params.name === "t3_thread_read")
        structuredContent = {
          thread: { threadId: params.arguments.threadId, projectId: "project" },
          items: [],
        };
      return Response.json({ jsonrpc: "2.0", id, result: { structuredContent } });
    },
  });
  return {
    calls,
    origin: server.url.origin,
    port: server.port,
    get projectReads() {
      return projectReads;
    },
    holdProjectReads(release: Promise<void>) {
      hold = release;
    },
    set refuseProject(refuse: boolean) {
      refuseProject = refuse;
    },
    stop: () => server.stop(true),
  };
}

test("coding uses the operator's stock T3 session and keeps its project and sign-in", async () => {
  const fixture = await lazyFixture();
  const projectId = "coding";
  const target = { projectId, instanceId: "claudeAgent", model: "fixture" };
  const workspace = join(fixture.workspaceRoot, "..", "coding");
  const calls: string[] = [];
  let handshakes = 0;
  let codingRoot = workspace;
  let projectError: string | undefined;
  let token = "fixture";
  const thread = {
    threadId: "job",
    projectId,
    archived: false,
    runCount: 0,
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    providerInstanceId: target.instanceId,
    model: target.model,
    runtimeMode: "full-access",
    interactionMode: "default",
  };
  using stock = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${token}`)
        return new Response(null, { status: 403 });
      const { id, method, params } = await request.json();
      if (method === "initialize") handshakes++;
      if (id === undefined) return new Response(null, { status: 202 });
      if (method === "tools/call") calls.push(params.name);
      if (
        projectError &&
        params.name === "t3_project_read" &&
        params.arguments.projectId === projectId
      ) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({ code: projectError, message: "The project was not found." }),
              },
            ],
          },
        });
      }
      const replies: Record<string, unknown> = {
        t3_project_read: {
          id: params.arguments?.projectId,
          workspaceRoot:
            params.arguments?.projectId === projectId ? codingRoot : fixture.workspaceRoot,
        },
        orchestrator_capabilities: {
          runtimeMode: "full-access",
          interactionMode: "default",
          providers: [
            {
              providerInstanceId: target.instanceId,
              models: [{ id: target.model }],
              runtimeModes: ["full-access"],
              canRunChildTask: true,
              constraints: [],
            },
          ],
        },
        t3_thread_launch: {
          threadId: thread.threadId,
          projectId,
          runId: null,
          status: null,
          modelSelection: { instanceId: target.instanceId, model: target.model, options: null },
        },
        t3_thread_read: { thread, items: [] },
        t3_thread_send: {
          threadId: thread.threadId,
          messageId: "msg",
          runId: "run",
          delivery: "started",
          status: "running",
        },
        t3_thread_interrupt: { threadId: thread.threadId, status: "no_active_run", runId: null },
      };
      return Response.json(
        { jsonrpc: "2.0", id, result: { structuredContent: replies[params.name] } },
        { headers: { "mcp-session-id": "stock" } },
      );
    },
  });
  const host = fixture.manager.codingWorkerHost(target);
  try {
    await mkdir(workspace);
    await expect(host.binding()).rejects.toMatchObject({ reason: "credential-missing" });
    await fixture.writeCredential(stock.url.origin);
    await fixture.manager.probe();
    const first = await host.binding();
    expect(first).toMatchObject(target);
    expect(first!.namespace).not.toContain(token);
    const id = await host.launch("start", "title");
    await host.send(id, "task", "first");
    expect((await host.read(id)).status).toBe("idle");
    await host.interrupt(id, "stop");
    expect(
      calls.filter((tool) =>
        ["t3_thread_launch", "t3_thread_send", "t3_thread_interrupt"].includes(tool),
      ),
    ).toEqual(["t3_thread_launch", "t3_thread_send", "t3_thread_interrupt"]);
    expect(handshakes).toBe(1);
    expect(await readdir(workspace)).toEqual([]);

    const restarted = new LazyT3OperatorManager({
      workspaceRoot: fixture.workspaceRoot,
      projectId: "project",
      credentialPath: fixture.credentialPath,
    });
    expect(await restarted.codingWorkerHost(target).binding()).toEqual(first);
    // A replacement login cannot send under the previous binding, even between checks.
    await Bun.sleep(5);
    token = "replacement";
    await writeFile(
      fixture.credentialPath,
      JSON.stringify({
        origin: stock.url.origin,
        clientId: "test",
        accessToken: token,
        expiresAt: Date.now() + 60_000,
      }),
    );
    const before = calls.length;
    await expect(host.send(id, "later", "next")).rejects.toThrow();
    expect(calls).toHaveLength(before);
    const changed = await host.binding();
    expect(changed).toMatchObject(target);
    expect(changed!.namespace).not.toBe(first!.namespace);

    await expect(
      fixture.manager.codingWorkerHost({ ...target, projectId: "project" }).binding(),
    ).rejects.toBeInstanceOf(CodingTargetRejected);
    projectError = "orchestration_error";
    await expect(host.binding()).rejects.toMatchObject({ code: "orchestration_error" });
    projectError = "invalid_request";
    await expect(host.binding()).rejects.toBeInstanceOf(CodingTargetRejected);
    projectError = undefined;
    codingRoot = join(workspace, "removed");
    await expect(host.binding()).rejects.toBeInstanceOf(CodingTargetRejected);
    codingRoot = join(workspace, "alias");
    await symlink(fixture.workspaceRoot, codingRoot, "dir");
    await expect(host.binding()).rejects.toBeInstanceOf(CodingTargetRejected);
    await expect(host.read(id)).rejects.toThrow();
    await fixture.manager.probe();
    expect(fixture.manager.availabilitySnapshot().status).toBe("available");
  } finally {
    await fixture.cleanup();
  }
});

const target: OperatorTarget = {
  projectId: "project",
  threadId: "thread-1",
  model: { instanceId: "codex", model: "gpt-6.1-terra", options: [] },
};

async function lazyFixture(staleAfterMs?: number) {
  const root = await mkdtemp(join(tmpdir(), "overseer-lazy-operator-"));
  const workspaceRoot = join(root, "operator");
  await mkdir(workspaceRoot);
  const credentialPath = join(root, "t3.json");
  const writeCredential = (origin: string, expiresAt = Date.now() + 60_000) =>
    writeFile(
      credentialPath,
      JSON.stringify({ origin, clientId: "test", accessToken: "fixture", expiresAt }),
      { mode: 0o600 },
    );
  const errors: unknown[] = [];
  const manager = new LazyT3OperatorManager({
    credentialPath,
    projectId: "project",
    workspaceRoot,
    onError: (error) => errors.push(error),
    staleAfterMs,
  });
  return {
    manager,
    errors,
    workspaceRoot,
    credentialPath,
    writeCredential,
    async unavailable(reason: OperatorUnavailableReason) {
      const error = await manager.connect().then(
        () => undefined,
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(OperatorUnavailableError);
      expect((error as OperatorUnavailableError).reason).toBe(reason);
      expect(manager.availability()).toEqual({ status: "unavailable", reason });
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

test("the operator reports why T3 is unavailable and connects once it returns, without a restart", async () => {
  const fixture = await lazyFixture();
  const t3 = t3StandIn(fixture.workspaceRoot);
  try {
    expect(fixture.manager.availability()).toEqual({ status: "connecting" });
    await fixture.unavailable("credential-missing");

    await fixture.writeCredential(t3.origin, Date.now() - 1);
    await fixture.unavailable("credential-expired");

    await writeFile(fixture.credentialPath, "{");
    await fixture.unavailable("credential-invalid");

    await fixture.writeCredential("http://127.0.0.1:1");
    await fixture.unavailable("unreachable");
    expect(t3.projectReads).toBe(0);

    await fixture.writeCredential(t3.origin);
    expect((await fixture.manager.connect()).projectId).toBe(target.projectId);
    expect(fixture.manager.availability()).toEqual({ status: "available" });
    await fixture.manager.connect();
    expect(t3.projectReads).toBe(1);
  } finally {
    t3.stop();
    await fixture.cleanup();
  }
});

test("concurrent uses share one connection attempt and its result", async () => {
  const fixture = await lazyFixture();
  const t3 = t3StandIn(fixture.workspaceRoot);
  try {
    const failures = await Promise.all(
      [1, 2, 3].map(() => fixture.manager.connect().catch((error: unknown) => error)),
    );
    expect(new Set(failures).size).toBe(1);
    expect(failures[0]).toBeInstanceOf(OperatorUnavailableError);

    await fixture.writeCredential(t3.origin);
    const release = Promise.withResolvers<void>();
    t3.holdProjectReads(release.promise);
    const binds = [1, 2, 3].map(() => fixture.manager.connect());
    await Bun.sleep(50);
    expect(fixture.manager.availability()).toEqual({
      status: "unavailable",
      reason: "credential-missing",
    });
    release.resolve();
    expect(new Set(await Promise.all(binds)).size).toBe(1);
    expect(t3.projectReads).toBe(1);
  } finally {
    t3.stop();
    await fixture.cleanup();
  }
});

test("a T3 that refuses the configured project is a failure, not an outage", async () => {
  const fixture = await lazyFixture();
  const t3 = t3StandIn(fixture.workspaceRoot);
  try {
    await fixture.writeCredential(t3.origin);
    t3.refuseProject = true;
    const error = await fixture.manager.connect().catch((failure: unknown) => failure);
    expect(error).not.toBeInstanceOf(OperatorUnavailableError);
    expect((error as Error).message).toContain("project not found");
    expect(fixture.manager.availability()).toEqual({ status: "failed" });

    t3.refuseProject = false;
    expect((await fixture.manager.connect()).projectId).toBe(target.projectId);
    expect(fixture.manager.availability()).toEqual({ status: "available" });
  } finally {
    t3.stop();
    await fixture.cleanup();
  }
});

test("a settle that cannot connect is reported unless T3 is only unavailable", async () => {
  const fixture = await lazyFixture();
  const t3 = t3StandIn(fixture.workspaceRoot);
  try {
    fixture.manager.settleWhenIdle(target);
    await expect(fixture.manager.connect()).rejects.toBeInstanceOf(OperatorUnavailableError);
    await Bun.sleep(5);
    expect(fixture.errors).toEqual([]);

    await fixture.writeCredential(t3.origin);
    t3.refuseProject = true;
    fixture.manager.settleWhenIdle(target);
    await until(() => fixture.errors.length > 0);
    expect(fixture.errors.map((error) => (error as Error).message)).toEqual([
      expect.stringContaining("project not found"),
    ]);
  } finally {
    t3.stop();
    await fixture.cleanup();
  }
});

test("a probe asks T3 again once connected, so an outage after connecting is noticed", async () => {
  const fixture = await lazyFixture();
  let t3 = t3StandIn(fixture.workspaceRoot);
  try {
    await fixture.writeCredential(t3.origin);
    await fixture.manager.probe();
    expect(fixture.manager.availability()).toEqual({ status: "available" });
    await fixture.manager.probe();
    expect(t3.projectReads).toBe(2);

    const port = t3.port;
    t3.stop();
    const error = await fixture.manager.probe().catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(OperatorUnavailableError);
    expect((error as OperatorUnavailableError).reason).toBe("unreachable");
    expect(fixture.manager.availability()).toEqual({
      status: "unavailable",
      reason: "unreachable",
    });

    t3 = t3StandIn(fixture.workspaceRoot, port);
    await fixture.manager.probe();
    expect(fixture.manager.availability()).toEqual({ status: "available" });
    expect(t3.projectReads).toBe(1);
  } finally {
    t3.stop();
    await fixture.cleanup();
  }
});

/** Serves `/health` from the manager the way overseerd does, and reads the operator it reports. */
function healthOf(manager: LazyT3OperatorManager) {
  const service = createControlService({ operatorAvailability: () => manager.availability() });
  const read = async () =>
    (
      (await (await fetch(`http://127.0.0.1:${service.port}/health`)).json()) as {
        operator: unknown;
      }
    ).operator;
  return {
    read,
    /** Polls `/health` as the apps do until it reports `expected`. */
    until: (expected: unknown) =>
      until(
        async () => Bun.deepEquals(await read(), expected),
        `/health to report ${JSON.stringify(expected)}`,
      ),
    close: () => service.close(),
  };
}

test("/health notices T3 Code going away after it connected, and coming back, without a restart", async () => {
  const fixture = await lazyFixture(50);
  let t3 = t3StandIn(fixture.workspaceRoot);
  const health = healthOf(fixture.manager);
  try {
    await fixture.writeCredential(t3.origin);
    await fixture.manager.connect();
    expect(await health.read()).toEqual({ status: "available" });

    const port = t3.port;
    t3.stop();
    await health.until({ status: "unavailable", reason: "unreachable" });

    t3 = t3StandIn(fixture.workspaceRoot, port);
    await health.until({ status: "available" });
    expect(fixture.errors).toEqual([]);
  } finally {
    await health.close();
    t3.stop();
    await fixture.cleanup();
  }
});

test("/health answers at once while T3 Code hangs, and asks it only once at a time", async () => {
  using timers = stoppedClock();
  const fixture = await lazyFixture(50);
  const t3 = t3StandIn(fixture.workspaceRoot);
  const health = healthOf(fixture.manager);
  const release = Promise.withResolvers<void>();
  try {
    await fixture.writeCredential(t3.origin);
    await fixture.manager.connect();
    t3.holdProjectReads(release.promise);
    await timers.pass(60);
    for (let read = 0; read < 5; read++) {
      expect(await health.read()).toEqual({ status: "available" });
      await until(() => t3.projectReads === 2);
      await timers.pass(60);
    }
    expect(t3.projectReads).toBe(2);
  } finally {
    release.resolve();
    await health.close();
    t3.stop();
    await fixture.cleanup();
  }
});

test("a failure that is not an outage leaves /health reporting T3 Code available", async () => {
  using timers = stoppedClock();
  const fixture = await lazyFixture(50);
  const t3 = t3StandIn(fixture.workspaceRoot);
  const health = healthOf(fixture.manager);
  try {
    await fixture.writeCredential(t3.origin);
    await fixture.manager.connect();
    t3.refuseProject = true;
    const reads = t3.projectReads;
    // It asks one question at a time, so the second one follows the answer to the first.
    await until(async () => {
      await timers.pass(60);
      await health.read();
      return t3.projectReads > reads + 1;
    });
    expect(await health.read()).toEqual({ status: "available" });
    expect(fixture.errors).toEqual([]);
  } finally {
    await health.close();
    t3.stop();
    await fixture.cleanup();
  }
});
