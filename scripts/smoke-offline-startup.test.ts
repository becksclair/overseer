import { afterEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { GIVE_UP_MS } from "../packages/test-support/src/index.ts";
import { verifyArchivedHelper } from "./build-mac-app.ts";
import { builtHelper, loopbackJson } from "./smoke-offline-startup.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const directory of roots.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function root() {
  const directory = await mkdtemp(join(tmpdir(), "overseer-artifact-gate-"));
  roots.push(directory);
  return directory;
}

/** A shell script laid out as an app's Contents/Helpers/overseerd. */
async function fakeHelper(at: string, body = "exit 1") {
  const helpers = join(at, "Overseer.app/Contents/Helpers");
  await mkdir(helpers, { recursive: true });
  const helper = join(helpers, "overseerd");
  await writeFile(helper, `#!/bin/sh\n${body}\n`);
  await chmod(helper, 0o755);
  return helper;
}

test("importing the smoke check and the Mac builder builds and starts nothing", async () => {
  const temporary = await root();
  const imported = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `await import(${JSON.stringify(join(import.meta.dir, "smoke-offline-startup.ts"))});
       await import(${JSON.stringify(join(import.meta.dir, "build-mac-app.ts"))});`,
    ],
    {
      env: { ...process.env, TMPDIR: temporary },
      stdout: "pipe",
      stderr: "pipe",
      timeout: GIVE_UP_MS,
    },
  );
  expect(imported.stdout.toString()).toBe("");
  expect(imported.exitCode).toBe(0);
  expect(await readdir(temporary)).toEqual([]);
});

test("--helper takes only an executable overseerd in an app's Contents/Helpers", async () => {
  const directory = await root();
  const helper = await fakeHelper(directory);
  expect(await builtHelper(helper)).toBe(
    await Bun.$`realpath ${helper}`.text().then((t) => t.trim()),
  );
  const linked = join(directory, "linked-overseerd");
  await symlink(helper, linked);
  // A link resolves to the helper it names.
  expect(await builtHelper(linked)).toBe(await builtHelper(helper));

  // A relative path is resolved from the working directory.
  expect(await builtHelper(relative(process.cwd(), helper))).toBe(await builtHelper(helper));
  await expect(builtHelper(join(directory, "missing"))).rejects.toThrow("does not exist");
  await expect(builtHelper(join(directory, "Overseer.app/Contents/Helpers"))).rejects.toThrow(
    "built overseerd file",
  );
  const archive = join(directory, "Overseer-1.0.0-mac-arm64.zip");
  await writeFile(archive, "PK");
  await expect(builtHelper(archive)).rejects.toThrow("built overseerd file");
  await chmod(helper, 0o644);
  await expect(builtHelper(helper)).rejects.toThrow("executable");
  const loose = join(directory, "elsewhere/overseerd");
  await mkdir(join(directory, "elsewhere"));
  await writeFile(loose, "#!/bin/sh\n");
  await chmod(loose, 0o755);
  await expect(builtHelper(loose)).rejects.toThrow("Contents/Helpers");
  const outsideContents = join(directory, "Helpers/overseerd");
  await mkdir(join(directory, "Helpers"));
  await writeFile(outsideContents, "#!/bin/sh\n");
  await chmod(outsideContents, 0o755);
  await expect(builtHelper(outsideContents)).rejects.toThrow("Contents/Helpers");
  const folder = join(directory, "Folder/Helpers/overseerd");
  await mkdir(join(directory, "Folder/Helpers"), { recursive: true });
  await writeFile(folder, "#!/bin/sh\n");
  await chmod(folder, 0o755);
  await expect(builtHelper(folder)).rejects.toThrow("Contents/Helpers");

  const linuxHelper = join(directory, "Overseer/Helpers/overseerd");
  await mkdir(join(directory, "Overseer/Helpers"), { recursive: true });
  await writeFile(linuxHelper, "#!/bin/sh\n");
  await chmod(linuxHelper, 0o755);
  await expect(builtHelper(linuxHelper)).rejects.toThrow("Contents/Helpers");
  await mkdir(join(directory, "Overseer/Resources/overseerd"), { recursive: true });
  expect(await builtHelper(linuxHelper)).toBe(
    await Bun.$`realpath ${linuxHelper}`.text().then((t) => t.trim()),
  );
});

test("a helper that cannot start fails the check and leaves no temporary directory", async () => {
  const directory = await root();
  const temporary = join(directory, "tmp");
  await mkdir(temporary);
  const helper = await fakeHelper(directory, "echo refusing >&2; exit 3");
  const checked = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `const { smoke } = await import(${JSON.stringify(join(import.meta.dir, "smoke-offline-startup.ts"))});
       await smoke("helper", [${JSON.stringify(helper)}]);`,
    ],
    {
      env: { ...process.env, TMPDIR: temporary },
      stdout: "pipe",
      stderr: "pipe",
      timeout: GIVE_UP_MS,
    },
  );
  expect(checked.exitCode).not.toBe(0);
  expect(checked.stderr.toString()).toContain("overseerd exited with 3");
  expect(checked.stderr.toString()).toContain("refusing");
  expect(await readdir(temporary)).toEqual([]);
});

/** Run the real daemon with one fault in its Brain boot. The default session still works. */
async function checkBrokenBrain(setup: string, reason: string) {
  const home = await root();
  const temporary = await mkdtemp(join(home, "tmp-"));
  const daemon = join(import.meta.dir, "../apps/control/src/main.ts");
  const smoke = join(import.meta.dir, "smoke-offline-startup.ts");
  const command = [
    process.execPath,
    "--no-env-file",
    "-e",
    `${setup}
     const { main } = await import(${JSON.stringify(daemon)});
     await main();`,
  ];
  const checked = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `const { smoke } = await import(${JSON.stringify(smoke)});
       await smoke("helper", ${JSON.stringify(command)});`,
    ],
    { env: { PATH: process.env.PATH, HOME: home, TMPDIR: temporary }, timeout: GIVE_UP_MS },
  );
  expect(checked.stdout.toString()).toContain("voice session started and resumed");
  expect(checked.exitCode).not.toBe(0);
  expect(checked.stderr.toString()).toContain(reason);
  expect(await readdir(temporary)).toEqual([]);
}

test("a helper that starts and resumes but cannot recall memory fails the offline check", async () => {
  await checkBrokenBrain(
    "delete process.env.OVERSEER_HINDSIGHT_MCP_URL;",
    "The Brain did not offer memory_recall",
  );
});

test("the offline check rejects a helper that only sees the grant at startup", async () => {
  await checkBrokenBrain(
    `const file = process.env.OVERSEER_BRAIN_CREDENTIALS;
     if (file) {
       const { copyFileSync } = await import("node:fs");
       copyFileSync(file, file + ".snapshot");
       process.env.OVERSEER_BRAIN_CREDENTIALS = file + ".snapshot";
     }`,
    "The Brain did not admit the task after the grant appeared",
  );
});

test("the build checks the helper extracted from its ZIP, and removes a ZIP that fails", async () => {
  const directory = await root();
  const archive = join(directory, "Overseer-1.0.0-mac-arm64.zip");
  const checked: string[][] = [];
  const extractInto: string[] = [];
  const extract = (from: string, into: string) => {
    expect(from).toBe(archive);
    extractInto.push(into);
    writeFileSync(join(into, "extracted"), "");
  };

  await writeFile(archive, "PK");
  await verifyArchivedHelper(
    archive,
    async (_mode, command) => {
      // The check runs on the extraction while it still exists.
      expect(existsSync(join(extractInto[0]!, "extracted"))).toBe(true);
      checked.push(command);
    },
    extract,
  );
  expect(checked).toEqual([[join(extractInto[0]!, "Overseer.app/Contents/Helpers/overseerd")]]);
  expect(existsSync(archive)).toBe(true);
  expect(existsSync(extractInto[0]!)).toBe(false);

  await expect(
    verifyArchivedHelper(
      archive,
      async () => {
        throw new Error("overseerd exited with 1");
      },
      extract,
    ),
  ).rejects.toThrow(`The archived overseerd failed its startup check; removed ${archive}`);
  expect(existsSync(archive)).toBe(false);
  expect(existsSync(extractInto[1]!)).toBe(false);

  // An archive that cannot be extracted fails the same way.
  await writeFile(archive, "PK");
  await expect(
    verifyArchivedHelper(
      archive,
      async () => {},
      (_from, into) => {
        extractInto.push(into);
        throw new Error("ditto failed");
      },
    ),
  ).rejects.toThrow("failed its startup check");
  expect(existsSync(archive)).toBe(false);
  expect(existsSync(extractInto[2]!)).toBe(false);
});

test("a helper that cannot be spawned is rejected, and the caller exits with nothing left", async () => {
  const directory = await root();
  const notExecutable = join(directory, "Overseer.app/Contents/Helpers/overseerd");
  await fakeHelper(directory);
  await chmod(notExecutable, 0o644);
  for (const helper of [join(directory, "missing/overseerd"), notExecutable]) {
    const temporary = await mkdtemp(join(directory, "tmp-"));
    const caught = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `const { smoke } = await import(${JSON.stringify(join(import.meta.dir, "smoke-offline-startup.ts"))});
         try { await smoke("helper", [${JSON.stringify(helper)}]); } catch { console.log("caught"); }`,
      ],
      {
        env: { ...process.env, TMPDIR: temporary },
        stdout: "pipe",
        stderr: "pipe",
        timeout: GIVE_UP_MS,
      },
    );
    // A normal exit: nothing such as the egress trap is left holding the caller open.
    expect(caught.signalCode ?? null).toBeNull();
    expect(caught.exitCode).toBe(0);
    expect(caught.stdout.toString().trim()).toBe("caught");
    expect(await readdir(temporary)).toEqual([]);
  }
});

test("the check's own loopback reads bypass an inherited proxy", async () => {
  let proxied = 0;
  const sentinel = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        proxied += 1;
        socket.end();
      },
      data() {},
    },
  });
  const daemon = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, server) => (server.upgrade(request) ? undefined : Response.json({ ok: true })),
    websocket: { open: (socket) => void socket.send("ready"), message() {} },
  });
  try {
    const proxy = `http://127.0.0.1:${sentinel.port}`;
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      http_proxy: proxy,
      https_proxy: proxy,
      ALL_PROXY: proxy,
      NODE_USE_ENV_PROXY: "1",
    };
    const run = async (script: string) => {
      const child = Bun.spawn([process.execPath, "-e", script], {
        env,
        stdout: "pipe",
        stderr: "ignore",
        timeout: GIVE_UP_MS,
      });
      const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return stdout.trim();
    };
    const smokeModule = JSON.stringify(join(import.meta.dir, "smoke-offline-startup.ts"));
    // What the check uses: its JSON reads and the control WebSocket.
    expect(
      await run(`const { loopbackJson } = await import(${smokeModule});
        const body = await loopbackJson("http://127.0.0.1:${daemon.port}/health", ${GIVE_UP_MS});
        const ws = await new Promise((done) => {
          const socket = new WebSocket("ws://127.0.0.1:${daemon.port}/");
          socket.onmessage = (event) => { done(event.data); socket.close(); };
          socket.onerror = () => done("error");
        });
        console.log(JSON.stringify({ body, ws }));`),
    ).toBe(JSON.stringify({ body: { ok: true }, ws: "ready" }));
    expect(proxied).toBe(0);
    // Through smoke() itself: a helper serving the expected /health gets past it to the token wait.
    const directory = await root();
    const helper = await fakeHelper(directory);
    await writeFile(
      helper,
      `#!${process.execPath}
Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.OVERSEER_PORT), fetch() {
  setTimeout(() => process.exit(0), 500);
  return Response.json({ ok: true, operator: { status: "unavailable", reason: "credential-missing" } });
} });
// Never outlive a cancelled test run.
setTimeout(() => process.exit(0), ${GIVE_UP_MS});
`,
    );
    const temporary = await mkdtemp(join(directory, "tmp-"));
    expect(
      await run(`process.env.TMPDIR = ${JSON.stringify(temporary)};
        const { smoke } = await import(${smokeModule});
        await smoke("helper", [${JSON.stringify(helper)}]).catch((error) => console.log(error.message));`),
    ).toBe("the control token was not published: overseerd exited with 0");
    expect(proxied).toBe(0);
    expect(await readdir(temporary)).toEqual([]);
    // The control: fetch from the same environment does reach the sentinel.
    await run(`await fetch("http://127.0.0.1:${daemon.port}/health").catch(() => {});`);
    expect(proxied).toBeGreaterThan(0);
  } finally {
    sentinel.stop(true);
    daemon.stop(true);
  }
});

test("a loopback read ends at its deadline even while the body keeps arriving", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/json") return Response.json({ ok: true });
      if (url.pathname === "/status") return new Response("{}", { status: 503 });
      // "[", then a space every 35 ms. The rest of the JSON comes only when it is asked to finish.
      let sent = 0;
      let timer: ReturnType<typeof setInterval> | undefined;
      const body = new ReadableStream<string>({
        start(controller) {
          controller.enqueue("[");
          timer = setInterval(() => {
            if (url.pathname === "/trickle" || ++sent < 5) return controller.enqueue(" ");
            clearInterval(timer);
            controller.enqueue("1]");
            controller.close();
          }, 35);
        },
        cancel: () => clearInterval(timer),
      });
      return new Response(body, { headers: { "content-type": "application/json" } });
    },
  });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    expect(await loopbackJson(`${base}/json`, GIVE_UP_MS)).toEqual({ ok: true });
    expect(await loopbackJson(`${base}/status`, GIVE_UP_MS)).toBeUndefined();
    const started = performance.now();
    expect(await loopbackJson(`${base}/trickle`, 170)).toBeUndefined();
    expect(performance.now() - started).toBeGreaterThanOrEqual(160);
    // With room to finish, the same reply is read whole.
    expect(await loopbackJson(`${base}/finish`, GIVE_UP_MS)).toEqual([1]);
  } finally {
    server.stop(true);
  }
});
