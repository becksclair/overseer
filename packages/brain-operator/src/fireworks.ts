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
import { createProvider } from "@earendil-works/pi-ai/models";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import {
  FIREWORKS_1017_MODEL,
  FIREWORKS_1017_SERVED_MODEL,
  FIREWORKS_BRAIN_MODEL,
  FIREWORKS_SERVED_MODEL,
  type OperatorModelSelection,
} from "@overseer/operator-contract";
import { pinnedCompletionsFetch, PrivateApiKeyFile, storedKeyOnly } from "./chat-completions.ts";
import { isContextOverflowError } from "./compaction.ts";

export const FIREWORKS_PROVIDER = "fireworks";
export const FIREWORKS_CONTEXT_WINDOW = 1_048_576;
const FIREWORKS_KEY = /^fw_[A-Za-z0-9._~+/-]+=*$/u;
// The experiment and native tool capture code are excluded from release binaries.
const evaluation: ReturnType<typeof guestExperiment> = feature("DESKTOP_COMPARISON")
  ? require("./testing/desktop-experiment.ts").guestExperiment()
  : undefined;
export const FOREGROUND_PROVIDER = evaluation?.provider ?? FIREWORKS_PROVIDER;
export const FOREGROUND_MODEL = evaluation?.model ?? FIREWORKS_BRAIN_MODEL;

/** Synthetic evaluation permits exactly one arm. Production can also resume the earlier router. */
export function isForegroundModel(id: string | undefined): boolean {
  return id === FOREGROUND_MODEL || (!evaluation && id === FIREWORKS_1017_MODEL);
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

export function isForegroundSelection(selection: OperatorModelSelection): boolean {
  return (
    selection.instanceId === FOREGROUND_PROVIDER &&
    isForegroundModel(selection.model) &&
    selection.options.length === 1 &&
    selection.options[0]?.id === "reasoningEffort" &&
    selection.options[0].value === "high"
  );
}

const terra = evaluation?.arm === "terra";
const label = terra ? "OpenAI" : "Fireworks";
const ENDPOINT = terra ? "https://api.openai.com/v1" : "https://api.fireworks.ai/inference/v1";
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
  ...(terra ? ["service_tier", "store"] : ["context_length_exceeded_behavior"]),
  "reasoning_effort",
]);
const desktopFields = new Set([...fields, "parallel_tool_calls"]);

/** Pi awaits this hook before consuming each delta. Preserve the desktop call-ID checks. */
function pinnedApi(id: string): ProviderStreams {
  const api = openAICompletionsApi();
  if (terra) return api;
  const expected =
    id === FIREWORKS_1017_MODEL ? FIREWORKS_1017_SERVED_MODEL : FIREWORKS_SERVED_MODEL;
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
  if (!isForegroundModel(id)) throw new Error("Unrecognized foreground model");
  const checkpoint = id === FIREWORKS_1017_MODEL ? "1017" : "1214";
  const model: Model<"openai-completions"> = {
    id,
    name: terra ? "GPT-6.1 Terra" : `DeepSeek V4.1 Flash ${checkpoint} Ultrafast`,
    api: "openai-completions",
    provider: FOREGROUND_PROVIDER,
    baseUrl,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: terra ? 128000 : FIREWORKS_CONTEXT_WINDOW,
    maxTokens: MAX_OUTPUT,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
      maxTokensField: tokenLimit,
      thinkingFormat: "openai",
    },
  };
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
            if (
              body.model !== id ||
              body.reasoning_effort !== "high" ||
              body.stream !== true ||
              !Array.isArray(body.messages) ||
              !body.messages.length ||
              body[tokenLimit] !== MAX_OUTPUT ||
              // Only the verified final group of a live observation may contain an image.
              body.messages.some(
                (message, index, messages) =>
                  (!observation?.image || index !== messages.length - 1) &&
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
    efforts: new Set(["high"]),
  };
}
