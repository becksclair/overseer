import type { VisionClient, VisionRequest, VisionUsage } from "./contract.ts";
import { pricedUsage } from "./vision-prices.ts";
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

export type VisionDetail = "low" | "high" | "original" | "auto";

export interface ResponsesVisionOptions extends VisionHttpOptions {
  detail: VisionDetail;
  baseUrl?: string;
  reasoningEffort?: string;
}

interface ResponsesUsage {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
}

interface ResponsesEvent {
  type?: string;
  delta?: string;
  code?: unknown;
  response?: {
    usage?: ResponsesUsage | null;
    error?: { code?: unknown } | null;
    incomplete_details?: { reason?: string } | null;
  };
}

function usageFrom(model: string, usage: ResponsesUsage): VisionUsage {
  return pricedUsage(model, {
    inputTokens: usage.input_tokens ?? 0,
    cachedInputTokens: usage.input_tokens_details?.cached_tokens ?? 0,
    cacheWriteTokens: usage.input_tokens_details?.cache_write_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
  });
}

/** A vision client over the OpenAI Responses API: nothing stored, no tools, streamed. */
export function createResponsesVision(options: ResponsesVisionOptions): VisionClient {
  const { model, apiKey } = options;
  const url = `${(options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/u, "")}/responses`;

  const onEvent = (raw: Record<string, unknown>, state: StreamState) => {
    const event = raw as ResponsesEvent;
    if (event.response?.usage) state.usage = usageFrom(model, event.response.usage);
    switch (event.type) {
      case "response.output_text.delta":
        state.append(event.delta ?? "");
        break;
      case "response.refusal.delta":
        state.refused = true;
        break;
      case "response.completed":
        state.done = true;
        break;
      // Cut off by the token limit still carries usable text. A content filter does not.
      case "response.incomplete":
        state.done = true;
        state.refused ||= event.response?.incomplete_details?.reason === "content_filter";
        break;
      case "response.failed":
      case "error":
        state.done = true;
        state.errorCode = safeCode(event.response?.error?.code ?? event.code, apiKey) ?? "an error";
        break;
    }
  };

  return {
    model,
    look: (request: VisionRequest) =>
      streamVision(options, request, {
        url,
        onEvent,
        body: () => ({
          model,
          store: false,
          stream: true,
          tools: [],
          max_output_tokens: request.maxOutputTokens,
          instructions: sceneInstructions(request.instructions),
          ...(options.reasoningEffort && { reasoning: { effort: options.reasoningEffort } }),
          input: [
            {
              role: "user",
              content: [
                ...request.frames.flatMap((frame) => [
                  { type: "input_text", text: frameLabel(frame) },
                  { type: "input_image", image_url: frameDataUrl(frame), detail: options.detail },
                ]),
                ...(request.context
                  ? [{ type: "input_text", text: fenceContext(request.context) }]
                  : []),
              ],
            },
          ],
        }),
      }),
  };
}
