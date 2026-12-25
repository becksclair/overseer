/**
 * Compiled-binary smoke entrypoint for `@earendil-works/pi-codemode`.
 *
 * Proves that QuickJS WASM, embedded worker threads, discovery (`api()`), async tool bridging,
 * sandbox isolation (no ambient I/O), timeout/abort termination, and memory caps work inside a
 * `bun build --compile` executable and exit naturally without lingering worker threads.
 */
import {
  createCodeModeDiscoveryGlobals,
  createCodeModeSandbox,
  type CodeModeDiscoveryCatalog,
  type CodeModeTool,
} from "../codemode.ts";
import { noticeLingering } from "./linger.ts";

const catalog: CodeModeDiscoveryCatalog = {
  namespaces: [
    {
      name: "demo",
      description: "Synthetic plugin namespace for compiled code-mode smoke verification.",
    },
  ],
  tools: [
    {
      name: "demo__list_items",
      namespace: "demo",
      description: "Return a synthetic page of items.",
      inputSchema: {
        type: "object",
        properties: { offset: { type: "number" } },
      },
      outputSchema: {
        type: "object",
        properties: {
          items: { type: "array", items: { type: "string" } },
          next_offset: { type: ["number", "null"] },
        },
        required: ["items", "next_offset"],
      },
    },
  ],
};

const tools: CodeModeTool[] = [
  {
    ...catalog.tools[0]!,
    async execute(args) {
      const offset = Number((args as { offset?: number } | undefined)?.offset ?? 0);
      if (offset === 0) return { items: ["alpha", "beta"], next_offset: 2 };
      return { items: ["gamma"], next_offset: null };
    },
  },
];

const sandbox = createCodeModeSandbox({
  tools,
  globals: createCodeModeDiscoveryGlobals(() => catalog),
  timeoutMs: 10_000,
  memoryLimitBytes: 16 * 1024 * 1024,
});

try {
  // 1. Discovery + multi-step paginated tool orchestration + filtering inside QuickJS
  const chain = await sandbox.execute(`
    const docs = await api("demo");
    const collected = [];
    let offset = 0;
    while (offset !== null) {
      const page = await tools.demo__list_items({ offset });
      collected.push(...page.items);
      offset = page.next_offset;
    }
    text("count:" + collected.length);
    return { hasDocs: typeof docs === "string" && docs.includes("demo__list_items"), items: collected };
  `);

  // 2. Sandbox isolation: no ambient host globals (fetch, process, Bun, require)
  const isolation = await sandbox.execute(`
    return {
      fetch: typeof fetch,
      process: typeof process,
      bun: typeof Bun,
      require: typeof require,
    };
  `);

  // 3. Timeout termination on an infinite loop
  const timeoutSandbox = createCodeModeSandbox({
    timeoutMs: 150,
    memoryLimitBytes: 16 * 1024 * 1024,
  });
  const timeout = await timeoutSandbox.execute(`while (true) {}`);
  await timeoutSandbox.close();

  // 4. Memory cap enforcement
  const oom = await sandbox.execute(`
    const chunks = [];
    while (true) chunks.push("x".repeat(1024 * 1024));
  `);

  console.log(
    `RESULT ${JSON.stringify({
      chain: chain.ok
        ? { ok: true, value: chain.value, output: chain.output, calls: chain.calls.length }
        : { ok: false, error: chain.error },
      isolation: isolation.ok ? isolation.value : { error: isolation.error },
      timeout: timeout.ok ? { ok: true } : { ok: false, kind: timeout.error.kind },
      oom: oom.ok ? { ok: true } : { ok: false, kind: oom.error.kind, message: oom.error.message },
    })}`,
  );
  noticeLingering();
} finally {
  await sandbox.close();
}
