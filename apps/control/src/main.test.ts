import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const entrypoint = join(import.meta.dir, "main.ts");

function freePort(): number {
  const socket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = socket.port!;
  socket.stop(true);
  return port;
}

function startDaemon(environment: Record<string, string>) {
  const directory = mkdtempSync(join(tmpdir(), "overseerd-startup-"));
  // The daemon must reach only the test's T3 settings, never the developer's live ones.
  const inherited: Record<string, string | undefined> = { ...process.env };
  delete inherited.OVERSEER_T3_ORIGIN;
  delete inherited.OVERSEER_T3_PROJECT_ID;
  const env = {
    ...inherited,
    HOME: directory,
    OVERSEER_PROJECT_DIR: directory,
    OVERSEER_PORT: String(freePort()),
    OVERSEER_DATABASE: join(directory, "ledger.sqlite"),
    OVERSEER_T3_WORKSPACE: join(directory, "operator"),
    ...environment,
  };
  try {
    const result = Bun.spawnSync(["bun", entrypoint], {
      // A temporary cwd keeps Bun from loading the repository's .env into the daemon.
      cwd: directory,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    return { exitCode: result.exitCode, stderr: result.stderr.toString() };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("overseerd startup", () => {
  test("explains a missing T3 credential and how to fix it, without a stack trace", () => {
    const { exitCode, stderr } = startDaemon({
      OVERSEER_T3_CREDENTIAL: join(tmpdir(), `missing-${crypto.randomUUID()}.json`),
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain("overseerd could not start: No T3 Code credential at");
    expect(stderr).toContain("Run `bun run t3:sign-in`");
    expect(stderr).not.toContain("    at ");
  });

  test("explains a malformed T3 credential, including valid JSON of the wrong shape", async () => {
    const directory = mkdtempSync(join(tmpdir(), "overseerd-credential-"));
    try {
      for (const contents of ["{", "null"]) {
        const credential = join(directory, "t3.json");
        await Bun.write(credential, contents);
        const { exitCode, stderr } = startDaemon({ OVERSEER_T3_CREDENTIAL: credential });
        expect(exitCode).toBe(1);
        expect(stderr).toContain(`The T3 Code credential at ${credential} is malformed.`);
        expect(stderr).not.toContain("    at ");
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("explains an unreachable T3 server and how to fix it", async () => {
    const directory = mkdtempSync(join(tmpdir(), "overseerd-credential-"));
    try {
      const credential = join(directory, "t3.json");
      await Bun.write(
        credential,
        JSON.stringify({
          origin: "http://127.0.0.1:1",
          clientId: "client",
          accessToken: "token",
          expiresAt: Date.now() + 60_000,
        }),
      );
      const { exitCode, stderr } = startDaemon({ OVERSEER_T3_CREDENTIAL: credential });
      expect(exitCode).toBe(1);
      expect(stderr).toContain("T3 Code is not reachable at http://127.0.0.1:1");
      expect(stderr).toContain("Start T3 Code");
      expect(stderr).not.toContain("    at ");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("checks T3 at startup even with a configured project", async () => {
    const directory = mkdtempSync(join(tmpdir(), "overseerd-credential-"));
    try {
      const credential = join(directory, "t3.json");
      await Bun.write(
        credential,
        JSON.stringify({
          origin: "http://127.0.0.1:1",
          clientId: "client",
          accessToken: "token",
          expiresAt: Date.now() + 60_000,
        }),
      );
      const { exitCode, stderr } = startDaemon({
        OVERSEER_T3_CREDENTIAL: credential,
        OVERSEER_T3_PROJECT_ID: "project-1",
      });
      expect(exitCode).toBe(1);
      expect(stderr).toContain("T3 Code is not reachable at http://127.0.0.1:1");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

/** Run the real CLI with its own home, ledger, operator workspace, and local T3 stand-in. */
function daemonFixture() {
  const home = mkdtempSync(join(tmpdir(), "overseerd-owner-"));
  const config = join(home, ".overseer");
  mkdirSync(config);
  const port = freePort();
  const workspaceRoot = join(home, "operator");
  let requests = 0;
  let onRequest: (() => Promise<void>) | undefined;
  const t3 = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests++;
      await onRequest?.();
      const { id, method } = await request.json();
      if (id === undefined) return new Response(null, { status: 202 });
      const result = method === "tools/call" ? { structuredContent: { workspaceRoot } } : {};
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  });
  const settings = {
    OPENAI_API_KEY: "local-test-key",
    OVERSEER_T3_CREDENTIAL: join(home, "t3.json"),
    OVERSEER_T3_PROJECT_ID: "fixture",
    OVERSEER_PROJECT_DIR: home,
    OVERSEER_PORT: String(port),
    OVERSEER_CONTROL_TOKEN: "local-control-token",
  };
  writeFileSync(
    settings.OVERSEER_T3_CREDENTIAL,
    JSON.stringify({
      origin: t3.url.origin,
      clientId: "test",
      accessToken: "test",
      expiresAt: Date.now() + 60_000,
    }),
  );
  writeFileSync(
    join(config, "daemon.env"),
    Object.entries(settings)
      .map(([key, value]) => `${key}="${value}"`)
      .join("\n"),
  );
  const children: Bun.Subprocess[] = [];
  return {
    port,
    config,
    home,
    get requests() {
      return requests;
    },
    onRequest(callback: () => Promise<void>) {
      onRequest = callback;
    },
    spawn(desktopOwned: boolean, extra: Record<string, string> = {}) {
      const child = Bun.spawn(
        [process.execPath, entrypoint, ...(desktopOwned ? ["--desktop-owned"] : [])],
        {
          cwd: home,
          env: { HOME: home, PATH: process.env.PATH, ...(desktopOwned ? {} : settings), ...extra },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      children.push(child);
      return child;
    },
    async close() {
      for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
      await Promise.all(children.map((child) => child.exited));
      await t3.stop(true);
      rmSync(home, { recursive: true, force: true });
    },
  };
}

describe("overseerd listener ownership", () => {
  for (const desktopOwned of [false, true]) {
    test(`${desktopOwned ? "desktop" : "standalone"} owner survives a competing launch`, async () => {
      const fixture = daemonFixture();
      try {
        const sharedToken = join(fixture.config, "control-token");
        writeFileSync(sharedToken, "default-token\n");
        const owner = fixture.spawn(desktopOwned);
        if (!desktopOwned) owner.stdin.end();
        const first = await owner.stdout.getReader().read();
        expect(new TextDecoder().decode(first.value)).toContain(
          `overseerd listening on 127.0.0.1:${fixture.port}`,
        );
        const requests = fixture.requests;
        const otherProject = join(fixture.home, "competing-project");
        const contender = fixture.spawn(!desktopOwned, { OVERSEER_PROJECT_DIR: otherProject });
        expect(await contender.exited).toBe(1);
        expect(await new Response(contender.stderr).text()).toContain(
          `Port ${fixture.port} is already in use`,
        );
        expect(fixture.requests).toBe(requests);
        expect(existsSync(otherProject)).toBe(false);

        expect(readFileSync(sharedToken, "utf8")).toBe("default-token\n");
        const token = readFileSync(
          join(fixture.config, `control-token-${fixture.port}`),
          "utf8",
        ).trim();
        expect(token).toBe("local-control-token");
        const BunWebSocket = WebSocket as unknown as new (
          url: string,
          options: Bun.WebSocketOptions,
        ) => WebSocket;
        const socket = new BunWebSocket(`ws://127.0.0.1:${fixture.port}/v1/control`, {
          headers: { authorization: `Bearer ${token}` },
        });
        await new Promise<void>((resolve, reject) => {
          socket.addEventListener("open", () => resolve(), { once: true });
          socket.addEventListener(
            "error",
            () => reject(new Error("Could not connect to the owning daemon")),
            { once: true },
          );
        });
        socket.close();
        if (desktopOwned) owner.stdin.end();
        else owner.kill("SIGTERM");
        expect(await owner.exited).toBe(0);
        const next = Bun.serve({
          hostname: "127.0.0.1",
          port: fixture.port,
          fetch: () => new Response(),
        });
        next.stop(true);
      } finally {
        await fixture.close();
      }
    });
  }

  test("desktop parent EOF while waiting for T3 releases the bound port", async () => {
    const fixture = daemonFixture();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      fixture.onRequest(() => {
        started.resolve();
        return release.promise;
      });
      const child = fixture.spawn(true);
      await started.promise;
      expect((await fetch(`http://127.0.0.1:${fixture.port}/health`)).status).toBe(503);
      child.stdin.end();
      expect(await child.exited).toBe(0);
      expect(await new Response(child.stdout).text()).not.toContain("overseerd listening");
      const next = Bun.serve({
        hostname: "127.0.0.1",
        port: fixture.port,
        fetch: () => new Response(),
      });
      next.stop(true);
    } finally {
      release.resolve();
      await fixture.close();
    }
  });
});

describe("Mac app database path", () => {
  for (const existing of [false, true]) {
    test.skipIf(process.platform !== "darwin")(
      existing
        ? "keeps using a checkout database on upgrade"
        : "creates new databases in Application Support",
      async () => {
        const fixture = daemonFixture();
        const project = join(fixture.home, "projects", "overseer");
        const legacy = join(project, ".overseer", "overseer.sqlite");
        const applicationSupport = join(
          fixture.home,
          "Library",
          "Application Support",
          "Overseer",
          "overseer.sqlite",
        );
        try {
          if (existing) {
            mkdirSync(join(project, ".overseer"), { recursive: true });
            writeFileSync(legacy, "");
          }
          const child = fixture.spawn(true, { OVERSEER_PROJECT_DIR: "" });
          const first = await child.stdout.getReader().read();
          expect(new TextDecoder().decode(first.value)).toContain(
            `overseerd listening on 127.0.0.1:${fixture.port}`,
          );
          child.stdin.end();
          expect(await child.exited).toBe(0);
          expect(readFileSync(existing ? legacy : applicationSupport, "utf8").slice(0, 15)).toBe(
            "SQLite format 3",
          );
          expect(existsSync(existing ? applicationSupport : project)).toBe(false);
        } finally {
          await fixture.close();
        }
      },
    );
  }
});
