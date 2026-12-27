/**
 * The ChatGPT route's own handling of a request that is refused before any answer. Pi calls every
 * HTTP 429 a used-up plan, although most are over in a moment. What a refusal means is read from
 * its status, its type and code, and the limits it reports, never from its words.
 */
import { retryAfterSeconds, waitForClaude as wait } from "./anthropic-foreground.ts";

/** Waits before the same request is sent again. */
const RESEND_DELAYS_MS = [250, 750, 2_000];
/** A longer wait that ChatGPT asks for ends the request. */
const LONGEST_WAIT_MS = 10_000;

/** Why ChatGPT did not answer. These, and no words of ChatGPT's, are what the owner is given. */
export const CHATGPT_FAILURES = {
  chatGptUsedUp: "ChatGPT could not answer: the plan is used up",
  chatGptNotIncluded: "ChatGPT could not answer: the plan does not include this use",
  chatGptBusy: "ChatGPT could not answer: it turned the request down for now",
} as const;

type ProviderError = Record<string, unknown>;
/** `until` is when ChatGPT expects to answer again, if it says. */
type Refusal = { reason: string; isShort: boolean; until?: number | undefined };

const USED_UP = new Set<unknown>([
  "credit_balance_exhausted",
  "insufficient_quota",
  "organization_usage_limit_exceeded",
  "spend_limit_reached",
]);
const LIMITED = new Set<unknown>(["rate_limit_exceeded", "usage_limit_reached"]);
const OVERLOADED = new Set<unknown>(["overloaded_error", "server_is_overloaded", "slow_down"]);
const UNAVAILABLE = new Set([502, 503, 504]);

/** When the plan's full limits are over, by the headers. Undefined if none is full. */
function fullUntil(headers: Headers): number | undefined {
  // Credits go on where a limit ends.
  const isTrue = (name: string) => /^(?:true|1)$/iu.test(headers.get(name) ?? "");
  if (isTrue("x-codex-credits-has-credits") || isTrue("x-codex-credits-unlimited")) return;
  const limit = (headers.get("x-codex-active-limit")?.trim() || "codex").replaceAll("_", "-");
  const resets = ["primary", "secondary"].flatMap((window) => {
    const of = (what: string) =>
      Number.parseFloat(headers.get(`x-${limit}-${window}-${what}`) ?? "");
    return of("used-percent") >= 100 ? [of("reset-at") * 1000 || 0] : [];
  });
  return resets.length ? Math.max(...resets) : undefined;
}

/** What a refusal means, or nothing for an error that no waiting and no plan explains. */
function refusalOf(
  response: Response,
  error: ProviderError,
  now = Date.now(),
): Refusal | undefined {
  const { status, headers } = response;
  const names = [error.type, error.code];
  const has = (known: Set<unknown>) => names.some((name) => known.has(name));
  if (names.includes("usage_not_included"))
    return { reason: CHATGPT_FAILURES.chatGptNotIncluded, isShort: false };

  const seconds = (field: string) =>
    typeof error[field] === "number" ? error[field] * 1000 : undefined;
  const inMs = seconds("resets_in_seconds");
  const stated = seconds("resets_at") ?? (inMs === undefined ? undefined : now + inMs);
  const isLimit = status === 429 || has(LIMITED);
  const full = isLimit ? fullUntil(headers) : undefined;
  const until = stated ?? (full || undefined);
  if (has(USED_UP) || full === 0 || (isLimit && until && until - now > LONGEST_WAIT_MS))
    return { reason: CHATGPT_FAILURES.chatGptUsedUp, isShort: false, until };
  if (!isLimit && !has(OVERLOADED) && !UNAVAILABLE.has(status)) return;

  const askedMs = (retryAfterSeconds(response) ?? 0) * 1000;
  const again = Math.max(now + askedMs, until ?? 0);
  return {
    reason: CHATGPT_FAILURES.chatGptBusy,
    isShort: again - now <= LONGEST_WAIT_MS,
    ...(again > now && { until: again }),
  };
}

const UNTIL = ", until ";

/** The error of a request that stays refused. It carries the time through Pi, which keeps text only. */
const refused = ({ reason, until }: Refusal) =>
  new Error(until ? `${reason}${UNTIL}${new Date(until).toISOString()}` : reason);

/** The reason for the owner in an error that left this route, and how long it lasts from now. */
export function chatGptFailure(
  errorMessage: string | undefined,
): { reason: string; tryAgainInSeconds?: number } | undefined {
  const reason = Object.values(CHATGPT_FAILURES).find((why) => errorMessage?.startsWith(why));
  if (!reason) return;
  const until = Date.parse(errorMessage!.slice(reason.length + UNTIL.length));
  return {
    reason,
    ...(until && { tryAgainInSeconds: Math.max(1, Math.ceil((until - Date.now()) / 1000)) }),
  };
}

/** Whether another attempt right now would only meet the same refusal. */
export const isRefusedForLonger = (message: string, tryAgainInSeconds?: number): boolean =>
  message === CHATGPT_FAILURES.chatGptUsedUp ||
  message === CHATGPT_FAILURES.chatGptNotIncluded ||
  (message === CHATGPT_FAILURES.chatGptBusy && tryAgainInSeconds !== undefined);

/** The headers that say how much of a limit is used and when it ends. No balance and no account. */
const LIMIT_HEADER =
  /^(?:retry-after|x-codex-active-limit|x-codex-rate-limit-reached-type|x-codex-credits-(?:has-credits|unlimited)|x-[a-z0-9-]+-(?:primary|secondary)-(?:used-percent|window-minutes|reset-at|reset-after-seconds)|x-ratelimit-(?:limit|remaining|reset)-(?:requests|tokens))$/u;
/** A code, a number or a time. Anything else could be a sentence, and stays out of the log. */
const PLAIN = /^[\w.:+-]{1,64}$/u;

const plain = (value: unknown) =>
  (typeof value === "string" || typeof value === "number") && PLAIN.test(`${value}`)
    ? value
    : undefined;

function detailsOf({ status, headers }: Response, error: ProviderError) {
  return {
    status,
    errorType: plain(error.type),
    errorCode: plain(error.code),
    resetsAt: plain(error.resets_at),
    resetsInSeconds: plain(error.resets_in_seconds),
    limits: Object.fromEntries(
      [...headers].filter(([name, value]) => LIMIT_HEADER.test(name) && PLAIN.test(value)),
    ),
  };
}

const asError = (value: unknown): ProviderError =>
  typeof value === "object" && value !== null ? (value as ProviderError) : {};

function parsed(text: string): ProviderError {
  try {
    return asError(JSON.parse(text));
  } catch {
    return {};
  }
}

/** Events that come before anything of an answer. */
const isPreamble = (type: unknown) =>
  typeof type !== "string" ||
  /^(?:response\.(?:created|in_progress|queued|metadata)|codex\..+|keepalive)$/u.test(type);

/**
 * Reads a stream up to the first event of its answer. ChatGPT can accept a request and then refuse
 * it there. Gives the error if that comes first, and otherwise the whole response, unread.
 */
async function beginning(
  response: Response,
): Promise<{ error: ProviderError } | { answer: Response }> {
  if (!response.body) return { answer: response };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const read: Uint8Array[] = [];
  let text = "";
  let isOver = false;
  search: while (!isOver) {
    const { done, value } = await reader.read();
    isOver = done;
    if (value) read.push(value);
    text += decoder.decode(value, { stream: !done });
    const events = text.split(/\r?\n\r?\n/u);
    text = isOver ? "" : events.pop()!;
    for (const event of events) {
      const data = event
        .split(/\r?\n/u)
        .flatMap((line) => (line.startsWith("data:") ? [line.slice(5).trim()] : []))
        .join("\n");
      const { type, ...rest } = parsed(data);
      if (isPreamble(type)) continue;
      if (type !== "response.failed" && type !== "error") break search;
      const error = asError(type === "error" ? (rest.error ?? rest) : asError(rest.response).error);
      if (!refusalOf(response, error)) break search;
      await reader.cancel();
      return { error };
    }
  }
  const { status, statusText, headers } = response;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = read.shift() ?? (isOver ? undefined : (await reader.read()).value);
      if (next) controller.enqueue(next);
      else controller.close();
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { answer: new Response(body, { status, statusText, headers }) };
}

/**
 * `base`, sending a request again that ChatGPT refused for a moment, before any answer began. A
 * request that stays refused fails with one of `CHATGPT_FAILURES`. Every other response passes as
 * it came. `onRefusal` is told of each refusal, without its words, the account or the request.
 */
export function chatGptFetch(
  base: typeof fetch | undefined,
  onRefusal: (details: Record<string, unknown>) => void = () => {},
): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    for (let attempt = 0; ; attempt++) {
      const response = await (base ?? globalThis.fetch)(input, init);
      let error: ProviderError;
      if (response.ok) {
        const begun = await beginning(response);
        if ("answer" in begun) return begun.answer;
        ({ error } = begun);
      } else {
        const text = await response.text();
        error = asError(parsed(text).error);
        if (!refusalOf(response, error)) {
          const { status, statusText, headers } = response;
          return new Response(text, { status, statusText, headers });
        }
      }

      const now = Date.now();
      const refusal = refusalOf(response, error, now)!;
      const delay = refusal.isShort ? RESEND_DELAYS_MS[attempt] : undefined;
      const waitMs = delay && Math.max(delay, (refusal.until ?? 0) - now);
      onRefusal({
        ...detailsOf(response, error),
        isInStream: response.ok,
        reason: refusal.reason,
        resendInMs: waitMs,
      });
      // A short wait is over before anybody could ask again, so it is not told.
      if (!waitMs) throw refused(refusal.isShort ? { ...refusal, until: undefined } : refusal);
      await wait(waitMs, init?.signal ?? undefined);
    }
  }) as typeof fetch;
}
