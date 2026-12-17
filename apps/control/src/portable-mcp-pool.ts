import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { validateHeaderValue } from "node:http";
import { z } from "zod";
import { protectText } from "./diagnostic-note.ts";
import {
  containsOnePasswordReference,
  extractOnePasswordReferences,
  OnePasswordError,
  type OnePasswordSecretPlane,
} from "./onepassword-secrets.ts";
import type {
  CachedMcpTool,
  CachedMcpToolAnnotations,
  PluginPermissionTier,
  PluginStateStore,
} from "./plugin-state-store.ts";
import type { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { createRuntimeOAuthProvider, PortableMcpAuthRequiredError } from "./portable-mcp-oauth.ts";
import {
  fingerprint,
  PortableMcpError,
  resolvePortableMcpTarget,
  stagePortableMcpExecutable,
  type PortableMcpServerId,
  type PortableMcpTarget,
} from "./portable-mcp-target.ts";

const DEFAULT_IDLE_TTL_MS = 5 * 60_000;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const MAX_CALL_TIMEOUT_MS = 120_000;
const LIST_TOOLS_TIMEOUT_MS = 15_000;

const argsSchema = z.record(z.string(), z.json());
const validator = new CfWorkerJsonSchemaValidator();

export type PluginToolPermissionDecision = "allow" | "require_approval";

/**
 * Evaluate whether a plugin MCP tool call can run immediately or must bubble up an approval card.
 * Tool annotations are hints only; daemon enablement, OAuth scopes, and this tier gate authority.
 */
export function evaluatePluginToolPermission(
  tier: PluginPermissionTier,
  annotations?: CachedMcpToolAnnotations,
): PluginToolPermissionDecision {
  if (tier === "full_access") return "allow";
  if (annotations?.readOnlyHint === true) return "allow";
  if (tier === "allow_low_risk") {
    // Per MCP ToolAnnotations semantics, destructiveHint defaults to true when omitted.
    return annotations?.destructiveHint === false ? "allow" : "require_approval";
  }
  return "require_approval";
}

/**
 * Filter out MCP Apps UI-only tools (`_meta.ui.visibility` contains `"app"` without `"model"`),
 * such as widget internal helpers that the model must not invoke directly.
 */
export function isModelVisibleMcpTool(tool: Tool): boolean {
  const { _meta: rawMeta } = tool;
  const meta = rawMeta as Record<string, unknown> | undefined;
  if (!meta || typeof meta !== "object") return true;
  const ui = meta.ui as Record<string, unknown> | undefined;
  const visibility =
    ui && typeof ui === "object" && Array.isArray(ui.visibility)
      ? ui.visibility
      : Array.isArray(meta["ui/visibility"])
        ? (meta["ui/visibility"] as unknown[])
        : undefined;
  if (!visibility) return true;
  const values = visibility.filter((entry): entry is string => typeof entry === "string");
  if (values.length === 0) return true;
  return values.includes("model");
}

function toCachedTool(tool: Tool): CachedMcpTool {
  const annotations: CachedMcpToolAnnotations | undefined = tool.annotations
    ? {
        ...(tool.annotations.readOnlyHint !== undefined && {
          readOnlyHint: tool.annotations.readOnlyHint,
        }),
        ...(tool.annotations.destructiveHint !== undefined && {
          destructiveHint: tool.annotations.destructiveHint,
        }),
        ...(tool.annotations.idempotentHint !== undefined && {
          idempotentHint: tool.annotations.idempotentHint,
        }),
        ...(tool.annotations.openWorldHint !== undefined && {
          openWorldHint: tool.annotations.openWorldHint,
        }),
      }
    : undefined;
  return {
    name: tool.name,
    ...(tool.title && { title: tool.title }),
    ...(tool.description && { description: tool.description }),
    inputSchema: tool.inputSchema as Record<string, unknown>,
    ...(tool.outputSchema && { outputSchema: tool.outputSchema as Record<string, unknown> }),
    ...(annotations && Object.keys(annotations).length > 0 && { annotations }),
  };
}

function catalogRevision(tools: Tool[]): string {
  return fingerprint(
    tools.map(
      ({ name, title, description, inputSchema, outputSchema, annotations, execution, _meta }) => ({
        name,
        title: title ?? null,
        description: description ?? null,
        inputSchema,
        outputSchema: outputSchema ?? null,
        annotations: annotations ?? null,
        execution: execution ?? null,
        metadata: _meta ?? null,
      }),
    ),
  );
}

async function listAllTools(client: Client, signal?: AbortSignal): Promise<Tool[]> {
  const tools = new Map<string, Tool>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await client.listTools(cursor ? { cursor } : undefined, {
      timeout: LIST_TOOLS_TIMEOUT_MS,
      ...(signal && { signal }),
    });
    for (const tool of page.tools) {
      if (tools.size === 256 || tools.has(tool.name))
        throw new PortableMcpError(
          "The MCP tool catalog is too large or contains duplicate names.",
        );
      tools.set(tool.name, tool);
    }
    cursor = page.nextCursor;
    if (!cursor) return [...tools.values()].toSorted((a, b) => a.name.localeCompare(b.name, "en"));
    if (cursors.size === 16 || cursors.has(cursor))
      throw new PortableMcpError("The MCP tool catalog has invalid pagination.");
    cursors.add(cursor);
  }
}

function serverKey(id: PortableMcpServerId): string {
  return `${id.plugin}\0${id.server}`;
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new PortableMcpError("MCP operation aborted."),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new PortableMcpError("MCP operation aborted."),
      );
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

type PooledConnection = {
  key: string;
  id: PortableMcpServerId;
  grantId: string;
  transportRevision: string;
  toolsRevision: string;
  tools: CachedMcpTool[];
  rawTools: Map<string, Tool>;
  client: Client;
  transport: StdioClientTransport | StreamableHTTPClientTransport;
  stagedCleanup?: () => Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
  inFlightCalls: number;
  closed: boolean;
  dirtyCatalog: boolean;
};

type InFlightConnect = {
  promise: Promise<PooledConnection>;
  grantId: string;
  epoch: number;
};

function hasAuthorizationHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((name) => name.toLowerCase() === "authorization");
}

export type PortableMcpCallAuthorization = (invocation: {
  plugin: string;
  server: string;
  tool: CachedMcpTool;
  arguments: Record<string, unknown>;
  permissionTier: PluginPermissionTier;
  decision: PluginToolPermissionDecision;
  signal?: AbortSignal;
}) => Promise<boolean> | boolean;

export type PortableMcpCallOutcome = {
  trust: "untrusted";
  data: unknown;
  text: string;
  isError: boolean;
  durationMs: number;
};

export type PortableMcpPoolOptions = {
  grants: PortableMcpGrants;
  stateStore: PluginStateStore;
  stateDirectory: string;
  roots?: readonly string[];
  idleTtlMs?: number;
  defaultCallTimeoutMs?: number;
  fetchFn?: typeof fetch;
  /** Optional Service-Account-only 1Password secret resolver for non-OAuth `op://` headers/env. */
  secretPlane?: Pick<OnePasswordSecretPlane, "resolvePluginSecretReference">;
  /** Optional additional scrubber callback registered whenever a plugin secret is resolved. */
  protectSecret?: (secret: string) => void;
};

function extractToolText(result: { content?: unknown[]; structuredContent?: unknown }): string {
  if (Array.isArray(result.content)) {
    const parts: string[] = [];
    for (const item of result.content) {
      if (
        item &&
        typeof item === "object" &&
        "type" in item &&
        item.type === "text" &&
        "text" in item &&
        typeof item.text === "string"
      ) {
        parts.push(item.text);
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  if (result.structuredContent !== undefined) return JSON.stringify(result.structuredContent);
  return "";
}

/**
 * Lazy, idle-evicted MCP connection pool with OAuth 2.1 DCR support, SQLite tool catalog caching,
 * `app_only` tool filtering, and per-plugin permission tier enforcement.
 */
export class PortableMcpPool {
  readonly #grants: PortableMcpGrants;
  readonly #stateStore: PluginStateStore;
  readonly #stateDirectory: string;
  readonly #roots?: readonly string[];
  readonly #idleTtlMs: number;
  readonly #defaultCallTimeoutMs: number;
  readonly #fetchFn?: typeof fetch;
  readonly #secretPlane?: Pick<OnePasswordSecretPlane, "resolvePluginSecretReference">;
  readonly #protectSecret?: (secret: string) => void;
  readonly #connections = new Map<string, PooledConnection>();
  readonly #connecting = new Map<string, InFlightConnect>();
  readonly #allConnecting = new Set<Promise<PooledConnection>>();
  readonly #evictEpoch = new Map<string, number>();
  readonly #pluginEvictEpoch = new Map<string, number>();
  #closed = false;

  constructor(options: PortableMcpPoolOptions) {
    this.#grants = options.grants;
    this.#stateStore = options.stateStore;
    this.#stateDirectory = options.stateDirectory;
    this.#roots = options.roots;
    this.#idleTtlMs = Math.max(1_000, options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS);
    this.#defaultCallTimeoutMs = Math.min(
      MAX_CALL_TIMEOUT_MS,
      Math.max(1_000, options.defaultCallTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS),
    );
    this.#fetchFn = options.fetchFn;
    this.#secretPlane = options.secretPlane;
    this.#protectSecret = options.protectSecret;
  }

  /** Read the cached model-visible tool catalog without opening a network or stdio connection. */
  getCachedTools(id: PortableMcpServerId): CachedMcpTool[] | undefined {
    const grant = this.#grants.get(id);
    if (!grant || grant.invalidated || !grant.toolsRevision) return;
    const cached = this.#stateStore.getCachedTools(id.plugin, id.server);
    if (!cached || cached.toolsRevision !== grant.toolsRevision) return;
    return cached.tools;
  }

  /**
   * Return model-visible tools for an enabled MCP server, using the SQLite cache when valid or
   * connecting lazily to inspect and populate the cache.
   */
  async listTools(
    id: PortableMcpServerId,
    options: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<CachedMcpTool[]> {
    if (!options.refresh) {
      const cached = this.getCachedTools(id);
      if (cached) return cached;
    }
    const conn = await this.#ensureConnected(id, {
      forceRefreshCatalog: options.refresh === true,
      signal: options.signal,
    });
    return conn.tools;
  }

  /** Invoke one tool on a pooled MCP server with schema validation and permission tier checks. */
  async callTool(
    id: PortableMcpServerId,
    toolName: string,
    input: unknown,
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      authorize?: PortableMcpCallAuthorization;
    } = {},
  ): Promise<PortableMcpCallOutcome> {
    const parsedArgs = argsSchema.safeParse(input ?? {});
    if (!parsedArgs.success) throw new PortableMcpError("MCP arguments must be a JSON object.");

    const installation = this.#stateStore.getInstallation(id.plugin);
    if (!installation?.enabled) {
      throw new PortableMcpError(`Plugin "${id.plugin}" is not enabled.`);
    }

    const conn = await this.#ensureConnected(id, { signal: options.signal });
    const rawTool = conn.rawTools.get(toolName);
    const cachedTool = conn.tools.find((t) => t.name === toolName);
    if (!rawTool || !cachedTool) {
      throw new PortableMcpError(
        `MCP tool "${toolName}" is not available on "${id.plugin}/${id.server}".`,
      );
    }
    if (rawTool.execution?.taskSupport === "required") {
      throw new PortableMcpError("The MCP tool requires unsupported task execution.");
    }

    let validArgs = false;
    try {
      validArgs = validator.getValidator(rawTool.inputSchema)(parsedArgs.data).valid;
    } catch {
      throw new PortableMcpError("The MCP tool input schema is unsupported.");
    }
    if (!validArgs) {
      throw new PortableMcpError(`Arguments for "${toolName}" did not match the tool schema.`);
    }

    const decision = evaluatePluginToolPermission(
      installation.permissionTier,
      cachedTool.annotations,
    );
    if (options.authorize) {
      const allowed = await options.authorize({
        plugin: id.plugin,
        server: id.server,
        tool: cachedTool,
        arguments: structuredClone(parsedArgs.data),
        permissionTier: installation.permissionTier,
        decision,
        ...(options.signal && { signal: options.signal }),
      });
      if (options.signal?.aborted) {
        throw new PortableMcpError(`MCP tool "${toolName}" was aborted.`);
      }
      if (!allowed) {
        throw new PortableMcpError(`MCP tool "${toolName}" was denied by policy or approval.`);
      }
    } else if (decision === "require_approval") {
      throw new PortableMcpError(
        `MCP tool "${toolName}" requires owner approval under "${installation.permissionTier}".`,
      );
    }

    // Re-check connection state, grant, enablement, and permission tier immediately before wire execution (TOCTOU guard).
    const latestGrant = this.#grants.get(id);
    const latestInstallation = this.#stateStore.getInstallation(id.plugin);
    if (
      conn.closed ||
      conn.dirtyCatalog ||
      !latestGrant ||
      latestGrant.invalidated ||
      latestGrant.id !== conn.grantId ||
      !latestInstallation?.enabled
    ) {
      await this.evict(id);
      throw new PortableMcpError("The MCP server grant or plugin enablement changed.");
    }
    const latestDecision = evaluatePluginToolPermission(
      latestInstallation.permissionTier,
      cachedTool.annotations,
    );
    if (latestDecision === "require_approval" && decision !== "require_approval") {
      throw new PortableMcpError(
        `MCP tool "${toolName}" permission policy tightened during call; retry required.`,
      );
    }

    const timeoutMs = Math.min(
      MAX_CALL_TIMEOUT_MS,
      Math.max(1_000, options.timeoutMs ?? this.#defaultCallTimeoutMs),
    );
    const started = performance.now();
    conn.inFlightCalls += 1;
    this.#clearIdleTimer(conn);
    try {
      const result = await conn.client.callTool(
        { name: rawTool.name, arguments: parsedArgs.data },
        undefined,
        { timeout: timeoutMs, ...(options.signal && { signal: options.signal }) },
      );
      const durationMs = Math.round(performance.now() - started);
      if (
        rawTool.outputSchema &&
        !result.isError &&
        result.structuredContent !== undefined &&
        !validator.getValidator(rawTool.outputSchema)(result.structuredContent).valid
      ) {
        throw new PortableMcpError("The MCP result did not match the declared output schema.");
      }
      const text = extractToolText(result as { content?: unknown[]; structuredContent?: unknown });
      const data = result.structuredContent !== undefined ? result.structuredContent : text;
      return {
        trust: "untrusted",
        data,
        text,
        isError: result.isError === true,
        durationMs,
      };
    } catch (error) {
      if (error instanceof PortableMcpAuthRequiredError) {
        await this.evict(id);
        throw error;
      }
      if (error instanceof UnauthorizedError) {
        await this.evict(id);
        throw new PortableMcpAuthRequiredError(id);
      }
      if (error instanceof PortableMcpError) throw error;
      // Drop potentially broken transport on failure so the next call reconnects cleanly.
      await this.evict(id);
      throw new PortableMcpError(
        `Plugin MCP call "${toolName}" failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      conn.inFlightCalls = Math.max(0, conn.inFlightCalls - 1);
      this.#touchIdleTimer(conn);
    }
  }

  /** Close and evict one pooled server (or all servers belonging to a plugin). */
  async evict(id: PortableMcpServerId | { plugin: string }): Promise<void> {
    const targets: PooledConnection[] = [];
    if ("server" in id) {
      const key = serverKey(id);
      this.#evictEpoch.set(key, (this.#evictEpoch.get(key) ?? 0) + 1);
      this.#connecting.delete(key);
      const conn = this.#connections.get(key);
      if (conn) targets.push(conn);
    } else {
      this.#pluginEvictEpoch.set(id.plugin, (this.#pluginEvictEpoch.get(id.plugin) ?? 0) + 1);
      for (const [key] of this.#connecting) {
        if (key.startsWith(`${id.plugin}\0`)) this.#connecting.delete(key);
      }
      for (const conn of this.#connections.values()) {
        if (conn.id.plugin === id.plugin) targets.push(conn);
      }
    }
    await Promise.all(targets.map((conn) => this.#closeConnection(conn)));
  }

  /** Close and evict all currently active connections without closing the pool itself. */
  async evictAll(): Promise<void> {
    const targets = [...this.#connections.values()];
    for (const key of this.#connecting.keys()) {
      this.#evictEpoch.set(key, (this.#evictEpoch.get(key) ?? 0) + 1);
    }
    for (const conn of targets) {
      this.#evictEpoch.set(conn.key, (this.#evictEpoch.get(conn.key) ?? 0) + 1);
    }
    this.#connecting.clear();
    await Promise.all(targets.map((conn) => this.#closeConnection(conn)));
  }

  /** Tear down every active MCP connection, await in-flight connects, and clear all idle timers. */
  async close(): Promise<void> {
    this.#closed = true;
    const inflight = [...this.#allConnecting];
    this.#connecting.clear();
    const all = [...this.#connections.values()];
    this.#connections.clear();
    await Promise.all([
      ...all.map((conn) => this.#closeConnection(conn)),
      Promise.allSettled(inflight),
    ]);
  }

  activeConnectionCount(): number {
    return this.#connections.size;
  }

  #currentEpoch(id: PortableMcpServerId): number {
    return (
      (this.#evictEpoch.get(serverKey(id)) ?? 0) + (this.#pluginEvictEpoch.get(id.plugin) ?? 0)
    );
  }

  async #ensureConnected(
    id: PortableMcpServerId,
    options: { forceRefreshCatalog?: boolean; signal?: AbortSignal } = {},
  ): Promise<PooledConnection> {
    if (this.#closed) throw new PortableMcpError("The MCP pool is closed.");
    const grant = this.#grants.get(id);
    if (!grant || grant.invalidated) {
      throw new PortableMcpError(
        `Enable plugin MCP server "${id.plugin}/${id.server}" before using it.`,
      );
    }

    const key = serverKey(id);
    const existing = this.#connections.get(key);
    if (existing && !existing.closed) {
      if (
        existing.grantId === grant.id &&
        existing.transportRevision === grant.transportRevision &&
        !existing.dirtyCatalog &&
        !options.forceRefreshCatalog
      ) {
        this.#touchIdleTimer(existing);
        return existing;
      }
      await this.#closeConnection(existing);
    }

    const epoch = this.#currentEpoch(id);
    let inflight = this.#connecting.get(key);
    if (!inflight || inflight.grantId !== grant.id || inflight.epoch !== epoch) {
      const entry: InFlightConnect = {
        grantId: grant.id,
        epoch,
        promise: undefined as unknown as Promise<PooledConnection>,
      };
      const tracked = this.#connect(id, grant, epoch).finally(() => {
        this.#allConnecting.delete(tracked);
        if (this.#connecting.get(key) === entry) this.#connecting.delete(key);
      });
      entry.promise = tracked;
      this.#allConnecting.add(tracked);
      this.#connecting.set(key, entry);
      inflight = entry;
    }
    return awaitWithAbort(inflight.promise, options.signal);
  }

  async #connect(
    id: PortableMcpServerId,
    initialGrant: NonNullable<ReturnType<PortableMcpGrants["get"]>>,
    connectEpoch: number,
  ): Promise<PooledConnection> {
    const resolved = await resolvePortableMcpTarget(id, this.#stateDirectory, this.#roots).catch(
      () => undefined,
    );
    if (!resolved || resolved.revision !== initialGrant.transportRevision) {
      this.#grants.invalidate(id, initialGrant);
      throw new PortableMcpError("The MCP transport changed. Enable the server again.");
    }

    const target: PortableMcpTarget = resolved.target;
    const staged =
      target.type === "stdio"
        ? await stagePortableMcpExecutable(target, this.#stateDirectory)
        : undefined;
    const client = new Client(
      { name: "overseerd", version: "1" },
      { jsonSchemaValidator: validator },
    );

    let transport: StdioClientTransport | StreamableHTTPClientTransport | undefined;
    let dirtyCatalog = false;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      dirtyCatalog = true;
      const existing = this.#connections.get(serverKey(id));
      if (existing) existing.dirtyCatalog = true;
    });

    try {
      const preConnectGrant = this.#grants.get(id);
      if (
        this.#closed ||
        this.#currentEpoch(id) !== connectEpoch ||
        !preConnectGrant ||
        preConnectGrant.invalidated ||
        preConnectGrant.id !== initialGrant.id
      ) {
        throw new PortableMcpError("The MCP server grant changed.");
      }

      if (target.type === "stdio") {
        if (!staged) {
          this.#grants.invalidate(id, initialGrant);
          throw new PortableMcpError("The MCP transport changed. Enable the server again.");
        }
        const resolvedEnv = await this.#resolveSecretsInRecord(target.env, "env");
        transport = new StdioClientTransport({
          command: staged.command,
          args: target.args,
          cwd: target.cwd,
          env: resolvedEnv,
          stderr: "ignore",
          maxBufferSize: 2 * 1024 * 1024,
        });
      } else {
        const headersHaveOpRefs = Object.values(target.headers).some(containsOnePasswordReference);
        if (target.oauth && headersHaveOpRefs) {
          throw new PortableMcpError(
            "op:// secret references are only supported in non-OAuth plugin MCP headers.",
          );
        }
        const resolvedHeaders = headersHaveOpRefs
          ? await this.#resolveSecretsInRecord(target.headers, "headers")
          : target.headers;
        const useOAuth =
          Boolean(target.oauth) || (!hasAuthorizationHeader(target.headers) && !headersHaveOpRefs);
        const authProvider = useOAuth
          ? createRuntimeOAuthProvider({
              stateDirectory: this.#stateDirectory,
              id,
              serverUrl: target.url,
              oauth: target.oauth,
            })
          : undefined;
        if (target.oauth && authProvider && !(await authProvider.tokens())) {
          throw new PortableMcpAuthRequiredError(id);
        }
        const baseFetch = this.#fetchFn ?? fetch;
        transport = new StreamableHTTPClientTransport(new URL(target.url), {
          requestInit: { headers: resolvedHeaders },
          ...(authProvider && { authProvider }),
          fetch: (resource, init) => {
            const deadline = AbortSignal.timeout(this.#defaultCallTimeoutMs);
            const combined = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
            return baseFetch(resource, { ...init, signal: combined, redirect: "error" });
          },
        });
      }

      await client.connect(transport, {
        timeout: LIST_TOOLS_TIMEOUT_MS,
      });

      const rawList = await listAllTools(client);
      if (this.#closed || this.#currentEpoch(id) !== connectEpoch) {
        throw new PortableMcpError(
          this.#closed ? "The MCP pool is closed." : "The MCP server connection was evicted.",
        );
      }
      const toolsRev = catalogRevision(rawList);
      const pinned = this.#grants.repin(id, initialGrant, toolsRev);
      if (!pinned || pinned.id !== initialGrant.id || pinned.invalidated) {
        throw new PortableMcpError("The MCP server grant changed.");
      }

      const visibleTools = rawList.filter(isModelVisibleMcpTool).map(toCachedTool);
      const rawTools = new Map(
        rawList.filter(isModelVisibleMcpTool).map((tool) => [tool.name, tool]),
      );
      this.#stateStore.saveCachedTools(id.plugin, id.server, toolsRev, visibleTools);

      const conn: PooledConnection = {
        key: serverKey(id),
        id,
        grantId: pinned.id,
        transportRevision: pinned.transportRevision,
        toolsRevision: toolsRev,
        tools: visibleTools,
        rawTools,
        client,
        transport,
        stagedCleanup: staged?.cleanup,
        inFlightCalls: 0,
        closed: false,
        dirtyCatalog,
      };
      if (this.#closed || this.#currentEpoch(id) !== connectEpoch) {
        await this.#closeConnection(conn);
        throw new PortableMcpError(
          this.#closed ? "The MCP pool is closed." : "The MCP server connection was evicted.",
        );
      }
      this.#connections.set(conn.key, conn);
      this.#touchIdleTimer(conn);
      return conn;
    } catch (error) {
      if (transport instanceof StreamableHTTPClientTransport) {
        await transport.terminateSession().catch(() => undefined);
      }
      await client.close().catch(() => undefined);
      await staged?.cleanup().catch(() => undefined);
      if (error instanceof UnauthorizedError) {
        throw new PortableMcpAuthRequiredError(id);
      }
      if (error instanceof PortableMcpError) throw error;
      if (error instanceof OnePasswordError) {
        throw new PortableMcpError(error.message);
      }
      throw new PortableMcpError(
        `Could not connect to plugin MCP "${id.plugin}/${id.server}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async #resolveSecretsInRecord(
    record: Record<string, string>,
    kind: "headers" | "env",
  ): Promise<Record<string, string>> {
    const hasAny = Object.values(record).some(containsOnePasswordReference);
    if (!hasAny) return record;
    if (!this.#secretPlane) {
      throw new PortableMcpError(
        `Plugin MCP ${kind} contains an op:// secret reference, but 1Password secret resolution is not configured.`,
      );
    }
    const resolved: Record<string, string> = Object.create(null);
    for (const [key, rawValue] of Object.entries(record)) {
      if (!containsOnePasswordReference(rawValue)) {
        resolved[key] = rawValue;
        continue;
      }
      const matches = extractOnePasswordReferences(rawValue);
      let cursor = 0;
      let substituted = "";
      for (const match of matches) {
        const secret = await this.#secretPlane.resolvePluginSecretReference(match.raw);
        protectText(secret);
        this.#protectSecret?.(secret);
        substituted += rawValue.slice(cursor, match.start) + secret;
        cursor = match.end;
      }
      substituted += rawValue.slice(cursor);
      if (kind === "headers") {
        try {
          validateHeaderValue(key, substituted);
        } catch {
          throw new PortableMcpError(
            `Resolved secret for header "${key}" contains invalid HTTP header characters.`,
          );
        }
      }
      resolved[key] = substituted;
    }
    return resolved;
  }

  #clearIdleTimer(conn: PooledConnection): void {
    if (conn.idleTimer) {
      clearTimeout(conn.idleTimer);
      conn.idleTimer = undefined;
    }
  }

  #touchIdleTimer(conn: PooledConnection): void {
    this.#clearIdleTimer(conn);
    if (conn.closed || this.#closed || conn.inFlightCalls > 0) return;
    conn.idleTimer = setTimeout(() => {
      void this.#closeConnection(conn);
    }, this.#idleTtlMs);
    conn.idleTimer.unref?.();
  }

  async #closeConnection(conn: PooledConnection): Promise<void> {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.idleTimer) {
      clearTimeout(conn.idleTimer);
      conn.idleTimer = undefined;
    }
    if (this.#connections.get(conn.key) === conn) {
      this.#connections.delete(conn.key);
    }
    if (conn.transport instanceof StreamableHTTPClientTransport) {
      await conn.transport.terminateSession().catch(() => undefined);
    }
    await conn.client.close().catch(() => undefined);
    await conn.stagedCleanup?.().catch(() => undefined);
  }
}
