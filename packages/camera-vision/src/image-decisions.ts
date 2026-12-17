import type { CameraFrame, VisionUsage } from "./contract.ts";
import { pricedUsage } from "./vision-prices.ts";
import { errorCodes, frameDataUrl, type VisionHttpOptions } from "./vision-stream.ts";
import type { VisionDetail } from "./responses-vision.ts";

/** Text to read or a frame to look at, in the order the model sees them. */
export type DecisionPart = string | CameraFrame;

export type DecisionQuestion = { name: string; instructions: readonly DecisionPart[] } & (
  | { type: "predicate" }
  | { type: "choice"; choices: ReadonlyArray<{ value: string; description?: string }> }
);

export type DecisionAnswer =
  | { type: "predicate"; name: string; probability: number }
  | {
      type: "choice";
      name: string;
      choice: string;
      confidence: number;
      probabilities: Readonly<Record<string, number>>;
    }
  | { type: "refusal"; name: string };

export type DecisionReply =
  | { ok: true; answers: DecisionAnswer[]; latencyMs: number; usage: VisionUsage }
  | {
      ok: false;
      reason: "timeout" | "aborted" | "http" | "network" | "malformed";
      /** Safe to log: no image bytes, request body or credentials. */
      message: string;
      latencyMs: number;
    };

export interface DecisionRequest {
  /** Trusted framing shared by every question. */
  instructions: string;
  /** Untrusted text shared by every question, such as what the user said. */
  context?: string;
  questions: readonly DecisionQuestion[];
  signal?: AbortSignal;
}

export interface ImageDecisionsOptions extends Omit<VisionHttpOptions, "model"> {
  detail: VisionDetail;
  baseUrl?: string;
}

/** The only model `/v1/decisions` supports. */
export const IMAGE_DECISIONS_MODEL = "gpt-6-luna";

const isProbability = (value: unknown): value is number =>
  typeof value === "number" && value >= 0 && value <= 1;

function readAnswer(question: DecisionQuestion, raw: unknown): DecisionAnswer | undefined {
  const answer = raw as {
    type?: unknown;
    name?: unknown;
    probability?: unknown;
    choice?: unknown;
    confidence?: unknown;
    probabilities?: Array<{ value?: unknown; probability?: unknown }>;
  } | null;
  const { name } = question;
  if (answer?.name !== name) return undefined;
  if (answer.type === "refusal") return { type: "refusal", name };
  if (question.type === "predicate")
    return isProbability(answer.probability)
      ? { type: "predicate", name, probability: answer.probability }
      : undefined;
  const { choice, confidence, probabilities } = answer;
  if (
    typeof choice !== "string" ||
    !question.choices.some((offered) => offered.value === choice) ||
    !isProbability(confidence)
  )
    return undefined;
  return {
    type: "choice",
    name,
    choice,
    confidence,
    probabilities: Object.fromEntries(
      (probabilities ?? []).flatMap(({ value, probability }) =>
        typeof value === "string" && isProbability(probability) ? [[value, probability]] : [],
      ),
    ),
  };
}

/** Typed yes/no and multiple-choice judgments about camera frames, through the Decisions API. */
export function createImageDecisions(options: ImageDecisionsOptions) {
  const { apiKey } = options;
  const url = `${(options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/u, "")}/decisions`;
  const part = (value: DecisionPart) =>
    typeof value === "string"
      ? { type: "input_text", text: value }
      : { type: "input_image", image_url: frameDataUrl(value), detail: options.detail };

  return {
    async decide(request: DecisionRequest): Promise<DecisionReply> {
      const started = performance.now();
      const elapsed = () => Math.round(performance.now() - started);
      const failure = (
        reason: Extract<DecisionReply, { ok: false }>["reason"],
        message: string,
      ): DecisionReply => ({ ok: false, reason, message, latencyMs: elapsed() });
      if (request.signal?.aborted) return failure("aborted", "Aborted");

      const deadline = AbortSignal.timeout(options.timeoutMs);
      const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
      try {
        const response = await (options.fetch ?? fetch)(url, {
          method: "POST",
          redirect: "error",
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: IMAGE_DECISIONS_MODEL,
            input: [
              { type: "message", role: "developer", content: request.instructions },
              ...(request.context
                ? [{ type: "message", role: "user", content: request.context }]
                : []),
            ],
            questions: request.questions.map((question) => ({
              ...question,
              instructions: question.instructions.map(part),
            })),
          }),
          signal,
        });
        if (!response.ok)
          return failure("http", `HTTP ${response.status}${await errorCodes(response, apiKey)}`);
        const parsed = (await response.json()) as {
          answers?: unknown[];
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
          };
        };
        const answers = request.questions.flatMap(
          (question, index) => readAnswer(question, parsed.answers?.[index]) ?? [],
        );
        if (answers.length !== request.questions.length)
          return failure("malformed", "The answers did not match the questions");
        const usage = pricedUsage(`${IMAGE_DECISIONS_MODEL}:decisions`, {
          inputTokens: parsed.usage?.input_tokens ?? 0,
          cachedInputTokens: parsed.usage?.input_tokens_details?.cached_tokens ?? 0,
          cacheWriteTokens: parsed.usage?.input_tokens_details?.cache_write_tokens ?? 0,
          outputTokens: parsed.usage?.output_tokens ?? 0,
        });
        return {
          ok: true,
          answers,
          latencyMs: elapsed(),
          usage: parsed.usage ? usage : { ...usage, costUsd: null },
        };
      } catch {
        if (request.signal?.aborted) return failure("aborted", "Aborted");
        if (deadline.aborted) return failure("timeout", `No answer within ${options.timeoutMs} ms`);
        return failure("network", "Request failed");
      }
    },
  };
}
