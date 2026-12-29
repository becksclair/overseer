import { AsyncLocalStorage } from "node:async_hooks";
import { feature } from "bun:bundle";
import type { DesktopAdapterRecord } from "./testing/desktop-provider-meter.ts";
import type { guestExperiment } from "./testing/desktop-experiment.ts";
import {
  createModels,
  type AssistantMessage,
  type Model,
  type ProviderStreams,
  type StreamOptions,
} from "@earendil-works/pi-ai";
import { createProvider, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { fireworksProvider } from "@earendil-works/pi-ai/providers/fireworks";
import {
  FIREWORKS_1017_MODEL,
  FIREWORKS_BRAIN_MODEL,
  FIREWORKS_GLM_MODEL,
  fireworksServedModel,
  isBrainSpeed,
  type BrainSpeed,
  type OperatorCatalog,
  type OperatorModelSelection,
} from "@overseer/operator-contract";
import { pinnedCompletionsFetch, PrivateApiKeyFile, storedKeyOnly } from "./chat-completions.ts";
import { isContextOverflowError } from "./compaction.ts";
import { providerModelEfforts } from "./model-efforts.ts";

export const FIREWORKS_PROVIDER = "fireworks";
export const FIREWORKS_CONTEXT_WINDOW = 1_048_576;
const FIREWORKS_KEY = /^fw_[A-Za-z0-9._~+/-]+=*$/u;
// The experiment and native tool capture code are excluded from release binaries.
const evaluation: ReturnType<typeof guestExperiment> = feature("DESKTOP_COMPARISON")
  ? require("./testing/desktop-experiment.ts").guestExperiment()
  : undefined;
export const FOREGROUND_PROVIDER = evaluation?.provider ?? FIREWORKS_PROVIDER;
export const FOREGROUND_MODEL = evaluation?.model ?? FIREWORKS_BRAIN_MODEL;

/** The tier one request is sent and billed on. Set around the request, so both always agree. */
export const requestTier = new AsyncLocalStorage<BrainSpeed | undefined>();

/** The data URLs of the pictures that her own tools returned, for the request under way. */
export const toolPictures = new AsyncLocalStorage<ReadonlySet<string>>();

/** Whether Pi made this message to carry pictures of tool results, which a tool message cannot. */
function holdsToolPictures({ role, content }: { role?: unknown; content?: unknown }) {
  const shown = toolPictures.getStore();
  if (!shown?.size || role !== "user" || !Array.isArray(content)) return false;
  const [label, ...pictures] = content;
  return (
    label?.type === "text" &&
    label.text === "Attached image(s) from tool result:" &&
    pictures.every((part) => part.type === "image_url" && shown.has(part.image_url?.url))
  );
}

/** Unset keeps the Ultrafast router. The comparison arm measures it, so it never leaves it. */
export function fireworksTier(speed: BrainSpeed | undefined): BrainSpeed | undefined {
  return evaluation || speed === "ultrafast" ? undefined : speed;
}

const MODEL_NAMES: Record<string, string> = {
  [FIREWORKS_BRAIN_MODEL]: "DeepSeek V4.1 Flash",
  [FIREWORKS_1017_MODEL]: "DeepSeek V4.1 Flash 1017",
  [FIREWORKS_GLM_MODEL]: "GLM 5.3 Flash",
};
/** Synthetic evaluation permits exactly one arm. Production can also resume the earlier router. */
export function isForegroundModel(id: string | undefined): boolean {
  return (
    id === FOREGROUND_MODEL || (!evaluation && id !== undefined && Object.hasOwn(MODEL_NAMES, id))
  );
}

/** Reads the Fireworks key afresh each time, under the same file checks as the foreground Brain. */
export function fireworksKeyReader(
  keyFile: string,
  excluded: readonly string[] = [],
): () => Promise<string | undefined> {
  const file = new PrivateApiKeyFile(keyFile, FIREWORKS_PROVIDER, excluded, {
    label: "Fireworks",
    format: "plain",
    keyPattern: FIREWORKS_KEY,
  });
  return async () => {
    const credential = await file.read(FIREWORKS_PROVIDER);
    return credential?.type === "api_key" ? credential.key : undefined;
  };
}

/** An effort, and for a thread that keeps its own speed also that. */
export function isForegroundSelection(selection: OperatorModelSelection): boolean {
  const [effort, speed, ...others] = selection.options;
  return (
    selection.instanceId === FOREGROUND_PROVIDER &&
    isForegroundModel(selection.model) &&
    others.length === 0 &&
    effort?.id === "reasoningEffort" &&
    typeof effort.value === "string" &&
    foregroundEfforts(selection.model).includes(effort.value) &&
    (!speed || (speed.id === "serviceTier" && isBrainSpeed(speed.value)))
  );
}

const terra = evaluation?.arm === "terra";
const label = terra ? "OpenAI" : "Fireworks";
const ENDPOINT = terra ? "https://api.openai.com/v1" : "https://api.fireworks.ai/inference/v1";
const FIREWORKS_CATALOG_MODEL = "accounts/fireworks/models/deepseek-v4p1-flash";
const TERRA_THINKING_MAP: NonNullable<Model<"openai-completions">["thinkingLevelMap"]> = {
  off: null,
  minimal: null,
  low: null,
  medium: null,
  high: "high",
  xhigh: null,
  max: null,
};

const fireworksCatalogModels = fireworksProvider().getModels();

function fireworksThinkingLevelMap(
  id: string,
): NonNullable<Model<"openai-completions">["thinkingLevelMap"]> {
  if (terra) return TERRA_THINKING_MAP;
  const catalogModel =
    fireworksCatalogModels.find((model) => model.id === fireworksServedModel(id)) ??
    fireworksCatalogModels.find((model) => model.id === FIREWORKS_CATALOG_MODEL);
  if (!catalogModel?.thinkingLevelMap) {
    throw new Error(`Missing Fireworks catalog thinkingLevelMap for ${id}`);
  }
  return catalogModel.thinkingLevelMap;
}

function foregroundModel(
  id: string = FOREGROUND_MODEL,
  baseUrl = ENDPOINT,
): Model<"openai-completions"> {
  if (!isForegroundModel(id)) throw new Error("Unrecognized foreground model");
  return {
    id,
    name: terra ? "GPT-6.1 Terra" : MODEL_NAMES[id]!,
    api: "openai-completions",
    provider: FOREGROUND_PROVIDER,
    baseUrl,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: terra ? 128000 : FIREWORKS_CONTEXT_WINDOW,
    maxTokens: MAX_OUTPUT,
    thinkingLevelMap: fireworksThinkingLevelMap(id),
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
      maxTokensField: tokenLimit,
      thinkingFormat: "openai",
    },
  };
}

const foregroundEffortCache = new Map<string, readonly string[]>();

/** Provider-catalog reasoning efforts supported by the active foreground Brain model. */
export function foregroundEfforts(id: string = FOREGROUND_MODEL): string[] {
  let cached = foregroundEffortCache.get(id);
  if (!cached) {
    cached = providerModelEfforts(foregroundModel(id));
    foregroundEffortCache.set(id, cached);
  }
  return [...cached];
}

/** Operator catalog entry for the Fireworks foreground Brain model, sourced from Pi's Fireworks catalog. */
export function foregroundCatalog(id: string = FOREGROUND_MODEL): OperatorCatalog {
  const model = foregroundModel(id);
  const values = providerModelEfforts(model);
  return {
    providers: [
      {
        instanceId: FOREGROUND_PROVIDER,
        displayName: label,
        driverKind: "brain",
        models: [
          {
            id: model.id,
            label: model.name,
            options: values.length
              ? [
                  {
                    id: "reasoningEffort",
                    values,
                    default: values.includes("high") ? "high" : values[0],
                  },
                ]
              : [],
          },
        ],
      },
    ],
  };
}
// Route caps, deliberately below the limits of the hosted model.
const MAX_OUTPUT = 8192;
// Fireworks refuses some requests in short bursts while a router is overloaded.
const OVERLOAD_DELAYS_MS = [250, 750];
const tokenLimit = terra ? ("max_completion_tokens" as const) : ("max_tokens" as const);
const fields = new Set([
  "model",
  "messages",
  "tools",
  "tool_choice",
  "stream",
  "stream_options",
  tokenLimit,
  "service_tier",
  terra ? "store" : "context_length_exceeded_behavior",
  "reasoning_effort",
]);
const desktopFields = new Set([...fields, "parallel_tool_calls"]);

/** Pi awaits this hook before consuming each delta. Preserve the desktop call-ID checks. */
function pinnedApi(id: string): ProviderStreams {
  const api = openAICompletionsApi();
  if (terra) return api;
  const expected = fireworksServedModel(id);
  type Observer = NonNullable<StreamOptions["onProviderStreamEvent"]>;
  const check =
    (next?: Observer): Observer =>
    (event, model) => {
      if (!event || typeof event !== "object" || !("model" in event) || event.model !== expected)
        throw new Error("Unexpected Fireworks response model");
      return next?.(event, model);
    };
  return {
    stream: (model, context, options) =>
      api.stream(model, context, {
        ...options,
        onProviderStreamEvent: check(options?.onProviderStreamEvent),
      }),
    streamSimple: (model, context, options) =>
      api.streamSimple(model, context, {
        ...options,
        onProviderStreamEvent: check(options?.onProviderStreamEvent),
      }),
  };
}

/**
 * DeepSeek can put reasoning in ordinary content after a tool call, with only a closing tag.
 * A token cutoff can lose even that tag. Clean the assembled message before the ledger,
 * the next request and the caller see it, preserving structured thinking and tool calls.
 */
export function separateFireworksAnswer(message: AssistantMessage) {
  const text = message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("");
  const end = text.lastIndexOf("</think>");
  const answer = end < 0 ? text : text.slice(end + "</think>".length).trimStart();
  const usable =
    (message.stopReason === "stop" || message.stopReason === "toolUse") &&
    answer.trim() &&
    !answer.includes("<think>");
  if (usable && end < 0) return;
  message.content = message.content.filter((block) => block.type !== "text");
  if (usable) message.content.push({ type: "text", text: answer });
}

/** Isolated from the Codex credential store. Only the exact foreground router can use this key. */
export function fireworksRoute(
  keyFile: string | undefined,
  excluded: string[],
  baseUrl = ENDPOINT,
  id: string = FOREGROUND_MODEL,
) {
  const model = foregroundModel(id, baseUrl);
  const allowedEfforts = new Set(providerModelEfforts(model));
  const models = createModels(
    keyFile
      ? {
          credentials: new PrivateApiKeyFile(keyFile, FOREGROUND_PROVIDER, excluded, {
            label,
            format: "plain",
            keyPattern: terra ? /^sk-[A-Za-z0-9._~+/-]+=*$/u : FIREWORKS_KEY,
          }),
        }
      : {},
  );
  models.setProvider(
    createProvider({
      id: FOREGROUND_PROVIDER,
      name: label,
      baseUrl,
      auth: { apiKey: storedKeyOnly },
      models: [model],
      api: pinnedApi(id),
    }),
  );
  const fetchFor = (observation?: {
    image: boolean;
    desktop?: boolean;
    task?: object;
    wireStep?: number;
    onAttempt?: (record: DesktopAdapterRecord, index: number) => void;
    validate: (body: Record<string, unknown>) => void;
    admit: (resend: boolean) => boolean;
    /** Asked before an overloaded request is sent again. */
    ready?: () => Promise<boolean>;
  }): typeof fetch => {
    const evalMeasure =
      evaluation &&
      observation?.desktop &&
      observation.task &&
      observation.wireStep &&
      observation.onAttempt
        ? evaluation.forStep(observation.task, observation.wireStep, observation.onAttempt)
        : undefined;
    return (async (...args: Parameters<typeof fetch>) => {
      let overflowDetected = false;
      const pinned = pinnedCompletionsFetch(
        baseUrl,
        async (signal) =>
          (await models.getAuth(FOREGROUND_PROVIDER, signal && { signal }))?.auth.apiKey,
        {
          label,
          fields: observation?.desktop ? desktopFields : fields,
          responses: evaluation?.responses,
          overload: terra ? undefined : { delaysMs: OVERLOAD_DELAYS_MS, ready: observation?.ready },
          measure: async (body, send, signal) => {
            overflowDetected = false;
            const response = await (evalMeasure ? evalMeasure(body, send, signal) : send());
            if (
              !response.ok &&
              (response.status === 400 || response.status === 413 || response.status === 422)
            ) {
              try {
                // Classify context overflow without exposing any provider error body bytes.
                const snippet = (await response.clone().text()).slice(0, 4096);
                if (isContextOverflowError(snippet)) overflowDetected = true;
              } catch {
                // Ignore body read failures; default status-only error response applies.
              }
            }
            return response;
          },
          validate(body) {
            const messages = body.messages;
            if (
              body.model !== id ||
              typeof body.reasoning_effort !== "string" ||
              !allowedEfforts.has(body.reasoning_effort) ||
              body.stream !== true ||
              !Array.isArray(messages) ||
              !messages.length ||
              body[tokenLimit] !== MAX_OUTPUT ||
              messages.some(
                (message, index) =>
                  !holdsToolPictures(message) &&
                  // A desktop picture is the latest message. An upload stays on the owner's own.
                  (!observation?.image ||
                    index !==
                      (observation.desktop
                        ? messages.length - 1
                        : messages.findLastIndex(({ role }) => role === "user"))) &&
                  Array.isArray(message.content) &&
                  message.content.some((part: { type?: string }) => part.type === "image_url"),
              )
            )
              throw new Error("Unexpected Fireworks Brain request");
            observation?.validate(body);
            if (observation?.desktop) body.parallel_tool_calls = true;
            body.stream_options = { include_usage: true };
            if (terra) {
              body.service_tier = "priority";
              body.store = false;
            } else body.context_length_exceeded_behavior = "error";
            const tier = requestTier.getStore();
            if (tier) {
              body.model = fireworksServedModel(id);
              if (tier !== "standard") body.service_tier = tier;
            }
          },
        },
        observation?.admit,
      );
      const response = await pinned(...args);
      if (!response.ok && overflowDetected) {
        await response.body?.cancel();
        return Response.json(
          { error: { message: `${label} context_length_exceeded` } },
          { status: response.status },
        );
      }
      return response;
    }) as typeof fetch;
  };
  return {
    models,
    model,
    fetch: fetchFor(),
    fetchFor,
    streamOptions: { maxTokens: MAX_OUTPUT, maxRetries: 0 },
    efforts: new Set<string>(getSupportedThinkingLevels(model)),
  };
}
