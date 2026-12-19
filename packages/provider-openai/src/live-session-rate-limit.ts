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
