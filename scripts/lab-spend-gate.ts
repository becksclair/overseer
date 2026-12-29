/**
 * Holds a lab daemon's model calls to what its run may still spend.
 *
 * The run keeps the books, at its desk. Before a request leaves the daemon, the daemon asks the
 * desk for room for the most that request can cost, and afterwards says what it did cost. With no
 * room the request does not leave. The daemon's half is a preload, at work where
 * `OVERSEER_LAB_SPEND_URL` names a desk.
 *
 * A ChatGPT plan bills no dollars for a request. Where the wall carried a sign-in
 * (`OVERSEER_LAB_CHATGPT_PLAN`), requests to ChatGPT go without asking, and her ledger counts their
 * tokens.
 */
import { priceLlmUsage } from "../apps/control/src/usage-pricing.ts";
import { labTimeLimits } from "./lab-time-limits.ts";

type Provider = "openai" | "fireworks" | "anthropic";
const HOSTS: Record<string, Provider> = {
  "api.openai.com": "openai",
  "api.fireworks.ai": "fireworks",
  "api.anthropic.com": "anthropic",
};
const LOCAL = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** What a search brings back is billed as input, and is not in the request. */
const SEARCHED_TOKENS = 32_000;
/** A recording of a few words, which has no tokens to count. */
const TRANSCRIPTION_USD = 0.01;
/**
 * The most one image is billed as, whatever its size: 30,000 patches at 1.2 tokens, past which
 * OpenAI refuses it. Anthropic stops at 4,784, and Fireworks names no number.
 */
const IMAGE_TOKENS = 36_000;
const IMAGE_PARTS = new Set(["input_image", "image_url", "image"]);

type Priced = {
  provider: Provider;
  model: string;
  serviceTier?: string | undefined;
  /** Of the request without its images. */
  bytes: number;
  images?: number;
  maxOutput: number;
  searches: number;
};
/** What a request can cost follows from this. None of its words leave the daemon. */
export type Ask = { unpriced: string } | { provider: Provider; flatUsd: number } | Priced;
/** The provider's own account of an answer, nothing for a refused request, or unknown. */
type Used = Record<string, any> | 0 | null;

/** The question for the desk, or nothing for a request that costs nothing by the token. */
function askFor(url: URL, text: string | undefined): Ask | undefined {
  const provider = HOSTS[url.hostname];
  let sent: Record<string, any> | undefined;
  try {
    sent = JSON.parse(text ?? "") as Record<string, any>;
  } catch {}
  if (!provider)
    return sent?.model ? { unpriced: `No price for a model at ${url.hostname}` } : undefined;
  const path = url.pathname;
  if (path.endsWith("/audio/transcriptions")) return { provider, flatUsd: TRANSCRIPTION_USD };
  if (!sent?.model) return { unpriced: `A request to ${url.hostname}${path} names no model` };
  const maxOutput =
    path.endsWith("/decisions") || path.endsWith("/embeddings")
      ? 0
      : (sent.max_output_tokens ?? sent.max_completion_tokens ?? sent.max_tokens);
  if (typeof maxOutput !== "number")
    return { unpriced: `A request to ${path} names no cap on its answer` };
  const searches = (sent.tools as { type?: string }[] | undefined)?.some((tool) =>
    tool.type?.startsWith("web_search"),
  )
    ? sent.max_tool_calls
    : 0;
  if (typeof searches !== "number")
    return { unpriced: `A request to ${path} names no cap on its searches` };
  // An image is billed by its pixels, which are far fewer tokens than its bytes.
  let images = 0;
  const words = JSON.stringify(sent, (_key, part) => {
    if (!IMAGE_PARTS.has(part?.type)) return part;
    images++;
    return { type: part.type };
  });
  return {
    provider,
    model: sent.model,
    serviceTier: sent.service_tier,
    bytes: Buffer.byteLength(words),
    images,
    maxOutput,
    searches,
  };
}

const stated = (usage: Record<string, any>) =>
  Object.fromEntries(Object.entries(usage).filter(([, count]) => count !== null));

/**
 * The last usage an answer reports, whether it came whole or in pieces. Anthropic counts the input as
 * the answer begins and the output as it ends, so an answer without its end has no usage yet.
 */
function usageIn(text: string): Used {
  let usage: Used = null;
  let begun: Record<string, any> | undefined;
  for (const line of text.startsWith("{") ? [text] : text.split("\n")) {
    if (!line.includes('"usage"')) continue;
    try {
      const value = JSON.parse(line.startsWith("data:") ? line.slice(5) : line);
      if (value.type === "message_start") begun = value.message?.usage;
      else
        usage = value.usage
          ? { ...begun, ...stated(value.usage) }
          : (value.response?.usage ?? usage);
    } catch {}
  }
  return usage;
}

/**
 * The response as it was, its usage told once it has ended, or been cancelled or given up. It is read
 * as it comes: an answer that nobody reads would otherwise keep its room for good.
 */
function metered(
  response: Response,
  done: (used: Used) => Promise<void>,
  signal: AbortSignal | null | undefined,
) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let told: Promise<void> | undefined;
  const tell = () => (told ??= done(usageIn(text)));
  signal?.addEventListener("abort", () => void tell(), { once: true });
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            await tell();
            controller.close();
            return;
          }
          text += decoder.decode(chunk.value, { stream: true });
          controller.enqueue(chunk.value);
        } catch (error) {
          await tell();
          controller.error(error);
        }
      },
      async cancel(reason) {
        await tell();
        await reader.cancel(reason);
      },
    },
    { highWaterMark: Infinity },
  );
  const { status, statusText, headers } = response;
  return new Response(body, { status, statusText, headers });
}

/**
 * `inner` with every request that costs money asked of the desk first. Time limits that `clock` made
 * do not run while it is booked.
 */
export function gated(
  inner: typeof fetch,
  desk: string,
  { chatGptPlan = false, clock = labTimeLimits() } = {},
): typeof fetch {
  const tell = (path: string, body: unknown, signal?: AbortSignal | null) =>
    inner(desk + path, { method: "POST", body: JSON.stringify(body), ...(signal && { signal }) });
  const through = async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request?.url ?? String(input));
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    // A read costs nothing. The voices are billed by the minute, which the run counts itself.
    if (method !== "POST" || LOCAL.has(url.hostname) || url.pathname.startsWith("/v1/live/"))
      return inner(input, init);
    if (chatGptPlan && url.hostname === "chatgpt.com") return inner(input, init);
    const body = init?.body ?? (request && (await request.clone().text()));
    const text =
      typeof body === "string"
        ? body
        : body instanceof Uint8Array || body instanceof ArrayBuffer
          ? new TextDecoder().decode(body)
          : undefined;
    const ask = askFor(url, text);
    if (!ask) return inner(input, init);

    const signal = init?.signal ?? request?.signal;
    const room = await clock.stopped(signal, () => tell("/hold", ask, signal));
    // Thrown, because any response would be read as the provider's own.
    if (!room.ok) {
      const why = `The lab held a request to ${url.hostname} back, and it was not sent: ${await room.text()}`;
      console.error(why);
      throw new Error(why);
    }
    const { id } = (await room.json()) as { id: string };
    const done = (used: Used) =>
      clock.stopped(signal, () =>
        tell("/settle", { id, used }).then(
          () => {},
          () => {},
        ),
      );
    let response: Response;
    try {
      response = await inner(input, init);
    } catch (error) {
      await done(null);
      throw error;
    }
    // A request the provider refuses is not billed.
    if (!response.ok || !response.body) {
      await done(response.ok ? null : 0);
      return response;
    }
    return metered(response, done, signal);
  };
  return Object.assign(through, { preconnect: inner.preconnect }) as typeof fetch;
}

/**
 * The most a request can cost: a token is at least a byte of it, and the answer runs to its cap.
 * On some models input that is written to the cache costs more than the rest of it.
 */
export function mostUsd(ask: Priced) {
  const tokens = ask.bytes + (ask.images ?? 0) * IMAGE_TOKENS + ask.searches * SEARCHED_TOKENS;
  const [plain, written] = [{ inputTokens: tokens }, { cacheWriteTokens: tokens }].map((input) =>
    priceLlmUsage({
      ...ask,
      inputTokens: 0,
      ...input,
      outputTokens: ask.maxOutput,
      webSearchCalls: ask.searches,
    }),
  );
  return plain!.unknownModel ? undefined : Math.max(plain!.costUsd, written!.costUsd);
}

/** What an answer did cost, or nothing where its account does not say. */
function cost(ask: Priced, used: Record<string, any>): number | undefined {
  const reported = used.prompt_tokens ?? used.input_tokens;
  const output = used.completion_tokens ?? used.output_tokens ?? (ask.maxOutput ? undefined : 0);
  if (typeof reported !== "number" || typeof output !== "number") return;
  const details = used.prompt_tokens_details ?? used.input_tokens_details;
  const cached = details?.cached_tokens ?? used.cache_read_input_tokens ?? 0;
  const written = details?.cache_write_tokens ?? used.cache_creation_input_tokens ?? 0;
  // Anthropic counts what the cache took apart from the rest of the input, the others within it.
  const plain = ask.provider === "anthropic" ? reported : reported - cached - written;
  return (
    used.cost_usd ??
    priceLlmUsage({
      ...ask,
      inputTokens: plain,
      cachedInputTokens: cached,
      cacheWriteTokens: written,
      outputTokens: output,
      webSearchCalls: ask.searches,
    }).costUsd
  );
}

/** A sum of floats can miss what is left by a hair, which is no money. */
const HAIR_USD = 1e-9;
const pot = (provider: Provider) => (provider === "openai" ? "openaiUsd" : "otherUsd");

/**
 * The run's side. A request that does not fit while others are under way waits for their real
 * cost, and one that does not fit at all is refused.
 */
export function spendDesk({
  left,
  changed,
  refused,
  alone = (look) => look(),
}: {
  /** What a request may still cost, with everything booked so far. */
  left: () => number;
  /** Books `spent`. Called before `left` is asked, and after every change. */
  changed: () => void;
  /** A request of the daemon's did not go out. */
  refused: (why: string) => void;
  /** Runs `look` while no other run can take any of what `left` tells. */
  alone?: <T>(look: () => T) => T;
}) {
  const spent = { openaiUsd: 0, otherUsd: 0 };
  const underWay = new Map<string, { ask: Exclude<Ask, { unpriced: string }>; usd: number }>();
  const held = () => {
    const sum = { openaiUsd: 0, otherUsd: 0 };
    for (const { ask, usd } of underWay.values()) sum[pot(ask.provider)] += usd;
    return sum;
  };
  let freed = Promise.withResolvers<void>();
  const free = () => {
    freed.resolve();
    freed = Promise.withResolvers();
  };
  let shut: string | undefined;
  const refuse = (why: string) => {
    refused(why);
    return { why };
  };

  /** Room for a request, or why it does not go out. */
  const hold = async (ask: Ask, gone?: AbortSignal): Promise<{ id: string } | { why: string }> => {
    if (shut) return { why: shut };
    if ("unpriced" in ask) return refuse(ask.unpriced);
    const usd = "flatUsd" in ask ? ask.flatUsd : mostUsd(ask);
    if (usd === undefined) return refuse("No price for a model a request named");
    const fits = () => usd <= left() + HAIR_USD;
    changed();
    while (underWay.size && !fits()) {
      await freed.promise;
      if (shut || gone?.aborted) break;
      changed();
    }
    if (shut || gone?.aborted) return { why: shut ?? "Given up" };
    const id = crypto.randomUUID();
    // Looked at and booked at once: another run can draw on the same limit.
    const room = alone(() => {
      if (!fits()) return false;
      underWay.set(id, { ask, usd });
      changed();
      return true;
    });
    if (!room)
      return refuse(`A model request can cost $${usd.toFixed(3)}, more than the limit leaves`);
    return { id };
  };

  /** `used` is the provider's account: 0 for nothing billed, null for one that never gave it. */
  const settle = (id: string, used: Used) => {
    const request = underWay.get(id);
    if (!request) return;
    underWay.delete(id);
    const { ask, usd } = request;
    const known = used && !("flatUsd" in ask) ? cost(ask, used) : undefined;
    spent[pot(ask.provider)] += used === 0 ? 0 : (known ?? usd);
    free();
    changed();
  };

  /** Without the books nothing holds the run to its limit. */
  const unbooked = (error: unknown) =>
    refuse(`What a model request costs cannot be booked: ${String(error)}`);

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // A request waits here for as long as those ahead of it take.
    idleTimeout: 0,
    async fetch(request) {
      const sent = await request.json();
      if (new URL(request.url).pathname === "/hold") {
        const room = await hold(sent as Ask, request.signal);
        return "why" in room ? new Response(room.why, { status: 402 }) : Response.json(room);
      }
      const { id, used } = sent as { id: string; used: Used };
      settle(id, used);
      return new Response(null, { status: 204 });
    },
    error: (error) => new Response(unbooked(error).why, { status: 500 }),
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    port: server.port!,
    /** What finished requests have cost. */
    spent,
    /** The most the requests under way can cost. */
    held,
    /** `hold` and `settle` for what the run itself asks of a model, as her daemon does. */
    hold: (ask: Ask) => hold(ask).catch(unbooked),
    settle(id: string, used: Used) {
      try {
        settle(id, used);
      } catch (error) {
        unbooked(error);
      }
    },
    /** Lets no further request go out. */
    shut(why: string) {
      shut ??= why;
      free();
    },
    close: () => server.stop(true),
  };
}
export type SpendDesk = ReturnType<typeof spendDesk>;

const desk = process.env.OVERSEER_LAB_SPEND_URL;
if (desk) {
  const clock = labTimeLimits();
  Object.assign(AbortSignal, { timeout: clock.timeout, any: clock.any });
  globalThis.fetch = gated(globalThis.fetch, desk, {
    chatGptPlan: process.env.OVERSEER_LAB_CHATGPT_PLAN === "1",
    clock,
  });
}
