import { setTimeout as delay } from "node:timers/promises";
import {
  createModels,
  type Model,
  type ProviderStreams,
  type StreamOptions,
} from "@earendil-works/pi-ai";
import { createProvider, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import {
  CLAUDE_BRAIN_MODELS,
  type OperatorCatalog,
  type OperatorModelSelection,
} from "@overseer/operator-contract";
import {
  ANTHROPIC_API_KEY,
  ANTHROPIC_BASE_URL,
  ANTHROPIC_PROVIDER,
  ANTHROPIC_VERSION,
  anthropicAmbientSettings,
  anthropicEndpointUrl,
  anthropicStoredKeyOnly,
} from "./anthropic.ts";
import { PrivateApiKeyFile } from "./chat-completions.ts";
import { isContextOverflowError } from "./compaction.ts";
import { providerModelEfforts } from "./model-efforts.ts";

const LABEL = "Anthropic";
/** Thinking and the answer share this cap. The hosted models allow 128K. */
const MAX_OUTPUT = 32_000;
/** Waits before resending a request Anthropic refused as overloaded, before any answer began. */
const OVERLOAD_DELAYS_MS = [250, 750];
const OVERLOADED = new Set([503, 529]);

const NAMES: Record<(typeof CLAUDE_BRAIN_MODELS)[number], string> = {
  "claude-sonnet-5-6": "Claude Sonnet 5.6",
  "claude-opus-5-6": "Claude Opus 5.6",
};

/** A Claude model the foreground Brain can run with an Anthropic API key. */
export function isClaudeBrainModel(
  id: string | undefined,
): id is (typeof CLAUDE_BRAIN_MODELS)[number] {
  return CLAUDE_BRAIN_MODELS.some((model) => model === id);
}

/**
 * Pi's catalog predates these models, so they are defined here with the settings Pi uses for
 * Claude 5.5. Managed effort matters most: it asks Anthropic to drop a thinking block whose
 * earlier conversation changed instead of refusing the request, and the Brain does change it, by
 * adding live dialogue to a copy of each request. No fallback model is listed, so another model
 * can never answer.
 */
function claudeModel(id: string, baseUrl = ANTHROPIC_BASE_URL): Model<"anthropic-messages"> {
  if (!isClaudeBrainModel(id)) throw new Error("Unrecognized Claude Brain model");
  return {
    id,
    name: NAMES[id],
    api: "anthropic-messages",
    provider: ANTHROPIC_PROVIDER,
    baseUrl,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: MAX_OUTPUT,
    // Thinking cannot be turned off on these models.
    thinkingLevelMap: {
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    },
    compat: {
      forceAdaptiveThinking: true,
      supportsTemperature: false,
      supportsMidConvoEffort: true,
      supportsMidConvoSystemMessages: true,
      supportsMidConvoToolChanges: true,
      supportsStrictTools: true,
      supportsMessageThreads: false,
      sendSessionAffinityHeaders: false,
    },
  };
}

function claudeBrainEfforts(id: string): string[] {
  return providerModelEfforts(claudeModel(id));
}

export function isClaudeBrainSelection(selection: OperatorModelSelection): boolean {
  const [effort, ...others] = selection.options;
  return (
    selection.instanceId === ANTHROPIC_PROVIDER &&
    isClaudeBrainModel(selection.model) &&
    others.length === 0 &&
    effort?.id === "reasoningEffort" &&
    typeof effort.value === "string" &&
    claudeBrainEfforts(selection.model).includes(effort.value)
  );
}

/** Operator catalog entry for one foreground Claude model. */
export function claudeBrainCatalog(id: string): OperatorCatalog {
  const model = claudeModel(id);
  return {
    providers: [
      {
        instanceId: ANTHROPIC_PROVIDER,
        displayName: LABEL,
        driverKind: "brain",
        models: [
          {
            id: model.id,
            label: model.name,
            options: [
              { id: "reasoningEffort", values: providerModelEfforts(model), default: "high" },
            ],
          },
        ],
      },
    ],
  };
}

/** Body fields Pi sends for a Brain turn. Anything else is refused, not trimmed. */
const FIELDS = new Set([
  "model",
  "messages",
  "system",
  "tools",
  "max_tokens",
  "stream",
  "thinking",
  "output_config",
]);

/** The beta features managed effort and tool changes need. Any other one is refused. */
const BETAS = new Set([
  "mid-conversation-output-config-2026-07-01",
  "thinking-binding-controls-2026-08-01",
  "inline-tools-2026-09-15",
]);

/** The effort that governs a request: the last marker Pi put in the conversation. */
export function claudeRequestEffort(messages: readonly unknown[]): unknown {
  const last = messages.at(-1) as
    | { role?: unknown; output_config?: { effort?: unknown } }
    | null
    | undefined;
  return last?.role === "system" ? last.output_config?.effort : undefined;
}

/** Fails an answer served by any model other than the one asked for. */
function pinnedApi(id: string): ProviderStreams {
  const api = anthropicMessagesApi();
  const guard = <T extends StreamOptions>(options: T | undefined) =>
    ({
      ...options,
      onPayload: (...args: Parameters<NonNullable<StreamOptions["onPayload"]>>) => {
        // The SDK reads its log level when Pi builds its client, which could log this request.
        assertNoAmbientSettings();
        return options?.onPayload?.(...args);
      },
      onProviderStreamEvent: (
        ...args: Parameters<NonNullable<StreamOptions["onProviderStreamEvent"]>>
      ) => {
        const event = args[0] as { type?: unknown; message?: { model?: unknown } } | null;
        if (event?.type === "message_start" && event.message?.model !== id)
          throw new Error("Unexpected Anthropic response model");
        return options?.onProviderStreamEvent?.(...args);
      },
    }) as T;
  return {
    stream: (model, context, options) => api.stream(model, context, guard(options)),
    streamSimple: (model, context, options) => api.streamSimple(model, context, guard(options)),
  };
}

function assertNoAmbientSettings() {
  if (anthropicAmbientSettings().length > 0)
    throw new Error("an ambient setting would change the Anthropic request");
}

/**
 * The foreground Brain on Anthropic's Messages API, billed to its own key file. Apart from the
 * toolless `quietPrep` children, which keep their narrower route.
 */
export function claudeBrainRoute(
  keyFile: string | undefined,
  excluded: string[],
  baseUrl = ANTHROPIC_BASE_URL,
  id: string,
) {
  const model = claudeModel(id, baseUrl);
  const efforts = new Set(providerModelEfforts(model));
  const models = createModels(
    keyFile
      ? {
          credentials: new PrivateApiKeyFile(keyFile, ANTHROPIC_PROVIDER, excluded, {
            label: LABEL,
            keyPattern: ANTHROPIC_API_KEY,
          }),
        }
      : {},
  );
  models.setProvider(
    createProvider({
      id: ANTHROPIC_PROVIDER,
      name: LABEL,
      baseUrl,
      auth: { apiKey: anthropicStoredKeyOnly },
      models: [model],
      api: pinnedApi(id),
    }),
  );

  const send = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = anthropicEndpointUrl(baseUrl, input);
    const given = new Headers(init?.headers);
    if ((given.get("x-stainless-retry-count") ?? "0") !== "0")
      throw new Error("Anthropic requests are not retried");
    const betas = (given.get("anthropic-beta") ?? "")
      .split(",")
      .map((beta) => beta.trim())
      .filter(Boolean);
    if (betas.some((beta) => !BETAS.has(beta)))
      throw new Error("Anthropic request asks for a beta feature this route does not use");
    if (typeof init?.body !== "string") throw new Error("Anthropic request body is not JSON");
    const body = JSON.parse(init.body) as Record<string, unknown>;
    if (
      Object.keys(body).some((field) => !FIELDS.has(field)) ||
      body.model !== id ||
      body.stream !== true ||
      body.max_tokens !== MAX_OUTPUT ||
      !Array.isArray(body.messages) ||
      !efforts.has(String(claudeRequestEffort(body.messages)))
    )
      throw new Error("Unexpected Anthropic Brain request");

    const signal = init.signal ?? undefined;
    for (let attempt = 0; ; attempt++) {
      const key = (await models.getAuth(ANTHROPIC_PROVIDER, signal && { signal }))?.auth.apiKey;
      if (!key || !ANTHROPIC_API_KEY.test(key)) throw new Error("no usable Anthropic key");
      assertNoAmbientSettings();
      // Every header is set here; none of the SDK's, which ambient settings can shape, is sent.
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "x-api-key": key,
          "anthropic-version": ANTHROPIC_VERSION,
          ...(betas.length > 0 && { "anthropic-beta": betas.join(",") }),
          accept: "text/event-stream",
          "content-type": "application/json",
        },
        body: init.body,
        signal: signal ?? null,
        redirect: "error",
        proxy: false,
        verbose: false,
        tls: { rejectUnauthorized: true },
      } as RequestInit);
      if (response.ok) return response;

      const wait = OVERLOADED.has(response.status) ? OVERLOAD_DELAYS_MS[attempt] : undefined;
      if (wait === undefined) return withoutErrorBody(response);
      await response.body?.cancel();
      await delay(wait, undefined, { signal });
    }
  };

  return {
    models,
    model,
    fetch: send as typeof fetch,
    streamOptions: { maxTokens: MAX_OUTPUT, maxRetries: 0 },
    efforts: new Set<string>(getSupportedThinkingLevels(model)),
  };
}

/** An error body can echo the request, so only its status and whether the prompt was too long pass. */
async function withoutErrorBody(response: Response): Promise<Response> {
  const tooLong =
    response.status === 413 ||
    (response.status === 400 && isContextOverflowError(await response.text().catch(() => "")));
  if (!response.bodyUsed) await response.body?.cancel();
  return Response.json(
    {
      type: "error",
      error: {
        type: "api_error",
        message: tooLong ? "Anthropic context_length_exceeded" : "Anthropic request failed",
      },
    },
    { status: response.status },
  );
}
