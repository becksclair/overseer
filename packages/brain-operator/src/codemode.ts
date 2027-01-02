/**
 * Quarantined wrapper around `@earendil-works/pi-codemode`.
 *
 * Pi's code-mode types, QuickJS WASM loading, and Bun compiled-executable worker resolution stay
 * inside `@overseer/brain-operator` so `apps/control` depends only on neutral types (ADR 0001).
 */
import "./assets.d.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  CodemodeSandbox,
  findToolNamed,
  loadQuickJSWasm,
  parseCodemodeSource,
  pendingNamespaceOf,
  type CodemodeCall,
  type CodemodeCallStatus,
  type CodemodeError,
  type CodemodeErrorKind,
  type CodemodeExecuteOptions,
  type CodemodeJsonSchema,
  type CodemodeOutputItem,
  type CodemodeResult,
  type CodemodeStoreWrites,
  type CodemodeTool,
  type CodemodeToolContext,
} from "@earendil-works/pi-codemode";
import {
  CODEMODE_DESCRIPTION,
  DISCOVERY_GLOBALS,
  codemodeSection,
  discover,
  namedNamespaces,
  searchCatalog,
  type DiscoveryCatalog,
  type DiscoveryGlobal,
  type DiscoveryNamespace,
  type DiscoveryTool,
} from "@earendil-works/pi-codemode/discovery";
import quickjsWasmPath from "quickjs-wasi/quickjs.wasm" with { type: "file" };

/**
 * Relative path of the codemode worker entrypoint from the repo root.
 * `bun build --compile` embeds this file when passed as a secondary entrypoint alongside the main
 * script (with `--root .`), and Bun resolves this specifier from its embedded module graph.
 */
export const CODEMODE_COMPILED_WORKER_ENTRYPOINT =
  "./packages/brain-operator/src/codemode-worker.ts";

export const DEFAULT_CODEMODE_TIMEOUT_MS = 60_000;
export const DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES = 32 * 1024 * 1024;
export const DEFAULT_CODEMODE_MAX_WORKERS = 4;
/** How long a run waits for the worker of a finished one to exit. */
const WORKER_EXIT_WAIT_MS = 5_000;

export type CodeModeJsonSchema = CodemodeJsonSchema;
export type CodeModeToolContext = CodemodeToolContext;
export type CodeModeTool = CodemodeTool;
export type CodeModeCallStatus = CodemodeCallStatus;
export type CodeModeCall = CodemodeCall;
export type CodeModeOutputItem = CodemodeOutputItem;
export type CodeModeErrorKind = CodemodeErrorKind;
export type CodeModeError = CodemodeError;
export type CodeModeStoreWrites = CodemodeStoreWrites;
export type CodeModeResult = CodemodeResult;
export type CodeModeExecuteOptions = CodemodeExecuteOptions;
export type CodeModeDiscoveryTool = DiscoveryTool;
export type CodeModeDiscoveryNamespace = DiscoveryNamespace;
export type CodeModeDiscoveryCatalog = DiscoveryCatalog;
export type CodeModeDiscoveryGlobal = DiscoveryGlobal;

export const CODEMODE_TOOL_DESCRIPTION = `${CODEMODE_DESCRIPTION}
To wait, \`await sleep(ms)\`. \`setTimeout\` and \`clearTimeout\` work too. What a script waits counts toward its \`timeout_ms\`.`;

/** The engine has no timers of its own, so the host keeps the time. */
const sleepGlobal: CodeModeTool = {
  name: "sleep",
  execute: (ms, { signal }) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Number(ms) || 0);
      signal?.addEventListener("abort", () => clearTimeout(timer), { once: true });
    }),
};

/** A function does not reach the host, so the script itself calls it. It stays on one line for the line numbers in errors. */
const TIMERS =
  "((sleep, open, last) => { globalThis.setTimeout = (run, ms, ...args) => { const id = ++last; open.add(id); void sleep(ms).then(() => open.delete(id) && run(...args)); return id; }; globalThis.clearTimeout = (id) => void open.delete(id); })(globalThis.sleep, new Set(), 0); ";

function withTimers(source: string): string {
  try {
    const { code } = parseCodemodeSource(source);
    const options = source.slice(0, source.length - code.length);
    return options ? `${options}\n${TIMERS}${code.slice(1)}` : TIMERS + code;
  } catch {
    // The sandbox says what is wrong with it.
    return source;
  }
}

export interface CodeModeSandboxOptions {
  tools?: CodeModeTool[];
  globals?: CodeModeTool[];
  timeoutMs?: number;
  memoryLimitBytes?: number;
  maxConcurrentWorkers?: number;
  workerUrl?: string | URL;
}

export interface CodeModeSandbox {
  execute(code: string, options?: CodeModeExecuteOptions): Promise<CodeModeResult>;
  close(): Promise<void>;
}

function defaultWorkerUrl(): string | URL {
  if (import.meta.url.startsWith("file:///$bunfs/")) return CODEMODE_COMPILED_WORKER_ENTRYPOINT;
  return new URL("./codemode-worker.ts", import.meta.url);
}

export function createCodeModeSandbox(options: CodeModeSandboxOptions = {}): CodeModeSandbox {
  const rawMax = options.maxConcurrentWorkers;
  const maxWorkers =
    rawMax !== undefined && Number.isFinite(rawMax)
      ? Math.max(1, Math.floor(rawMax))
      : DEFAULT_CODEMODE_MAX_WORKERS;
  /** The attempt that is asking for a worker, so a refusal is told apart from a script's error. */
  const attempts = new AsyncLocalStorage<{ refused: boolean }>();
  let running = 0;
  /** Includes the workers of finished runs, which exit a moment after their result. */
  let activeWorkers = 0;
  const waiting = new Set<() => void>();
  const closing = new AbortController();

  /** Resolves when a worker exits, the wait runs out, or the run is stopped. */
  async function workerExit(deadline: number, stop: AbortSignal) {
    if (activeWorkers < maxWorkers || stop.aborted) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    const wake = () => resolve();
    const timer = setTimeout(wake, Math.max(0, deadline - performance.now()));
    waiting.add(wake);
    stop.addEventListener("abort", wake, { once: true });
    await promise;
    clearTimeout(timer);
    waiting.delete(wake);
    stop.removeEventListener("abort", wake);
  }

  const sandbox = new CodemodeSandbox({
    tools: options.tools,
    globals: [sleepGlobal, ...(options.globals ?? [])],
    timeoutMs: options.timeoutMs ?? DEFAULT_CODEMODE_TIMEOUT_MS,
    memoryLimitBytes: options.memoryLimitBytes ?? DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES,
    wasm: loadQuickJSWasm(quickjsWasmPath),
    workerUrl: options.workerUrl ?? defaultWorkerUrl(),
    acquireWorker() {
      if (activeWorkers >= maxWorkers) {
        const attempt = attempts.getStore();
        if (attempt) attempt.refused = true;
        throw new Error(`Code-mode worker limit reached (${maxWorkers})`);
      }
      activeWorkers += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        activeWorkers = Math.max(0, activeWorkers - 1);
        for (const wake of waiting) wake();
      };
    },
  });

  return {
    async execute(source, executeOptions) {
      const code = withTimers(source);
      const deadline = performance.now() + WORKER_EXIT_WAIT_MS;
      const signal = executeOptions?.signal;
      const stop = signal ? AbortSignal.any([signal, closing.signal]) : closing.signal;
      running++;
      try {
        for (;;) {
          const attempt = { refused: false };
          const result = await attempts.run(attempt, () => sandbox.execute(code, executeOptions));
          if (!attempt.refused) return result;
          // A refused run started nothing. It is final only while other runs hold every slot.
          if (running > maxWorkers) return result;
          await workerExit(deadline, stop);
          if (stop.aborted && !result.ok)
            return { ...result, error: { kind: "aborted", message: "Execution aborted" } };
          if (activeWorkers >= maxWorkers && performance.now() >= deadline) return result;
        }
      } finally {
        running--;
      }
    },
    close() {
      closing.abort();
      return sandbox.close();
    },
  };
}

/** Build the `api`, `searchTools`, `describeTool`, and `describeNamespace` sandbox globals. */
export function createCodeModeDiscoveryGlobals(
  getCatalog: () => CodeModeDiscoveryCatalog | Promise<CodeModeDiscoveryCatalog>,
  onBeforeDiscover?: (
    global: CodeModeDiscoveryGlobal,
    args: readonly unknown[],
    catalog: CodeModeDiscoveryCatalog,
    context: CodeModeToolContext,
  ) => Promise<void> | void,
): CodeModeTool[] {
  return DISCOVERY_GLOBALS.map((globalName) => ({
    name: globalName,
    spread: true,
    async execute(rawArgs, context) {
      let args = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
      // `api` takes its search as one object, so scripts ask `searchTools` in the same way.
      if (globalName === "searchTools" && typeof args[0]?.query === "string")
        args = [args[0].query, args[0]];
      let catalog = await getCatalog();
      if (onBeforeDiscover) {
        await onBeforeDiscover(globalName, args, catalog, context);
        catalog = await getCatalog();
      }
      return discover(catalog, globalName, args);
    },
  }));
}

export function renderCodeModeSection(
  catalog: CodeModeDiscoveryCatalog,
  budget: number,
  inline?: ReadonlySet<string>,
): string | undefined {
  return codemodeSection(catalog, budget, inline);
}

export function codeModeNamedNamespaces(
  catalog: CodeModeDiscoveryCatalog,
  global: CodeModeDiscoveryGlobal,
  args: readonly unknown[],
): CodeModeDiscoveryNamespace[] {
  return namedNamespaces(catalog, global, args);
}

export function codeModeSearchCatalog(
  catalog: CodeModeDiscoveryCatalog,
  query: string,
  limit: number,
  within?: readonly CodeModeDiscoveryNamespace[],
): CodeModeDiscoveryTool[] {
  return searchCatalog(catalog, query, limit, within);
}

export function parseCodeModeSource(source: string) {
  return parseCodemodeSource(source);
}

export function codeModePendingNamespaceOf(
  name: string,
  namespaces: readonly string[],
): string | undefined {
  return pendingNamespaceOf(name, namespaces);
}

export function codeModeFindToolNamed<T extends { name: string }>(
  tools: readonly T[],
  name: string,
): T | undefined {
  return findToolNamed(tools, name);
}
