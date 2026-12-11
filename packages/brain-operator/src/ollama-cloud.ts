import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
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
 * The models this route runs. Direct HTTPS slugs drop the local daemon's `:cloud` suffix. Each
 * level the model does not take is `null`, so a tandem asking for it is refused rather than
 * silently clamped.
 */
const MODELS: readonly Model<"openai-completions">[] = [
  {
    id: "gpt-oss:120b",
    name: "gpt-oss 120B (Ollama Cloud)",
    api: "openai-completions",
    provider: OLLAMA_CLOUD_PROVIDER,
    baseUrl: OLLAMA_CLOUD_BASE_URL,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 131_072,
    maxTokens: 32_768,
    thinkingLevelMap: {
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: null,
      max: null,
    },
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
      maxTokensField: "max_tokens",
      thinkingFormat: "openai",
    },
  },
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
    return key ? { auth: { apiKey: key }, source: "stored credential" } : undefined;
  },
};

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
    // Only the key: a stored `env` would let the file supply other settings.
    return { type: "api_key", key: (entry as { key: string }).key };
  }

  async list(): Promise<readonly CredentialInfo[]> {
    return (await this.read(this.providerId))
      ? [{ providerId: this.providerId, type: "api_key" }]
      : [];
  }

  modify(): Promise<Credential | undefined> {
    return Promise.reject(new Error("the Ollama Cloud credential file is read-only"));
  }

  delete(): Promise<void> {
    return Promise.reject(new Error("the Ollama Cloud credential file is read-only"));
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
    const handle = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = await handle.stat();
      assertPrivate(opened);
      if (opened.dev !== link.dev || opened.ino !== link.ino)
        throw new Error("credential file changed while it was read");
      if (opened.size > MAX_CREDENTIAL_BYTES) throw new Error("credential file is too large");
      const buffer = Buffer.alloc(MAX_CREDENTIAL_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > MAX_CREDENTIAL_BYTES) throw new Error("credential file is too large");
      const parsed: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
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
