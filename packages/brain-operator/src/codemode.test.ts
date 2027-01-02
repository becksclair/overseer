import { expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { GIVE_UP_MS } from "@overseer/test-support";
import {
  CODEMODE_TOOL_DESCRIPTION,
  codeModeNamedNamespaces,
  createCodeModeDiscoveryGlobals,
  createCodeModeSandbox,
  parseCodeModeSource,
  renderCodeModeSection,
  type CodeModeDiscoveryCatalog,
  type CodeModeTool,
} from "./codemode.ts";

test("sandbox runs async tool chains, keeps store writes on success, and rejects ambient I/O", async () => {
  const seen: unknown[] = [];
  const tools: CodeModeTool[] = [
    {
      name: "tidal-search",
      description: "Search Tidal tracks",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      execute(args) {
        seen.push(args);
        return { tracks: [{ id: "t1", title: "Sunset" }] };
      },
    },
  ];
  const sandbox = createCodeModeSandbox({ tools, timeoutMs: GIVE_UP_MS });
  try {
    const saved: Record<string, unknown> = { runs: 1 };
    const result = await sandbox.execute(
      `
        const res = await tools.tidal_search({ query: "sunset" });
        store("runs", (load("runs") ?? 0) + 1);
        text("found:" + res.tracks.length);
        return { first: res.tracks[0].title, noFetch: typeof fetch === "undefined" };
      `,
      { store: saved },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({ first: "Sunset", noFetch: true });
    expect(result.output).toEqual([{ type: "text", text: "found:1" }]);
    expect(result.storeWrites).toEqual({ set: { runs: 2 }, delete: [] });
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]?.name).toBe("tidal-search");
    expect(result.calls[0]?.status).toBe("ok");
    expect(seen).toEqual([{ query: "sunset" }]);
  } finally {
    await sandbox.close();
  }
});

test("a script can wait, also for the first of two, and a cleared timer does not run", async () => {
  using clock = stoppedClock();
  const asked = Promise.withResolvers<void>();
  const sandbox = createCodeModeSandbox({
    timeoutMs: Number.POSITIVE_INFINITY,
    globals: [{ name: "ready", execute: () => asked.resolve() }],
  });
  try {
    const run = sandbox.execute(
      `// @options: {"timeout_ms": 120000}
        const sleep = (ms) => new Promise((done) => setTimeout(done, ms, "waited"));
        let cleared = true;
        const timer = setTimeout(() => (cleared = false), 1000);
        clearTimeout(timer);
        const first = Promise.race([sleep(6000), sleep(60_000).then(() => "late")]);
        await ready();
        return { first: await first, cleared };`,
    );
    await asked.promise;
    await clock.pass(6000);
    expect(await run).toMatchObject({ ok: true, value: { first: "waited", cleared: true } });
  } finally {
    await sandbox.close();
  }
});

test("discovery globals support lazy namespace warming and compact TypeScript signatures", async () => {
  let warmed = false;
  const getCatalog = (): CodeModeDiscoveryCatalog => ({
    namespaces: [
      {
        name: "bifrost",
        description: "Control Bex TV and Bex FM.",
        pending: !warmed,
      },
    ],
    tools: warmed
      ? [
          {
            name: "bifrost__now_playing",
            namespace: "bifrost",
            description: "Inspect what is currently playing on a screen.",
            inputSchema: {
              type: "object",
              properties: { target: { type: "string" } },
            },
          },
        ]
      : [],
  });

  const globals = createCodeModeDiscoveryGlobals(getCatalog, async (globalName, args, catalog) => {
    const targets = codeModeNamedNamespaces(catalog, globalName, args);
    if (targets.some((ns) => ns.name === "bifrost" && ns.pending)) {
      warmed = true;
    }
  });
  const sandbox = createCodeModeSandbox({ globals, timeoutMs: GIVE_UP_MS });
  try {
    expect(CODEMODE_TOOL_DESCRIPTION).toContain("api(");
    expect(renderCodeModeSection(getCatalog(), 500)).toContain("bifrost");

    const result = await sandbox.execute(`return await api("bifrost");`);
    const asked = await sandbox.execute(
      `const [a, b] = await Promise.all([searchTools("issues"), searchTools({ query: "issues" })]);
       return JSON.stringify(a) === JSON.stringify(b);`,
    );
    expect(asked).toMatchObject({ ok: true, value: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(warmed).toBe(true);
    expect(String(result.value)).toContain("bifrost__now_playing");
  } finally {
    await sandbox.close();
  }
});

test("sandbox enforces abort signals and worker concurrency caps", async () => {
  let releaseTool!: () => void;
  const toolStarted = new Promise<void>((resolve) => {
    releaseTool = resolve;
  });
  let finishTool!: () => void;
  const toolGate = new Promise<void>((resolve) => {
    finishTool = resolve;
  });

  const sandbox = createCodeModeSandbox({
    maxConcurrentWorkers: 1,
    timeoutMs: GIVE_UP_MS,
    memoryLimitBytes: 16 * 1024 * 1024,
    tools: [
      {
        name: "slow",
        async execute(_args, { signal }) {
          releaseTool();
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve();
            signal.addEventListener("abort", () => resolve(), { once: true });
            void toolGate.then(resolve);
          });
          return "done";
        },
      },
    ],
  });
  try {
    const controller = new AbortController();
    const first = sandbox.execute(`return await tools.slow({});`, { signal: controller.signal });
    await toolStarted;

    // Second concurrent execution hits the worker cap immediately.
    const capped = await sandbox.execute(`return 1;`);
    expect(capped.ok).toBe(false);
    if (!capped.ok) {
      expect(capped.error.kind).toBe("sandbox");
      expect(capped.error.message).toContain("worker limit");
    }

    controller.abort();
    const aborted = await first;
    expect(aborted.ok).toBe(false);
    if (!aborted.ok) expect(aborted.error.kind).toBe("aborted");

    const parsed = parseCodeModeSource(`// @options: {"timeout_ms": 15000}\nreturn 42;`);
    expect(parsed.options.timeoutMs).toBe(15_000);
  } finally {
    finishTool();
    await sandbox.close();
  }
});

test("a run gets the slot of a finished one whose worker is still exiting", async () => {
  using timers = stoppedClock();
  const sandbox = createCodeModeSandbox({ maxConcurrentWorkers: 1, timeoutMs: GIVE_UP_MS });
  try {
    for (let run = 0; run < 5; run++)
      expect(await timers.through(sandbox.execute(`return ${run};`))).toMatchObject({
        ok: true,
        value: run,
      });
  } finally {
    await sandbox.close();
  }
});

test.each(["abort", "close"] as const)(
  "%s ends a run that is waiting for a worker to exit",
  async (how) => {
    const sandbox = createCodeModeSandbox({ maxConcurrentWorkers: 1, timeoutMs: GIVE_UP_MS });
    const controller = new AbortController();
    try {
      expect(await sandbox.execute("return 1;")).toMatchObject({ ok: true });
      const waiting = sandbox.execute("return 2;", { signal: controller.signal });
      // The first run's worker has not exited, so the second one is refused and waits.
      await new Promise((resolve) => setImmediate(resolve));
      if (how === "abort") controller.abort();
      else await sandbox.close();
      expect(await waiting).toMatchObject({ ok: false, error: { kind: "aborted" } });
    } finally {
      await sandbox.close();
    }
  },
);

test("a script that throws the worker limit's own message is not run again", async () => {
  let sends = 0;
  const send: CodeModeTool = {
    name: "send",
    inputSchema: { type: "object", properties: {} },
    execute: () => (sends += 1),
  };
  const sandbox = createCodeModeSandbox({
    tools: [send],
    maxConcurrentWorkers: 1,
    timeoutMs: GIVE_UP_MS,
  });
  try {
    const result = await sandbox.execute(
      `await tools.send({}); throw new Error("Code-mode worker limit reached (1)");`,
    );
    expect(result.ok).toBe(false);
    expect(sends).toBe(1);
  } finally {
    await sandbox.close();
  }
});

test("sandbox enforces memory limits", async () => {
  const sandbox = createCodeModeSandbox({
    timeoutMs: GIVE_UP_MS,
    memoryLimitBytes: 16 * 1024 * 1024,
  });
  try {
    const oom = await sandbox.execute(
      `const chunks = []; while (true) chunks.push("x".repeat(1024 * 1024));`,
    );
    expect(oom.ok).toBe(false);
    if (!oom.ok) {
      expect(oom.error.kind).toBe("script");
      expect(oom.error.message).toContain("out of memory");
    }
  } finally {
    await sandbox.close();
  }
});
