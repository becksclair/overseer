import { createModels, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai/models";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { FIREWORKS_BRAIN_MODEL } from "@overseer/operator-contract";
import { pinnedCompletionsFetch, PrivateApiKeyFile, storedKeyOnly } from "./chat-completions.ts";

export const FIREWORKS_PROVIDER = "fireworks";
const ENDPOINT = "https://api.fireworks.ai/inference/v1";
// Route caps, deliberately below the limits of the hosted model.
const MAX_OUTPUT = 8192;
const fields = new Set([
  "model",
  "messages",
  "tools",
  "tool_choice",
  "stream",
  "stream_options",
  "max_tokens",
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
    id: FIREWORKS_BRAIN_MODEL,
    name: "DeepSeek V4.1 Flash 1017 Ultrafast",
    api: "openai-completions",
    provider: FIREWORKS_PROVIDER,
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
      maxTokensField: "max_tokens",
      thinkingFormat: "openai",
    },
  };
  const models = createModels(
    keyFile
      ? {
          credentials: new PrivateApiKeyFile(keyFile, FIREWORKS_PROVIDER, excluded, {
            label: "Fireworks",
            format: "plain",
            keyPattern: /^fw_[A-Za-z0-9._~+/-]+=*$/u,
          }),
        }
      : {},
  );
  models.setProvider(
    createProvider({
      id: FIREWORKS_PROVIDER,
      name: "Fireworks",
      baseUrl,
      auth: { apiKey: storedKeyOnly },
      models: [model],
      api: openAICompletionsApi(),
    }),
  );
  const fetchFor = (observation?: {
    image: boolean;
    desktop?: boolean;
    validate: (body: Record<string, unknown>) => void;
    admit: () => boolean;
  }) =>
    pinnedCompletionsFetch(
      baseUrl,
      async (signal) =>
        (await models.getAuth(FIREWORKS_PROVIDER, signal && { signal }))?.auth.apiKey,
      {
        label: "Fireworks",
        fields: observation?.desktop ? desktopFields : fields,
        validate(body) {
          if (
            body.model !== FIREWORKS_BRAIN_MODEL ||
            body.reasoning_effort !== "high" ||
            body.stream !== true ||
            !Array.isArray(body.messages) ||
            !body.messages.length ||
            body.max_tokens !== MAX_OUTPUT ||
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
