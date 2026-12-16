import { feature } from "bun:bundle";
import type { DesktopAdapterRecord } from "./testing/desktop-provider-meter.ts";
import type { guestExperiment } from "./testing/desktop-experiment.ts";
import { createModels, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai/models";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { FIREWORKS_BRAIN_MODEL } from "@overseer/operator-contract";
import { pinnedCompletionsFetch, PrivateApiKeyFile, storedKeyOnly } from "./chat-completions.ts";

export const FIREWORKS_PROVIDER = "fireworks";
// The experiment and native tool capture code are excluded from release binaries.
const evaluation: ReturnType<typeof guestExperiment> = feature("DESKTOP_COMPARISON")
  ? require("./testing/desktop-experiment.ts").guestExperiment()
  : undefined;
export const FOREGROUND_PROVIDER = evaluation?.provider ?? FIREWORKS_PROVIDER;
export const FOREGROUND_MODEL = evaluation?.model ?? FIREWORKS_BRAIN_MODEL;
const terra = evaluation?.arm === "terra";
const label = terra ? "OpenAI" : "Fireworks";
const ENDPOINT = terra ? "https://api.openai.com/v1" : "https://api.fireworks.ai/inference/v1";
// Route caps, deliberately below the limits of the hosted model.
const MAX_OUTPUT = 8192;
const tokenLimit = terra ? ("max_completion_tokens" as const) : ("max_tokens" as const);
const fields = new Set([
  "model",
  "messages",
  "tools",
  "tool_choice",
  "stream",
  "stream_options",
  tokenLimit,
  ...(terra ? ["service_tier", "store"] : []),
  "reasoning_effort",
]);
const desktopFields = new Set([...fields, "parallel_tool_calls"]);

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
) {
  const model: Model<"openai-completions"> = {
    id: FOREGROUND_MODEL,
    name: terra ? "GPT-6.1 Terra" : "DeepSeek V4.1 Flash 1017 Ultrafast",
    api: "openai-completions",
    provider: FOREGROUND_PROVIDER,
    baseUrl,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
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
            keyPattern: terra ? /^sk-[A-Za-z0-9._~+/-]+=*$/u : /^fw_[A-Za-z0-9._~+/-]+=*$/u,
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
      api: openAICompletionsApi(),
    }),
  );
  const fetchFor = (observation?: {
    image: boolean;
    desktop?: boolean;
    task?: object;
    wireStep?: number;
    onAttempt?: (record: DesktopAdapterRecord, index: number) => void;
    validate: (body: Record<string, unknown>) => void;
    admit: () => boolean;
  }) =>
    pinnedCompletionsFetch(
      baseUrl,
      async (signal) =>
        (await models.getAuth(FOREGROUND_PROVIDER, signal && { signal }))?.auth.apiKey,
      {
        label,
        fields: observation?.desktop ? desktopFields : fields,
        responses: evaluation?.responses,
        measure:
          evaluation &&
          observation?.desktop &&
          observation.task &&
          observation.wireStep &&
          observation.onAttempt
            ? evaluation.forStep(observation.task, observation.wireStep, observation.onAttempt)
            : undefined,
        validate(body) {
          if (
            body.model !== FOREGROUND_MODEL ||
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
          if (evaluation) body.stream_options = { include_usage: true };
          if (terra) {
            body.service_tier = "priority";
            body.store = false;
          }
        },
      },
      observation?.admit,
    );
  return {
    models,
    model,
    fetch: fetchFor(),
    fetchFor,
    streamOptions: { maxTokens: MAX_OUTPUT, maxRetries: 0 },
    efforts: new Set(["high"]),
  };
}
