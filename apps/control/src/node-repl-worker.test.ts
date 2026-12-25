import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import {
  assertNotUntrustedPluginScope,
  loadNodeReplSkillGuidance,
  NODE_REPL_ADD_MODULE_DIR_TOOL_NAME,
  NODE_REPL_JS_TOOL_NAME,
  NODE_REPL_RESET_TOOL_NAME,
  nodeReplToolNames,
  NodeReplWorkerPool,
  resolveNodeReplBinary,
  sanitizedNodeReplEnv,
  TWO_TIER_ROUTING_GUIDANCE,
  type NodeReplKernelStatus,
  type NodeReplUntrustedToolResult,
} from "./node-repl-worker.ts";

const realBinary = resolveNodeReplBinary();
const openPools: NodeReplWorkerPool[] = [];
const tempDirs: string[] = [];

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

describe("node-repl-worker guidance and trust boundary", () => {
  test("exports expected tool names and two-tier routing guidance", () => {
    expect(nodeReplToolNames).toEqual([
      NODE_REPL_JS_TOOL_NAME,
      NODE_REPL_RESET_TOOL_NAME,
      NODE_REPL_ADD_MODULE_DIR_TOOL_NAME,
    ]);
    expect(TWO_TIER_ROUTING_GUIDANCE).toContain("Tier 1");
    expect(TWO_TIER_ROUTING_GUIDANCE).toContain("Tier 2");
    expect(TWO_TIER_ROUTING_GUIDANCE).toContain("spawn_agent");
    expect(TWO_TIER_ROUTING_GUIDANCE).toContain("<untrusted_data_");
    expect(TWO_TIER_ROUTING_GUIDANCE).toContain("~/.overseer");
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

  test("assertNotUntrustedPluginScope blocks plugin-subagent and allows main-brain / local-worker", () => {
    expect(() => assertNotUntrustedPluginScope({ kind: "main-brain" })).not.toThrow();
    expect(() => assertNotUntrustedPluginScope({ kind: "local-worker" })).not.toThrow();
    expect(() => assertNotUntrustedPluginScope({ kind: "plugin-subagent" })).toThrow(
      /plugin-subagent|trust boundary/iu,
    );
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

    // Trust boundary still throws even when binary is unavailable.
    expect(() =>
      pool.bind({ sessionId: "sess-missing", caller: { kind: "plugin-subagent" } }),
    ).toThrow(/plugin-subagent/iu);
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

describe("node-repl-worker mocked transport, crash recovery, and security gates", () => {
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
    const pool = createMockReplPool();
    const controller = new AbortController();
    const callPromise = pool.evalJs(
      "sess-abort",
      { code: "__HANG__", title: "Slow call" },
      { signal: controller.signal },
    );

    setTimeout(() => controller.abort(), 50);
    await expect(callPromise).rejects.toMatchObject({ name: "AbortError" });
  });

  test("enforces untrusted remote chain guard, isCurrent, and strict Zod validation", async () => {
    const pool = createMockReplPool();
    let current = true;
    const binding = pool.bind({
      sessionId: "sess-guard",
      isCurrent: () => current,
      caller: { kind: "main-brain" },
    });
    expect(binding).toBeDefined();

    // Untrusted remote source denied by default.
    const blocked = await binding!.invoke(
      "js",
      { code: "ok" },
      { toolCallId: "c1", untrustedSources: ["portable-mcp"] },
    );
    expect(blocked).toMatchObject({ kind: "denied" });

    // Multi-step chaining from node-repl itself is allowed.
    const selfChain = (await binding!.invoke(
      "js",
      { code: "ok" },
      { toolCallId: "c2", untrustedSources: ["node-repl"] },
    )) as NodeReplUntrustedToolResult;
    expect(selfChain.kind).toBe("untrusted");
    expect(selfChain.source).toBe("node-repl");
    expect(selfChain.data.text).toBe("mock:1:ok");

    // Relative path rejected by js_add_node_module_dir schema.
    const badPath = await binding!.invoke(
      "js_add_node_module_dir",
      { path: "relative/node_modules" },
      { toolCallId: "c3" },
    );
    expect(badPath).toMatchObject({ kind: "denied" });

    // Explicit allowUntrustedRemoteChain permits remote-tainted calls when authorized.
    const allowedBinding = pool.bind({
      sessionId: "sess-guard",
      allowUntrustedRemoteChain: true,
    });
    const allowed = (await allowedBinding!.invoke(
      "js",
      { code: "ok2" },
      { toolCallId: "c4", untrustedSources: ["portable-mcp"] },
    )) as NodeReplUntrustedToolResult;
    expect(allowed.kind).toBe("untrusted");
    expect(allowed.data.text).toBe("mock:2:ok2");

    // Stale session binding denied.
    current = false;
    const stale = await binding!.invoke("js", { code: "stale" }, { toolCallId: "c5" });
    expect(stale).toMatchObject({ kind: "denied" });

    // Status listing and explicit closeSession lifecycle.
    expect(pool.listStatuses().some((s) => s.sessionId === "sess-guard" && s.running)).toBe(true);
    await pool.closeSession("sess-guard");
    expect(pool.getStatus("sess-guard").running).toBe(false);
    expect(pool.getStatus("sess-guard").pid).toBeNull();
  });
});

describe.skipIf(!realBinary)("node-repl-worker live integration with sky-cua node_repl", () => {
  test("persists top-level var bindings across calls and clears them on js_reset", async () => {
    const pool = trackPool(new NodeReplWorkerPool({ binaryPath: realBinary }));
    expect(pool.available).toBe(true);

    const binding = pool.bind({
      sessionId: "live-persist",
      caller: { kind: "main-brain" },
    });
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
    const binding = pool.bind({ sessionId: "live-sharp", caller: { kind: "local-worker" } });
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
    const decoded = Buffer.from(res.data.images[0]!.data, "base64");
    // PNG magic header: 89 50 4E 47
    expect(decoded[0]).toBe(0x89);
    expect(decoded[1]).toBe(0x50);
    expect(decoded[2]).toBe(0x4e);
    expect(decoded[3]).toBe(0x47);
    expect(res.data.meta).toMatchObject({ width: 8, height: 6 });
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
    const binding = pool.bind({ sessionId: "live-scrub", caller: { kind: "main-brain" } });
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

  test("strips daemon secrets from child env, blocks batch chaining, reaps idle kernels, and prevents closeSession orphan respawn", async () => {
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

    // Parallel batch source must NOT bypass the untrusted chain gate.
    const pool = trackPool(new NodeReplWorkerPool({ binaryPath: realBinary, idleTtlMs: 120 }));
    const binding = pool.bind({ sessionId: "batch-gate", caller: { kind: "main-brain" } })!;
    const batchDenied = await binding.invoke(
      "js",
      { code: 'nodeRepl.write("x");' },
      { toolCallId: "b-1", untrustedSources: ["batch"] },
    );
    expect(batchDenied).toMatchObject({ kind: "denied" });

    // Idle kernel is reaped after idleTtlMs without errors.
    const ok = await pool.evalJs("idle-reap-sess", { code: 'nodeRepl.write("hi");' });
    expect(ok.text.trim()).toBe("hi");
    expect(pool.getStatus("idle-reap-sess").running).toBe(true);
    await until(() => !pool.getStatus("idle-reap-sess").running);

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
