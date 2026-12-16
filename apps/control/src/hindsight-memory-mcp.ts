import { z } from "zod";

const protocols = z.enum(["2025-03-26", "2025-06-18", "2025-11-25"]);
const initializeResult = z.object({
  protocolVersion: protocols,
  capabilities: z.object({ tools: z.object({}) }),
});
const envelope = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.number().int(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number() }).optional(),
});
const toolResult = z.object({
  isError: z.boolean().optional(),
  structuredContent: z.unknown().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
});

const requestTimeout = 15_000;
const retainTimeout = 60_000;
const maxReplyBytes = 256 * 1024;

type Session = { protocol: string; id: string | null };
type Tool = "recall" | "sync_retain";

export class HindsightMemoryError extends Error {
  constructor(
    readonly code: "configuration" | "input" | "unavailable" | "retain-unconfirmed",
    message: string,
  ) {
    super(message);
    this.name = "HindsightMemoryError";
  }
}

export class HindsightReplyTooLarge extends HindsightMemoryError {
  constructor() {
    super("unavailable", "Hindsight response exceeded the byte limit.");
  }
}

class HttpError extends HindsightMemoryError {
  constructor(readonly status: number) {
    super("unavailable", `Hindsight MCP responded with HTTP ${status}.`);
  }
}

function invalidReply() {
  return new HindsightMemoryError("unavailable", "Hindsight MCP returned an invalid response.");
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Hindsight can include private content in the reply and in JSON parser errors.
    throw invalidReply();
  }
}

async function* decodedChunks(body: ReadableStream<Uint8Array>, limit: number) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new HindsightReplyTooLarge();
      yield decoder.decode(value, { stream: true });
    }
    yield decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function readBoundedText(body: ReadableStream<Uint8Array>, limit: number) {
  let text = "";
  for await (const chunk of decodedChunks(body, limit)) text += chunk;
  return text;
}

function replyFor(text: string, id: number) {
  const reply = envelope.safeParse(parseJson(text)).data;
  return reply?.id === id ? reply : undefined;
}

async function readReply(response: Response, id: number) {
  const body = response.body;
  if (!body) throw invalidReply();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    let buffer = "";
    let data: string[] = [];
    // A reply may be followed by more events. Stop after the frame for this request.
    for await (const chunk of decodedChunks(body, maxReplyBytes)) {
      const lines = (buffer + chunk).split("\n");
      buffer = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.replace(/\r$/, "");
        if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        if (line !== "" || data.length === 0) continue;
        const event = data.join("\n");
        data = [];
        if (!event.trim()) continue;
        const reply = replyFor(event, id);
        if (reply) return reply;
      }
    }
  } else {
    const reply = replyFor(await readBoundedText(body, maxReplyBytes), id);
    if (reply) return reply;
  }
  throw invalidReply();
}

export class HindsightMcpClient {
  readonly #lifetime = new AbortController();
  #session: Promise<Session> | undefined;
  #id = 0;
  #closing: Promise<void> | undefined;

  constructor(
    private readonly endpoint: URL,
    private readonly token: string | undefined,
  ) {}

  async #send(
    method: "POST" | "DELETE",
    session: Session | undefined,
    message: Record<string, unknown> | undefined,
    timeout: number,
  ) {
    let response: Response;
    try {
      response = await fetch(this.endpoint, {
        method,
        redirect: "error",
        // Keep loopback fixture credentials on this connection.
        proxy: false,
        headers: {
          accept: "application/json, text/event-stream",
          ...(message ? { "content-type": "application/json" } : {}),
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
          ...(session ? { "mcp-protocol-version": session.protocol } : {}),
          ...(session?.id ? { "mcp-session-id": session.id } : {}),
        },
        body: message && JSON.stringify(message),
        signal:
          method === "DELETE"
            ? AbortSignal.timeout(timeout)
            : AbortSignal.any([AbortSignal.timeout(timeout), this.#lifetime.signal]),
      });
    } catch {
      throw new HindsightMemoryError("unavailable", "Hindsight MCP request did not complete.");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new HttpError(response.status);
    }
    return response;
  }

  async #request(
    method: string,
    params: Record<string, unknown>,
    session?: Session,
    timeout = requestTimeout,
  ) {
    const id = ++this.#id;
    const response = await this.#send(
      "POST",
      session,
      { jsonrpc: "2.0", id, method, params },
      timeout,
    );
    const reply = await readReply(response, id).catch(() => {
      throw invalidReply();
    });
    if (reply.error || reply.result === undefined)
      throw new HindsightMemoryError("unavailable", "Hindsight MCP rejected the request.");
    return { result: reply.result, sessionId: response.headers.get("mcp-session-id") };
  }

  async #initialize() {
    const response = await this.#request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "overseerd", version: "1" },
    });
    const details = initializeResult.safeParse(response.result).data;
    if (!details) throw invalidReply();
    const session = { protocol: details.protocolVersion, id: response.sessionId };
    const acknowledgment = await this.#send(
      "POST",
      session,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      requestTimeout,
    );
    await acknowledgment.body?.cancel().catch(() => undefined);
    return session;
  }

  #connection() {
    if (!this.#session) {
      const pending = this.#initialize().catch((error: unknown) => {
        if (this.#session === pending) this.#session = undefined;
        throw error;
      });
      this.#session = pending;
    }
    return this.#session;
  }

  async call(
    tool: Tool,
    args: Record<string, unknown>,
    canDispatch?: () => boolean,
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const connection = this.#connection();
      const session = await connection;
      if (this.#lifetime.signal.aborted || (canDispatch && canDispatch() !== true))
        throw new HindsightMemoryError("unavailable", "The Hindsight request is no longer active.");
      try {
        const { result } = await this.#request(
          "tools/call",
          { name: tool, arguments: args },
          session,
          tool === "sync_retain" ? retainTimeout : requestTimeout,
        );
        const output = toolResult.safeParse(result).data;
        if (!output || output.isError) throw invalidReply();
        if (output.structuredContent !== undefined) return output.structuredContent;
        const text = output.content?.find((item) => item.type === "text")?.text;
        if (text !== undefined) return parseJson(text);
        throw invalidReply();
      } catch (error) {
        const expired = session.id && error instanceof HttpError && error.status === 404;
        if (expired && this.#session === connection) this.#session = undefined;
        if (expired && tool === "recall" && attempt === 0) continue;
        if (
          tool === "sync_retain" &&
          !(error instanceof HttpError && [401, 403, 404].includes(error.status))
        )
          throw new HindsightMemoryError(
            "retain-unconfirmed",
            "Hindsight did not confirm the write.",
          );
        throw error;
      }
    }
  }

  close() {
    return (this.#closing ??= this.stop());
  }

  private async stop() {
    this.#lifetime.abort();
    const connection = this.#session;
    this.#session = undefined;
    const session = await connection?.catch(() => undefined);
    if (session?.id) {
      const response = await this.#send("DELETE", session, undefined, 2_000).catch(() => undefined);
      await response?.body?.cancel().catch(() => undefined);
    }
  }
}
