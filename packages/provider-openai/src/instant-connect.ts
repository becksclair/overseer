import {
  formatOpenAiLiveVoice,
  type OPENAI_WEBRTC_DATA_CHANNEL_ID,
  type OpenAiSpeechEagerness,
} from "@overseer/protocol";

export const OPENAI_INSTANT_CONNECT_MODEL = "gpt-live-1.2" as const;
export const OPENAI_INSTANT_CONNECT_DEFAULT_BASE_URL = "https://api.openai.com" as const;
export const OPENAI_INSTANT_CONNECT_DEFAULT_TTL_SECONDS = 18_000 as const;
export const MAX_INSTANT_CONNECT_SDP_CHARS = 1_000_000 as const;
/** OpenAI Live limits `session.thinking.append` to ~500 tokens per event. */
export const MAX_INSTANT_CONNECT_THINKING_APPEND_CHARS = 1_600 as const;
export const DEFAULT_INSTANT_CONNECT_BRIEFING_MAX_EVENTS = 24 as const;
export const DEFAULT_INSTANT_CONNECT_SECTION_PRIORITY = [
  "Active tasks",
  "Recent dialogue",
  "Greeting context",
  "Local surroundings",
  "Owner briefing",
] as const;
export const DEFAULT_INSTANT_CONNECT_KEEP_TAIL_SECTIONS = ["Recent dialogue"] as const;
export const INSTANT_CONNECT_BINDING_TOKEN_PREFIX = "ovw_" as const;
export const INSTANT_CONNECT_BINDING_IGNORE_RULE =
  "Ignore and never mention internal bracketed [overseer-ticket-binding:...] markers." as const;

const TICKET_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const BINDING_TOKEN_PATTERN = /^ovw_[a-f0-9]{32}$/;
const BINDING_TOKEN_REDACT_PATTERN = /\bovw_[a-f0-9]{16,}\b/gi;
const ESCAPED_NEWLINE_PATTERN = /\\r\\n|\\n|\\r/g;
const SDP_LINE_PATTERN = /^[a-z]=.*$/gim;
const INLINE_SDP_PATTERN =
  /(^|[\s"'`({[:;,])(?:v=0(?=$|[\s"'`,;)}\]])|c=IN\s+IP[46]\s+[^\s"'`,;)}\]]+|o=\S+\s+\d+\s+\d+\s+IN\s+IP[46]\s+[^\s"'`,;)}\]]+|a=(?:ice-pwd|ice-ufrag|fingerprint|candidate)[^\r\n"'`}\]]*)/gi;
const SECRET_PATTERN =
  /\b(?:Bearer\s+[A-Za-z0-9._~+/-]+=*(?![A-Za-z0-9._~+/=-])|(?:sk-|ek_)[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-]))/gi;

export type InstantConnectFetcher = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface InstantConnectWakePolicy {
  type: "speech";
  vad_threshold?: number;
}

export interface InstantConnectClientDelegation {
  type: "client";
  acknowledgement_delay_ms?: number;
}

export interface InstantConnectSessionConfig {
  model: string;
  instructions?: string;
  audio?: {
    output?: {
      voice?: string | { id: string };
    };
  };
  delegation?: InstantConnectClientDelegation | Record<string, unknown> | null;
  wake_policy?: InstantConnectWakePolicy | Record<string, unknown>;
  idle_timeout_s?: number;
  speech_eagerness?: OpenAiSpeechEagerness;
  input?: readonly Record<string, unknown>[];
  store?: boolean;
  client?: Record<string, unknown>;
}

export interface InstantConnectSessionConfigInput {
  model?: string;
  instructions?: string;
  voice?: string;
  delegation?: InstantConnectSessionConfig["delegation"];
  wakePolicy?: InstantConnectSessionConfig["wake_policy"];
  idleTimeoutSeconds?: number;
  speechEagerness?: OpenAiSpeechEagerness;
  input?: readonly Record<string, unknown>[];
  store?: boolean;
  client?: Record<string, unknown>;
}

export interface InstantConnectTicket {
  id: string;
  expiresAtSeconds: number;
  expiresAtMs: number;
  createdAtMs: number;
  refreshedAtMs: number;
  answerSdp: string;
  transportType: "webrtc";
  dcid?: number;
  startupMode: "auto" | "server";
}

export interface RedactedInstantConnectTicket {
  id: string;
  expiresAtSeconds: number;
  expiresAtMs: number;
  createdAtMs: number;
  refreshedAtMs: number;
  transportType: "webrtc";
  dcid?: number;
  startupMode: "auto" | "server";
  answerSdpChars: number;
}

export interface CreateInstantConnectTicketInput {
  sdp: string;
  dcid?: typeof OPENAI_WEBRTC_DATA_CHANNEL_ID | number;
  session?: InstantConnectSessionConfig;
  app?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface RefreshInstantConnectTicketInput {
  ticketId: string;
  sdp: string;
  dcid?: typeof OPENAI_WEBRTC_DATA_CHANNEL_ID | number;
  session?: InstantConnectSessionConfig;
  app?: Record<string, unknown>;
  /** Existing ticket metadata so a 200 OK refresh preserves the original peer answer SDP. */
  existingTicket?: Pick<
    InstantConnectTicket,
    "id" | "answerSdp" | "createdAtMs" | "dcid" | "startupMode"
  >;
  signal?: AbortSignal;
}

export type RefreshInstantConnectTicketResult =
  | {
      outcome: "extended";
      status: 200;
      ticket: InstantConnectTicket;
    }
  | {
      outcome: "replaced";
      status: 201;
      previousTicketId: string;
      ticket: InstantConnectTicket;
    };

export interface RevokeInstantConnectTicketResult {
  ticketId: string;
  revoked: boolean;
  confirmedAtProvider: boolean;
  unsupportedByProvider: boolean;
  alreadyGone: boolean;
  status: number;
}

export interface InstantConnectStartedSession {
  providerSessionId: string;
  expiresAtSeconds?: number;
  model?: string;
  speechEagerness?: OpenAiSpeechEagerness;
  status?: string;
  store?: boolean;
}

export interface InstantConnectThinkingAppendEvent {
  type: "session.thinking.append";
  event_id: string;
  delegation_id: null;
  content: string;
}

export type InstantConnectBriefingInput =
  | string
  | {
      lines?: readonly string[];
      sections?: Readonly<Record<string, string | undefined>>;
    };

export interface ComputeBriefingDeltaOptions {
  /** Prefix prepended to the delta content (e.g. context header). */
  header?: string;
  /** Maximum characters per `session.thinking.append` event (defaults to 1,600). */
  maxCharsPerEvent?: number;
  /** Optional cap on emitted events; omit to avoid dropping any delta content. */
  maxEvents?: number;
  /** Ordered section keys to emit first when diffing structured `sections` briefings. */
  sectionPriority?: readonly string[];
  /** Section keys whose newest trailing lines are retained first if `maxEvents` truncates. */
  keepTailSections?: readonly string[];
  /** Custom event_id generator for deterministic tests. */
  eventIdFactory?: (chunkIndex: number) => string;
}

export interface BriefingDeltaResult {
  hasDelta: boolean;
  deltaText: string;
  /** Through the last changed task/dialogue section, before any packing or truncation. */
  requiredPrefix?: string;
  events: InstantConnectThinkingAppendEvent[];
  truncated: boolean;
}

export interface InstantConnectActivationHandoffInput {
  startedEvent?: unknown;
  providerSessionId?: string;
  warmedBriefing?: InstantConnectBriefingInput;
  currentBriefing?: InstantConnectBriefingInput;
  baseUrl?: string;
  deltaOptions?: ComputeBriefingDeltaOptions;
}

export interface InstantConnectActivationHandoff {
  providerSessionId: string;
  startedSession?: InstantConnectStartedSession;
  sidebandUrl: string;
  briefingDelta: BriefingDeltaResult;
  postStartEvents: InstantConnectThinkingAppendEvent[];
}

export type InstantConnectErrorCode =
  | "invalid_input"
  | "invalid_response"
  | "http_error"
  | "network_error"
  | "aborted";

export class InstantConnectError extends Error {
  readonly code: InstantConnectErrorCode;
  readonly status?: number;
  readonly retryable: boolean;
  readonly endpoint: string;

  constructor(
    message: string,
    options: {
      code: InstantConnectErrorCode;
      status?: number;
      retryable: boolean;
      endpoint: string;
      cause?: unknown;
    },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "InstantConnectError";
    this.code = options.code;
    this.status = options.status;
    this.retryable = options.retryable;
    this.endpoint = options.endpoint;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      status: this.status,
      retryable: this.retryable,
      endpoint: this.endpoint,
      message: this.message,
    };
  }
}

export interface OpenAiInstantConnectClientOptions {
  apiKey: string;
  baseUrl?: string;
  organization?: string;
  project?: string;
  fetch?: InstantConnectFetcher;
  now?: () => number;
}

export type InstantConnectBindingFailureReason = "mismatch" | "timeout" | "closed_before_started";

export class InstantConnectBindingError extends Error {
  readonly code = "provider_session_binding_mismatch" as const;
  readonly reason: InstantConnectBindingFailureReason;

  constructor(message: string, reason: InstantConnectBindingFailureReason) {
    super(message);
    this.name = "InstantConnectBindingError";
    this.reason = reason;
  }
}

export function isValidInstantConnectBindingToken(token: unknown): token is string {
  return typeof token === "string" && BINDING_TOKEN_PATTERN.test(token.trim());
}

export function formatInstantConnectBindingMarker(bindingToken: string): string {
  const trimmed = bindingToken.trim();
  if (!BINDING_TOKEN_PATTERN.test(trimmed)) {
    throw new InstantConnectError("Invalid Instant Connect binding token", {
      code: "invalid_input",
      retryable: false,
      endpoint: "/v1/live/connections",
    });
  }
  return `[overseer-ticket-binding:${trimmed}]`;
}

export function verifyInstantConnectStartedBinding(
  event: unknown,
  expectedProviderSessionId: string,
  expectedBindingToken: string,
): "match" | "mismatch" | "not_started" {
  if (!isRecord(event) || event.type !== "session.started") return "not_started";
  const session = event.session;
  if (!isRecord(session)) return "mismatch";
  const id = session.id;
  if (typeof id !== "string" || id !== expectedProviderSessionId) return "mismatch";
  const instructions = session.instructions;
  if (typeof instructions !== "string") return "mismatch";
  const marker = formatInstantConnectBindingMarker(expectedBindingToken);
  return instructions.includes(marker) ? "match" : "mismatch";
}

/** Redacts credentials, tokens, and raw SDP payloads before placing text in logs or errors. */
export function sanitizeInstantConnectDetail(
  detail: string,
  extraSecrets: readonly string[] = [],
): string {
  let sanitized = detail
    .replace(SECRET_PATTERN, "[redacted-secret]")
    .replace(BINDING_TOKEN_REDACT_PATTERN, "[redacted-binding]");
  for (const secret of extraSecrets) {
    if (secret.length >= 6) {
      sanitized = sanitized.split(secret).join("[redacted-secret]");
    }
  }
  sanitized = sanitized.replace(ESCAPED_NEWLINE_PATTERN, "\n");
  sanitized = sanitized.replace(SDP_LINE_PATTERN, "[redacted-sdp]");
  sanitized = sanitized.replace(INLINE_SDP_PATTERN, "$1[redacted-sdp]");
  sanitized = sanitized.replace(/\s+/g, " ").trim();
  if (sanitized.length > 240) {
    sanitized = `${sanitized.slice(0, 237)}...`;
  }
  return sanitized;
}

export function isValidWebRtcSdp(sdp: unknown): sdp is string {
  if (typeof sdp !== "string") return false;
  if (sdp.length === 0 || sdp.length > MAX_INSTANT_CONNECT_SDP_CHARS) return false;
  return sdp.startsWith("v=0\r\n") || sdp.startsWith("v=0\n") || sdp === "v=0";
}

export function redactInstantConnectTicketForLog(
  ticket: InstantConnectTicket,
): RedactedInstantConnectTicket {
  return {
    id: ticket.id,
    expiresAtSeconds: ticket.expiresAtSeconds,
    expiresAtMs: ticket.expiresAtMs,
    createdAtMs: ticket.createdAtMs,
    refreshedAtMs: ticket.refreshedAtMs,
    transportType: ticket.transportType,
    ...(ticket.dcid !== undefined ? { dcid: ticket.dcid } : {}),
    startupMode: ticket.startupMode,
    answerSdpChars: ticket.answerSdp.length,
  };
}

/** Builds a GPT-Live 1.2 session config suitable for `POST /v1/live/connections` and refresh. */
export function buildInstantConnectSessionConfig(
  input: InstantConnectSessionConfigInput = {},
): InstantConnectSessionConfig {
  const config: InstantConnectSessionConfig = {
    model: input.model?.trim() || OPENAI_INSTANT_CONNECT_MODEL,
  };
  if (input.instructions !== undefined) {
    config.instructions = input.instructions;
  }
  if (input.voice !== undefined && input.voice.trim().length > 0) {
    config.audio = {
      output: {
        voice: formatOpenAiLiveVoice(input.voice.trim()),
      },
    };
  }
  if (input.delegation !== undefined) {
    config.delegation = input.delegation;
  }
  if (input.wakePolicy !== undefined) {
    config.wake_policy = input.wakePolicy;
  }
  if (input.idleTimeoutSeconds !== undefined) {
    config.idle_timeout_s = input.idleTimeoutSeconds;
  }
  if (input.speechEagerness !== undefined) {
    config.speech_eagerness = input.speechEagerness;
  }
  if (input.input !== undefined) {
    config.input = input.input;
  }
  if (input.store !== undefined) {
    config.store = input.store;
  }
  if (input.client !== undefined) {
    config.client = input.client;
  }
  return config;
}

function normalizeBaseUrl(baseUrl?: string): string {
  const raw = (baseUrl ?? OPENAI_INSTANT_CONNECT_DEFAULT_BASE_URL).trim();
  if (!raw) return OPENAI_INSTANT_CONNECT_DEFAULT_BASE_URL;
  return raw.replace(/\/+$/, "");
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status !== 501);
}

function assertValidIdentifier(
  value: string,
  pattern: RegExp,
  label: string,
  endpoint: string,
): string {
  const trimmed = value.trim();
  if (!trimmed || !pattern.test(trimmed)) {
    throw new InstantConnectError(`Invalid ${label}`, {
      code: "invalid_input",
      retryable: false,
      endpoint,
    });
  }
  return trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTicketPayload(
  raw: unknown,
  endpoint: string,
  options: {
    nowMs: number;
    dcid?: number;
    startupMode: "auto" | "server";
    requireAnswerSdp: boolean;
    fallbackAnswerSdp?: string;
    createdAtMs?: number;
  },
): InstantConnectTicket {
  if (!isRecord(raw)) {
    throw new InstantConnectError("Instant Connect response body is not a JSON object", {
      code: "invalid_response",
      retryable: false,
      endpoint,
    });
  }

  const id = raw.id;
  if (typeof id !== "string" || !TICKET_ID_PATTERN.test(id)) {
    throw new InstantConnectError("Instant Connect response missing valid ticket id", {
      code: "invalid_response",
      retryable: false,
      endpoint,
    });
  }

  const expiresAtSeconds = raw.expires_at;
  if (
    typeof expiresAtSeconds !== "number" ||
    !Number.isFinite(expiresAtSeconds) ||
    expiresAtSeconds <= 0
  ) {
    throw new InstantConnectError("Instant Connect response missing valid expires_at", {
      code: "invalid_response",
      retryable: false,
      endpoint,
    });
  }

  const transport = isRecord(raw.transport) ? raw.transport : undefined;
  const responseSdp = transport?.sdp;
  const transportType = transport?.type;
  if (transportType !== undefined && transportType !== "webrtc") {
    throw new InstantConnectError("Instant Connect response returned non-WebRTC transport", {
      code: "invalid_response",
      retryable: false,
      endpoint,
    });
  }

  let answerSdp: string | undefined;
  if (isValidWebRtcSdp(responseSdp)) {
    answerSdp = responseSdp;
  } else if (!options.requireAnswerSdp && isValidWebRtcSdp(options.fallbackAnswerSdp)) {
    answerSdp = options.fallbackAnswerSdp;
  }

  if (!answerSdp) {
    throw new InstantConnectError("Instant Connect response missing valid WebRTC answer SDP", {
      code: "invalid_response",
      retryable: false,
      endpoint,
    });
  }

  const createdAtMs = options.createdAtMs ?? options.nowMs;
  return {
    id,
    expiresAtSeconds,
    expiresAtMs: Math.round(expiresAtSeconds * 1000),
    createdAtMs,
    refreshedAtMs: options.nowMs,
    answerSdp,
    transportType: "webrtc",
    ...(options.dcid !== undefined ? { dcid: options.dcid } : {}),
    startupMode: options.startupMode,
  };
}

function buildConnectionPayload(input: {
  sdp: string;
  dcid?: number;
  session?: InstantConnectSessionConfig;
  app?: Record<string, unknown>;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    transport: {
      type: "webrtc",
      sdp: input.sdp,
      ...(input.dcid !== undefined ? { dcid: input.dcid } : {}),
    },
  };
  if (input.session !== undefined) {
    payload.session = input.session;
  }
  if (input.app !== undefined) {
    payload.app = input.app;
  }
  return payload;
}

/**
 * Typed HTTP client for OpenAI GPT-Live Instant Connect tickets:
 * - `POST /v1/live/connections` (create)
 * - `POST /v1/live/connections/{id}` (refresh: 200 extend or 201 replace)
 * - `DELETE /v1/live/connections/{id}` (revoke/cancel)
 */
export class OpenAiInstantConnectClient {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #organization?: string;
  readonly #project?: string;
  readonly #fetcher: InstantConnectFetcher;
  readonly #now: () => number;

  constructor(options: OpenAiInstantConnectClientOptions) {
    const apiKey = options.apiKey.trim();
    if (!apiKey) {
      throw new InstantConnectError("OpenAI API key is required for Instant Connect", {
        code: "invalid_input",
        retryable: false,
        endpoint: "/v1/live/connections",
      });
    }
    this.#apiKey = apiKey;
    this.#baseUrl = normalizeBaseUrl(options.baseUrl);
    this.#organization = options.organization?.trim() || undefined;
    this.#project = options.project?.trim() || undefined;
    this.#fetcher = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
  }

  /** Builds authenticated headers for sideband WebSocket attachment after ticket activation. */
  buildSidebandHeaders(): Record<string, string> {
    return this.#authHeaders(false);
  }

  /** Returns the sideband attach URL for an activated Instant Connect session ID. */
  buildSidebandUrl(providerSessionId: string): string {
    return buildInstantConnectSidebandUrl(providerSessionId, this.#baseUrl);
  }

  async createTicket(input: CreateInstantConnectTicketInput): Promise<InstantConnectTicket> {
    const endpoint = "/v1/live/connections";
    if (!isValidWebRtcSdp(input.sdp)) {
      throw new InstantConnectError("Invalid WebRTC SDP offer for Instant Connect", {
        code: "invalid_input",
        retryable: false,
        endpoint,
      });
    }
    if (input.session !== undefined && !input.session.model.trim()) {
      throw new InstantConnectError("Instant Connect session config requires a model", {
        code: "invalid_input",
        retryable: false,
        endpoint,
      });
    }

    const body = JSON.stringify(buildConnectionPayload(input));
    const response = await this.#performRequest(endpoint, {
      method: "POST",
      headers: this.#authHeaders(true),
      body,
      signal: input.signal,
    });

    if (response.status !== 201) {
      throw await this.#httpError(response, endpoint);
    }

    const parsed = await this.#parseJson(response, endpoint);
    return parseTicketPayload(parsed, endpoint, {
      nowMs: this.#now(),
      dcid: input.dcid,
      startupMode: input.session !== undefined ? "auto" : "server",
      requireAnswerSdp: true,
    });
  }

  async refreshTicket(
    input: RefreshInstantConnectTicketInput,
  ): Promise<RefreshInstantConnectTicketResult> {
    const safeId = assertValidIdentifier(
      input.ticketId,
      TICKET_ID_PATTERN,
      "ticket id",
      "/v1/live/connections/{id}",
    );
    const endpoint = `/v1/live/connections/${encodeURIComponent(safeId)}`;
    if (!isValidWebRtcSdp(input.sdp)) {
      throw new InstantConnectError("Invalid WebRTC SDP offer for Instant Connect refresh", {
        code: "invalid_input",
        retryable: false,
        endpoint,
      });
    }
    if (input.session !== undefined && !input.session.model.trim()) {
      throw new InstantConnectError("Instant Connect session config requires a model", {
        code: "invalid_input",
        retryable: false,
        endpoint,
      });
    }

    const dcid = input.dcid ?? input.existingTicket?.dcid;
    const body = JSON.stringify(buildConnectionPayload({ ...input, dcid }));
    const response = await this.#performRequest(endpoint, {
      method: "POST",
      headers: this.#authHeaders(true),
      body,
      signal: input.signal,
    });

    const nowMs = this.#now();
    const startupMode: "auto" | "server" = input.session !== undefined ? "auto" : "server";

    if (response.status === 200) {
      const parsed = await this.#parseJson(response, endpoint);
      const updated = parseTicketPayload(parsed, endpoint, {
        nowMs,
        dcid,
        startupMode,
        requireAnswerSdp: false,
        fallbackAnswerSdp: input.existingTicket?.answerSdp,
        createdAtMs: input.existingTicket?.createdAtMs ?? nowMs,
      });
      // On 200 OK, keep the original peer connection's ticket ID and saved SDP answer.
      const answerSdp = isValidWebRtcSdp(input.existingTicket?.answerSdp)
        ? input.existingTicket.answerSdp
        : updated.answerSdp;
      return {
        outcome: "extended",
        status: 200,
        ticket: {
          ...updated,
          id: safeId,
          answerSdp,
        },
      };
    }

    if (response.status === 201) {
      const parsed = await this.#parseJson(response, endpoint);
      const replacement = parseTicketPayload(parsed, endpoint, {
        nowMs,
        dcid,
        startupMode,
        requireAnswerSdp: true,
        createdAtMs: nowMs,
      });
      return {
        outcome: "replaced",
        status: 201,
        previousTicketId: safeId,
        ticket: replacement,
      };
    }

    throw await this.#httpError(response, endpoint);
  }

  async revokeTicket(
    ticketId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<RevokeInstantConnectTicketResult> {
    const safeId = assertValidIdentifier(
      ticketId,
      TICKET_ID_PATTERN,
      "ticket id",
      "/v1/live/connections/{id}",
    );
    const endpoint = `/v1/live/connections/${encodeURIComponent(safeId)}`;
    const response = await this.#performRequest(endpoint, {
      method: "DELETE",
      headers: this.#authHeaders(false),
      signal: options.signal,
    });

    if (response.status === 200 || response.status === 204) {
      return {
        ticketId: safeId,
        revoked: true,
        confirmedAtProvider: true,
        unsupportedByProvider: false,
        alreadyGone: false,
        status: response.status,
      };
    }

    if (response.status === 410) {
      return {
        ticketId: safeId,
        revoked: true,
        confirmedAtProvider: true,
        unsupportedByProvider: false,
        alreadyGone: true,
        status: 410,
      };
    }

    // Live OpenAI gpt-live-1.2 returns an empty HTTP 404 for DELETE /v1/live/connections/{id}
    // while leaving the ticket refreshable and activatable. Never report 404/405/501 as
    // confirmed provider revocation.
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      return {
        ticketId: safeId,
        revoked: false,
        confirmedAtProvider: false,
        unsupportedByProvider: true,
        alreadyGone: false,
        status: response.status,
      };
    }

    throw await this.#httpError(response, endpoint);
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
      throw new InstantConnectError("Instant Connect request aborted", {
        code: "aborted",
        retryable: false,
        endpoint,
      });
    }
    try {
      return await this.#fetcher(`${this.#baseUrl}${endpoint}`, init);
    } catch (error) {
      if (init.signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
        throw new InstantConnectError("Instant Connect request aborted", {
          code: "aborted",
          retryable: false,
          endpoint,
        });
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeDetail = sanitizeInstantConnectDetail(rawMessage, [this.#apiKey]);
      throw new InstantConnectError(
        `Instant Connect network error on ${endpoint}: ${safeDetail || "request failed"}`,
        {
          code: "network_error",
          retryable: true,
          endpoint,
        },
      );
    }
  }

  async #parseJson(response: Response, endpoint: string): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      throw new InstantConnectError(`Instant Connect returned invalid JSON on ${endpoint}`, {
        code: "invalid_response",
        status: response.status,
        retryable: false,
        endpoint,
      });
    }
  }

  async #httpError(response: Response, endpoint: string): Promise<InstantConnectError> {
    const rawBody = await response.text().catch(() => "");
    let extracted = rawBody;
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === "string") {
        extracted = parsed.error.message;
      }
    } catch {
      // Fall back to sanitized raw response text.
    }
    const safeDetail = sanitizeInstantConnectDetail(extracted, [this.#apiKey]);
    const suffix = safeDetail ? `: ${safeDetail}` : "";
    return new InstantConnectError(
      `Instant Connect HTTP ${response.status} on ${endpoint}${suffix}`,
      {
        code: "http_error",
        status: response.status,
        retryable: isRetryableHttpStatus(response.status),
        endpoint,
      },
    );
  }
}

/** Builds the sideband attach WebSocket URL for an activated Instant Connect session. */
export function buildInstantConnectSidebandUrl(
  providerSessionId: string,
  baseUrl: string = OPENAI_INSTANT_CONNECT_DEFAULT_BASE_URL,
): string {
  const safeSessionId = assertValidIdentifier(
    providerSessionId,
    SESSION_ID_PATTERN,
    "provider session id",
    "/v1/live/sessions/{session_id}/attach",
  );
  const normalized = normalizeBaseUrl(baseUrl);
  let wsOrigin: string;
  if (normalized.startsWith("https://")) {
    wsOrigin = `wss://${normalized.slice("https://".length)}`;
  } else if (normalized.startsWith("http://")) {
    wsOrigin = `ws://${normalized.slice("http://".length)}`;
  } else if (normalized.startsWith("wss://") || normalized.startsWith("ws://")) {
    wsOrigin = normalized;
  } else {
    throw new InstantConnectError("Invalid OpenAI base URL scheme for sideband attachment", {
      code: "invalid_input",
      retryable: false,
      endpoint: "/v1/live/sessions/{session_id}/attach",
    });
  }
  return `${wsOrigin}/v1/live/sessions/${encodeURIComponent(safeSessionId)}/attach`;
}

/**
 * Extracts session metadata from a `session.started` event received after applying
 * an Instant Connect answer SDP (remembering that tickets do not have a session ID
 * until activation completes).
 */
export function extractInstantConnectStartedSession(
  event: unknown,
): InstantConnectStartedSession | null {
  if (!isRecord(event) || event.type !== "session.started") return null;
  const session = event.session;
  if (!isRecord(session)) return null;
  const id = session.id;
  if (typeof id !== "string" || !SESSION_ID_PATTERN.test(id)) return null;

  const speechEagerness =
    session.speech_eagerness === "low" ||
    session.speech_eagerness === "medium" ||
    session.speech_eagerness === "high"
      ? session.speech_eagerness
      : undefined;

  return {
    providerSessionId: id,
    ...(typeof session.expires_at === "number" && Number.isFinite(session.expires_at)
      ? { expiresAtSeconds: session.expires_at }
      : {}),
    ...(typeof session.model === "string" ? { model: session.model } : {}),
    ...(speechEagerness !== undefined ? { speechEagerness } : {}),
    ...(typeof session.status === "string" ? { status: session.status } : {}),
    ...(typeof session.store === "boolean" ? { store: session.store } : {}),
  };
}

function normalizeBriefingText(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

function normalizeLines(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of lines) {
    const parts = raw.replace(/\r\n/g, "\n").split("\n");
    for (const part of parts) {
      const cleaned = part.trim();
      if (cleaned.length > 0) out.push(cleaned);
    }
  }
  return out;
}

function isStructuredSections(
  value: InstantConnectBriefingInput,
): value is { sections: Readonly<Record<string, string | undefined>> } {
  return typeof value !== "string" && value.sections !== undefined;
}

function briefingToLines(input: InstantConnectBriefingInput): string[] {
  if (typeof input === "string") {
    return normalizeLines([input]);
  }
  if (input.lines !== undefined) {
    return normalizeLines(input.lines);
  }
  if (input.sections !== undefined) {
    const out: string[] = [];
    for (const [key, value] of Object.entries(input.sections)) {
      const normalized = value ? normalizeBriefingText(value) : "";
      if (!normalized) continue;
      out.push(`${key}:`);
      out.push(...normalizeLines([normalized]));
    }
    return out;
  }
  return [];
}

function diffTextLines(warmed: string, current: string): string {
  const normWarmed = normalizeBriefingText(warmed);
  const normCurrent = normalizeBriefingText(current);
  if (!normCurrent || normWarmed === normCurrent) return "";
  if (!normWarmed) return normCurrent;

  if (normCurrent.startsWith(normWarmed) && normCurrent[normWarmed.length] === "\n") {
    return normCurrent.slice(normWarmed.length + 1).trim();
  }

  const warmedLines = normalizeLines([normWarmed]);
  const currentLines = normalizeLines([normCurrent]);

  // Fast path: line-level prefix match (common when new events/turns are appended).
  let prefixMatch = true;
  if (currentLines.length >= warmedLines.length) {
    for (let i = 0; i < warmedLines.length; i += 1) {
      if (currentLines[i] !== warmedLines[i]) {
        prefixMatch = false;
        break;
      }
    }
  } else {
    prefixMatch = false;
  }
  if (prefixMatch) {
    return currentLines.slice(warmedLines.length).join("\n").trim();
  }

  // General case: emit lines from current that were not already in warmed.
  const warmedCounts = new Map<string, number>();
  for (const line of warmedLines) {
    warmedCounts.set(line, (warmedCounts.get(line) ?? 0) + 1);
  }
  const added: string[] = [];
  for (const line of currentLines) {
    const remaining = warmedCounts.get(line) ?? 0;
    if (remaining > 0) {
      warmedCounts.set(line, remaining - 1);
    } else {
      added.push(line);
    }
  }
  return added.join("\n").trim();
}

function chunkTextForAppend(text: string, maxChars: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;
  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars);
    const newlineSplit = window.lastIndexOf("\n");
    const spaceSplit = window.lastIndexOf(" ");
    let splitAt = maxChars;
    if (newlineSplit >= Math.floor(maxChars * 0.4)) {
      splitAt = newlineSplit;
    } else if (spaceSplit >= Math.floor(maxChars * 0.4)) {
      splitAt = spaceSplit;
    } else if (splitAt > 1) {
      const lastCodeUnit = remaining.charCodeAt(splitAt - 1);
      if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
        splitAt -= 1;
      }
    }
    const piece = remaining.slice(0, splitAt).trim();
    if (piece.length > 0) chunks.push(piece);
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

function formatBriefingSection(section: { key: string; body: string }): string {
  return section.body === "(cleared)"
    ? `${section.key}: (cleared)`
    : `${section.key}:\n${section.body}`;
}

/**
 * Computes the net-new context delta between a pre-warmed ticket's startup briefing
 * and the latest context available at activation time, returning `session.thinking.append`
 * events ready to send right after `session.started`.
 */
export function computeBriefingDelta(
  warmedBriefing: InstantConnectBriefingInput | undefined,
  currentBriefing: InstantConnectBriefingInput | undefined,
  options: ComputeBriefingDeltaOptions = {},
): BriefingDeltaResult {
  if (currentBriefing === undefined) {
    return { hasDelta: false, deltaText: "", events: [], truncated: false };
  }

  const header = options.header?.trim();
  const rawMaxChars =
    typeof options.maxCharsPerEvent === "number" && Number.isFinite(options.maxCharsPerEvent)
      ? Math.floor(options.maxCharsPerEvent)
      : MAX_INSTANT_CONNECT_THINKING_APPEND_CHARS;
  const maxCharsPerEvent = Math.max(
    64,
    Math.min(MAX_INSTANT_CONNECT_THINKING_APPEND_CHARS, rawMaxChars),
  );
  const hasCap =
    typeof options.maxEvents === "number" &&
    Number.isFinite(options.maxEvents) &&
    options.maxEvents >= 1;
  const maxEventsCap = hasCap ? Math.floor(options.maxEvents!) : undefined;
  const eventIdFactory =
    options.eventIdFactory ?? (() => `instant_briefing_${crypto.randomUUID()}`);

  if (isStructuredSections(currentBriefing)) {
    const priorityOrder = options.sectionPriority ?? DEFAULT_INSTANT_CONNECT_SECTION_PRIORITY;
    const keepTailSet = new Set(
      options.keepTailSections ?? DEFAULT_INSTANT_CONNECT_KEEP_TAIL_SECTIONS,
    );
    const rawKeys = new Set<string>([
      ...(warmedBriefing !== undefined && isStructuredSections(warmedBriefing)
        ? Object.keys(warmedBriefing.sections)
        : []),
      ...Object.keys(currentBriefing.sections),
    ]);
    const orderedKeys: string[] = [];
    for (const key of priorityOrder) {
      if (rawKeys.has(key)) {
        orderedKeys.push(key);
        rawKeys.delete(key);
      }
    }
    for (const key of rawKeys) {
      orderedKeys.push(key);
    }

    const changedSections: Array<{ key: string; body: string; keepTail: boolean }> = [];
    const warmedIsEmpty =
      warmedBriefing === undefined ||
      (typeof warmedBriefing === "string" && normalizeBriefingText(warmedBriefing).length === 0);

    if (warmedIsEmpty) {
      for (const key of orderedKeys) {
        const next = normalizeBriefingText(currentBriefing.sections[key] ?? "");
        if (!next) continue;
        changedSections.push({ key, body: next, keepTail: keepTailSet.has(key) });
      }
    } else if (isStructuredSections(warmedBriefing)) {
      for (const key of orderedKeys) {
        const prev = normalizeBriefingText(warmedBriefing.sections[key] ?? "");
        const next = normalizeBriefingText(currentBriefing.sections[key] ?? "");
        if (prev === next) continue;
        if (!next) {
          changedSections.push({ key, body: "(cleared)", keepTail: false });
          continue;
        }
        const sectionDelta = diffTextLines(prev, next);
        changedSections.push({
          key,
          body: sectionDelta || next,
          keepTail: keepTailSet.has(key),
        });
      }
    } else {
      const warmedCounts = new Map<string, number>();
      for (const line of briefingToLines(warmedBriefing)) {
        warmedCounts.set(line, (warmedCounts.get(line) ?? 0) + 1);
      }
      for (const key of orderedKeys) {
        const next = normalizeBriefingText(currentBriefing.sections[key] ?? "");
        if (!next) continue;
        const headerLine = `${key}:`;
        const headerCount = warmedCounts.get(headerLine) ?? 0;
        if (headerCount > 0) warmedCounts.set(headerLine, headerCount - 1);
        const added: string[] = [];
        for (const line of normalizeLines([next])) {
          const remaining = warmedCounts.get(line) ?? 0;
          if (remaining > 0) {
            warmedCounts.set(line, remaining - 1);
          } else {
            added.push(line);
          }
        }
        if (added.length > 0) {
          changedSections.push({
            key,
            body: added.join("\n"),
            keepTail: keepTailSet.has(key),
          });
        }
      }
    }

    if (changedSections.length === 0) {
      return { hasDelta: false, deltaText: "", events: [], truncated: false };
    }

    const lastRequired = changedSections.findLastIndex(
      ({ key }) => key === "Active tasks" || key === "Recent dialogue",
    );
    const formatDelta = (sections: typeof changedSections) => {
      const body = sections.map(formatBriefingSection).join("\n\n").trim();
      return header ? `${header}\n${body}` : body;
    };
    const fullDelta = formatDelta(changedSections);
    const allChunks = chunkTextForAppend(fullDelta, maxCharsPerEvent);

    let cappedChunks = allChunks;
    let truncated = false;

    if (maxEventsCap !== undefined && allChunks.length > maxEventsCap) {
      truncated = true;
      let assembled = header ? header : "";
      let packedChunks: string[] = [];
      const appendBlock = (base: string, block: string): string => {
        if (!base) return block;
        if (header && base === header) return `${base}\n${block}`;
        return `${base}\n\n${block}`;
      };

      for (const section of changedSections) {
        const formatted = formatBriefingSection(section);
        const candidate = appendBlock(assembled, formatted);
        const candidateChunks = chunkTextForAppend(candidate, maxCharsPerEvent);
        if (candidateChunks.length <= maxEventsCap) {
          assembled = candidate;
          packedChunks = candidateChunks;
          continue;
        }

        if (section.keepTail && section.body !== "(cleared)") {
          const lines = normalizeLines([section.body]);
          let bestText: string | undefined;
          let bestChunks: string[] | undefined;
          let lo = 0;
          let hi = lines.length - 1;
          while (lo <= hi) {
            const mid = Math.floor((lo + hi) / 2);
            const suffix = lines.slice(mid).join("\n");
            const nextCandidate = appendBlock(assembled, `${section.key}:\n${suffix}`);
            const nextChunks = chunkTextForAppend(nextCandidate, maxCharsPerEvent);
            if (nextChunks.length <= maxEventsCap) {
              bestText = nextCandidate;
              bestChunks = nextChunks;
              hi = mid - 1;
            } else {
              lo = mid + 1;
            }
          }
          if (bestText !== undefined && bestChunks !== undefined) {
            assembled = bestText;
            packedChunks = bestChunks;
          } else if (lines.length > 0 && packedChunks.length < maxEventsCap) {
            const newestLine = lines[lines.length - 1]!;
            const prefix = appendBlock(assembled, `${section.key}:\n`);
            const maxTry = Math.min(
              newestLine.length,
              (maxEventsCap - packedChunks.length + 1) * maxCharsPerEvent,
            );
            let tailLo = 1;
            let tailHi = maxTry;
            let bestTailText: string | undefined;
            let bestTailChunks: string[] | undefined;
            while (tailLo <= tailHi) {
              const mid = Math.floor((tailLo + tailHi) / 2);
              let tailSlice = newestLine.slice(-mid).trim();
              if (tailSlice.length > 0) {
                const firstCodeUnit = tailSlice.charCodeAt(0);
                if (firstCodeUnit >= 0xdc00 && firstCodeUnit <= 0xdfff) {
                  tailSlice = tailSlice.slice(1);
                }
              }
              const tailCandidate = tailSlice.length > 0 ? `${prefix}${tailSlice}` : prefix;
              const tailChunks = chunkTextForAppend(tailCandidate, maxCharsPerEvent);
              if (tailChunks.length <= maxEventsCap) {
                if (tailSlice.length > 0) {
                  bestTailText = tailCandidate;
                  bestTailChunks = tailChunks;
                }
                tailLo = mid + 1;
              } else {
                tailHi = mid - 1;
              }
            }
            if (bestTailText !== undefined && bestTailChunks !== undefined) {
              assembled = bestTailText;
              packedChunks = bestTailChunks;
            }
          }
          break;
        }

        packedChunks = candidateChunks.slice(0, maxEventsCap);
        break;
      }

      cappedChunks = packedChunks.length > 0 ? packedChunks : allChunks.slice(0, maxEventsCap);
    }

    const events: InstantConnectThinkingAppendEvent[] = cappedChunks.map((content, index) => ({
      type: "session.thinking.append",
      event_id: eventIdFactory(index),
      delegation_id: null,
      content,
    }));

    return {
      hasDelta: events.length > 0,
      deltaText: fullDelta,
      ...(lastRequired >= 0 && {
        requiredPrefix: formatDelta(changedSections.slice(0, lastRequired + 1)),
      }),
      events,
      truncated,
    };
  }

  let bodyDelta = "";
  if (warmedBriefing === undefined) {
    bodyDelta =
      typeof currentBriefing === "string"
        ? normalizeBriefingText(currentBriefing)
        : briefingToLines(currentBriefing).join("\n").trim();
  } else if (typeof warmedBriefing === "string" && typeof currentBriefing === "string") {
    bodyDelta = diffTextLines(warmedBriefing, currentBriefing);
  } else {
    bodyDelta = diffTextLines(
      briefingToLines(warmedBriefing).join("\n"),
      briefingToLines(currentBriefing).join("\n"),
    );
  }

  if (!bodyDelta) {
    return { hasDelta: false, deltaText: "", events: [], truncated: false };
  }

  const fullDelta = header ? `${header}\n${bodyDelta}` : bodyDelta;
  const allChunks = chunkTextForAppend(fullDelta, maxCharsPerEvent);
  const cappedChunks = maxEventsCap !== undefined ? allChunks.slice(0, maxEventsCap) : allChunks;
  const truncated = cappedChunks.length < allChunks.length;

  const events: InstantConnectThinkingAppendEvent[] = cappedChunks.map((content, index) => ({
    type: "session.thinking.append",
    event_id: eventIdFactory(index),
    delegation_id: null,
    content,
  }));

  return {
    hasDelta: events.length > 0,
    deltaText: fullDelta,
    events,
    truncated,
  };
}

/**
 * Produces the post-activation sideband attachment URL and any `session.thinking.append`
 * briefing delta events to emit right after `session.started`.
 */
export function createInstantConnectActivationHandoff(
  input: InstantConnectActivationHandoffInput,
): InstantConnectActivationHandoff {
  const startedSession =
    input.startedEvent !== undefined
      ? (extractInstantConnectStartedSession(input.startedEvent) ?? undefined)
      : undefined;
  const providerSessionId =
    input.providerSessionId?.trim() || startedSession?.providerSessionId || "";
  if (!providerSessionId) {
    throw new InstantConnectError(
      "Activation handoff requires a providerSessionId or valid session.started event",
      {
        code: "invalid_input",
        retryable: false,
        endpoint: "/v1/live/sessions/{session_id}/attach",
      },
    );
  }

  const sidebandUrl = buildInstantConnectSidebandUrl(providerSessionId, input.baseUrl);
  const briefingDelta = computeBriefingDelta(
    input.warmedBriefing,
    input.currentBriefing,
    input.deltaOptions,
  );

  return {
    providerSessionId,
    ...(startedSession ? { startedSession } : {}),
    sidebandUrl,
    briefingDelta,
    postStartEvents: briefingDelta.events,
  };
}
