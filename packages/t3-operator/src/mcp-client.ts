/**
 * Minimal Streamable HTTP MCP client for T3 Code's orchestrator endpoint (`/mcp`).
 *
 * Failures are classified by whether the request may have taken effect:
 * - `definite`: the server did not act (refused connection, auth failure, protocol or tool error);
 * - `ambiguous`: the request may have been applied (timeout or connection loss after sending,
 *   server error).
 */

import { createHash } from "node:crypto";
import { OperatorBackendError, type OperatorUnavailableReason } from "@overseer/operator-contract";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_TIMEOUT_MS = 15_000;

export type T3McpFailureKind = "definite" | "ambiguous";

export class T3McpError extends OperatorBackendError {
  readonly kind: T3McpFailureKind;
  readonly code: string | undefined;
  constructor(message: string, kind: T3McpFailureKind, code?: string) {
    let unavailable: OperatorUnavailableReason | undefined;
    if (code === "unauthorized") unavailable = "credential-invalid";
    else if (kind === "ambiguous" || code === "unreachable" || code === "session_expired")
      unavailable = "unreachable";
    super(message, unavailable);
    this.name = "T3McpError";
    this.kind = kind;
    this.code = code;
  }
}

export type T3McpClientOptions = {
  /** T3 server origin, for example `http://127.0.0.1:3773`. */
  origin: string;
  /** Bearer token of an approved MCP client session. */
  accessToken: () => string | Promise<string>;
  timeoutMs?: number;
  fetch?: typeof fetch;
  clientName?: string;
};

type JsonRpcReply = {
  id?: number;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
};

type ToolResult = {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
};

function isConnectionRefused(error: unknown): boolean {
  const code = (error as { code?: unknown; cause?: { code?: unknown } } | undefined)?.code;
  const causeCode = (error as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  return code === "ConnectionRefused" || code === "ECONNREFUSED" || causeCode === "ECONNREFUSED";
}

function toolFailure(result: ToolResult, tool: string): T3McpError {
  const text = result.content?.find((part) => typeof part.text === "string")?.text ?? "";
  try {
    const parsed = JSON.parse(text) as { code?: unknown; message?: unknown };
    if (typeof parsed.message === "string")
      return new T3McpError(
        `${tool}: ${parsed.message}`,
        "definite",
        typeof parsed.code === "string" ? parsed.code : undefined,
      );
  } catch {
    // Plain-text failure.
  }
  return new T3McpError(`${tool}: ${text || "tool call failed"}`, "definite");
}

export class T3McpClient {
  readonly origin: string;
  readonly #options: T3McpClientOptions;
  #sessionId: string | undefined;
  /** The handshake (initialize plus notifications/initialized) completed for this session. */
  #initialized = false;
  #initializing: Promise<void> | undefined;
  #nextId = 0;

  constructor(options: T3McpClientOptions) {
    if (!options.origin) throw new Error("T3 origin is required");
    this.origin = options.origin.replace(/\/+$/u, "");
    this.#options = options;
  }

  /** T3 deduplicates sends per OAuth sign-in, across reconnects and daemon restarts. */
  async bindSignIn() {
    const token = await this.#options.accessToken();
    if (!token) throw new T3McpError("Missing T3 sign-in", "definite", "unauthorized");
    const identity = createHash("sha256")
      .update(JSON.stringify(["overseer-t3", this.origin, token]))
      .digest("hex");
    return {
      identity,
      call: <T = Record<string, unknown>>(tool: string, args: Record<string, unknown>) =>
        this.#call<T>(tool, args, token),
    };
  }

  async #post(
    message: Record<string, unknown>,
    signIn?: string,
  ): Promise<JsonRpcReply | undefined> {
    const token = await this.#options.accessToken();
    if (signIn !== undefined && token !== signIn)
      throw new T3McpError("The T3 Code sign-in changed", "definite", "unauthorized");
    const sentSession = this.#sessionId;
    const fetchImplementation = this.#options.fetch ?? fetch;
    let response: Response;
    try {
      response = await fetchImplementation(`${this.origin}/mcp`, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          "mcp-protocol-version": MCP_PROTOCOL_VERSION,
          ...(this.#sessionId ? { "mcp-session-id": this.#sessionId } : {}),
        },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
    } catch (error) {
      if (isConnectionRefused(error))
        throw new T3McpError(
          `T3 Code is not reachable at ${this.origin}. Start T3 Code (the desktop app, or \`t3 serve\`) and try again.`,
          "definite",
          "unreachable",
        );
      throw new T3McpError(
        `T3 Code request did not complete: ${error instanceof Error ? error.message : String(error)}`,
        "ambiguous",
      );
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      // A fresh sign-in must start a new MCP session, not reuse the revoked one.
      this.#sessionId = undefined;
      this.#initialized = false;
      throw new T3McpError(
        `T3 Code at ${this.origin} rejected the Overseer credential (expired or revoked). Run \`bun run t3:sign-in\` and approve Overseer in T3 Code.`,
        "definite",
        "unauthorized",
      );
    }
    // 404 on a request that carried a session id means that session is gone (T3 restarted).
    if (response.status === 404 && sentSession !== undefined) {
      await response.body?.cancel();
      // A concurrent request may already have re-initialized; only reset the session it used.
      if (this.#sessionId === sentSession) {
        this.#sessionId = undefined;
        this.#initialized = false;
      }
      throw new T3McpError("T3 Code MCP session expired", "definite", "session_expired");
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new T3McpError(
        `T3 Code responded with HTTP ${response.status}`,
        response.status >= 500 ? "ambiguous" : "definite",
      );
    }
    // A late reply from a replaced session must not overwrite the new one.
    if (sentSession === this.#sessionId)
      this.#sessionId = response.headers.get("mcp-session-id") ?? this.#sessionId;
    const text = await response.text().catch((error: unknown) => {
      throw new T3McpError(
        `T3 Code response was cut off: ${error instanceof Error ? error.message : String(error)}`,
        "ambiguous",
      );
    });
    if (message.id === undefined) return undefined;
    // A request is only settled by its own reply; anything else may or may not have applied.
    let payloads: JsonRpcReply[];
    try {
      payloads = (
        response.headers.get("content-type")?.includes("text/event-stream")
          ? text
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trim())
              .filter(Boolean)
          : [text]
      ).map((payload) => JSON.parse(payload) as JsonRpcReply);
    } catch {
      throw new T3McpError("T3 Code sent a malformed reply", "ambiguous");
    }
    const reply = payloads.find((payload) => payload?.id === message.id);
    if (reply && reply.result == null && reply.error == null)
      throw new T3McpError("T3 Code sent a reply with neither result nor error", "ambiguous");
    if (!reply) throw new T3McpError("T3 Code sent no reply to the request", "ambiguous");
    return reply;
  }

  async #request(method: string, params: Record<string, unknown>, signIn?: string) {
    const reply = (await this.#post(
      { jsonrpc: "2.0", id: ++this.#nextId, method, params },
      signIn,
    ))!;
    if (reply.error)
      throw new T3McpError(`${method}: ${reply.error.message ?? "JSON-RPC error"}`, "definite");
    return reply.result ?? {};
  }

  async #ensureInitialized(): Promise<void> {
    if (this.#initialized && this.#sessionId) return;
    this.#initializing ??= (async () => {
      this.#sessionId = undefined;
      await this.#request("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: this.#options.clientName ?? "overseer", version: "1" },
      });
      await this.#post({ jsonrpc: "2.0", method: "notifications/initialized" });
      this.#initialized = true;
    })().finally(() => {
      this.#initializing = undefined;
    });
    await this.#initializing;
  }

  /** Call a tool and return its structured content. Re-initializes once on an expired session. */
  call<T = Record<string, unknown>>(tool: string, args: Record<string, unknown>): Promise<T> {
    return this.#call<T>(tool, args);
  }

  async #call<T>(tool: string, args: Record<string, unknown>, signIn?: string): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.#ensureInitialized();
        const result = (await this.#request(
          "tools/call",
          {
            name: tool,
            arguments: args,
          },
          signIn,
        )) as ToolResult;
        if (result.isError) throw toolFailure(result, tool);
        return (result.structuredContent ?? {}) as T;
      } catch (error) {
        if (error instanceof T3McpError && error.code === "session_expired" && attempt === 0)
          continue;
        throw error;
      }
    }
  }
}
