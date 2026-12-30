import {
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context,
  createAssistantMessageEventStream,
  createModels,
  type Model,
  type ProviderStreams,
  type StreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { createProvider, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import {
  CLAUDE_BRAIN_MODELS,
  type OperatorCatalog,
  type OperatorModelSelection,
} from "@overseer/operator-contract";
import {
  ANTHROPIC_API_KEY,
  ANTHROPIC_BASE_URL,
  ANTHROPIC_PROVIDER,
  ANTHROPIC_VERSION,
  anthropicAmbientSettings,
  anthropicEndpointUrl,
  anthropicStoredKeyOnly,
} from "./anthropic.ts";
import { PrivateApiKeyFile } from "./chat-completions.ts";
import { claudeCacheMarks } from "./claude-cache.ts";
import { isContextOverflowError } from "./compaction.ts";
import { providerModelEfforts } from "./model-efforts.ts";
import { claudeToolsAgain } from "./tools-again.ts";

const LABEL = "Anthropic";
/** Thinking and the answer share this cap. The hosted models allow 128K. */
const MAX_OUTPUT = 32_000;
/** Waits before resending a request Anthropic refused as overloaded, before any answer began. */
const OVERLOAD_DELAYS_MS = [250, 750];
const OVERLOADED = new Set([503, 529]);

/** Waits `ms`, or throws as soon as the signal aborts. On timers that a test can control. */
export async function waitForClaude(ms: number, signal: AbortSignal | undefined): Promise<void> {
  // A signal that aborted before now says so no more.
  signal?.throwIfAborted();
  const either = AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])]);
  await new Promise((resolve) => either.addEventListener("abort", resolve, { once: true }));
  signal?.throwIfAborted();
}

const NAMES: Record<(typeof CLAUDE_BRAIN_MODELS)[number], string> = {
  "claude-sonnet-5-6": "Claude Sonnet 5.6",
  "claude-opus-5-6": "Claude Opus 5.6",
};

/** A Claude model the foreground Brain can run with an Anthropic API key. */
export function isClaudeBrainModel(
  id: string | undefined,
): id is (typeof CLAUDE_BRAIN_MODELS)[number] {
  return CLAUDE_BRAIN_MODELS.some((model) => model === id);
}

/**
 * Pi's catalog predates these models, so they are defined here with the settings Pi uses for
 * Claude 5.5. Managed effort matters most: it asks Anthropic to drop a thinking block whose
 * earlier conversation changed instead of refusing the request, and the Brain does change it, by
 * adding live dialogue to a copy of each request. No fallback model is listed, so another model
 * can never answer.
 */
function claudeModel(id: string, baseUrl = ANTHROPIC_BASE_URL): Model<"anthropic-messages"> {
  if (!isClaudeBrainModel(id)) throw new Error("Unrecognized Claude Brain model");
  return {
    id,
    name: NAMES[id],
    api: "anthropic-messages",
    provider: ANTHROPIC_PROVIDER,
    baseUrl,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: MAX_OUTPUT,
    // Thinking cannot be turned off on these models.
    thinkingLevelMap: {
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    },
    compat: {
      forceAdaptiveThinking: true,
      supportsTemperature: false,
      supportsMidConvoEffort: true,
      supportsMidConvoSystemMessages: true,
      supportsMidConvoToolChanges: true,
      supportsStrictTools: true,
      supportsMessageThreads: false,
      sendSessionAffinityHeaders: false,
    },
  };
}

function claudeBrainEfforts(id: string): string[] {
  return providerModelEfforts(claudeModel(id));
}

export function isClaudeBrainSelection(selection: OperatorModelSelection): boolean {
  const [effort, ...others] = selection.options;
  return (
    selection.instanceId === ANTHROPIC_PROVIDER &&
    isClaudeBrainModel(selection.model) &&
    others.length === 0 &&
    effort?.id === "reasoningEffort" &&
    typeof effort.value === "string" &&
    claudeBrainEfforts(selection.model).includes(effort.value)
  );
}

/** Operator catalog entry for one foreground Claude model. */
export function claudeBrainCatalog(id: string): OperatorCatalog {
  const model = claudeModel(id);
  return {
    providers: [
      {
        instanceId: ANTHROPIC_PROVIDER,
        displayName: LABEL,
        driverKind: "brain",
        models: [
          {
            id: model.id,
            label: model.name,
            options: [
              { id: "reasoningEffort", values: providerModelEfforts(model), default: "high" },
            ],
          },
        ],
      },
    ],
  };
}

/** Body fields Pi sends for a Brain turn. Anything else is refused, not trimmed. */
const FIELDS = new Set([
  "model",
  "messages",
  "system",
  "tools",
  "tool_choice",
  "max_tokens",
  "stream",
  "thinking",
  "output_config",
]);

/** The beta features managed effort and tool changes need. Any other one is refused. */
const BETAS = new Set([
  "mid-conversation-output-config-2026-07-01",
  "thinking-binding-controls-2026-08-01",
  "inline-tools-2026-09-15",
]);

/** The effort that governs a request: the last marker Pi put in the conversation. */
export function claudeRequestEffort(messages: readonly unknown[]): unknown {
  const last = messages.at(-1) as
    | { role?: unknown; output_config?: { effort?: unknown } }
    | null
    | undefined;
  return last?.role === "system" ? last.output_config?.effort : undefined;
}

/**
 * Goes into the errors that these routes write themselves. Only this process knows it, so nothing
 * that a provider writes can pass for one of them.
 */
export const OWN_MARK = crypto.randomUUID();
/** `text` as one of those errors. Pi can put more around it. */
export const ownError = (text: string) => `${text} [${OWN_MARK}]`;

const DECLINED = ownError("Anthropic declined to answer (refusal)");

/**
 * Why Claude could not answer, in words that the owner can act on. These, and no words of
 * Anthropic's, are what the owner is given.
 */
export const CLAUDE_FAILURES = {
  claudeNoKey: "Claude could not answer: there is no usable Anthropic key",
  claudeKey: "Claude could not answer: Anthropic refused the key",
  claudeBilling: "Claude could not answer: Anthropic reports a billing problem with the account",
  claudeSpendLimit: "Claude could not answer: the Anthropic account reached its spend limit",
  claudeRateLimit: "Claude could not answer: Anthropic's rate limit was reached",
  claudeModel: "Claude could not answer: the Anthropic account cannot use this model",
  claudeBusy: "Claude could not answer: Anthropic is overloaded",
  claudeRejected:
    "Claude could not answer: Anthropic refused the request. A spend limit or a lack of credit can be the reason",
  claudeDeclined: "Claude declined to answer",
} as const;

/**
 * The reasons that lie with the key, the account or the model, so another request would meet them
 * too. A lack of credit can also come as a plain refusal of the request.
 */
const ACCOUNT_REFUSALS = new Set<string>([
  CLAUDE_FAILURES.claudeNoKey,
  CLAUDE_FAILURES.claudeKey,
  CLAUDE_FAILURES.claudeBilling,
  CLAUDE_FAILURES.claudeSpendLimit,
  CLAUDE_FAILURES.claudeModel,
  CLAUDE_FAILURES.claudeRejected,
]);

/** Whether this reason from `claudeFailure` says that Anthropic will not serve the account. */
export const refusesTheAccount = (reason: string) => ACCOUNT_REFUSALS.has(reason);

/** Whether this reason from `claudeFailure` can be over after a while. */
export const passesInTime = (reason: string) =>
  reason === CLAUDE_FAILURES.claudeRateLimit || reason === CLAUDE_FAILURES.claudeBusy;

/** How many seconds an answer asks to wait, if it says. It can name them, or the time of the end. */
export function retryAfterSeconds(response: Response): number | undefined {
  const asked = response.headers.get("retry-after") ?? "";
  if (/^\s*[\d.]+\s*$/u.test(asked)) return Number.parseFloat(asked);
  const end = /^[A-Z][a-z]{2}/u.test(asked) ? Date.parse(asked) : NaN;
  return Number.isNaN(end) ? undefined : Math.max(0, Math.ceil((end - Date.now()) / 1000));
}

/** What the owner reads while their request waits for Anthropic. */
export function claudeWait(reason: string, ms: number): string {
  const why =
    reason === CLAUDE_FAILURES.claudeBusy
      ? "Anthropic is overloaded"
      : "Anthropic's rate limit is reached";
  return `${why}. Trying again in ${Math.ceil(ms / 1000)} s`;
}

/** `error.details.error_code` of the answers that say a spend limit was reached. */
const SPEND_LIMITS = new Set<unknown>([
  "contract_spend_limit_reached",
  "enforced_spend_limit_reached",
  "linked_organization_spend_limit_reached",
]);

/** What a refused request says about its cause: its status and Anthropic's own codes. */
function refusalCause(status: number, body: string): string | undefined {
  let error: { type?: unknown; details?: { error_code?: unknown } | null } | null | undefined;
  try {
    error = (JSON.parse(body) as { error?: typeof error } | null)?.error;
  } catch {
    // Not Anthropic's error body; the status still counts.
  }
  if (SPEND_LIMITS.has(error?.details?.error_code)) return CLAUDE_FAILURES.claudeSpendLimit;
  if (status === 402 || error?.type === "billing_error") return CLAUDE_FAILURES.claudeBilling;
  if (status === 401 || status === 403) return CLAUDE_FAILURES.claudeKey;
  if (status === 404) return CLAUDE_FAILURES.claudeModel;
  if (status === 429) return CLAUDE_FAILURES.claudeRateLimit;
  if (OVERLOADED.has(status)) return CLAUDE_FAILURES.claudeBusy;
  if (status === 400) return CLAUDE_FAILURES.claudeRejected;
}

/** The same for an answer that had begun, by the type of the error in its stream. */
const STREAM_CAUSES: Record<string, string> = {
  authentication_error: CLAUDE_FAILURES.claudeKey,
  billing_error: CLAUDE_FAILURES.claudeBilling,
  overloaded_error: CLAUDE_FAILURES.claudeBusy,
  permission_error: CLAUDE_FAILURES.claudeKey,
  rate_limit_error: CLAUDE_FAILURES.claudeRateLimit,
};

/** The reason for the owner, if an error that left this route has a known one. */
export function claudeFailure(errorMessage: string | undefined): string | undefined {
  if (errorMessage === DECLINED) return CLAUDE_FAILURES.claudeDeclined;
  const stream = Object.entries(STREAM_CAUSES).find(
    ([type]) => errorMessage === ownError(`Anthropic stream failed (${type})`),
  );
  return (
    stream?.[1] ??
    Object.values(CLAUDE_FAILURES).find((why) => errorMessage?.includes(ownError(why)))
  );
}

/** Every way Anthropic ends an answer that this route knows; any other fails it, unrepeated. */
const STOP_REASONS = new Set<unknown>([
  "end_turn",
  "max_tokens",
  "model_context_window_exceeded",
  "pause_turn",
  "refusal",
  "schema_enforcement_failed",
  "sensitive",
  "stop_sequence",
  "tool_use",
]);

/**
 * With the first tools a thread had in its first message. A thread begins without any, and Pi then
 * sends the whole list anew with every change to it. The list comes before everything else, so each
 * change would cost the cache of the conversation, and the thinking in it. With tools at the start,
 * Pi keeps that list as it is and adds each change where it happened.
 */
function withToolsAtTheStart<T extends Context | TranscriptContext>(context: T): T {
  const [lead, ...others] = context.messages;
  const at = others.findIndex((message) => message.role === "system" && message.toolsAdded?.length);
  const first = others[at];
  if (lead?.role !== "system" || lead.toolsAdded?.length || first?.role !== "system")
    return context;
  const { toolsAdded, ...rest } = first;
  return { ...context, messages: [{ ...lead, toolsAdded }, ...others.with(at, rest)] };
}

/**
 * Runs one request so that nothing is delivered until Anthropic names the requested model as the
 * one answering, and no error taken from the stream leaves with Anthropic's own words. An answer
 * that fails also ends its HTTP request, which Pi would leave open.
 */
function pinnedApi(id: string): ProviderStreams {
  const api = anthropicMessagesApi();
  const run = <T extends StreamOptions>(
    options: T | undefined,
    start: (guarded: T) => ReturnType<ProviderStreams["stream"]>,
  ) => {
    let answering = false;
    let verified = false;
    let stopped: unknown;
    let refusal: string | undefined;
    const connection = new AbortController();
    const send = options?.fetch;
    const refuse = (reason: string) => {
      refusal = reason;
      throw new Error(reason);
    };
    const inner = start({
      ...options,
      ...(send && {
        // Not Pi's own signal, which would report the failure as a cancellation.
        fetch: ((input, init) =>
          send(input, {
            ...init,
            signal: init?.signal
              ? AbortSignal.any([init.signal, connection.signal])
              : connection.signal,
          })) as typeof fetch,
      }),
      onPayload: async (...args: Parameters<NonNullable<StreamOptions["onPayload"]>>) => {
        // The SDK reads its log level when Pi builds its client, which could log this request.
        assertNoAmbientSettings();
        const body = claudeToolsAgain((await options?.onPayload?.(...args)) ?? args[0]);
        // Pi lowers this if the last answer reported a nearly full window. It does not know what has
        // left the conversation since, and Claude itself stops where its window ends.
        return { ...(claudeCacheMarks(body) as object), max_tokens: MAX_OUTPUT };
      },
      onResponse: (...args: Parameters<NonNullable<StreamOptions["onResponse"]>>) => {
        answering = args[0].status < 400;
        return options?.onResponse?.(...args);
      },
      onProviderStreamEvent: (
        ...args: Parameters<NonNullable<StreamOptions["onProviderStreamEvent"]>>
      ) => {
        const event = args[0] as {
          type?: unknown;
          message?: { model?: unknown };
          content_block?: { type?: unknown };
          delta?: { stop_reason?: unknown };
        } | null;
        if (event?.type === "message_start") {
          if (verified || event.message?.model !== id)
            refuse("Unexpected Anthropic response model");
          verified = true;
        } else if (!verified) refuse("Anthropic answered without naming its model");
        if (event?.type === "content_block_start" && event.content_block?.type === "fallback")
          refuse("Anthropic answered from a fallback model");
        const stop = event?.type === "message_delta" ? event.delta?.stop_reason : undefined;
        if (stop) {
          // A second, different reason could turn a refusal into a finished answer.
          if (!STOP_REASONS.has(stop) || (stopped && stopped !== stop))
            refuse("Unexpected Anthropic stop reason");
          stopped = stop;
        }
        // Pi would otherwise wait for the connection to close before failing.
        if (event?.type === "message_stop" && stopped === "refusal") refuse(DECLINED);
        return options?.onProviderStreamEvent?.(...args);
      },
    } as T);
    const outer = createAssistantMessageEventStream();
    void (async () => {
      let held: AssistantMessageEvent | undefined;
      for await (const event of inner) {
        // Pi reports a start before Anthropic has sent anything. Held until something follows, it
        // does not hide a prompt that was too long from the caller's compaction and retry.
        if (event.type === "start") {
          held = event;
          continue;
        }
        if (event.type === "error") {
          connection.abort();
          // Before a response the error is this route's own, or an error body it already replaced.
          if (answering)
            event.error.errorMessage =
              event.reason === "aborted"
                ? "Request was aborted"
                : (refusal ?? streamFailure(event.error));
        }
        if (held && event.type !== "error") outer.push(held);
        held = undefined;
        outer.push(event);
      }
      outer.end();
    })();
    return outer;
  };
  return {
    stream: (model, context, options) =>
      run(options, (guarded) => api.stream(model, withToolsAtTheStart(context), guarded)),
    streamSimple: (model, context, options) =>
      run(options, (guarded) => api.streamSimple(model, withToolsAtTheStart(context), guarded)),
  };
}

/** Why a stream that had begun failed, without the text Anthropic sent, which can echo the request. */
function streamFailure({ errorMessage, rawStopReason }: AssistantMessage): string {
  if (isContextOverflowError(errorMessage)) return "Anthropic context_length_exceeded";
  if (rawStopReason === "refusal") return DECLINED;
  let type: unknown;
  try {
    type = (JSON.parse(errorMessage ?? "") as { error?: { type?: unknown } } | null)?.error?.type;
  } catch {
    // Not an error event: the connection dropped or the stream could not be read.
  }
  return typeof type === "string" && STREAM_ERRORS.has(type)
    ? ownError(`Anthropic stream failed (${type})`)
    : "Anthropic stream failed";
}

/** Anthropic's error types, the only part of a stream error that is repeated. */
const STREAM_ERRORS = new Set([
  "api_error",
  "authentication_error",
  "billing_error",
  "invalid_request_error",
  "not_found_error",
  "overloaded_error",
  "permission_error",
  "rate_limit_error",
  "request_too_large",
  "timeout_error",
]);

function assertNoAmbientSettings() {
  if (anthropicAmbientSettings().length > 0)
    throw new Error("an ambient setting would change the Anthropic request");
}

/**
 * The foreground Brain on Anthropic's Messages API, billed to its own key file. Apart from the
 * toolless `quietPrep` children, which keep their narrower route.
 */
export function claudeBrainRoute(
  keyFile: string | undefined,
  excluded: string[],
  baseUrl = ANTHROPIC_BASE_URL,
  id: string,
) {
  const model = claudeModel(id, baseUrl);
  const efforts = new Set(providerModelEfforts(model));
  const models = createModels(
    keyFile
      ? {
          credentials: new PrivateApiKeyFile(keyFile, ANTHROPIC_PROVIDER, excluded, {
            label: LABEL,
            keyPattern: ANTHROPIC_API_KEY,
          }),
        }
      : {},
  );
  models.setProvider(
    createProvider({
      id: ANTHROPIC_PROVIDER,
      name: LABEL,
      baseUrl,
      auth: { apiKey: anthropicStoredKeyOnly },
      models: [model],
      api: pinnedApi(id),
    }),
  );

  const send = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
    admit?: () => boolean,
    ready?: () => Promise<boolean>,
  ) => {
    const url = anthropicEndpointUrl(baseUrl, input);
    const given = new Headers(init?.headers);
    if ((given.get("x-stainless-retry-count") ?? "0") !== "0")
      throw new Error("Anthropic requests are not retried");
    const betas = (given.get("anthropic-beta") ?? "")
      .split(",")
      .map((beta) => beta.trim())
      .filter(Boolean);
    if (betas.some((beta) => !BETAS.has(beta)))
      throw new Error("Anthropic request asks for a beta feature this route does not use");
    if (typeof init?.body !== "string") throw new Error("Anthropic request body is not JSON");
    const body = JSON.parse(init.body) as Record<string, unknown>;
    if (
      Object.keys(body).some((field) => !FIELDS.has(field)) ||
      body.model !== id ||
      body.stream !== true ||
      body.max_tokens !== MAX_OUTPUT ||
      !Array.isArray(body.messages) ||
      !efforts.has(String(claudeRequestEffort(body.messages)))
    )
      throw new Error("Unexpected Anthropic Brain request");

    const signal = init.signal ?? undefined;
    for (let attempt = 0; ; attempt++) {
      const key = (await models.getAuth(ANTHROPIC_PROVIDER, signal && { signal }))?.auth.apiKey;
      if (!key || !ANTHROPIC_API_KEY.test(key)) throw new Error("no usable Anthropic key");
      assertNoAmbientSettings();
      // Nothing is awaited between this and the send.
      if (admit?.() === false) throw new Error("the child is no longer wanted");
      // Every header is set here; none of the SDK's, which ambient settings can shape, is sent.
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "x-api-key": key,
          "anthropic-version": ANTHROPIC_VERSION,
          ...(betas.length > 0 && { "anthropic-beta": betas.join(",") }),
          accept: "text/event-stream",
          "content-type": "application/json",
        },
        body: init.body,
        signal: signal ?? null,
        redirect: "error",
        proxy: false,
        verbose: false,
        tls: { rejectUnauthorized: true },
      } as RequestInit);
      if (response.ok) return response;

      const wait = OVERLOADED.has(response.status) ? OVERLOAD_DELAYS_MS[attempt] : undefined;
      if (wait === undefined) return withoutErrorBody(response);
      await response.body?.cancel();
      await waitForClaude(wait, signal);
      if ((await ready?.()) === false) throw new Error("the child is no longer wanted");
    }
  };

  return {
    models,
    model,
    fetch: ((input, init) => send(input, init)) as typeof fetch,
    /** The same, asking `admit` right before every send, and `ready` before each resend. */
    fetchWhile: (admit: () => boolean, ready?: () => Promise<boolean>) =>
      ((input, init) => send(input, init, admit, ready)) as typeof fetch,
    streamOptions: { maxTokens: MAX_OUTPUT, maxRetries: 0 },
    efforts: new Set<string>(getSupportedThinkingLevels(model)),
  };
}

/**
 * An error body can echo the request, so none of its words pass: only the status, whether the
 * prompt was too long, which of our own reasons applies, and how many seconds it asks to wait.
 */
async function withoutErrorBody(response: Response): Promise<Response> {
  const body = await response.text().catch(() => "");
  const tooLong =
    response.status === 413 || (response.status === 400 && isContextOverflowError(body));
  const cause = refusalCause(response.status, body);
  const message = tooLong
    ? "Anthropic context_length_exceeded"
    : cause
      ? ownError(cause)
      : "Anthropic request failed";
  const seconds = retryAfterSeconds(response);
  return Response.json(
    { type: "error", error: { type: "api_error", message } },
    {
      status: response.status,
      headers: seconds === undefined ? {} : { "retry-after": `${seconds}` },
    },
  );
}
