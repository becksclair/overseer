import {
  formatOpenAiLiveVoice,
  type OPENAI_WEBRTC_DATA_CHANNEL_ID,
  type OpenAiSpeechEagerness,
} from "@overseer/protocol";
import {
  OPENAI_INSTANT_CONNECT_DEFAULT_BASE_URL,
  buildInstantConnectSidebandUrl,
  isValidWebRtcSdp,
  sanitizeInstantConnectDetail,
  type InstantConnectFetcher,
  type InstantConnectSessionConfig,
} from "./instant-connect.ts";

export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
export const DEFAULT_DROP_RECOVERY_MAX_AGE_MS = 30 * 60 * 1_000;
export const DEFAULT_DROP_RECOVERY_MAX_CHAIN_DEPTH = 3;

const ALLOWED_SPEECH_EAGERNESS = new Set<OpenAiSpeechEagerness>(["low", "medium", "high"]);

export type LiveForkFallbackReason =
  | "not_found"
  | "unfinalized"
  | "expired"
  | "unsupported"
  | "transient_http"
  | "invalid_response";

export type LiveForkErrorCode =
  | "invalid_input"
  | "invalid_response"
  | "http_error"
  | "network_error"
  | "aborted";

export class LiveForkError extends Error {
  readonly code: LiveForkErrorCode;
  readonly fallbackReason: LiveForkFallbackReason;
  readonly status?: number;
  readonly retryable: boolean;
  readonly endpoint: string;

  constructor(
    message: string,
    options: {
      code: LiveForkErrorCode;
      fallbackReason: LiveForkFallbackReason;
      status?: number;
      retryable: boolean;
      endpoint: string;
      cause?: unknown;
    },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "LiveForkError";
    this.code = options.code;
    this.fallbackReason = options.fallbackReason;
    this.status = options.status;
    this.retryable = options.retryable;
    this.endpoint = options.endpoint;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      fallbackReason: this.fallbackReason,
      status: this.status,
      retryable: this.retryable,
      endpoint: this.endpoint,
      message: this.message,
    };
  }
}

export interface OpenAiLiveForkClientOptions {
  apiKey: string;
  baseUrl?: string;
  organization?: string;
  project?: string;
  fetch?: InstantConnectFetcher;
}

export interface LiveForkRequestInput {
  sourceProviderSessionId: string;
  sdp: string;
  dcid?: typeof OPENAI_WEBRTC_DATA_CHANNEL_ID | number;
  model?: string;
  voice?: string;
  instructions?: string;
  speech_eagerness?: OpenAiSpeechEagerness;
  store?: boolean;
  delegation?: InstantConnectSessionConfig["delegation"];
  wake_policy?: InstantConnectSessionConfig["wake_policy"];
  idle_timeout_s?: number;
  signal?: AbortSignal;
}

export interface LiveForkSessionResult {
  id: string;
  sourceProviderSessionId: string;
  object?: string;
  model?: string;
  transport: {
    type: "webrtc";
    sdp: string;
    dcid?: number;
  };
  store?: boolean;
  speechEagerness?: OpenAiSpeechEagerness;
  expiresAtSeconds?: number;
  expiresAtMs?: number;
  status?: string;
  sidebandUrl: string;
}

export interface RedactedLiveForkSessionResult {
  id: string;
  sourceProviderSessionId: string;
  object?: string;
  model?: string;
  transportType: "webrtc";
  dcid?: number;
  answerSdpChars: number;
  store?: boolean;
  speechEagerness?: OpenAiSpeechEagerness;
  expiresAtSeconds?: number;
  status?: string;
  sidebandUrl: string;
}

export type TryLiveForkResult =
  | {
      ok: true;
      session: LiveForkSessionResult;
    }
  | {
      ok: false;
      fallbackReason: LiveForkFallbackReason;
      retryable: boolean;
      error: LiveForkError;
    };

export interface DropRecoveryForkCheckInput {
  sourceProviderSessionId?: string | null;
  closedAtMs?: number | null;
  nowMs?: number;
  /** Existing fork depth of `sourceProviderSessionId` (`0` for an original session). */
  chainDepth?: number;
  storeEnabled?: boolean;
  maxAgeMs?: number;
  maxChainDepth?: number;
}

export type DropRecoveryForkDenyReason =
  | "missing_source_session"
  | "invalid_source_session_id"
  | "store_disabled"
  | "chain_depth_exceeded"
  | "missing_closed_timestamp"
  | "window_expired";

export type DropRecoveryForkDecision =
  | { allow: true; nextChainDepth: number; ageMs: number }
  | { allow: false; reason: DropRecoveryForkDenyReason };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeBaseUrl(baseUrl?: string): string {
  const raw = (baseUrl ?? OPENAI_INSTANT_CONNECT_DEFAULT_BASE_URL).trim();
  if (!raw) return OPENAI_INSTANT_CONNECT_DEFAULT_BASE_URL;
  return raw.replace(/\/+$/, "");
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status !== 501);
}

export function isValidLiveSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

export function redactLiveForkResultForLog(
  result: LiveForkSessionResult,
): RedactedLiveForkSessionResult {
  return {
    id: result.id,
    sourceProviderSessionId: result.sourceProviderSessionId,
    ...(result.object !== undefined ? { object: result.object } : {}),
    ...(result.model !== undefined ? { model: result.model } : {}),
    transportType: result.transport.type,
    ...(result.transport.dcid !== undefined ? { dcid: result.transport.dcid } : {}),
    answerSdpChars: result.transport.sdp.length,
    ...(result.store !== undefined ? { store: result.store } : {}),
    ...(result.speechEagerness !== undefined ? { speechEagerness: result.speechEagerness } : {}),
    ...(result.expiresAtSeconds !== undefined ? { expiresAtSeconds: result.expiresAtSeconds } : {}),
    ...(result.status !== undefined ? { status: result.status } : {}),
    sidebandUrl: result.sidebandUrl,
  };
}

/**
 * Classifies an HTTP or protocol fork failure into a deterministic fallback reason so
 * drop-recovery callers cleanly fall back to Instant Connect + startup pointer briefing.
 */
export function classifyLiveForkFailure(input: {
  status?: number;
  errorCode?: string;
  errorMessage?: string;
  kind?: "http" | "network" | "invalid_response" | "invalid_input" | "aborted";
}): LiveForkFallbackReason {
  if (input.kind === "invalid_response") return "invalid_response";
  if (input.kind === "network" || input.kind === "aborted") return "transient_http";
  if (input.kind === "invalid_input") return "unsupported";

  const status = input.status;
  const text = `${input.errorCode ?? ""} ${input.errorMessage ?? ""}`.toLowerCase();

  if (status !== undefined && isRetryableHttpStatus(status)) {
    return "transient_http";
  }

  if (status === 401 || status === 405 || status === 501) {
    return "unsupported";
  }

  if (
    status === 410 ||
    /\b(?:expired|retention|ttl\s+expired|no longer retained|past retention)\b/.test(text)
  ) {
    return "expired";
  }

  if (
    status === 409 ||
    /\b(?:unfinalized|not\s+finalized|still\s+active|not\s+closed|active\s+session|in\s+progress|cannot\s+fork\s+(?:an?\s+)?active|not\s+ready\s+to\s+fork)\b/.test(
      text,
    )
  ) {
    return "unfinalized";
  }

  if (
    status === 404 ||
    /\b(?:not\s+found|session_not_found|no\s+such\s+session|does\s+not\s+exist)\b/.test(text)
  ) {
    return "not_found";
  }

  if (
    /\b(?:unsupported|not\s+supported|not\s+stored|store\s*[:=]?\s*false|not\s+forkable|cannot\s+be\s+forked|fork(?:ing)?\s+(?:is\s+)?(?:disabled|disallowed|not\s+allowed))\b/.test(
      text,
    )
  ) {
    return "unsupported";
  }

  if (status === 400 || status === 403 || status === 422) {
    return "unsupported";
  }

  return "transient_http";
}

/**
 * Evaluates whether automatic drop-recovery forking should be attempted for a closed live session.
 * Enforces `store === true`, bounded same-episode age (default <= 30 min), and bounded chain depth
 * (default max chain depth <= 3) so multi-day episode boundaries never chain forks endlessly.
 */
export function evaluateDropRecoveryFork(
  input: DropRecoveryForkCheckInput,
): DropRecoveryForkDecision {
  if (!input.sourceProviderSessionId || !input.sourceProviderSessionId.trim()) {
    return { allow: false, reason: "missing_source_session" };
  }
  if (!SESSION_ID_PATTERN.test(input.sourceProviderSessionId)) {
    return { allow: false, reason: "invalid_source_session_id" };
  }
  if (input.storeEnabled !== true) {
    return { allow: false, reason: "store_disabled" };
  }

  const maxChainDepth = input.maxChainDepth ?? DEFAULT_DROP_RECOVERY_MAX_CHAIN_DEPTH;
  const chainDepth = input.chainDepth ?? 0;
  if (
    !Number.isInteger(chainDepth) ||
    chainDepth < 0 ||
    !Number.isInteger(maxChainDepth) ||
    maxChainDepth < 1 ||
    chainDepth >= maxChainDepth
  ) {
    return { allow: false, reason: "chain_depth_exceeded" };
  }

  if (
    typeof input.closedAtMs !== "number" ||
    !Number.isFinite(input.closedAtMs) ||
    input.closedAtMs <= 0
  ) {
    return { allow: false, reason: "missing_closed_timestamp" };
  }

  const nowMs = input.nowMs ?? Date.now();
  const maxAgeMs = input.maxAgeMs ?? DEFAULT_DROP_RECOVERY_MAX_AGE_MS;
  if (!Number.isFinite(nowMs) || nowMs <= 0 || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    return { allow: false, reason: "window_expired" };
  }
  // Allow tiny NTP skew up to 60s, but reject timestamps far in the future or older than maxAgeMs.
  if (input.closedAtMs > nowMs + 60_000) {
    return { allow: false, reason: "window_expired" };
  }
  const ageMs = Math.max(0, nowMs - input.closedAtMs);
  if (ageMs > maxAgeMs) {
    return { allow: false, reason: "window_expired" };
  }

  return {
    allow: true,
    nextChainDepth: chainDepth + 1,
    ageMs,
  };
}

/** Returns true iff drop-recovery forking is permitted under bounded episode and chain rules. */
export function shouldAllowDropRecoveryFork(input: DropRecoveryForkCheckInput): boolean {
  return evaluateDropRecoveryFork(input).allow;
}

function buildForkRequestBody(input: LiveForkRequestInput): Record<string, unknown> {
  const session: Record<string, unknown> = {};
  if (input.model !== undefined) {
    session.model = input.model.trim();
  }
  if (input.voice !== undefined && input.voice.trim().length > 0) {
    session.audio = {
      output: {
        voice: formatOpenAiLiveVoice(input.voice.trim()),
      },
    };
  }
  if (input.instructions !== undefined) {
    session.instructions = input.instructions;
  }
  if (input.speech_eagerness !== undefined) {
    session.speech_eagerness = input.speech_eagerness;
  }
  if (input.store !== undefined) {
    session.store = input.store;
  }
  if (input.delegation !== undefined) {
    session.delegation = input.delegation;
  }
  if (input.wake_policy !== undefined) {
    session.wake_policy = input.wake_policy;
  }
  if (input.idle_timeout_s !== undefined) {
    session.idle_timeout_s = input.idle_timeout_s;
  }

  const payload: Record<string, unknown> = {
    transport: {
      type: "webrtc",
      sdp: input.sdp,
      ...(input.dcid !== undefined ? { dcid: input.dcid } : {}),
    },
  };
  if (Object.keys(session).length > 0) {
    payload.session = session;
  }
  return payload;
}

function parseForkResponsePayload(
  raw: unknown,
  options: {
    sourceProviderSessionId: string;
    endpoint: string;
    baseUrl: string;
    dcid?: number;
  },
): LiveForkSessionResult {
  if (!isRecord(raw)) {
    throw new LiveForkError("Live fork response body is not a JSON object", {
      code: "invalid_response",
      fallbackReason: "invalid_response",
      retryable: false,
      endpoint: options.endpoint,
    });
  }

  // Real GPT-Live 1.2 returns `{ session: { id, ... }, transport: { type, sdp } }`;
  // also accept flat `{ id, object, model, transport, store, speech_eagerness }` payloads.
  const sessionObj = isRecord(raw.session) ? raw.session : raw;
  const id = typeof sessionObj.id === "string" ? sessionObj.id : raw.id;
  if (!isValidLiveSessionId(id)) {
    throw new LiveForkError("Live fork response missing valid session id", {
      code: "invalid_response",
      fallbackReason: "invalid_response",
      retryable: false,
      endpoint: options.endpoint,
    });
  }

  const transport = isRecord(raw.transport) ? raw.transport : undefined;
  const transportType = transport?.type;
  if (transportType !== undefined && transportType !== "webrtc") {
    throw new LiveForkError("Live fork response returned non-WebRTC transport", {
      code: "invalid_response",
      fallbackReason: "invalid_response",
      retryable: false,
      endpoint: options.endpoint,
    });
  }

  const answerSdp = transport?.sdp;
  if (!isValidWebRtcSdp(answerSdp)) {
    throw new LiveForkError("Live fork response missing valid WebRTC answer SDP", {
      code: "invalid_response",
      fallbackReason: "invalid_response",
      retryable: false,
      endpoint: options.endpoint,
    });
  }

  const object =
    typeof sessionObj.object === "string"
      ? sessionObj.object
      : typeof raw.object === "string"
        ? raw.object
        : undefined;
  const model =
    typeof sessionObj.model === "string"
      ? sessionObj.model
      : typeof raw.model === "string"
        ? raw.model
        : undefined;
  const store =
    typeof sessionObj.store === "boolean"
      ? sessionObj.store
      : typeof raw.store === "boolean"
        ? raw.store
        : undefined;
  const rawEagerness =
    sessionObj.speech_eagerness !== undefined ? sessionObj.speech_eagerness : raw.speech_eagerness;
  const speechEagerness =
    typeof rawEagerness === "string" &&
    ALLOWED_SPEECH_EAGERNESS.has(rawEagerness as OpenAiSpeechEagerness)
      ? (rawEagerness as OpenAiSpeechEagerness)
      : undefined;
  const rawExpires = sessionObj.expires_at !== undefined ? sessionObj.expires_at : raw.expires_at;
  const expiresAtSeconds =
    typeof rawExpires === "number" && Number.isFinite(rawExpires) && rawExpires > 0
      ? rawExpires
      : undefined;
  const status =
    typeof sessionObj.status === "string"
      ? sessionObj.status
      : typeof raw.status === "string"
        ? raw.status
        : undefined;

  return {
    id,
    sourceProviderSessionId: options.sourceProviderSessionId,
    ...(object !== undefined ? { object } : {}),
    ...(model !== undefined ? { model } : {}),
    transport: {
      type: "webrtc",
      sdp: answerSdp,
      ...(options.dcid !== undefined ? { dcid: options.dcid } : {}),
    },
    ...(store !== undefined ? { store } : {}),
    ...(speechEagerness !== undefined ? { speechEagerness } : {}),
    ...(expiresAtSeconds !== undefined
      ? { expiresAtSeconds, expiresAtMs: Math.round(expiresAtSeconds * 1000) }
      : {}),
    ...(status !== undefined ? { status } : {}),
    sidebandUrl: buildInstantConnectSidebandUrl(id, options.baseUrl),
  };
}

/**
 * Typed HTTP client for OpenAI GPT-Live 1.2 session forking:
 * `POST /v1/live/sessions/{id}/fork`
 */
export class OpenAiLiveForkClient {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #organization?: string;
  readonly #project?: string;
  readonly #fetcher: InstantConnectFetcher;

  constructor(options: OpenAiLiveForkClientOptions) {
    const apiKey = options.apiKey.trim();
    if (!apiKey) {
      throw new LiveForkError("OpenAI API key is required for Live session fork", {
        code: "invalid_input",
        fallbackReason: "unsupported",
        retryable: false,
        endpoint: "/v1/live/sessions/{id}/fork",
      });
    }
    this.#apiKey = apiKey;
    this.#baseUrl = normalizeBaseUrl(options.baseUrl);
    this.#organization = options.organization?.trim() || undefined;
    this.#project = options.project?.trim() || undefined;
    this.#fetcher = options.fetch ?? fetch;
  }

  /** Builds authenticated headers for sideband WebSocket attachment to the forked session. */
  buildSidebandHeaders(): Record<string, string> {
    return this.#authHeaders(false);
  }

  /** Forks a finalized `store: true` GPT-Live session via `POST /v1/live/sessions/{id}/fork`. */
  async forkSession(input: LiveForkRequestInput): Promise<LiveForkSessionResult> {
    const rawSourceId = input.sourceProviderSessionId;
    if (typeof rawSourceId !== "string" || !SESSION_ID_PATTERN.test(rawSourceId)) {
      throw new LiveForkError("Invalid source provider session id for Live fork", {
        code: "invalid_input",
        fallbackReason: "unsupported",
        retryable: false,
        endpoint: "/v1/live/sessions/{id}/fork",
      });
    }

    const endpoint = `/v1/live/sessions/${encodeURIComponent(rawSourceId)}/fork`;

    if (!isValidWebRtcSdp(input.sdp)) {
      throw new LiveForkError("Invalid WebRTC SDP offer for Live fork", {
        code: "invalid_input",
        fallbackReason: "unsupported",
        retryable: false,
        endpoint,
      });
    }
    if (input.model !== undefined && !input.model.trim()) {
      throw new LiveForkError("Live fork model override must not be empty", {
        code: "invalid_input",
        fallbackReason: "unsupported",
        retryable: false,
        endpoint,
      });
    }
    if (input.dcid !== undefined && (!Number.isSafeInteger(input.dcid) || input.dcid < 0)) {
      throw new LiveForkError("Live fork dcid must be a non-negative integer", {
        code: "invalid_input",
        fallbackReason: "unsupported",
        retryable: false,
        endpoint,
      });
    }
    if (
      input.idle_timeout_s !== undefined &&
      (!Number.isFinite(input.idle_timeout_s) || input.idle_timeout_s <= 0)
    ) {
      throw new LiveForkError("Live fork idle_timeout_s must be a positive number", {
        code: "invalid_input",
        fallbackReason: "unsupported",
        retryable: false,
        endpoint,
      });
    }

    const body = JSON.stringify(buildForkRequestBody(input));
    const response = await this.#performRequest(endpoint, {
      method: "POST",
      headers: this.#authHeaders(true),
      body,
      signal: input.signal,
    });

    if (response.status !== 201) {
      throw await this.#httpError(response, endpoint, input.signal);
    }

    const parsed = await this.#parseJson(response, endpoint, input.signal);
    return parseForkResponsePayload(parsed, {
      sourceProviderSessionId: rawSourceId,
      endpoint,
      baseUrl: this.#baseUrl,
      dcid: input.dcid,
    });
  }

  /**
   * Attempts to fork a stored session and converts `LiveForkError` into a typed fallback
   * result so callers can seamlessly fall back to Instant Connect + startup pointer briefing.
   */
  async tryForkSession(input: LiveForkRequestInput): Promise<TryLiveForkResult> {
    try {
      const session = await this.forkSession(input);
      return { ok: true, session };
    } catch (error) {
      if (error instanceof LiveForkError) {
        return {
          ok: false,
          fallbackReason: error.fallbackReason,
          retryable: error.retryable,
          error,
        };
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeDetail = sanitizeInstantConnectDetail(rawMessage, [this.#apiKey]);
      const wrapped = new LiveForkError(
        `Unexpected Live fork error: ${safeDetail || "unknown error"}`,
        {
          code: "network_error",
          fallbackReason: "transient_http",
          retryable: true,
          endpoint: "/v1/live/sessions/{id}/fork",
        },
      );
      return {
        ok: false,
        fallbackReason: wrapped.fallbackReason,
        retryable: wrapped.retryable,
        error: wrapped,
      };
    }
  }

  #authHeaders(withJsonContentType: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#apiKey}`,
    };
    if (withJsonContentType) {
      headers["Content-Type"] = "application/json";
    }
    if (this.#organization) {
      headers["OpenAI-Organization"] = this.#organization;
    }
    if (this.#project) {
      headers["OpenAI-Project"] = this.#project;
    }
    return headers;
  }

  async #performRequest(endpoint: string, init: RequestInit): Promise<Response> {
    if (init.signal?.aborted) {
      throw new LiveForkError("Live fork request aborted", {
        code: "aborted",
        fallbackReason: "transient_http",
        retryable: false,
        endpoint,
      });
    }
    try {
      return await this.#fetcher(`${this.#baseUrl}${endpoint}`, init);
    } catch (error) {
      if (init.signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
        throw new LiveForkError("Live fork request aborted", {
          code: "aborted",
          fallbackReason: "transient_http",
          retryable: false,
          endpoint,
        });
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeDetail = sanitizeInstantConnectDetail(rawMessage, [this.#apiKey]);
      throw new LiveForkError(
        `Live fork network error on ${endpoint}: ${safeDetail || "request failed"}`,
        {
          code: "network_error",
          fallbackReason: "transient_http",
          retryable: true,
          endpoint,
        },
      );
    }
  }

  async #parseJson(response: Response, endpoint: string, signal?: AbortSignal): Promise<unknown> {
    try {
      const parsed = await response.json();
      if (signal?.aborted) {
        throw new LiveForkError("Live fork request aborted", {
          code: "aborted",
          fallbackReason: "transient_http",
          retryable: false,
          endpoint,
        });
      }
      return parsed;
    } catch (error) {
      if (error instanceof LiveForkError) {
        throw error;
      }
      if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
        throw new LiveForkError("Live fork request aborted", {
          code: "aborted",
          fallbackReason: "transient_http",
          retryable: false,
          endpoint,
          cause: error,
        });
      }
      throw new LiveForkError(`Live fork returned invalid JSON on ${endpoint}`, {
        code: "invalid_response",
        fallbackReason: "invalid_response",
        status: response.status,
        retryable: false,
        endpoint,
        cause: error,
      });
    }
  }

  async #httpError(
    response: Response,
    endpoint: string,
    signal?: AbortSignal,
  ): Promise<LiveForkError> {
    let rawBody = "";
    try {
      rawBody = await response.text();
    } catch (error) {
      if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
        return new LiveForkError("Live fork request aborted", {
          code: "aborted",
          fallbackReason: "transient_http",
          retryable: false,
          endpoint,
          cause: error,
        });
      }
      rawBody = "";
    }
    if (signal?.aborted) {
      return new LiveForkError("Live fork request aborted", {
        code: "aborted",
        fallbackReason: "transient_http",
        retryable: false,
        endpoint,
      });
    }
    let extractedMessage = rawBody;
    let errorCode: string | undefined;
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (isRecord(parsed) && isRecord(parsed.error)) {
        if (typeof parsed.error.message === "string") {
          extractedMessage = parsed.error.message;
        }
        if (typeof parsed.error.code === "string") {
          errorCode = parsed.error.code;
        }
      }
    } catch {
      // Fall back to sanitized raw response text.
    }
    const fallbackReason = classifyLiveForkFailure({
      status: response.status,
      errorCode,
      errorMessage: extractedMessage,
      kind: "http",
    });
    const safeDetail = sanitizeInstantConnectDetail(extractedMessage, [this.#apiKey]);
    const suffix = safeDetail ? `: ${safeDetail}` : "";
    return new LiveForkError(`Live fork HTTP ${response.status} on ${endpoint}${suffix}`, {
      code: "http_error",
      fallbackReason,
      status: response.status,
      retryable: isRetryableHttpStatus(response.status),
      endpoint,
    });
  }
}
