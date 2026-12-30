import { OPENAI_OUT_OF_CREDITS, type VoiceTrouble } from "@overseer/protocol";

const BODY_WAIT_MS = 1_000;
const MAX_BODY_CHARS = 16_384;

export class LiveSessionRateLimit extends Error {
  readonly retryAfterSeconds?: number;
  constructor(retryAfter: string | null) {
    super("OpenAI Live session creation rate limited");
    if (!retryAfter) return;
    const seconds = /^\d+$/u.test(retryAfter)
      ? Number(retryAfter)
      : retryAfter.endsWith(" GMT")
        ? Math.max(0, Math.ceil((Date.parse(retryAfter) - Date.now()) / 1000))
        : NaN;
    if (Number.isSafeInteger(seconds * 1000)) this.retryAfterSeconds = seconds;
  }
}

/** Unlike a rate limit, waiting does not help. */
export class LiveCreditsExhausted extends Error {
  constructor() {
    super(OPENAI_OUT_OF_CREDITS);
  }
}

/** OpenAI refuses the key, or gives no usable answer at all. */
export class LiveVoiceUnavailable extends Error {
  constructor(
    readonly trouble: Exclude<VoiceTrouble, "credit">,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** Why no voice could start, if that is up to the account or to OpenAI and not to this call. */
export function voiceTroubleOf(error: unknown): VoiceTrouble | undefined {
  if (error instanceof LiveCreditsExhausted) return "credit";
  return error instanceof LiveVoiceUnavailable ? error.trouble : undefined;
}

export function troubleOfStatus(status: number): LiveVoiceUnavailable["trouble"] | undefined {
  if (status === 401) return "key";
  return status >= 500 ? "outage" : undefined;
}

export function isOutOfCredits(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { type, code } = error as { type?: unknown; code?: unknown };
  return (
    (code !== "rate_limit_exceeded" && type === "insufficient_quota") ||
    code === "insufficient_quota" ||
    code === "credit_balance_exhausted"
  );
}

/**
 * OpenAI answers with HTTP 429 both to a rate limit and to an account without credits. Only the
 * error in the body tells them apart. The body can echo the private offer, so nothing else is kept.
 */
export async function liveSessionRefusal(
  response: Response,
): Promise<LiveSessionRateLimit | LiveCreditsExhausted> {
  const refusal = new LiveSessionRateLimit(response.headers.get("retry-after"));
  if (!response.body) return refusal;
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  const timeout = setTimeout(cancel, BODY_WAIT_MS);
  try {
    const decoder = new TextDecoder();
    let text = "";
    while (text.length < MAX_BODY_CHARS) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    if (isOutOfCredits(JSON.parse(text)?.error)) return new LiveCreditsExhausted();
  } catch {
    // Without a readable error it counts as a rate limit.
  } finally {
    clearTimeout(timeout);
    cancel();
  }
  return refusal;
}
