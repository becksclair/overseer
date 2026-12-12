import { constants } from "node:fs";
import { lstat, open, stat } from "node:fs/promises";
import type {
  ApiKeyAuth,
  Credential,
  CredentialInfo,
  CredentialStore,
  Model,
  Provider,
} from "@earendil-works/pi-ai";
// From its own module, not the package root: a compiled binary initializes Pi's model registry
// for a direct import, but not for the root's re-export, and the first request would then fail.
import { createProvider } from "@earendil-works/pi-ai/models";
import type { OperatorCatalog } from "@overseer/operator-contract";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

/** The provider instance id an Ollama Cloud tandem names (ADR 0002 §3). */
export const OLLAMA_CLOUD_PROVIDER = "ollama-cloud";
/** The only production destination: Ollama's direct HTTPS endpoint, not a local daemon. */
export const OLLAMA_CLOUD_BASE_URL = "https://ollama.com/v1";

/**
 * Output and context limits this route sets for every model. They are the route's own
 * conservative caps, not the provider's documented maxima.
 */
const ROUTE_MAX_OUTPUT_TOKENS = 32_768;
const ROUTE_CONTEXT_WINDOW = 131_072;

/** The same OpenAI-compatible request shape for every model on the direct endpoint. */
const COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
  maxTokensField: "max_tokens",
  thinkingFormat: "openai",
} as const;

/** Only `low` and `high` map to a wire value; every other level is refused before sending. */
const LOW_HIGH_ONLY = {
  off: null,
  minimal: null,
  low: "low",
  medium: null,
  high: "high",
  xhigh: null,
  max: null,
} as const;

function textModel(
  id: string,
  name: string,
  thinkingLevelMap: Model<"openai-completions">["thinkingLevelMap"],
) {
  return {
    id,
    name,
    api: "openai-completions",
    provider: OLLAMA_CLOUD_PROVIDER,
    baseUrl: OLLAMA_CLOUD_BASE_URL,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: ROUTE_CONTEXT_WINDOW,
    maxTokens: ROUTE_MAX_OUTPUT_TOKENS,
    thinkingLevelMap,
    compat: COMPAT,
  } satisfies Model<"openai-completions">;
}

/**
 * The models this route runs. Direct HTTPS slugs drop the local daemon's `:cloud` suffix. Each
 * level the model does not take is `null`, so a tandem asking for it is refused rather than
 * silently clamped: the endpoint resolves an unsupported effort name to the model's own default.
 * glm-5.3 and deepseek-v4.1-flash also take other levels; only `low` and `high` are offered here.
 */
const MODELS: readonly Model<"openai-completions">[] = [
  textModel("gpt-oss:120b", "gpt-oss 120B (Ollama Cloud)", {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  }),
  textModel("glm-5.3", "GLM-5.3 (Ollama Cloud)", LOW_HIGH_ONLY),
  textModel("deepseek-v4.1-flash", "DeepSeek V4.1 Flash (Ollama Cloud)", LOW_HIGH_ONLY),
];

/** The efforts a model takes: the levels its map names with a provider value. */
export function ollamaCloudEfforts(model: Model<any>): string[] {
  return Object.entries(model.thinkingLevelMap ?? {}).flatMap(([level, value]) =>
    typeof value === "string" ? [level] : [],
  );
}

/**
 * The stored key, and nothing else. Unlike Pi's `envApiKeyAuth`, no environment variable, ambient
 * file or other provider's credential can stand in for it, and there is no interactive login.
 */
const storedKeyOnly: ApiKeyAuth = {
  name: "Ollama Cloud API key",
  resolve: async ({ credential, signal }) => {
    signal.throwIfAborted();
    const key = credential?.key;
    return key && API_KEY.test(key)
      ? { auth: { apiKey: key }, source: "stored credential" }
      : undefined;
  },
};

/** A bearer token (RFC 6750 `b64token`), so it is sent exactly as stored. */
const API_KEY = /^(?=.{1,4096}$)[A-Za-z0-9\-._~+/]+=*$/u;

/** The only body fields that reach Ollama Cloud: what Pi sends for a toolless child. */
const FORWARDED_FIELDS = new Set([
  "model",
  "messages",
  "stream",
  "stream_options",
  "max_tokens",
  "reasoning_effort",
]);

/**
 * Process settings the OpenAI SDK, Pi or Bun read on their own and that would change what this
 * route sends or log the excerpt or key: added or replaced headers, another account, request and
 * response bodies in the log, prompt caching, curl tracing. While any is set the route refuses to
 * run, so none of them can apply to a request.
 */
const AMBIENT_SETTINGS = [
  "OPENAI_CUSTOM_HEADERS",
  "OPENAI_ORG_ID",
  "OPENAI_PROJECT_ID",
  "OPENAI_LOG",
  "PI_CACHE_RETENTION",
  "BUN_CONFIG_VERBOSE_FETCH",
];

/** The names, never the values, of the ambient settings that are set. */
export function ollamaCloudAmbientSettings(environment: NodeJS.ProcessEnv = process.env): string[] {
  return AMBIENT_SETTINGS.filter((name) => environment[name]);
}

/**
 * The models and efforts the route offers, for validating a configured tandem. Built from the
 * static list, so validating a configuration constructs no provider.
 */
export function ollamaCloudCatalog(): OperatorCatalog {
  return {
    providers: [
      {
        instanceId: OLLAMA_CLOUD_PROVIDER,
        displayName: "Ollama Cloud",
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

export function ollamaCloudProvider(): Provider {
  return createProvider({
    id: OLLAMA_CLOUD_PROVIDER,
    name: "Ollama Cloud",
    baseUrl: OLLAMA_CLOUD_BASE_URL,
    auth: { apiKey: storedKeyOnly },
    models: MODELS,
    api: openAICompletionsApi(),
  });
}

/**
 * A fetch that only reaches `baseUrl`'s chat completions endpoint, never follows a redirect, and
 * sends only the trusted key. The OpenAI SDK under Pi adds headers from the environment after auth
 * is resolved (`OPENAI_CUSTOM_HEADERS`, `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID`), which could replace
 * the key or name another account, so the headers are rebuilt here from an allowlist.
 */
export function pinnedCompletionsFetch(
  baseUrl: string,
  apiKey: (signal: AbortSignal | undefined) => Promise<string | undefined>,
  /** Asked after the key read, with nothing awaited before the send: false sends nothing. */
  admit?: () => boolean,
): typeof fetch {
  const endpoint = new URL(`${baseUrl.replace(/\/+$/u, "")}/chat/completions`);
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (input instanceof Request)
      throw new Error("request outside the pinned Ollama Cloud endpoint");
    const url = new URL(String(input));
    if (url.origin !== endpoint.origin || url.pathname !== endpoint.pathname || url.search)
      throw new Error("request outside the pinned Ollama Cloud endpoint");
    const given = new Headers(init?.headers);
    // The runtime alone owns retries: the SDK's own resend of the excerpt is refused.
    if ((given.get("x-stainless-retry-count") ?? "0") !== "0")
      throw new Error("Ollama Cloud requests are not retried");
    if (typeof init?.body !== "string") throw new Error("Ollama Cloud request body is not JSON");
    const sent = JSON.parse(init.body) as Record<string, unknown>;
    const body = JSON.stringify(
      Object.fromEntries(Object.entries(sent).filter(([field]) => FORWARDED_FIELDS.has(field))),
    );
    const signal = init.signal ?? undefined;
    const key = await apiKey(signal);
    if (!key || !API_KEY.test(key)) throw new Error("no usable Ollama Cloud key");
    // Checked again after the awaited lookup, so a setting made meanwhile still stops the send.
    if (ollamaCloudAmbientSettings().length > 0)
      throw new Error("an ambient setting would change the Ollama Cloud request");
    if (admit?.() === false) throw new Error("the child is no longer wanted");
    // Every header is set here; none of the SDK's, which ambient settings can shape, is sent.
    const headers = new Headers({
      authorization: `Bearer ${key}`,
      accept: "text/event-stream",
      "content-type": "application/json",
    });
    const response = await fetch(url, {
      method: "POST",
      headers,
      body,
      signal: signal ?? null,
      redirect: "error",
      // Straight to the pinned host with verified TLS, whatever proxy or tracing the process sets.
      proxy: false,
      verbose: false,
      tls: { rejectUnauthorized: true },
    } as RequestInit);
    // An error body can echo the request; the SDK logs it, so only the status passes through.
    if (!response.ok) {
      await response.body?.cancel();
      return Response.json(
        { error: { message: "Ollama Cloud request failed" } },
        { status: response.status },
      );
    }
    return response;
  }) as typeof fetch;
}

/** Largest credential file read; a key file is a few hundred bytes. */
const MAX_CREDENTIAL_BYTES = 16 * 1024;

/**
 * A read-only API-key file the daemon does not own the writing of. It must be a regular file, not
 * a link, owned by this user, readable by nobody else and with no second name, so it cannot be a
 * shared or aliased credential. It is checked and read on every lookup, so removing it revokes the
 * key at once. It is never chmodded, rewritten or refreshed: anything that would write is refused.
 */
export class PrivateApiKeyFile implements CredentialStore {
  constructor(
    readonly path: string,
    readonly providerId: string,
    /** Other credential files, by any name: this one must never be one of them, checked on every read. */
    readonly excluded: readonly string[] = [],
    /** The key shape the route sends, and its name in errors. Ollama Cloud's by default. */
    readonly route: { keyPattern: RegExp; label: string } = {
      keyPattern: API_KEY,
      label: "Ollama Cloud",
    },
  ) {}

  async read(providerId: string): Promise<Credential | undefined> {
    if (providerId !== this.providerId) return undefined;
    const entry = (await this.#load())?.[providerId];
    if (entry === undefined) return undefined;
    if (
      typeof entry !== "object" ||
      entry === null ||
      (entry as { type?: unknown }).type !== "api_key" ||
      typeof (entry as { key?: unknown }).key !== "string"
    ) {
      throw new Error("credential file entry is not an API key");
    }
    const { key } = entry as { key: string };
    if (key === "") return undefined;
    if (!this.route.keyPattern.test(key))
      throw new Error("credential file key is not a valid API key");
    // Only the key: a stored `env` would let the file supply other settings.
    return { type: "api_key", key };
  }

  async list(): Promise<readonly CredentialInfo[]> {
    return (await this.read(this.providerId))
      ? [{ providerId: this.providerId, type: "api_key" }]
      : [];
  }

  modify(): Promise<Credential | undefined> {
    return Promise.reject(new Error(`the ${this.route.label} credential file is read-only`));
  }

  delete(): Promise<void> {
    return Promise.reject(new Error(`the ${this.route.label} credential file is read-only`));
  }

  async #load(): Promise<Record<string, unknown> | undefined> {
    let link;
    try {
      link = await lstat(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    assertPrivate(link);
    // No-follow, then the open file must be the one checked, so a swap between the two is refused.
    // Non-blocking, so a FIFO swapped in after the check cannot hold the open.
    const handle = await open(
      this.path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const opened = await handle.stat();
      assertPrivate(opened);
      if (opened.dev !== link.dev || opened.ino !== link.ino)
        throw new Error("credential file changed while it was read");
      for (const other of this.excluded) {
        const theirs = await stat(other).catch(() => undefined);
        if (theirs && theirs.dev === opened.dev && theirs.ino === opened.ino)
          throw new Error("credential file must not be another provider's credential file");
      }
      if (opened.size > MAX_CREDENTIAL_BYTES) throw new Error("credential file is too large");
      const buffer = Buffer.alloc(MAX_CREDENTIAL_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > MAX_CREDENTIAL_BYTES) throw new Error("credential file is too large");
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
      } catch {
        // The parser's message can quote the file, and so the key.
        throw new Error("credential file is not valid JSON");
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        throw new Error("credential file is not a JSON object");
      return parsed as Record<string, unknown>;
    } finally {
      await handle.close();
    }
  }
}

function assertPrivate(stats: { isFile(): boolean; uid: number; mode: number; nlink: number }) {
  if (!stats.isFile()) throw new Error("credential file must be a regular file, not a link");
  if (stats.uid !== process.getuid?.())
    throw new Error("credential file must be owned by this user");
  if ((stats.mode & 0o077) !== 0) throw new Error("credential file must be private (0600)");
  if (stats.nlink !== 1) throw new Error("credential file must have exactly one name");
}
