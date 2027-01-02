import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { png } from "./png-fixture.ts";
import {
  browserGuidance,
  installedBrowser,
  loadNodeReplSkillGuidance,
  NODE_REPL_ADD_MODULE_DIR_TOOL_NAME,
  NODE_REPL_JS_TOOL_NAME,
  NODE_REPL_RESET_TOOL_NAME,
  nodeReplToolNames,
  NodeReplWorkerPool,
  resolveNodeReplBinary,
  sanitizedNodeReplEnv,
  withoutPictures,
  type NodeReplKernelStatus,
  type NodeReplUntrustedToolResult,
} from "./node-repl-worker.ts";

const realBinary = resolveNodeReplBinary();
const openPools: NodeReplWorkerPool[] = [];
const tempDirs: string[] = [];

function restoreEnv(values: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(values))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
}

function trackPool(pool: NodeReplWorkerPool): NodeReplWorkerPool {
  openPools.push(pool);
  return pool;
}

afterEach(async () => {
  while (openPools.length > 0) {
    const pool = openPools.pop();
    if (pool) await pool.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("node-repl-worker guidance", () => {
  test("exports the names of its tools", () => {
    expect(nodeReplToolNames).toEqual([
      NODE_REPL_JS_TOOL_NAME,
      NODE_REPL_RESET_TOOL_NAME,
      NODE_REPL_ADD_MODULE_DIR_TOOL_NAME,
    ]);
  });

  test("loads skill guidance from disk or falls back cleanly when missing", () => {
    const fallback = loadNodeReplSkillGuidance("/nonexistent/node-repl/SKILL.md");
    expect(fallback).toContain("nodeRepl.write");
    expect(fallback).toContain("nodeRepl.emitImage");
    expect(fallback).toContain("nodeRepl.loaders");
    expect(fallback).toContain("var");

    const loaded = loadNodeReplSkillGuidance();
    expect(loaded).toContain("nodeRepl.write");
    expect(loaded).toContain("nodeRepl.emitImage");
    expect(loaded).toContain("nodeRepl.loaders");
  });

  test("she is told which browser is there to drive, and at once if there is none", () => {
    const folder = mkdtempSync(join(tmpdir(), "overseer-browser-"));
    tempDirs.push(folder);
    const browser = join(folder, "google-chrome-stable");
    writeFileSync(browser, "#!/bin/sh\n", { mode: 0o755 });
    expect(installedBrowser(false, `/nonexistent:${folder}`)).toBe(browser);
    expect(browserGuidance(browser)).toContain(`executablePath: "${browser}"`);
    expect(browserGuidance(undefined)).toContain("No browser");
  });

  test("the program is found where the installation of its tools is set", () => {
    const root = mkdtempSync(join(tmpdir(), "overseer-sky-cua-"));
    tempDirs.push(root);
    const program = join(root, "bin", "node_repl");
    mkdirSync(join(root, "bin"));
    writeFileSync(program, "#!/bin/sh\n", { mode: 0o755 });
    const { OVERSEER_NODE_REPL_BIN, SKY_CUA_ROOT } = process.env;
    delete process.env.OVERSEER_NODE_REPL_BIN;
    process.env.SKY_CUA_ROOT = root;
    try {
      expect(resolveNodeReplBinary()).toBe(program);
    } finally {
      restoreEnv({ OVERSEER_NODE_REPL_BIN, SKY_CUA_ROOT });
    }
  });

  test("gracefully reports available: false and returns undefined binding when binary is missing", () => {
    const pool = trackPool(
      new NodeReplWorkerPool({ binaryPath: "/nonexistent/sky-cua/bin/node_repl" }),
    );
    expect(pool.available).toBe(false);
    expect(pool.binaryPath).toBeNull();

    const status = pool.getStatus("sess-missing");
    expect(status.available).toBe(false);
    expect(status.running).toBe(false);
    expect(status.pid).toBeNull();
    expect(status.binaryPath).toBeNull();

    expect(pool.bind({ sessionId: "sess-missing" })).toBeUndefined();
  });
});

function createMockReplPool(onStatusChange?: (status: NodeReplKernelStatus) => void) {
  const dir = mkdtempSync(join(tmpdir(), "overseer-node-repl-mock-"));
  tempDirs.push(dir);
  const scriptPath = join(dir, "mock-node-repl.mjs");
  writeFileSync(
    scriptPath,
    [
      'import readline from "node:readline";',
      "let counter = 0;",
      "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
      'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'rl.on("line", (line) => {',
      "  if (!line.trim()) return;",
      "  const msg = JSON.parse(line);",
      '  if (msg.method === "initialize") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "mock-node-repl", version: "0.0.1" } } });',
      "    return;",
      "  }",
      '  if (msg.method === "tools/call") {',
      "    const { name, arguments: args } = msg.params;",
      '    if (name === "js" && args.code === "__CRASH__") {',
      '      process.stderr.write("simulated crash\\n");',
      "      process.exit(17);",
      "    }",
      '    if (name === "js" && args.code === "__HANG__") {',
      "      return;",
      "    }",
      '    if (name === "js" && args.code.startsWith("__CONTENT__")) {',
      '      send({ jsonrpc: "2.0", id: msg.id, result: { content: JSON.parse(args.code.slice(11)), isError: false } });',
      "      return;",
      "    }",
      '    if (name === "js") {',
      "      counter += 1;",
      '      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `mock:${counter}:${args.code}` }], isError: false } });',
      "      return;",
      "    }",
      '    if (name === "js_reset") {',
      "      counter = 0;",
      '      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "true" }], isError: false } });',
      "      return;",
      "    }",
      '    if (name === "turn_ended") {',
      '      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "{}" }], isError: false } });',
      "      return;",
      "    }",
      "  }",
      "});",
    ].join("\n"),
    "utf8",
  );
  chmodSync(scriptPath, 0o755);

  return trackPool(
    new NodeReplWorkerPool({
      binaryPath: scriptPath,
      onStatusChange,
      spawnProcess: (bin, args, opts) =>
        spawn(process.execPath, [bin, ...args], {
          cwd: opts.cwd,
          env: opts.env,
          stdio: ["pipe", "pipe", "pipe"],
        }),
    }),
  );
}

describe("node-repl-worker mocked transport, crash recovery and validation", () => {
  test("recovers cleanly after a worker process crash and updates status callbacks", async () => {
    const events: NodeReplKernelStatus[] = [];
    const pool = createMockReplPool((status) => events.push(status));

    const first = await pool.evalJs("sess-crash", { code: "hello", title: "Step 1" });
    expect(first.text).toBe("mock:1:hello");
    const firstPid = pool.getStatus("sess-crash").pid;
    expect(firstPid).not.toBeNull();

    await expect(pool.evalJs("sess-crash", { code: "__CRASH__", title: "Boom" })).rejects.toThrow(
      /exited with code 17|simulated crash/iu,
    );
    expect(pool.getStatus("sess-crash").running).toBe(false);
    expect(pool.getStatus("sess-crash").lastError).toMatch(/17|simulated crash/iu);

    // Next call lazily respawns a clean kernel with counter reset to 1.
    const recovered = await pool.evalJs("sess-crash", { code: "after-crash", title: "Step 2" });
    expect(recovered.text).toBe("mock:1:after-crash");
    expect(pool.getStatus("sess-crash").running).toBe(true);
    expect(pool.getStatus("sess-crash").pid).not.toBe(firstPid);
    expect(events.some((e) => e.activeCallTitle === "Step 1")).toBe(true);
    expect(events.some((e) => e.activeCallTitle === "Step 2")).toBe(true);
  });

  test("aborts in-flight call cleanly via AbortSignal", async () => {
    const titles: (string | null)[] = [];
    const pool = createMockReplPool((status) => titles.push(status.activeCallTitle));
    const controller = new AbortController();
    const callPromise = pool.evalJs(
      "sess-abort",
      { code: "__HANG__", title: "Slow call" },
      { signal: controller.signal },
    );

    await until(() => titles.includes("Slow call"));
    controller.abort();
    await expect(callPromise).rejects.toMatchObject({ name: "AbortError" });
  });

  test("runs whatever was read before, while its session is current and its arguments are valid", async () => {
    const pool = createMockReplPool();
    let current = true;
    const binding = pool.bind({ sessionId: "sess-guard", isCurrent: () => current })!;
    const run = (code: string, untrustedSources?: string[]) =>
      binding.invoke("js", { code }, { toolCallId: code, untrustedSources });

    for (const [index, sources] of [
      undefined,
      ["node-repl"],
      ["portable-mcp"],
      ["public-web-verify", "fastmail", "batch"],
    ].entries())
      expect(await run("ok", sources)).toMatchObject({
        kind: "untrusted",
        source: "node-repl",
        data: { text: `mock:${index + 1}:ok` },
      });

    // Relative path rejected by js_add_node_module_dir schema.
    const badPath = await binding.invoke(
      "js_add_node_module_dir",
      { path: "relative/node_modules" },
      { toolCallId: "c3" },
    );
    expect(badPath).toMatchObject({ kind: "denied" });

    // Stale session binding denied.
    current = false;
    expect(await run("stale")).toMatchObject({ kind: "denied" });

    // Status listing and explicit closeSession lifecycle.
    expect(pool.listStatuses().some((s) => s.sessionId === "sess-guard" && s.running)).toBe(true);
    await pool.closeSession("sess-guard");
    expect(pool.getStatus("sess-guard").running).toBe(false);
    expect(pool.getStatus("sess-guard").pid).toBeNull();
  });

  test("a stopped call frees its session, and no other one waits for it", async () => {
    const pool = createMockReplPool();
    const text = async (session: string, code: string) =>
      (await pool.evalJs(session, { code })).text;
    expect(await text("one", "a")).toBe("mock:1:a");
    expect(await text("other", "a")).toBe("mock:1:a");

    const stop = new AbortController();
    const stuck = pool
      .evalJs("one", { code: "__HANG__" }, { signal: stop.signal })
      .catch((error: unknown) => error);
    // Answered while the first one still hangs.
    expect(await text("other", "b")).toBe("mock:2:b");
    stop.abort();
    expect(await stuck).toMatchObject({ name: "AbortError" });

    expect(await text("one", "again")).toEndWith(":again");
    expect(await text("other", "c")).toBe("mock:3:c");
  });

  test("the pool is closed only once every process is gone, also one that was closing", async () => {
    const pool = createMockReplPool();
    await pool.evalJs("closing", { code: "a" });
    const { pid } = pool.getStatus("closing");
    void pool.closeSession("closing");
    await pool.close();
    expect(() => process.kill(pid!, 0)).toThrow("ESRCH");
  });

  test("a very long output says where it was cut, and an unbroken one is not left out", async () => {
    const pool = createMockReplPool();
    const said = async (text: string) => {
      const code = `__CONTENT__${JSON.stringify([{ type: "text", text }])}`;
      return (await pool.evalJs("long", { code })).text;
    };
    const digits = "7".repeat(10_000);
    expect(await said(digits)).toBe(digits);

    const lines = "hello world\n".repeat(30_000);
    const [shown, note] = (await said(lines)).split("\n[Cut here: ");
    expect(lines).toStartWith(shown!);
    expect(note).toStartWith(`these are the first ${shown!.length} of ${lines.length} characters.`);
  });

  test("a session works again after a restart, and begins empty", async () => {
    const before = createMockReplPool();
    await before.evalJs("kept-id", { code: "a" });
    await before.close();
    const after = createMockReplPool();
    expect((await after.evalJs("kept-id", { code: "b" })).text).toBe("mock:1:b");
  });
});

/** What the session returns if it emits `bytes` as a picture. */
async function emitted(bytes: Uint8Array, mimeType: string) {
  const data = Buffer.from(bytes).toString("base64");
  const content = [{ type: "image", mimeType, data }];
  const pool = createMockReplPool();
  const result = await pool.evalJs("pictures", { code: `__CONTENT__${JSON.stringify(content)}` });
  return result.images[0]!;
}

const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

describe("pictures", () => {
  test("a small one arrives as it is meant to be seen", async () => {
    const image = await emitted(png(8, 6), "image/png");
    expect(image).toMatchObject({ mimeType: "image/png", width: 8, height: 6 });
    expect(image).not.toHaveProperty("original");
    if (!("data" in image)) throw new Error("No picture");
    const { width, height } = await new Bun.Image(Buffer.from(image.data, "base64")).metadata();
    expect([width, height]).toEqual([8, 6]);
  });

  test("a large one is made smaller, and she is told its real size", async () => {
    const image = await emitted(png(3136, 1000), "image/png");
    expect(image).toMatchObject({
      width: 1568,
      height: 500,
      original: { width: 3136, height: 1000 },
    });
  });

  test("one of a kind that not every model takes is converted", async () => {
    const image = await emitted(GIF, "image/gif");
    if (!("data" in image)) throw new Error("No picture");
    expect(["image/png", "image/jpeg", "image/webp"]).toContain(image.mimeType);
    const { format } = await new Bun.Image(Buffer.from(image.data, "base64")).metadata();
    expect(image.mimeType).toBe(`image/${format}`);
  });

  test("what is no picture is described with what to do, and never sent to a model", async () => {
    const whole = png(64, 64);
    for (const broken of [Buffer.from("no picture"), whole.subarray(0, whole.length / 2)]) {
      const image = await emitted(broken, "image/png");
      expect(image).not.toHaveProperty("data");
      expect(image).toMatchObject({ notShown: expect.stringContaining("Emit it again") });
    }
  });

  test("a written copy has the reason in place of the picture, and other results stay", () => {
    const image = { mimeType: "image/png", data: "AAAA", width: 1, height: 1 };
    const data = { text: "42", isError: false, images: [image] };
    for (const source of ["node-repl", "phone_files", "portable-mcp"])
      expect(withoutPictures({ kind: "untrusted", source, data }, "Later")).toEqual({
        kind: "untrusted",
        source,
        data: {
          ...data,
          images: [{ mimeType: "image/png", width: 1, height: 1, notShown: "Later" }],
        },
      });
    const other = { kind: "untrusted", source: "fastmail", data };
    expect(withoutPictures(other, "Later")).toBe(other);
  });
});

describe.skipIf(!realBinary)("node-repl-worker live integration with sky-cua node_repl", () => {
  test("persists top-level var bindings across calls and clears them on js_reset", async () => {
    const pool = trackPool(new NodeReplWorkerPool({ binaryPath: realBinary }));
    expect(pool.available).toBe(true);

    const binding = pool.bind({ sessionId: "live-persist" });
    expect(binding).toBeDefined();

    const first = (await binding!.invoke(
      "js",
      { code: "var counter = 41; nodeRepl.write(counter);", title: "Init counter" },
      { toolCallId: "t1" },
    )) as NodeReplUntrustedToolResult;
    expect(first.kind).toBe("untrusted");
    expect(first.source).toBe("node-repl");
    expect(first.data.isError).toBe(false);
    expect(first.data.text.trim()).toBe("41");

    const second = (await binding!.invoke(
      "js",
      { code: "nodeRepl.write(counter + 1);", title: "Increment counter" },
      { toolCallId: "t2" },
    )) as NodeReplUntrustedToolResult;
    expect(second.data.isError).toBe(false);
    expect(second.data.text.trim()).toBe("42");

    const status = pool.getStatus("live-persist");
    expect(status.running).toBe(true);
    expect(status.turnCount).toBe(2);
    expect(status.pid).not.toBeNull();

    // Reset kernel and verify binding is cleared.
    const resetRes = (await binding!.invoke(
      "js_reset",
      {},
      { toolCallId: "t3" },
    )) as NodeReplUntrustedToolResult;
    expect(resetRes.data.isError).toBe(false);

    const afterReset = (await binding!.invoke(
      "js",
      { code: "nodeRepl.write(typeof counter);", title: "Verify reset" },
      { toolCallId: "t4" },
    )) as NodeReplUntrustedToolResult;
    expect(afterReset.data.isError).toBe(false);
    expect(afterReset.data.text.trim()).toBe("undefined");
  });

  test("supports nodeRepl.loaders.sharp() and nodeRepl.emitImage() live", async () => {
    const pool = trackPool(new NodeReplWorkerPool({ binaryPath: realBinary }));
    const binding = pool.bind({ sessionId: "live-sharp" });
    expect(binding).toBeDefined();

    const code = [
      "var sharpMod = await nodeRepl.loaders.sharp();",
      'var sharp = typeof sharpMod === "function" ? sharpMod : sharpMod.default;',
      "var png = await sharp({ create: { width: 8, height: 6, channels: 4, background: { r: 12, g: 180, b: 90, alpha: 1 } } }).png().toBuffer();",
      "await nodeRepl.emitImage(png);",
      "nodeRepl.setResponseMeta({ width: 8, height: 6 });",
      'nodeRepl.write("emitted:" + png.byteLength);',
    ].join("\n");

    const res = (await binding!.invoke(
      "js",
      { code, title: "Render test image" },
      { toolCallId: "img-1" },
    )) as NodeReplUntrustedToolResult;

    expect(res.kind).toBe("untrusted");
    expect(res.source).toBe("node-repl");
    expect(res.data.isError).toBe(false);
    expect(res.data.text).toMatch(/^emitted:\d+$/u);
    expect(res.data.images.length).toBe(1);
    expect(res.data.images[0]?.mimeType).toBe("image/png");
    const [image] = res.data.images;
    if (!image || !("data" in image)) throw new Error("No picture");
    const decoded = Buffer.from(image.data, "base64");
    // PNG magic header: 89 50 4E 47
    expect(decoded[0]).toBe(0x89);
    expect(decoded[1]).toBe(0x50);
    expect(decoded[2]).toBe(0x4e);
    expect(decoded[3]).toBe(0x47);
    expect(res.data.meta).toMatchObject({ width: 8, height: 6 });
  });

  test("a call that runs out of time empties its own session and leaves another as it was", async () => {
    const pool = trackPool(new NodeReplWorkerPool({ binaryPath: realBinary }));
    const text = async (session: string, code: string, timeout_ms?: number) =>
      (await pool.evalJs(session, { code, ...(timeout_ms && { timeout_ms }) })).text.trim();
    for (const session of ["live-slow", "live-other"])
      expect(await text(session, "var kept = 42; nodeRepl.write(kept);")).toBe("42");

    expect(await text("live-slow", "await new Promise(() => {});", 1_000)).toMatch(/timed out/iu);
    expect(await text("live-slow", "nodeRepl.write(typeof kept);")).toBe("undefined");
    expect(await text("live-other", "nodeRepl.write(kept);")).toBe("42");
  });

  test("a stopped call ends even an endless loop and empties its session alone", async () => {
    const directory = mkdtempSync(join(tmpdir(), "overseer-node-repl-loop-"));
    tempDirs.push(directory);
    const started = join(directory, "started");
    const pool = trackPool(new NodeReplWorkerPool({ binaryPath: realBinary }));
    const run = async (session: string, code: string, signal?: AbortSignal) =>
      (await pool.evalJs(session, { code }, { signal })).text.trim();
    for (const session of ["live-loop", "live-other"])
      expect(await run(session, "var kept = 42; nodeRepl.write(kept);")).toBe("42");

    const stop = new AbortController();
    const loop = `(await import("node:fs")).writeFileSync(${JSON.stringify(started)}, ""); while (true) {}`;
    const stuck = run("live-loop", loop, stop.signal).catch((error: unknown) => error);
    await until(() => existsSync(started));
    stop.abort();
    expect(await stuck).toMatchObject({ name: "AbortError" });

    expect(await run("live-loop", "nodeRepl.write(typeof kept);")).toBe("undefined");
    expect(await run("live-other", "nodeRepl.write(kept);")).toBe("42");
  });

  test("delivers turn_ended hook without error on a running session and no-ops when idle", async () => {
    const pool = trackPool(new NodeReplWorkerPool({ binaryPath: realBinary }));
    expect(await pool.endTurn("live-turn-idle", "turn-0")).toBe(false);

    const res = await pool.evalJs("live-turn", { code: 'nodeRepl.write("ok");' });
    expect(res.text.trim()).toBe("ok");

    expect(await pool.endTurn("live-turn", "turn-1")).toBe(true);
  });

  test("scrubs environment secrets and credential shapes from js output", async () => {
    const envSecret = "overseer-super-secret-token-987654321";
    const pool = trackPool(
      new NodeReplWorkerPool({
        binaryPath: realBinary,
        env: { ...process.env, OVERSEER_TEST_API_KEY: envSecret },
      }),
    );
    const binding = pool.bind({ sessionId: "live-scrub" });
    expect(binding).toBeDefined();

    const code = [
      `nodeRepl.write(${JSON.stringify(`env=${envSecret}`)});`,
      'nodeRepl.write(" key=sk-live_1234567890abcdef1234567890");',
      'nodeRepl.write(" auth=Bearer abcdefghijklmnop123456");',
    ].join("\n");

    const res = (await binding!.invoke(
      "js",
      { code, title: "Secret scrub check" },
      { toolCallId: "scrub-1" },
    )) as NodeReplUntrustedToolResult;

    expect(res.data.isError).toBe(false);
    expect(res.data.text).not.toContain(envSecret);
    expect(res.data.text).not.toContain("sk-live_1234567890abcdef1234567890");
    expect(res.data.text).not.toContain("abcdefghijklmnop123456");
    expect(res.data.text).toContain("[redacted]");
    expect(res.data.text).toContain("[redacted key]");
    expect(res.data.text).toContain("Bearer [redacted]");
  });

  test("strips daemon secrets from child env, reaps idle kernels, and prevents closeSession orphan respawn", async () => {
    const clean = sanitizedNodeReplEnv({
      PATH: "/usr/bin",
      HOME: "/Users/test",
      OPENAI_API_KEY: "sk-openai-secret",
      FIREWORKS_API_KEY: "fw-secret",
      OP_SERVICE_ACCOUNT_TOKEN: "ops_secret",
      OVERSEER_CONTROL_TOKEN: "ctrl-secret",
      MY_CUSTOM_SAFE_VAR: "ok",
    });
    expect(clean.PATH).toBe("/usr/bin");
    expect(clean.HOME).toBe("/Users/test");
    expect(clean.MY_CUSTOM_SAFE_VAR).toBe("ok");
    expect(clean.OPENAI_API_KEY).toBeUndefined();
    expect(clean.FIREWORKS_API_KEY).toBeUndefined();
    expect(clean.OP_SERVICE_ACCOUNT_TOKEN).toBeUndefined();
    expect(clean.OVERSEER_CONTROL_TOKEN).toBeUndefined();

    const pool = trackPool(new NodeReplWorkerPool({ binaryPath: realBinary, idleTtlMs: 120 }));

    // Idle kernel is reaped after idleTtlMs without errors.
    const ok = await pool.evalJs("idle-reap-sess", { code: 'nodeRepl.write("hi");' });
    expect(ok.text.trim()).toBe("hi");
    expect(pool.getStatus("idle-reap-sess").running).toBe(true);
    await until(() => !pool.getStatus("idle-reap-sess").running);

    // One that can come back stays, and is asked about again each time.
    let asked = 0;
    let staysOpen = true;
    const keeps = trackPool(
      new NodeReplWorkerPool({
        binaryPath: realBinary,
        idleTtlMs: 20,
        staysOpen: (sessionId) => sessionId === "break" && ++asked > 0 && staysOpen,
      }),
    );
    await keeps.evalJs("break", { code: "var aside = 42;" });
    await until(() => asked > 2);
    expect((await keeps.evalJs("break", { code: "nodeRepl.write(aside);" })).text).toBe("42");
    staysOpen = false;
    await until(() => !keeps.getStatus("break").running);

    // Queued call rejects instead of spawning an orphan kernel when closeSession runs.
    const p1 = pool
      .evalJs("close-race", {
        code: "await new Promise(() => {});",
      })
      .catch((error: unknown) => error);
    const p2 = pool
      .evalJs("close-race", { code: 'nodeRepl.write("2");' })
      .catch((error: unknown) => error);
    await until(() => pool.getStatus("close-race").running);
    await pool.closeSession("close-race");
    expect(await p1).toBeInstanceOf(Error);
    const err2 = await p2;
    expect(err2).toBeInstanceOf(Error);
    expect((err2 as Error).message).toMatch(/closed/iu);
    expect(pool.getStatus("close-race").running).toBe(false);
  });
});
