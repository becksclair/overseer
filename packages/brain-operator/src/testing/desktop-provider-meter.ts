import { linkSync, lstatSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  syntheticToolLog,
  type DesktopAdapterRecord,
  type ToolCapture,
} from "./desktop-provider-tools.ts";

export type { DesktopAdapterRecord };

type Provider = "openai" | "fireworks";
type Fields = { model: string | null; serviceTier: string | null; reasoningEffort: string | null };
type Receipt = {
  index: number;
  provider: Provider;
  requested: Fields;
  served: Fields;
  status: "unavailable" | "completed" | "failed" | "cancelled";
  durationMs: number | null;
  firstTokenMs: number | null;
  usage: {
    inputTokens: number;
    cachedInputTokens: number | null;
    outputTokens: number;
    reasoningTokens: number | null;
  } | null;
  costUsd: number | null;
  costBasis: "reported" | "unknown";
};
type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
const failed = () => new Error("Desktop provider request failed");
const cancelled = () => new DOMException("Desktop provider request cancelled", "AbortError");
const unavailable = () => new Error("Desktop provider receipt unavailable");
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;

// One private writer per fresh take. Synchronous snapshots serialize overlapping sends and
// leave an unavailable row on disk if the process dies between dispatch and the terminal event.
function snapshots(path: string, name: "provider-requests.jsonl" | "provider-tools.jsonl") {
  const dir = dirname(path);
  const checkDir = () => {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700)
      throw unavailable();
    return stat;
  };
  if (
    resolve(path) !== path ||
    basename(path) !== name ||
    lstatSync(path, { throwIfNoEntry: false })
  )
    throw unavailable();
  const original = checkDir();
  let published: Stats | undefined;
  let broken = false;
  return (rows: readonly unknown[]) => {
    try {
      if (broken || !same(original, checkDir())) throw unavailable();
      const current = lstatSync(path, { throwIfNoEntry: false });
      if (
        published
          ? !current ||
            !same(published, current) ||
            !current.isFile() ||
            current.nlink !== 1 ||
            current.uid !== process.getuid?.() ||
            (current.mode & 0o777) !== 0o600 ||
            current.size !== published.size
          : current
      )
        throw unavailable();
      const temp = path + ".new";
      writeFileSync(temp, rows.map((row) => JSON.stringify(row) + "\n").join(""), {
        mode: 0o600,
        flag: "wx",
      });
      const next = lstatSync(temp);
      if ((next.mode & 0o777) !== 0o600) throw unavailable();
      if (published) renameSync(temp, path);
      else {
        // Publish the first snapshot without overwriting an unexpected existing file.
        linkSync(temp, path);
        unlinkSync(temp);
      }
      published = next;
    } catch {
      broken = true;
      throw unavailable();
    }
  };
}

const safe = (v: unknown, allowed: string[]) =>
  v == null ? null : (allowed.find((value) => value === v) ?? "other");
function fields(data: Json): Fields {
  return {
    model: safe(data.model, [
      "gpt-6.1-terra",
      "accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast",
      "accounts/fireworks/models/deepseek-v4p1-flash-1017",
    ]),
    serviceTier: safe(data.service_tier, [
      "priority",
      "fast",
      "auto",
      "default",
      "standard",
      "flex",
      "scale",
      "batch",
    ]),
    reasoningEffort: safe(data.reasoning_effort, [
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]),
  };
}

// The transport already serialized and validated this JSON. Skip nested strings in place,
// especially image data. Read just the three bounded strings and the top-level parallel flag.
function outgoing(body: string) {
  const data: Json = {};
  let parallelToolCalls: boolean | null = null;
  let depth = 0;
  let key = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth--;
    else if (c === "," && depth === 1) key = "";
    else if (c === ":" && depth === 1 && key === "parallel_tool_calls") {
      let start = i + 1;
      while (start < body.length && /\s/u.test(body[start]!)) start++;
      parallelToolCalls = body.startsWith("true", start)
        ? true
        : body.startsWith("false", start)
          ? false
          : null;
    } else if (c === '"') {
      const start = i;
      for (;;) {
        i = body.indexOf('"', i + 1);
        if (i < 0) throw unavailable();
        let j = i - 1;
        while (body[j] === "\\") j--;
        if ((i - j) % 2 === 1) break;
      }
      if (depth !== 1) continue;
      if (!key) key = i - start < 32 ? body.slice(start + 1, i) : "skip";
      else if (key === "model" || key === "service_tier" || key === "reasoning_effort") {
        data[key] = i - start < 160 ? JSON.parse(body.slice(start, i + 1)) : "other";
      }
    }
  }
  if (depth !== 0 || typeof data.model !== "string") throw unavailable();
  return { requested: fields(data), parallelToolCalls };
}

const text = (v: unknown) => typeof v === "string" && v.length > 0;
const call = (value: unknown) => text(object(value).name) || text(object(value).arguments);
function hasToken(choice: unknown) {
  const d = object(object(choice).delta);
  return (
    [d.content, d.reasoning_content, d.reasoning, d.reasoning_text, d.refusal].some(text) ||
    call(d.function_call) ||
    (Array.isArray(d.tool_calls) && d.tool_calls.some((t) => call(object(t).function)))
  );
}

const count = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
function usage(row: Receipt, data: Json) {
  const u = object(data.usage);
  const inputTokens = count(u.prompt_tokens);
  const outputTokens = count(u.completion_tokens);
  if (inputTokens !== null && outputTokens !== null) {
    const cached = count(
      object(u.prompt_tokens_details).cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cached_tokens,
    );
    const reasoning = count(
      object(u.completion_tokens_details).reasoning_tokens ?? u.reasoning_tokens,
    );
    row.usage = {
      inputTokens,
      outputTokens,
      cachedInputTokens: cached !== null && cached <= inputTokens ? cached : null,
      reasoningTokens: reasoning !== null && reasoning <= outputTokens ? reasoning : null,
    };
  }
  const usd = u.cost_usd ?? data.cost_usd;
  if (typeof usd === "number" && usd >= 0 && usd <= Number.MAX_SAFE_INTEGER) {
    row.costUsd = usd;
    row.costBasis = "reported";
  }
}

// A bounded incremental SSE observer. Dispatch at the blank line, even when the SDK
// cancels the HTTP body immediately after reading [DONE]. No stream clone or read-ahead.
function observer(row: Receipt, tools?: ToolCapture) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  let data = "";
  let cr = false;
  let invalid = false;
  let error = false;
  function consume(payload: string, elapsed: number) {
    const event = object(JSON.parse(payload));
    if (event.error != null) error = true;
    else tools?.observe(event.choices);
    const native = fields(event);
    for (const key of ["model", "serviceTier", "reasoningEffort"] as const) {
      const value = native[key];
      if (value !== null)
        row.served[key] = row.served[key] === null || row.served[key] === value ? value : "other";
    }
    if (row.firstTokenMs === null && Array.isArray(event.choices) && event.choices.some(hasToken))
      row.firstTokenMs = elapsed;
    usage(row, event);
  }
  return (bytes: Uint8Array, elapsed: number): Receipt["status"] | undefined => {
    try {
      let chunk = decoder.decode(bytes, { stream: true });
      if (!chunk) return;
      if (cr && chunk.startsWith("\n")) chunk = chunk.slice(1);
      cr = chunk.endsWith("\r");
      pending += chunk;
      const lines = pending.split(/\r\n|\r|\n/u);
      pending = lines.pop()!;
      for (const line of lines) {
        if (line.startsWith("event:")) error = line.slice(6).trim() === "error";
        else if (line.startsWith("data:")) data += line.slice(5).trimStart() + "\n";
        else if (line === "") {
          if (error) return "failed";
          const payload = data.trim();
          data = "";
          if (payload === "[DONE]") return invalid ? "unavailable" : "completed";
          if (payload) {
            try {
              consume(payload, elapsed);
              if (error) return "failed";
            } catch {
              invalid = true;
            }
          }
        }
        if (data.length > 1024 * 1024) {
          tools?.overflow();
          return "unavailable";
        }
      }
      if (pending.length > 1024 * 1024) {
        tools?.overflow();
        return "unavailable";
      }
    } catch {
      return "unavailable";
    }
  };
}

async function observe(
  row: Receipt,
  save: () => void,
  send: () => Promise<Response>,
  signal?: AbortSignal,
  tools?: ToolCapture,
): Promise<Response> {
  const start = performance.now();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;
  let ended = false;
  let storageFailed = false;
  const finish = (status: Receipt["status"], elapsed = performance.now() - start) => {
    if (ended) return;
    ended = true;
    signal?.removeEventListener("abort", abort);
    row.status = status;
    row.durationMs = elapsed;
    tools?.finish(status);
    save();
  };
  const cancelSource = () => reader?.cancel().catch(() => {});
  function abort() {
    try {
      finish("cancelled");
    } catch {
      storageFailed = true;
    }
    output?.error(storageFailed ? unavailable() : cancelled());
    void cancelSource();
  }
  signal?.addEventListener("abort", abort, { once: true });
  let response: Response;
  try {
    response = await send();
  } catch (error) {
    if (storageFailed) throw unavailable();
    const stopped = signal?.aborted || object(error).name === "AbortError";
    finish(stopped ? "cancelled" : "failed");
    throw stopped ? cancelled() : failed();
  }
  if (signal?.aborted) {
    void response.body?.cancel().catch(() => {});
    throw storageFailed ? unavailable() : cancelled();
  }
  // The pinned transport keeps responsibility for discarding HTTP error bodies.
  if (!response.ok || !response.body) {
    finish("failed");
    return response;
  }
  try {
    reader = response.body.getReader();
  } catch {
    finish("failed");
    throw failed();
  }
  const input = reader;
  const inspect = observer(row, tools);
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        output = controller;
      },
      async pull(controller) {
        let next;
        try {
          next = await input.read();
        } catch (error) {
          const stopped = signal?.aborted || object(error).name === "AbortError";
          finish(stopped ? "cancelled" : "failed");
          throw stopped ? cancelled() : failed();
        }
        if (row.status === "cancelled") return;
        if (next.done) {
          finish("failed");
          controller.close();
          return;
        }
        if (!ended) {
          const elapsed = performance.now() - start;
          const status = inspect(next.value, elapsed);
          if (status) {
            try {
              finish(status, elapsed);
            } catch {
              void cancelSource();
              throw unavailable();
            }
          }
        }
        controller.enqueue(next.value);
      },
      cancel() {
        try {
          finish("cancelled");
        } finally {
          void cancelSource();
        }
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Test build only. Construct once, then wrap the final admitted HTTP fetch, after compaction. */
export function desktopMeter(provider: Provider, path: string, options?: { syntheticTools: true }) {
  const rows: Receipt[] = [];
  let publish: ReturnType<typeof snapshots>;
  let tools: ReturnType<typeof syntheticToolLog> | undefined;
  try {
    if (provider !== "fireworks" && provider !== "openai") throw unavailable();
    publish = snapshots(path, "provider-requests.jsonl");
    if (options?.syntheticTools === true) {
      const name = "provider-tools.jsonl";
      tools = syntheticToolLog(snapshots(join(dirname(path), name), name));
    }
  } catch {
    throw unavailable();
  }
  const save = () => publish(rows);
  return async (
    body: string,
    send: () => Promise<Response>,
    signal?: AbortSignal,
    onAttempt?: (record: DesktopAdapterRecord, index: number) => void,
  ): Promise<Response> => {
    if (signal?.aborted) throw cancelled();
    let projected: ReturnType<typeof outgoing>;
    let capture: ToolCapture | undefined;
    try {
      projected = outgoing(body);
      capture = tools?.(rows.length + 1, projected.parallelToolCalls, onAttempt);
    } catch {
      throw unavailable();
    }
    const row: Receipt = {
      index: rows.length + 1,
      provider,
      requested: projected.requested,
      served: fields({}),
      status: "unavailable",
      durationMs: null,
      firstTokenMs: null,
      usage: null,
      costUsd: null,
      costBasis: "unknown",
    };
    rows.push(row);
    save();
    return observe(row, save, send, signal, capture);
  };
}
