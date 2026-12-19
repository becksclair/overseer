import type { OPENAI_WEBRTC_DATA_CHANNEL_ID, OpenAiSpeechEagerness } from "@overseer/protocol";
import { LiveSessionRateLimit } from "./live-session-rate-limit.ts";
import {
  OPENAI_INSTANT_CONNECT_DEFAULT_BASE_URL,
  buildInstantConnectSidebandUrl,
  isValidWebRtcSdp,
  sanitizeInstantConnectDetail,
  type InstantConnectFetcher,
} from "./instant-connect.ts";

export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
export const OPENAI_LIVE_FORK_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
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

export interface OpenAiLiveForkDataChannelConfig {
  allowed_client_events?: readonly string[];
  allowed_server_events?: readonly string[];
}

export interface OpenAiLiveForkClientConfig {
  data_channel?: OpenAiLiveForkDataChannelConfig;
}

/**
 * Official `session` override fields supported by `POST /v1/live/sessions/{id}/fork`.
 * Model, voice, instructions, speech_eagerness, wake_policy, idle_timeout_s, and
 * include_input_audio are inherited from the stored source session and cannot be overridden on fork.
 */
export interface OpenAiLiveForkSessionOverrides {
  store?: boolean;
  client?: OpenAiLiveForkClientConfig;
  delegation?: {
    type: "responses";
    acknowledgement_delay_ms?: number;
    responses?: Record<string, unknown>;
  };
}

export interface LiveForkRequestInput extends OpenAiLiveForkSessionOverrides {
  sourceProviderSessionId: string;
  sdp: string;
  dcid?: typeof OPENAI_WEBRTC_DATA_CHANNEL_ID | number;
  /** Optional nested official session overrides (`store`, `client`, `delegation`). */
  session?: OpenAiLiveForkSessionOverrides;
  signal?: AbortSignal;
  /** Allow an in-progress 201 body to finish after cancellation for orphan cleanup. */
  answerDrainMs?: number;
  /** Reports the distinct child before cancellation or transport validation can reject it. */
  onChildSessionId?: (id: string) => void;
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

export type ForkIneligibilityReason =
  | "missing_source_session"
  | "invalid_source_session_id"
  | "store_disabled"
  | "zdr_ineligible"
  | "external_phone_disallowed"
  | "unfinalized"
  | "missing_completed_timestamp"
  | "expired_retention"
  | "window_expired"
  | "chain_depth_exceeded"
  | "persona_changed"
  | "policy_changed"
  | "permissions_changed"
  | "config_drifted";

export interface ForkSessionConfigFingerprint {
  /** Identity / persona identifier (e.g. `"kate"`). */
  personaId?: string | null;
  /** Persona revision / prompt version identifier. */
  personaRevision?: string | null;
  /** Model identifier (e.g. `"gpt-live-1.2"`). */
  model?: string | null;
  /** Voice identifier or preset name. */
  voice?: string | null;
  /** Turn-taking pacing setting (`low` | `medium` | `high`). */
  speechEagerness?: OpenAiSpeechEagerness | null;
  /** Instructions revision / hash. */
  instructionsRevision?: string | null;
  /** Policy revision / hash. */
  policyRevision?: string | null;
  /** Trust tier (e.g. `"owner"`, `"external_phone"`). */
  trustTier?: string | null;
  /** Effective permission scope / capability fingerprint. */
  permissions?: string | readonly string[] | null;
}

export interface ForkEligibilityInput {
  sourceProviderSessionId?: string | null;
  /** Whether the source session was created with `store: true`. */
  storeEnabled?: boolean;
  /** Whether Zero Data Retention (ZDR) is active (disallows stored session forks). */
  zdrEnabled?: boolean;
  /** Whether this is an external phone session (disallowed unless `allowExternalPhone: true`). */
  isExternalPhone?: boolean;
  /** Explicit opt-in required before forking an external phone session. */
  allowExternalPhone?: boolean;
  /** Lifecycle status of the source session; must be `"completed"` (finalized). */
  sourceStatus?: string | null;
  /** Timestamp (ms since epoch) when the source session finalized/completed. */
  completedAtMs?: number | null;
  /** Current wall-clock timestamp in ms (defaults to `Date.now()`). */
  nowMs?: number;
  /** Maximum OpenAI stored-session retention age in ms (defaults to 30 days). */
  retentionMaxAgeMs?: number;
  /** Optional shorter drop-recovery window in ms (enforces bounded drop-recovery window & chain depth). */
  maxAgeMs?: number;
  /** Existing fork depth of `sourceProviderSessionId` (`0` for an original session). */
  chainDepth?: number;
  /** Maximum allowed fork chain depth (defaults to `DEFAULT_DROP_RECOVERY_MAX_CHAIN_DEPTH` = 3). */
  maxChainDepth?: number;
  /** Stored source session config/persona/policy/permissions fingerprint. */
  sourceConfig?: ForkSessionConfigFingerprint;
  /** Desired new session config/persona/policy/permissions fingerprint. */
  desiredConfig?: ForkSessionConfigFingerprint;
}

export type ForkEligibilityDecision =
  | { allow: true; ageMs: number; nextChainDepth: number }
  | { allow: false; reason: ForkIneligibilityReason; detail?: string };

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

function normalizeOptionalString(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizePermissionsFingerprint(
  value: string | readonly string[] | null | undefined,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    return normalizeOptionalString(value);
  }
  const normalized = [
    ...new Set(value.map((item) => item.trim()).filter((item) => item.length > 0)),
  ].toSorted();
  return normalized.length > 0 ? normalized.join(",") : undefined;
}

/**
 * Evaluates whether a stored GPT-Live session is eligible to be forked via
 * `POST /v1/live/sessions/{id}/fork`. Because forked sessions inherit the source session's
 * model, voice, instructions, pacing, persona, and policy, any drift or policy/storage
 * mismatch returns `{ allow: false, reason }` so callers fall back to fresh/warm startup
 * plus local context pointers.
 */
export function evaluateForkEligibility(input: ForkEligibilityInput): ForkEligibilityDecision {
  if (!input.sourceProviderSessionId || !input.sourceProviderSessionId.trim()) {
    return { allow: false, reason: "missing_source_session" };
  }
  if (!SESSION_ID_PATTERN.test(input.sourceProviderSessionId)) {
    return { allow: false, reason: "invalid_source_session_id" };
  }
  if (input.zdrEnabled === true) {
    return { allow: false, reason: "zdr_ineligible" };
  }
  if (input.storeEnabled !== true) {
    return { allow: false, reason: "store_disabled" };
  }

  const isExternalPhone =
    input.isExternalPhone === true ||
    normalizeOptionalString(input.sourceConfig?.trustTier) === "external_phone" ||
    normalizeOptionalString(input.desiredConfig?.trustTier) === "external_phone";
  if (isExternalPhone && input.allowExternalPhone !== true) {
    return { allow: false, reason: "external_phone_disallowed" };
  }

  if (normalizeOptionalString(input.sourceStatus) !== "completed") {
    return { allow: false, reason: "unfinalized" };
  }
  if (
    typeof input.completedAtMs !== "number" ||
    !Number.isFinite(input.completedAtMs) ||
    input.completedAtMs <= 0
  ) {
    return { allow: false, reason: "missing_completed_timestamp" };
  }

  const nowMs = input.nowMs ?? Date.now();
  const retentionMaxAgeMs = input.retentionMaxAgeMs ?? OPENAI_LIVE_FORK_RETENTION_MS;
  if (
    !Number.isFinite(nowMs) ||
    nowMs <= 0 ||
    !Number.isFinite(retentionMaxAgeMs) ||
    retentionMaxAgeMs < 0
  ) {
    return { allow: false, reason: "expired_retention" };
  }
  if (input.completedAtMs > nowMs + 60_000) {
    return { allow: false, reason: "expired_retention" };
  }

  const ageMs = Math.max(0, nowMs - input.completedAtMs);
  if (ageMs > retentionMaxAgeMs) {
    return { allow: false, reason: "expired_retention" };
  }

  const maxChainDepth = input.maxChainDepth ?? DEFAULT_DROP_RECOVERY_MAX_CHAIN_DEPTH;
  const chainDepth = input.chainDepth ?? 0;

  if (input.maxAgeMs !== undefined) {
    const dropCheck = evaluateDropRecoveryFork({
      sourceProviderSessionId: input.sourceProviderSessionId,
      closedAtMs: input.completedAtMs,
      nowMs,
      chainDepth,
      storeEnabled: input.storeEnabled,
      maxAgeMs: input.maxAgeMs,
      maxChainDepth,
    });
    if (!dropCheck.allow) {
      return {
        allow: false,
        reason:
          dropCheck.reason === "missing_closed_timestamp"
            ? "missing_completed_timestamp"
            : dropCheck.reason,
      };
    }
  } else if (
    !Number.isInteger(chainDepth) ||
    chainDepth < 0 ||
    !Number.isInteger(maxChainDepth) ||
    maxChainDepth < 1 ||
    chainDepth >= maxChainDepth
  ) {
    return { allow: false, reason: "chain_depth_exceeded" };
  }

  const hasSource = input.sourceConfig !== undefined;
  const hasDesired = input.desiredConfig !== undefined;
  if (hasSource !== hasDesired) {
    return {
      allow: false,
      reason: "config_drifted",
      detail: "Both sourceConfig and desiredConfig are required to verify config parity.",
    };
  }

  if (input.sourceConfig && input.desiredConfig) {
    const src = input.sourceConfig;
    const dst = input.desiredConfig;

    if (
      normalizeOptionalString(src.personaId) !== normalizeOptionalString(dst.personaId) ||
      normalizeOptionalString(src.personaRevision) !== normalizeOptionalString(dst.personaRevision)
    ) {
      return {
        allow: false,
        reason: "persona_changed",
        detail: "Persona identity or revision differs from the stored source session.",
      };
    }

    if (
      normalizeOptionalString(src.instructionsRevision) !==
        normalizeOptionalString(dst.instructionsRevision) ||
      normalizeOptionalString(src.policyRevision) !== normalizeOptionalString(dst.policyRevision)
    ) {
      return {
        allow: false,
        reason: "policy_changed",
        detail: "Instructions or policy revision differs from the stored source session.",
      };
    }

    if (
      normalizeOptionalString(src.trustTier) !== normalizeOptionalString(dst.trustTier) ||
      normalizePermissionsFingerprint(src.permissions) !==
        normalizePermissionsFingerprint(dst.permissions)
    ) {
      return {
        allow: false,
        reason: "permissions_changed",
        detail: "Trust tier or permission scope differs from the stored source session.",
      };
    }

    if (
      normalizeOptionalString(src.model) !== normalizeOptionalString(dst.model) ||
      normalizeOptionalString(src.voice) !== normalizeOptionalString(dst.voice) ||
      normalizeOptionalString(src.speechEagerness) !== normalizeOptionalString(dst.speechEagerness)
    ) {
      return {
        allow: false,
        reason: "config_drifted",
        detail: "Model, voice, or speech_eagerness differs from the stored source session.",
      };
    }
  }

  return {
    allow: true,
    ageMs,
    nextChainDepth: chainDepth + 1,
  };
}

function isStringArray(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.trim().length > 0)
  );
}

function sanitizeForkClientConfig(client: unknown, endpoint: string): OpenAiLiveForkClientConfig {
  if (!isRecord(client)) {
    throw new LiveForkError("Live fork client override must be an object", {
      code: "invalid_input",
      fallbackReason: "unsupported",
      retryable: false,
      endpoint,
    });
  }
  const out: OpenAiLiveForkClientConfig = {};
  if (client.data_channel !== undefined) {
    if (!isRecord(client.data_channel)) {
      throw new LiveForkError("Live fork client.data_channel override must be an object", {
        code: "invalid_input",
        fallbackReason: "unsupported",
        retryable: false,
        endpoint,
      });
    }
    const dc: OpenAiLiveForkDataChannelConfig = {};
    if (client.data_channel.allowed_client_events !== undefined) {
      if (!isStringArray(client.data_channel.allowed_client_events)) {
        throw new LiveForkError(
          "Live fork client.data_channel.allowed_client_events must be an array of non-empty strings",
          {
            code: "invalid_input",
            fallbackReason: "unsupported",
            retryable: false,
            endpoint,
          },
        );
      }
      dc.allowed_client_events = [...client.data_channel.allowed_client_events];
    }
    if (client.data_channel.allowed_server_events !== undefined) {
      if (!isStringArray(client.data_channel.allowed_server_events)) {
        throw new LiveForkError(
          "Live fork client.data_channel.allowed_server_events must be an array of non-empty strings",
          {
            code: "invalid_input",
            fallbackReason: "unsupported",
            retryable: false,
            endpoint,
          },
        );
      }
      dc.allowed_server_events = [...client.data_channel.allowed_server_events];
    }
    out.data_channel = dc;
  }
  return out;
}

function buildForkRequestBody(
  input: LiveForkRequestInput,
  endpoint: string,
): Record<string, unknown> {
  const overrides = input.session;
  if (overrides !== undefined && !isRecord(overrides)) {
    throw new LiveForkError("Live fork session overrides must be an object", {
      code: "invalid_input",
      fallbackReason: "unsupported",
      retryable: false,
      endpoint,
    });
  }

  const store = overrides?.store !== undefined ? overrides.store : input.store;
  const client = overrides?.client !== undefined ? overrides.client : input.client;
  const delegation = overrides?.delegation !== undefined ? overrides.delegation : input.delegation;

  // Strictly serialize ONLY official POST /v1/live/sessions/{id}/fork overrides:
  // `store`, `client`, and `delegation`.
  const session: Record<string, unknown> = {};
  if (store !== undefined) {
    if (typeof store !== "boolean") {
      throw new LiveForkError("Live fork store override must be a boolean", {
        code: "invalid_input",
        fallbackReason: "unsupported",
        retryable: false,
        endpoint,
      });
    }
    session.store = store;
  }
  if (client !== undefined) {
    session.client = sanitizeForkClientConfig(client, endpoint);
  }
  if (delegation !== undefined) {
    if (!isRecord(delegation) || delegation.type !== "responses") {
      throw new LiveForkError("Live fork delegation updates require a Responses backend", {
        code: "invalid_input",
        fallbackReason: "unsupported",
        retryable: false,
        endpoint,
      });
    }
    session.delegation = delegation;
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
    signal?: AbortSignal;
    onChildSessionId?: (id: string) => void;
  },
): LiveForkSessionResult {
  // Accept a flat session or a nested one, never an envelope ID in place of a nested ID.
  const sessionObj = isRecord(raw) && raw.session !== undefined ? raw.session : raw;
  const id = isRecord(sessionObj) ? sessionObj.id : undefined;
  const child = isValidLiveSessionId(id) && id !== options.sourceProviderSessionId;
  if (child) options.onChildSessionId?.(id);
  if (options.signal?.aborted) {
    throw new LiveForkError("Live fork request aborted", {
      code: "aborted",
      fallbackReason: "transient_http",
      retryable: false,
      endpoint: options.endpoint,
    });
  }
  if (!child || !isRecord(raw) || !isRecord(sessionObj)) {
    throw new LiveForkError("Live fork response missing valid child session id", {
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
    if (input.dcid !== undefined && (!Number.isSafeInteger(input.dcid) || input.dcid < 0)) {
      throw new LiveForkError("Live fork dcid must be a non-negative integer", {
        code: "invalid_input",
        fallbackReason: "unsupported",
        retryable: false,
        endpoint,
      });
    }

    const body = JSON.stringify(buildForkRequestBody(input, endpoint));
    const { signal, answerDrainMs = 0 } = input;
    const transport = new AbortController();
    let readingAnswer = false;
    let drainTimeout: ReturnType<typeof setTimeout> | undefined;
    const abort = () => {
      if (readingAnswer && answerDrainMs > 0)
        drainTimeout = setTimeout(() => transport.abort(signal?.reason), answerDrainMs);
      else transport.abort(signal?.reason);
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    let parsed: unknown;
    try {
      const response = await this.#performRequest(endpoint, {
        method: "POST",
        headers: this.#authHeaders(true),
        body,
        signal: transport.signal,
      });
      if (response.status !== 201) {
        throw await this.#httpError(response, endpoint, signal);
      }
      readingAnswer = true;
      parsed = await this.#parseJson(response, endpoint, signal);
    } finally {
      clearTimeout(drainTimeout);
      signal?.removeEventListener("abort", abort);
    }
    return parseForkResponsePayload(parsed, {
      sourceProviderSessionId: rawSourceId,
      endpoint,
      baseUrl: this.#baseUrl,
      dcid: input.dcid,
      signal,
      onChildSessionId: input.onChildSessionId,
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
      return await response.json();
    } catch (error) {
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
    if (response.status === 429) {
      // Apply the same creation cooldown as a fresh offer. Do not wait for
      // (or include) a response body that may echo the private offer.
      void response.body?.cancel().catch(() => {});
      return new LiveForkError("Live fork HTTP 429", {
        code: "http_error",
        status: 429,
        endpoint,
        retryable: true,
        fallbackReason: "transient_http",
        cause: new LiveSessionRateLimit(response.headers.get("retry-after")),
      });
    }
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
