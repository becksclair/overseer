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
import {
  OperatorUnavailableError,
  type OperatorTarget,
  type OperatorUnavailableReason,
} from "@overseer/operator-contract";
import { CODING_WORKER_POLICY, T3McpClient, ensureLearningSkill } from "@overseer/t3-operator";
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
    holdProjectReads(until: Promise<void>) {
      hold = until;
    },
    set refuseProject(refuse: boolean) {
      refuseProject = refuse;
    },
    stop: () => server.stop(true),
  };
}

test("a separate coding host gets only worker traffic and never installs operator skills", async () => {
  const fixture = await lazyFixture();
  const operator = t3StandIn(fixture.workspaceRoot);
  const projectId = "worker";
  const target = { projectId, instanceId: "claude", model: "fixture" };
  const workspace = join(fixture.workspaceRoot, "..", "worker");
  const credentialPath = join(workspace, "..", "worker.json");
  const calls: string[] = [];
  const thread = { threadId: "job", projectId, archived: false, runCount: 0, status: "idle" };
  let projectRoot = workspace;
  let session = "worker-session";
  let unexpectedAuth = 0;
  let redirect = false;
  let revoked = false;
  using fork = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${session}`) unexpectedAuth++;
      if (revoked) return new Response(null, { status: 403 });
      if (redirect) return Response.redirect(`${operator.origin}/mcp`, 307);
      const { id, method, params } = await request.json();
      if (id === undefined) return new Response(null, { status: 202 });
      if (method === "tools/call") calls.push(params.name);
      const replies: Record<string, unknown> = {
        t3_project_read: { id: projectId, workspaceRoot: projectRoot },
        orchestrator_capabilities: {
          workerNamespace: session,
          providers: [{ providerInstanceId: "claude", workerPolicies: [CODING_WORKER_POLICY] }],
        },
        t3_worker_launch: {
          ...params.arguments,
          threadId: "job",
          runtimeMode: "approval-required",
          interactionMode: "default",
          resumed: false,
        },
        t3_thread_read: { thread },
        t3_thread_send: { threadId: "job", messageId: "msg", runId: "run", delivery: "sent" },
      };
      return Response.json(
        { jsonrpc: "2.0", id, result: { structuredContent: replies[params.name] } },
        { headers: { "mcp-session-id": session } },
      );
    },
  });
  const origin = fork.url.origin;
  const store = (address = origin, expiresAt = Date.now() + 60_000) =>
    writeFile(
      credentialPath,
      JSON.stringify({ origin: address, clientId: "test", accessToken: session, expiresAt }),
      { mode: 0o600 },
    );
  const host = fixture.manager.codingWorkerHost(target, { origin, credentialPath });
  try {
    await mkdir(workspace);
    await fixture.writeCredential(operator.origin);
    await fixture.manager.probe();
    await expect(host.binding()).rejects.toThrow();
    expect(calls).toEqual([]);
    await store();
    expect(await host.binding()).toEqual({ ...target, namespace: session });
    const id = await host.launch("start", "title");
    await host.send(id, "task", "first");
    expect((await host.read(id)).status).toBe("idle");
    await host.interrupt(id, "stop");
    expect(calls).toEqual([
      "orchestrator_capabilities",
      "t3_project_read",
      "t3_worker_launch",
      "t3_thread_read",
      "t3_thread_send",
      "t3_thread_read",
      "t3_thread_interrupt",
    ]);
    expect(await readdir(workspace)).toEqual([]);

    // A replacement session needs new capabilities before it can touch a thread.
    const before = calls.length;
    session = "new-worker-session";
    await store();
    await expect(host.send(id, "later", "next")).rejects.toThrow();
    await store(operator.origin);
    await expect(host.binding()).rejects.toThrow();
    const sameServer = fixture.manager.codingWorkerHost(target, {
      origin: operator.origin,
      credentialPath,
    });
    await expect(sameServer.binding()).rejects.toThrow(/separate/i);
    await store(origin, Date.now() - 1);
    await expect(host.binding()).rejects.toThrow();
    expect(calls).toHaveLength(before);
    await store();
    expect((await host.binding())?.namespace).toBe(session);
    expect(unexpectedAuth).toBe(0);

    projectRoot = fixture.workspaceRoot;
    await expect(host.binding()).rejects.toThrow(/operator/i);
    await expect(host.read(id)).rejects.toThrow();
    projectRoot = workspace;
    revoked = true;
    await expect(host.binding()).rejects.toMatchObject({
      code: "unauthorized",
      kind: "definite",
      message: expect.stringContaining("OVERSEER_CODING_T3_CREDENTIAL"),
    });
    revoked = false;
    redirect = true;
    await expect(host.binding()).rejects.toThrow();
    await expect(fixture.manager.codingWorkerHost(target, { origin }).binding()).rejects.toThrow();
    await expect(
      fixture.manager.codingWorkerHost(target, { credentialPath }).binding(),
    ).rejects.toThrow();
    await fork.stop(true);
    await expect(host.binding()).rejects.toThrow();
    await fixture.manager.probe();
    expect(fixture.manager.availabilitySnapshot().status).toBe("available");
    expect(operator.calls).toEqual(["t3_project_read", "t3_project_read"]);
    await fixture.manager.codingWorkerHost(target).binding();
    expect(operator.calls.at(-1)).toBe("orchestrator_capabilities");
  } finally {
    operator.stop();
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
      const error = await manager.bind(target).then(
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
    expect((await fixture.manager.bind(target)).target).toEqual(target);
    expect(fixture.manager.availability()).toEqual({ status: "available" });
    await fixture.manager.bind(target);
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
      [1, 2, 3].map(() => fixture.manager.bind(target).catch((error: unknown) => error)),
    );
    expect(new Set(failures).size).toBe(1);
    expect(failures[0]).toBeInstanceOf(OperatorUnavailableError);

    await fixture.writeCredential(t3.origin);
    const release = Promise.withResolvers<void>();
    t3.holdProjectReads(release.promise);
    const binds = [1, 2, 3].map(() => fixture.manager.bind(target));
    await Bun.sleep(50);
    expect(fixture.manager.availability()).toEqual({
      status: "unavailable",
      reason: "credential-missing",
    });
    release.resolve();
    expect((await Promise.all(binds)).map((operator) => operator.target)).toEqual([
      target,
      target,
      target,
    ]);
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
    const error = await fixture.manager.bind(target).catch((failure: unknown) => failure);
    expect(error).not.toBeInstanceOf(OperatorUnavailableError);
    expect((error as Error).message).toContain("project not found");
    expect(fixture.manager.availability()).toEqual({ status: "failed" });

    t3.refuseProject = false;
    expect((await fixture.manager.bind(target)).target).toEqual(target);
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
    await Bun.sleep(50);
    expect(fixture.errors).toEqual([]);

    await fixture.writeCredential(t3.origin);
    t3.refuseProject = true;
    fixture.manager.settleWhenIdle(target);
    await Bun.sleep(50);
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
  const read = async (timeout = 1_000) =>
    (
      (await (
        await fetch(`http://127.0.0.1:${service.port}/health`, {
          signal: AbortSignal.timeout(timeout),
        })
      ).json()) as { operator: unknown }
    ).operator;
  return {
    read,
    /** Polls `/health` as the apps do until it reports `expected`, failing after `withinMs`. */
    async until(expected: unknown, withinMs: number) {
      const deadline = Date.now() + withinMs;
      for (;;) {
        const operator = await read();
        if (Bun.deepEquals(operator, expected)) return;
        if (Date.now() > deadline)
          throw new Error(`/health still reports ${JSON.stringify(operator)}`);
        await Bun.sleep(10);
      }
    },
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
    await health.until({ status: "unavailable", reason: "unreachable" }, 1_000);

    t3 = t3StandIn(fixture.workspaceRoot, port);
    await health.until({ status: "available" }, 1_000);
    expect(fixture.errors).toEqual([]);
  } finally {
    await health.close();
    t3.stop();
    await fixture.cleanup();
  }
});

test("/health answers at once while T3 Code hangs, and asks it only once at a time", async () => {
  const fixture = await lazyFixture(50);
  const t3 = t3StandIn(fixture.workspaceRoot);
  const health = healthOf(fixture.manager);
  const release = Promise.withResolvers<void>();
  try {
    await fixture.writeCredential(t3.origin);
    await fixture.manager.connect();
    t3.holdProjectReads(release.promise);
    await Bun.sleep(60);
    for (let read = 0; read < 5; read++) {
      expect(await health.read()).toEqual({ status: "available" });
      await Bun.sleep(60);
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
  const fixture = await lazyFixture(50);
  const t3 = t3StandIn(fixture.workspaceRoot);
  const health = healthOf(fixture.manager);
  try {
    await fixture.writeCredential(t3.origin);
    await fixture.manager.connect();
    t3.refuseProject = true;
    const reads = t3.projectReads;
    await Bun.sleep(60);
    await health.read();
    while (t3.projectReads === reads) await Bun.sleep(10);
    await Bun.sleep(20);
    expect(await health.read()).toEqual({ status: "available" });
    expect(fixture.errors).toEqual([]);
  } finally {
    await health.close();
    t3.stop();
    await fixture.cleanup();
  }
});
