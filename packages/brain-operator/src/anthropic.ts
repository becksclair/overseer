import type { ApiKeyAuth, Model, Provider } from "@earendil-works/pi-ai";
// From its own module, not the package root: see ollama-cloud.ts.
import { createProvider } from "@earendil-works/pi-ai/models";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import type { OperatorCatalog } from "@overseer/operator-contract";
import { ollamaCloudEfforts } from "./ollama-cloud.ts";

/** The provider instance id an Anthropic API-key tandem names (ADR 0002 §3). */
export const ANTHROPIC_PROVIDER = "anthropic";
/** The only production destination: Anthropic's Messages API, billed to the stored key. */
export const ANTHROPIC_BASE_URL = "https://api.anthropic.com";

/** Output a child may produce: at most five short quotes, with room for adaptive thinking. */
export const ANTHROPIC_MAX_OUTPUT_TOKENS = 2_048;

const LEVELS = {
  off: null,
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: null,
  max: null,
} as const;

/**
 * The models this route runs: Claude models with no server-side fallback list, so a request can
 * never be answered by another model. Text only. Every compat flag that would change the request
 * by endpoint is pinned, so a loopback test sends what production sends:
 * - no message threads (Pi turns them on by default for api.anthropic.com) and no affinity header;
 * - no mid-conversation effort, so effort is the request's `output_config.effort` alone, with no
 *   marker messages and no beta header.
 */
const MODELS: readonly Model<"anthropic-messages">[] = [
  ["claude-haiku-5-5", "Claude Haiku 5.5"],
  ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
].map(([id, name]) => ({
  id: id!,
  name: `${name} (Anthropic API)`,
  api: "anthropic-messages",
  provider: ANTHROPIC_PROVIDER,
  baseUrl: ANTHROPIC_BASE_URL,
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: ANTHROPIC_MAX_OUTPUT_TOKENS,
  thinkingLevelMap: LEVELS,
  compat: {
    forceAdaptiveThinking: true,
    supportsTemperature: false,
    supportsMidConvoEffort: false,
    supportsMidConvoSystemMessages: false,
    supportsMidConvoToolChanges: false,
    supportsMessageThreads: false,
    sendSessionAffinityHeaders: false,
  },
}));

/**
 * An Anthropic API key, and only that shape. Claude subscription tokens never match: Pi treats any
 * key containing `sk-ant-oat` as one, and then impersonates Claude Code and rewrites the system
 * prompt.
 */
export const ANTHROPIC_API_KEY = /^(?!.*sk-ant-oat)sk-ant-api\d{2}-[A-Za-z0-9_-]{16,512}$/u;

/**
 * The stored key, and nothing else: no environment variable, subscription login, federation or
 * SDK profile can stand in for it. Pi's own resolver falls back to all of those.
 */
export const anthropicStoredKeyOnly: ApiKeyAuth = {
  name: "Anthropic API key",
  resolve: async ({ credential, signal }) => {
    signal.throwIfAborted();
    const key = credential?.key;
    return key && ANTHROPIC_API_KEY.test(key)
      ? { auth: { apiKey: key }, source: "stored credential" }
      : undefined;
  },
};

/**
 * Process settings Pi 1.6, the Anthropic SDK or Bun read on their own: another credential (an API
 * key, a bearer or subscription token, workload federation) or endpoint, or a setting that would
 * change what this route sends or log the excerpt (added headers, request logging, prompt caching,
 * curl tracing). The route never uses them, and while any is set it refuses to run, at startup,
 * at admission and again at each send.
 */
const AMBIENT_SETTINGS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_LOG",
  "PI_CACHE_RETENTION",
  "BUN_CONFIG_VERBOSE_FETCH",
];

/** The names, never the values, of the ambient settings that are set. */
export function anthropicAmbientSettings(environment: NodeJS.ProcessEnv = process.env): string[] {
  return AMBIENT_SETTINGS.filter((name) => environment[name]);
}

/** The models and efforts the route offers, for validating a configured tandem. */
export function anthropicCatalog(): OperatorCatalog {
  return {
    providers: [
      {
        instanceId: ANTHROPIC_PROVIDER,
        displayName: "Anthropic API",
        driverKind: "brain",
        models: MODELS.map((m) => ({
          id: m.id,
          label: m.name,
          options: [{ id: "reasoningEffort", values: ollamaCloudEfforts(m) }],
        })),
      },
    ],
  };
}

/** API-key auth only: Pi's provider also registers the Claude subscription login, which is left out. */
export function anthropicProvider(): Provider {
  return createProvider({
    id: ANTHROPIC_PROVIDER,
    name: "Anthropic API",
    baseUrl: ANTHROPIC_BASE_URL,
    auth: { apiKey: anthropicStoredKeyOnly },
    models: MODELS,
    api: anthropicMessagesApi(),
  });
}

const AMBIENT_REFUSAL = "an ambient setting would change the Anthropic request";

/** Content a toolless child's answer may hold; a tool call or anything else fails the turn. */
const ANSWER_BLOCKS = new Set(["text", "thinking", "redacted_thinking"]);

/**
 * Stream hooks every child request runs with. The SDK fixes its log level from `ANTHROPIC_LOG`
 * when Pi builds its client, and logs the request before the pinned fetch runs, so the settings
 * are checked once more after the client exists. An answer that starts a tool call is failed
 * before Pi can turn it into a tool result and send the excerpt again.
 */
export const anthropicStreamGuards = {
  onPayload: () => {
    if (anthropicAmbientSettings().length > 0) throw new Error(AMBIENT_REFUSAL);
    return undefined;
  },
  onProviderStreamEvent: (event: unknown) => {
    const { type, content_block: block } = (event ?? {}) as {
      type?: unknown;
      content_block?: { type?: unknown };
    };
    if (type === "content_block_start" && !ANSWER_BLOCKS.has(String(block?.type)))
      throw new Error("Anthropic answered with content this route does not accept");
  },
};

/** The only body fields a toolless child's request may carry; anything else is refused. */
const ALLOWED_FIELDS = new Set([
  "model",
  "messages",
  "system",
  "max_tokens",
  "stream",
  "thinking",
  "output_config",
]);

/** The Messages API version this route speaks, as the SDK sends it. */
export const ANTHROPIC_VERSION = "2023-06-01";

/** The request's URL, only if it is `baseUrl`'s Messages endpoint. */
export function anthropicEndpointUrl(baseUrl: string, input: Parameters<typeof fetch>[0]): URL {
  const endpoint = new URL(`${baseUrl.replace(/\/+$/u, "")}/v1/messages`);
  if (input instanceof Request) throw new Error("request outside the pinned Anthropic endpoint");
  const url = new URL(String(input));
  // The SDK's beta client posts to `?beta=true`; nothing else is accepted.
  if (
    url.origin !== endpoint.origin ||
    url.pathname !== endpoint.pathname ||
    (url.search !== "" && url.search !== "?beta=true")
  )
    throw new Error("request outside the pinned Anthropic endpoint");
  return url;
}

/**
 * A fetch that only reaches `baseUrl`'s Messages endpoint, never follows a redirect, and sends
 * only the trusted key under fixed headers. The Anthropic SDK merges `ANTHROPIC_CUSTOM_HEADERS`
 * into every request, so its headers are never forwarded. A body with any field outside a
 * toolless child's (tools, fallbacks, a thread, metadata, a beta list) is refused, not trimmed.
 */
export function pinnedMessagesFetch(
  baseUrl: string,
  apiKey: (signal: AbortSignal | undefined) => Promise<string | undefined>,
  /** Asked after the key read, with nothing awaited before the send: false sends nothing. */
  admit?: () => boolean,
): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = anthropicEndpointUrl(baseUrl, input);
    const given = new Headers(init?.headers);
    // The runtime alone owns retries: the SDK's own resend of the excerpt is refused.
    if ((given.get("x-stainless-retry-count") ?? "0") !== "0")
      throw new Error("Anthropic requests are not retried");
    if (given.has("anthropic-beta")) throw new Error("Anthropic beta features are not allowed");
    if (typeof init?.body !== "string") throw new Error("Anthropic request body is not JSON");
    const sent = JSON.parse(init.body) as Record<string, unknown>;
    if (Object.keys(sent).some((field) => !ALLOWED_FIELDS.has(field)))
      throw new Error("Anthropic request carries a field this route does not send");
    const signal = init.signal ?? undefined;
    const key = await apiKey(signal);
    if (!key || !ANTHROPIC_API_KEY.test(key)) throw new Error("no usable Anthropic key");
    // Checked again after the awaited lookup, so a setting made meanwhile still stops the send.
    if (anthropicAmbientSettings().length > 0) throw new Error(AMBIENT_REFUSAL);
    if (admit?.() === false) throw new Error("the child is no longer wanted");
    const response = await fetch(url, {
      method: "POST",
      headers: new Headers({
        "x-api-key": key,
        "anthropic-version": ANTHROPIC_VERSION,
        accept: "text/event-stream",
        "content-type": "application/json",
      }),
      body: init.body,
      signal: signal ?? null,
      redirect: "error",
      // Straight to the pinned host with verified TLS, whatever proxy or tracing the process sets.
      proxy: false,
      verbose: false,
      tls: { rejectUnauthorized: true },
    } as RequestInit);
    // An error body can echo the request; only the status passes through.
    if (!response.ok) {
      await response.body?.cancel();
      return Response.json(
        { type: "error", error: { type: "api_error", message: "Anthropic request failed" } },
        { status: response.status },
      );
    }
    return response;
  }) as typeof fetch;
}
