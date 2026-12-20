import type { VisionClient, VisionRequest } from "./contract.ts";
import type { VisionDetail } from "./responses-vision.ts";
import {
  fenceContext,
  frameDataUrl,
  frameLabel,
  safeCode,
  sceneInstructions,
  streamVision,
  type StreamState,
  type VisionHttpOptions,
} from "./vision-stream.ts";

export interface ChatVisionOptions extends VisionHttpOptions {
  /** The provider's OpenAI-compatible base, such as `https://api.fireworks.ai/inference/v1`. */
  baseUrl: string;
  /** Sent only when set: not every provider knows it. */
  detail?: VisionDetail;
  reasoningEffort?: string;
  temperature?: number;
  /** Fireworks serves `priority` requests first, at its own price. */
  serviceTier?: "priority";
}

interface ChatEvent {
  id?: string;
  cost_usd?: number;
  error?: { code?: unknown; type?: unknown };
  choices?: Array<{
    delta?: { content?: string | null; refusal?: string | null };
    finish_reason?: string | null;
  }>;
  usage?: {
    cost_usd?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number } | null;
  } | null;
}

/**
 * A vision client over the chat-completions shape, for providers without a usable Responses API.
 * Nothing asks them to store the request: the shape has no such field everywhere.
 */
export function createChatVision(options: ChatVisionOptions): VisionClient {
  const { model, apiKey } = options;
  const url = `${options.baseUrl.replace(/\/+$/u, "")}/chat/completions`;

  const onEvent = (raw: Record<string, unknown>, state: StreamState) => {
    const event = raw as ChatEvent;
    if (event.id) state.requestId = event.id;
    const fee = event.usage?.cost_usd ?? event.cost_usd;
    if (event.error) {
      state.done = true;
      state.errorCode = safeCode(event.error.code ?? event.error.type, apiKey) ?? "an error";
      return;
    }
    if (
      event.usage &&
      typeof event.usage.prompt_tokens === "number" &&
      (typeof event.usage.completion_tokens === "number" ||
        typeof event.usage.total_tokens === "number")
    ) {
      const prompt = event.usage.prompt_tokens ?? 0;
      state.usage = {
        inputTokens: prompt,
        cachedInputTokens: event.usage.prompt_tokens_details?.cached_tokens ?? 0,
        // Some providers bill thinking tokens that only the total counts.
        outputTokens: Math.max(
          event.usage.completion_tokens ?? 0,
          (event.usage.total_tokens ?? 0) - prompt,
        ),
        costUsd: state.usage?.costUsd ?? null,
      };
    }
    if (typeof fee === "number" && Number.isFinite(fee) && fee >= 0) {
      state.usage ??= { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: null };
      state.usage.costUsd = fee;
    }
    const choice = event.choices?.[0];
    if (!choice) return;
    if (choice.delta?.content) state.append(choice.delta.content);
    if (choice.delta?.refusal || choice.finish_reason === "content_filter") state.refused = true;
    if (choice.finish_reason) state.done = true;
  };

  return {
    model,
    look: (request: VisionRequest) =>
      streamVision(options, request, {
        url,
        onEvent,
        body: () => ({
          model,
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: request.maxOutputTokens,
          ...(options.temperature !== undefined && { temperature: options.temperature }),
          ...(options.serviceTier && { service_tier: options.serviceTier }),
          ...(options.reasoningEffort && { reasoning_effort: options.reasoningEffort }),
          messages: [
            { role: "system", content: sceneInstructions(request.instructions) },
            {
              role: "user",
              content: [
                ...request.frames.flatMap((frame) => [
                  { type: "text", text: frameLabel(frame) },
                  {
                    type: "image_url",
                    image_url: {
                      url: frameDataUrl(frame),
                      ...(options.detail && { detail: options.detail }),
                    },
                  },
                ]),
                ...(request.context ? [{ type: "text", text: fenceContext(request.context) }] : []),
              ],
            },
          ],
        }),
      }),
  };
}
