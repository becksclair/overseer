import { constants } from "node:fs";
import { lstat, open, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ApiKeyAuth,
  Credential,
  CredentialInfo,
  CredentialStore,
} from "@earendil-works/pi-ai";

/**
 * Resolve only the key read from this provider's file, even when Pi can see ambient credentials.
 */
export const storedKeyOnly: ApiKeyAuth = {
  name: "Stored API key",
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
export function completionsAmbientSettings(environment: NodeJS.ProcessEnv = process.env): string[] {
  return AMBIENT_SETTINGS.filter((name) => environment[name]);
}

/**
 * A fetch that reaches a single pinned endpoint, never follows a redirect, and
 * sends only the trusted key. The OpenAI SDK under Pi adds headers from the environment after auth
 * is resolved (`OPENAI_CUSTOM_HEADERS`, `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID`), which could replace
 * the key or name another account, so the headers are rebuilt here from an allowlist.
 */
export function pinnedCompletionsFetch(
  baseUrl: string,
  apiKey: (signal: AbortSignal | undefined) => Promise<string | undefined>,
  route: {
    label: string;
    fields: ReadonlySet<string>;
    /** The isolated Terra arm translates Pi's validated turn for OpenAI Responses. */
    responses?: {
      encode: (body: Record<string, unknown>) => unknown;
      decode: (response: Response) => Promise<Response>;
    };
    measure?: (
      body: string,
      send: () => Promise<Response>,
      signal?: AbortSignal,
    ) => Promise<Response>;
    validate?: (body: Record<string, unknown>) => void;
    /**
     * Waits before resending the same request after HTTP 503, when the provider refused it as
     * overloaded and sent no answer. Nothing else is resent. `ready` can hold or stop a resend.
     */
    overload?: { delaysMs: readonly number[]; ready?: () => Promise<boolean> };
  },
  /** Asked after the key read, with nothing awaited before each send: false sends nothing. */
  admit?: (resend: boolean) => boolean,
): typeof fetch {
  const endpoint = new URL(`${baseUrl.replace(/\/+$/u, "")}/chat/completions`);
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (input instanceof Request || init?.method !== "POST")
      throw new Error(`request outside the pinned ${route.label} endpoint`);
    const url = new URL(String(input));
    if (url.href !== endpoint.href)
      throw new Error(`request outside the pinned ${route.label} endpoint`);
    const given = new Headers(init?.headers);
    // Only the runtime can decide to retry a request.
    if ((given.get("x-stainless-retry-count") ?? "0") !== "0")
      throw new Error(`${route.label} requests are not retried`);
    if (typeof init?.body !== "string") throw new Error(`${route.label} request body is not JSON`);
    const sent = JSON.parse(init.body) as Record<string, unknown>;
    route.validate?.(sent);
    const fields = Object.fromEntries(
      Object.entries(sent).filter(([field]) => route.fields.has(field)),
    );
    if (route.responses && endpoint.href !== "https://api.openai.com/v1/chat/completions")
      throw new Error("Unrecognized Responses endpoint");
    const upstream = route.responses ? new URL("https://api.openai.com/v1/responses") : url;
    const body = JSON.stringify(route.responses ? route.responses.encode(fields) : fields);
    const signal = init.signal ?? undefined;
    for (let attempt = 0; ; attempt++) {
      const key = await apiKey(signal);
      if (!key || !API_KEY.test(key)) throw new Error(`no usable ${route.label} key`);
      // Checked again after the awaited lookup, so a setting made meanwhile still stops the send.
      if (completionsAmbientSettings().length > 0)
        throw new Error(`an ambient setting would change the ${route.label} request`);
      if (admit?.(attempt > 0) === false) throw new Error("the child is no longer wanted");
      // Every header is set here; none of the SDK's, which ambient settings can shape, is sent.
      const headers = new Headers({
        authorization: `Bearer ${key}`,
        accept: "text/event-stream",
        "content-type": "application/json",
      });
      const send = () =>
        fetch(upstream, {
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
      const response = await (route.measure ? route.measure(body, send, signal) : send());
      if (response.ok) return route.responses ? route.responses.decode(response) : response;
      // An error body can echo the request; the SDK logs it, so only the status passes through.
      await response.body?.cancel();
      const wait = response.status === 503 ? route.overload?.delaysMs[attempt] : undefined;
      if (wait === undefined)
        return Response.json(
          { error: { message: `${route.label} request failed` } },
          { status: response.status },
        );
      await delay(wait, undefined, { signal });
      if ((await route.overload?.ready?.()) === false)
        throw new Error("the child is no longer wanted");
    }
  }) as typeof fetch;
}

/** Largest credential file read; a key file is a few hundred bytes. */
const MAX_CREDENTIAL_BYTES = 16 * 1024;

/**
 * Read a private, single-link regular file afresh on each lookup so removal revokes access.
 * The owner manages the key. The daemon never updates the file or its permissions.
 */
export class PrivateApiKeyFile implements CredentialStore {
  constructor(
    readonly path: string,
    readonly providerId: string,
    /** Other credential files, by any name: this one must never be one of them, checked on every read. */
    readonly excluded: readonly string[] = [],
    /** The key shape the route sends, and its name in errors. Ollama Cloud's by default. */
    readonly route: { keyPattern: RegExp; label: string; format?: "plain" } = {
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
      const text = buffer.subarray(0, bytesRead).toString("utf8");
      if (this.route.format === "plain")
        return { [this.providerId]: { type: "api_key", key: text.trim() } };
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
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
