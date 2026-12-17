/**
 * Quarantined wrapper around `@earendil-works/pi-codemode`.
 *
 * Pi's code-mode types, QuickJS WASM loading, and Bun compiled-executable worker resolution stay
 * inside `@overseer/brain-operator` so `apps/control` depends only on neutral types (ADR 0001).
 */
import "./assets.d.ts";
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

export const CODEMODE_TOOL_DESCRIPTION = CODEMODE_DESCRIPTION;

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
  let activeWorkers = 0;

  const sandbox = new CodemodeSandbox({
    tools: options.tools,
    globals: options.globals,
    timeoutMs: options.timeoutMs ?? DEFAULT_CODEMODE_TIMEOUT_MS,
    memoryLimitBytes: options.memoryLimitBytes ?? DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES,
    wasm: loadQuickJSWasm(quickjsWasmPath),
    workerUrl: options.workerUrl ?? defaultWorkerUrl(),
    acquireWorker() {
      if (activeWorkers >= maxWorkers) {
        throw new Error(`Code-mode worker limit reached (${maxWorkers})`);
      }
      activeWorkers += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        activeWorkers = Math.max(0, activeWorkers - 1);
      };
    },
  });

  return {
    execute: (code, executeOptions) => sandbox.execute(code, executeOptions),
    close: () => sandbox.close(),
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
      const args = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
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
