/**
 * The ChatGPT route's own handling of a request that is refused before any answer. Pi calls every
 * HTTP 429 a used-up plan, although most are over in a moment. What a refusal means is read from
 * its status, its type and code, and the limits it reports, never from its words.
 */
import { zstdDecompressSync } from "node:zlib";
import type { RefusedEffort } from "@overseer/operator-contract";
import {
  OWN_MARK,
  ownError,
  retryAfterSeconds,
  waitForClaude as wait,
} from "./anthropic-foreground.ts";
import { requestedModel } from "./requested-model.ts";

/** Waits before the same request is sent again. */
const RESEND_DELAYS_MS = [250, 750, 2_000, 5_000];
/** A longer wait that ChatGPT asks for ends the request. */
const LONGEST_WAIT_MS = 10_000;

/** Why ChatGPT did not answer. These, and no words of ChatGPT's, are what the owner is given. */
export const CHATGPT_FAILURES = {
  chatGptUsedUp: "ChatGPT could not answer: the plan is used up",
  chatGptNotIncluded: "ChatGPT could not answer: the plan does not include this use",
  chatGptBusy: "ChatGPT could not answer: it turned the request down for now",
  chatGptEffort: "ChatGPT could not answer: it refused the effort for this model",
} as const;

type ProviderError = Record<string, unknown>;
/** `until` is when ChatGPT expects to answer again, if it says. */
type Refusal = {
  reason: string;
  isShort: boolean;
  until?: number | undefined;
  refused?: RefusedEffort;
};

const USED_UP = new Set<unknown>([
  "credit_balance_exhausted",
  "insufficient_quota",
  "organization_usage_limit_exceeded",
  "spend_limit_reached",
]);
const LIMITED = new Set<unknown>(["rate_limit_exceeded", "usage_limit_reached"]);
const TOO_LONG = "context_length_exceeded";
const OVERLOADED = new Set<unknown>(["overloaded_error", "server_is_overloaded", "slow_down"]);
const UNAVAILABLE = new Set([502, 503, 504]);

/** The model and effort in the body of a request, which Pi can have compressed. */
function askedIn(init: RequestInit | undefined): RefusedEffort | undefined {
  const body = init?.body;
  let text = typeof body === "string" ? body : undefined;
  if (body instanceof Uint8Array) {
    const isCompressed = new Headers(init?.headers).get("content-encoding") === "zstd";
    text = new TextDecoder().decode(isCompressed ? zstdDecompressSync(body) : body);
  }
  const request = parsed(text ?? "");
  const asked =
    typeof request.model === "string" ? requestedModel(request, request.model) : undefined;
  return asked?.effort === "unspecified" ? undefined : asked;
}

/** When the last of the plan's full limits is over, by the headers. Undefined if none is full. */
function fullUntil(headers: Headers, now: number): number | undefined {
  // Credits go on where a limit ends.
  const isTrue = (name: string) => /^(?:true|1)$/iu.test(headers.get(name) ?? "");
  if (isTrue("x-codex-credits-has-credits") || isTrue("x-codex-credits-unlimited")) return;
  const limit = (headers.get("x-codex-active-limit")?.trim() || "codex").replaceAll("_", "-");
  const ends = ["primary", "secondary"].flatMap((window) => {
    const of = (what: string) =>
      Number.parseFloat(headers.get(`x-${limit}-${window}-${what}`) ?? "");
    if (!(of("used-percent") >= 100)) return [];
    return [of("reset-at") * 1000 || now + of("reset-after-seconds") * 1000 || 0];
  });
  return ends.length ? Math.max(...ends) : undefined;
}

const inMs = (seconds: unknown) => (typeof seconds === "number" ? seconds * 1000 : NaN);

/**
 * What a refusal means, wherever it arrives: a short one, or one that lasts, and until when. Nothing
 * for an error that no waiting, no plan, no size and no effort explains.
 */
function refusalOf(
  response: Response,
  error: ProviderError,
  init: RequestInit | undefined,
  now = Date.now(),
): Refusal | undefined {
  const { status, headers } = response;
  const names = [error.type, error.code];
  const has = (known: Set<unknown>) => names.some((name) => known.has(name));
  if (names.includes(TOO_LONG)) return { reason: TOO_LONG, isShort: false };
  if (names.includes("usage_not_included"))
    return { reason: CHATGPT_FAILURES.chatGptNotIncluded, isShort: false };
  // Which efforts an account can use is not known before it refuses one.
  if (error.code === "unsupported_value" && error.param === "reasoning.effort") {
    const refused = askedIn(init);
    return { reason: CHATGPT_FAILURES.chatGptEffort, isShort: false, ...(refused && { refused }) };
  }

  const isLimit = status === 429 || has(LIMITED);
  const full = isLimit ? fullUntil(headers, now) : undefined;
  // The latest of the times that are given, and the start of 1970 if none is.
  const ends = Math.max(
    inMs(error.resets_at) || now + inMs(error.resets_in_seconds) || 0,
    full ?? 0,
  );
  const isLong = ends - now > LONGEST_WAIT_MS;
  if (has(USED_UP) || full === 0 || (isLimit && isLong))
    return {
      reason: CHATGPT_FAILURES.chatGptUsedUp,
      isShort: false,
      ...(ends > now && { until: ends }),
    };
  if (!isLimit && !has(OVERLOADED) && !UNAVAILABLE.has(status)) return;

  const until = Math.max(ends, now + (retryAfterSeconds(response) ?? 0) * 1000);
  return {
    reason: CHATGPT_FAILURES.chatGptBusy,
    isShort: until - now <= LONGEST_WAIT_MS,
    ...(until > now && { until }),
  };
}

/** Why a request stays refused. */
export type ChatGptFailure = {
  message: string;
  until?: number;
  /** False if one more attempt is worth it. */
  isFinal: boolean;
  /** The effort that ChatGPT does not accept for this model. */
  refused?: RefusedEffort;
  /** Why Claude did not answer, if ChatGPT was asked in its place. */
  claude?: string;
};

/** Pi keeps only the text of an error, so the failure is written there as data. */
const errorText = (failure: ChatGptFailure) => JSON.stringify({ mark: OWN_MARK, ...failure });

/** The failure in the text of an error, if this route wrote it. */
export function chatGptFailure(error: unknown): ChatGptFailure | undefined {
  const { mark, ...failure } = typeof error === "string" ? parsed(error) : {};
  return mark === OWN_MARK ? (failure as ChatGptFailure) : undefined;
}

/** The error text of a request that ChatGPT refused with `failure`, after Claude with `claude`. */
export const bothRefused = (claude: string | undefined, failure: ChatGptFailure) =>
  errorText({ ...failure, ...(claude && { claude }) });

/**
 * The error text of a request that is too long for the model. `isContextOverflowError` knows the
 * code in it, so the chat is condensed. After the answer began nothing is sent again.
 */
const EARLY_TOO_LONG = ownError(TOO_LONG);
const LATE_TOO_LONG = ownError("ChatGPT ran out of room in its answer");
export const wasTooLongForChatGpt = (error: unknown) =>
  error === EARLY_TOO_LONG || error === LATE_TOO_LONG;

const refusedWith = ({ reason, isShort, until, refused }: Refusal, hasBegun = false) =>
  new Error(
    reason === TOO_LONG
      ? hasBegun
        ? LATE_TOO_LONG
        : EARLY_TOO_LONG
      : errorText({
          message: reason,
          ...(until && { until }),
          ...(refused && { refused }),
          // Nobody asked again yet if the answer had begun.
          isFinal: !(hasBegun && isShort && !until),
        }),
  );

/** What the log has of a value that is not of the kind expected there: only that it was there. */
const OTHER = "other";
const kept = (isKept: boolean, value: unknown) =>
  value === undefined || value === null ? undefined : isKept ? value : OTHER;
const code = (value: unknown) =>
  kept(typeof value === "string" && /^[a-z]+(?:_[a-z]+){0,7}$/u.test(value), value);
const number = (value: unknown) =>
  typeof value === "string" && /^\d{1,12}(?:\.\d{1,6})?$/u.test(value)
    ? Number(value)
    : kept(typeof value === "number", value);
const truth = (value: string | null) => kept(/^(?:true|false|0|1)$/iu.test(value ?? ""), value);

const WINDOW_HEADER =
  /^x-([a-z0-9-]+)-((?:primary|secondary)-(?:used-percent|window-minutes|reset-at|reset-after-seconds))$/u;

/** What the log is given of a refusal: no words of it, no account and no balance. */
function detailsOf(response: Response, error: ProviderError) {
  const { status, headers } = response;
  const windows = [...headers].flatMap(([name, value]) => {
    const [, limit, what] = WINDOW_HEADER.exec(name) ?? [];
    return what ? [[`${limit === "codex" ? limit : OTHER}-${what}`, number(value)]] : [];
  });
  return {
    status,
    errorType: code(error.type),
    errorCode: code(error.code),
    resetsAt: number(error.resets_at),
    resetsInSeconds: number(error.resets_in_seconds),
    retryAfterSeconds: retryAfterSeconds(response),
    activeLimit: code(headers.get("x-codex-active-limit")),
    limitReached: code(headers.get("x-codex-rate-limit-reached-type")),
    hasCredits: truth(headers.get("x-codex-credits-has-credits")),
    hasUnlimitedCredits: truth(headers.get("x-codex-credits-unlimited")),
    limits: Object.fromEntries(windows),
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

/** The events of a stream, from its chunks: what each one is, and the error it ends the answer with. */
function eventsOf() {
  const decoder = new TextDecoder();
  let text = "";
  return (chunk: Uint8Array | undefined) => {
    text += decoder.decode(chunk, { stream: chunk !== undefined });
    const events = text.split(/\r?\n\r?\n/u);
    text = chunk ? events.pop()! : "";
    return events.map((event) => {
      const data = event
        .split(/\r?\n/u)
        .flatMap((line) => (line.startsWith("data:") ? [line.slice(5).trim()] : []))
        .join("\n");
      const { type, ...rest } = parsed(data);
      const error =
        type === "error"
          ? asError(rest.error ?? rest)
          : type === "response.failed"
            ? asError(asError(rest.response).error)
            : undefined;
      return { type, error };
    });
  };
}

/**
 * Reads a stream up to the first event of its answer. ChatGPT can accept a request and then refuse
 * it there. Gives the error if that comes first, and otherwise the whole response. A refusal later
 * in it ends it with what `late` makes of the error.
 */
async function beginning(
  response: Response,
  init: RequestInit | undefined,
  late: (error: ProviderError) => Error | undefined,
): Promise<{ error: ProviderError } | { answer: Response }> {
  if (!response.body) return { answer: response };
  const reader = response.body.getReader();
  const read: (Uint8Array | undefined)[] = [];
  const next = async () => (await reader.read()).value;
  const early = eventsOf();
  for (let hasBegun = false; !hasBegun;) {
    const chunk = await next();
    read.push(chunk);
    const first = early(chunk).find(({ type }) => !isPreamble(type));
    if (first?.error && refusalOf(response, first.error, init)) {
      await reader.cancel();
      return { error: first.error };
    }
    hasBegun = first !== undefined || chunk === undefined;
  }
  const { status, statusText, headers } = response;
  const events = eventsOf();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = read.length ? read.shift() : await next();
      for (const { error } of events(chunk)) {
        const failure = error && late(error);
        if (!failure) continue;
        controller.error(failure);
        return void reader.cancel();
      }
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { answer: new Response(body, { status, statusText, headers }) };
}

/**
 * `base`, sending a request again that ChatGPT refused for a moment, before any answer began. A
 * request that stays refused, or is refused after its answer began, fails with one of
 * `CHATGPT_FAILURES` or as too long. Every other response passes as it came. `onRefusal` is told of each refusal, without its words, the account or the request.
 */
export function chatGptFetch(
  base: typeof fetch | undefined,
  onRefusal: (details: Record<string, unknown>) => void = () => {},
): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    for (let attempt = 0; ; attempt++) {
      const response = await (base ?? globalThis.fetch)(input, init);
      const tell = (error: ProviderError, refusal: Refusal, more: Record<string, unknown>) =>
        onRefusal({ ...detailsOf(response, error), reason: refusal.reason, ...more });
      let error: ProviderError;
      if (response.ok) {
        const begun = await beginning(response, init, (late) => {
          const refusal = refusalOf(response, late, init);
          if (!refusal) return;
          tell(late, refusal, { refusedIn: "answer" });
          return refusedWith(refusal, true);
        });
        if ("answer" in begun) return begun.answer;
        ({ error } = begun);
      } else {
        const text = await response.text();
        error = asError(parsed(text).error);
        if (!refusalOf(response, error, init)) {
          const { status, statusText, headers } = response;
          return new Response(text, { status, statusText, headers });
        }
      }

      const now = Date.now();
      const refusal = refusalOf(response, error, init, now)!;
      const delay = refusal.isShort ? RESEND_DELAYS_MS[attempt] : undefined;
      const waitMs = delay && Math.max(delay, (refusal.until ?? 0) - now);
      tell(error, refusal, { refusedIn: response.ok ? "stream" : "status", resendInMs: waitMs });
      if (!waitMs) throw refusedWith(refusal);
      await wait(waitMs, init?.signal ?? undefined);
    }
  }) as typeof fetch;
}
