import type { Model, Provider } from "@earendil-works/pi-ai";
import { pinnedCompletionsFetch as pinnedChat, storedKeyOnly } from "./chat-completions.ts";
export {
  PrivateApiKeyFile,
  completionsAmbientSettings as ollamaCloudAmbientSettings,
} from "./chat-completions.ts";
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

/** Ollama Cloud children send no tool definitions. */
export function pinnedCompletionsFetch(
  baseUrl: string,
  apiKey: (signal: AbortSignal | undefined) => Promise<string | undefined>,
  admit?: () => boolean,
): typeof fetch {
  return pinnedChat(baseUrl, apiKey, { label: "Ollama Cloud", fields: FORWARDED_FIELDS }, admit);
}
