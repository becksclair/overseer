import {
  CALL_CONNECT_SURFACES,
  callConnectLatencySampleSchema,
  compareCallConnectLatency,
  summarizeCallConnectLatency,
  summarizeCallConnectLatencyBySurface,
  type CallConnectLatencyComparison,
  type CallConnectLatencyFilter,
  type CallConnectLatencySample,
  type CallConnectLatencySummary,
  type CallConnectMode,
  type CallConnectSurface,
} from "@overseer/protocol";

export const DEFAULT_INSTANT_CONNECT_REFRESH_RATIO = 0.8 as const;
export const DEFAULT_INSTANT_CONNECT_EXPIRY_SAFETY_MARGIN_MS = 30_000 as const;
export const DEFAULT_INSTANT_CONNECT_MIN_REFRESH_DELAY_MS = 1_000 as const;
export const DEFAULT_INSTANT_CONNECT_BASE_BACKOFF_MS = 5_000 as const;
export const DEFAULT_INSTANT_CONNECT_MAX_BACKOFF_MS = 300_000 as const;
export const DEFAULT_INSTANT_CONNECT_MAX_REFRESH_RETRIES = 5 as const;
export const DEFAULT_INSTANT_CONNECT_MAX_CACHED_SESSIONS = 32 as const;
export const DEFAULT_INSTANT_CONNECT_MAX_SLOTS = 32 as const;
export const DEFAULT_INSTANT_CONNECT_MAX_SLOTS_PER_SESSION = 8 as const;
export const DEFAULT_INSTANT_CONNECT_MAX_REVOKE_RETRIES = 3 as const;
export const DEFAULT_INSTANT_CONNECT_MAX_UNCONFIRMED_REVOCATIONS = 256 as const;
export const DEFAULT_INSTANT_CONNECT_PRINCIPAL_KEY = "admin" as const;
export const DEFAULT_LATENCY_RING_CAPACITY_PER_SURFACE = 200 as const;
const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;

export type InstantConnectMediaProfile = "video" | "audio";

export interface InstantConnectSlotDescriptor {
  sessionId: string;
  principalKey?: string;
  surface: CallConnectSurface;
  mediaProfile?: InstantConnectMediaProfile;
}

export function normalizeInstantConnectPrincipalKey(principalKey?: string): string {
  const trimmed = principalKey?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_INSTANT_CONNECT_PRINCIPAL_KEY;
}

export function resolveInstantConnectMediaProfile(input: {
  surface: CallConnectSurface;
  audioOnly?: boolean;
  videoEnabled?: boolean;
}): InstantConnectMediaProfile {
  if (input.surface === "watch" || input.audioOnly === true) return "audio";
  if (input.videoEnabled === true) return "video";
  if (input.videoEnabled === false) return "audio";
  return input.surface === "desktop" ? "video" : "audio";
}

export function buildInstantConnectSlotKey(input: InstantConnectSlotDescriptor): string {
  const sessionId = input.sessionId.trim();
  const principalKey = normalizeInstantConnectPrincipalKey(input.principalKey);
  const surface = input.surface;
  const mediaProfile: InstantConnectMediaProfile =
    input.mediaProfile ?? resolveInstantConnectMediaProfile({ surface });
  return JSON.stringify([sessionId, principalKey, surface, mediaProfile]);
}

/** Structural view of `InstantConnectTicket` from `@overseer/provider-openai`. */
export interface ManagedInstantConnectTicket {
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

export interface ManagedInstantConnectCreateInput {
  sdp: string;
  dcid?: number;
  session?: Record<string, unknown> & { model: string };
  app?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface ManagedInstantConnectRefreshInput {
  ticketId: string;
  sdp: string;
  dcid?: number;
  session?: Record<string, unknown> & { model: string };
  app?: Record<string, unknown>;
  existingTicket?: Pick<
    ManagedInstantConnectTicket,
    "id" | "answerSdp" | "createdAtMs" | "dcid" | "startupMode"
  >;
  signal?: AbortSignal;
}

export type ManagedInstantConnectRefreshResult =
  | {
      outcome: "extended";
      status: 200;
      ticket: ManagedInstantConnectTicket;
    }
  | {
      outcome: "replaced";
      status: 201;
      previousTicketId: string;
      ticket: ManagedInstantConnectTicket;
    };

export interface ManagedInstantConnectRevokeResult {
  ticketId: string;
  revoked: boolean;
  confirmedAtProvider?: boolean;
  unsupportedByProvider?: boolean;
  alreadyGone: boolean;
  status: number;
  retryable?: boolean;
  error?: string;
}

/**
 * Structural client interface compatible with `OpenAiInstantConnectClient`
 * (`packages/provider-openai/src/instant-connect.ts`).
 */
export interface InstantConnectClientLike {
  createTicket(input: ManagedInstantConnectCreateInput): Promise<ManagedInstantConnectTicket>;
  refreshTicket(
    input: ManagedInstantConnectRefreshInput,
  ): Promise<ManagedInstantConnectRefreshResult>;
  revokeTicket(
    ticketId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ManagedInstantConnectRevokeResult>;
}

export type InstantConnectInvalidationReason =
  | "settings_changed"
  | "persona_changed"
  | "session_reset"
  | "phone_auth_changed"
  | "superseded"
  | "config_mismatch"
  | "expired"
  | "refresh_failed"
  | "evicted"
  | "shutdown"
  | "manual";

export type InstantConnectFallbackReason =
  | InstantConnectInvalidationReason
  | "not_warmed"
  | "already_consumed"
  | "refresh_in_flight"
  | "disposed";

export interface InstantConnectTimerHandle {
  unref?: () => void;
}

export interface WarmSessionTicketInput {
  sessionId: string;
  principalKey?: string;
  surface: CallConnectSurface;
  mediaProfile?: InstantConnectMediaProfile;
  sdp: string;
  dcid?: number;
  session?: Record<string, unknown> & { model: string };
  app?: Record<string, unknown>;
  /** Opaque hash/version of effective persona + settings + media state. */
  configFingerprint?: string;
  /** Cached startup briefing baked into the ticket's instructions/input for delta computation. */
  warmedBriefing?: string;
  signal?: AbortSignal;
}

export interface PeekTicketSelector {
  ticketId?: string;
  principalKey?: string;
  surface?: CallConnectSurface;
  mediaProfile?: InstantConnectMediaProfile;
}

export interface ConsumeTicketOptions {
  ticketId?: string;
  principalKey?: string;
  mediaProfile?: InstantConnectMediaProfile;
  expectedSurface?: CallConnectSurface;
  expectedDcid?: number;
  expectedConfigFingerprint?: string;
}

export type ConsumeTicketResult =
  | {
      ok: true;
      connectMode: "instant_connect";
      ticket: ManagedInstantConnectTicket;
      surface: CallConnectSurface;
      principalKey: string;
      mediaProfile: InstantConnectMediaProfile;
      slotKey: string;
      configFingerprint?: string;
      warmedBriefing?: string;
      ticketAgeMs: number;
      refreshedCount: number;
    }
  | {
      ok: false;
      connectMode: "instant_connect_fallback";
      fallbackReason: InstantConnectFallbackReason;
      ticketId?: string;
    };

export interface CachedTicketSnapshot {
  sessionId: string;
  slotKey: string;
  principalKey: string;
  ticketId: string;
  surface: CallConnectSurface;
  mediaProfile: InstantConnectMediaProfile;
  expiresAtMs: number;
  createdAtMs: number;
  refreshedAtMs: number;
  refreshedCount: number;
  consecutiveRefreshFailures: number;
  configFingerprint?: string;
  dcid?: number;
}

export interface UnconfirmedRevocationRecord {
  ticketId: string;
  sessionId: string;
  principalKey: string;
  surface: CallConnectSurface;
  reason: InstantConnectInvalidationReason;
  status?: number;
  unsupportedByProvider: boolean;
  retryable: boolean;
  attempts: number;
  expiresAtMs: number;
  lastAttemptAtMs: number;
  error?: string;
}

export interface TicketInvalidationOutcome {
  ticketId: string;
  sessionId: string;
  principalKey: string;
  surface: CallConnectSurface;
  mediaProfile: InstantConnectMediaProfile;
  invalidatedLocally: true;
  revokedAtProvider: boolean;
  unsupportedByProvider: boolean;
  alreadyGone: boolean;
  status?: number;
  retryable?: boolean;
  error?: string;
}

export interface InstantConnectDiagnostics {
  activeTicketCount: number;
  activeTickets: CachedTicketSnapshot[];
  unconfirmedRevocationCount: number;
  unconfirmedRevocations: UnconfirmedRevocationRecord[];
  disposed: boolean;
}

export interface InstantConnectManagerOptions {
  client: InstantConnectClientLike;
  /** Fraction of remaining TTL at which proactive refresh fires (default 0.8 = 4h for 5h TTL). */
  refreshRatio?: number;
  /** Minimum margin before `expiresAtMs` where a ticket is treated as expired (default 30s). */
  expirySafetyMarginMs?: number;
  minRefreshDelayMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxRefreshRetries?: number;
  /** Legacy alias for global slot cap (`maxCachedSlots`). */
  maxCachedSessions?: number;
  maxCachedSlots?: number;
  maxSlotsPerSession?: number;
  maxRevokeRetries?: number;
  maxUnconfirmedRevocations?: number;
  latencyCapacityPerSurface?: number;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => InstantConnectTimerHandle;
  clearTimer?: (handle: InstantConnectTimerHandle) => void;
  /** Optional provider for a fresh SDP/session payload during background refresh. */
  resolveRefreshInput?: (context: {
    sessionId: string;
    principalKey: string;
    surface: CallConnectSurface;
    mediaProfile: InstantConnectMediaProfile;
    ticket: ManagedInstantConnectTicket;
  }) =>
    | Promise<{
        sdp?: string;
        session?: Record<string, unknown> & { model: string };
        app?: Record<string, unknown>;
        configFingerprint?: string;
        warmedBriefing?: string;
      } | null>
    | {
        sdp?: string;
        session?: Record<string, unknown> & { model: string };
        app?: Record<string, unknown>;
        configFingerprint?: string;
        warmedBriefing?: string;
      }
    | null;
  onTicketReplaced?: (event: {
    sessionId: string;
    principalKey: string;
    surface: CallConnectSurface;
    mediaProfile: InstantConnectMediaProfile;
    slotKey: string;
    previousTicketId: string;
    ticket: ManagedInstantConnectTicket;
  }) => void;
  onTicketInvalidated?: (event: {
    sessionId: string;
    principalKey: string;
    surface: CallConnectSurface;
    mediaProfile: InstantConnectMediaProfile;
    slotKey: string;
    ticketId: string;
    reason: InstantConnectInvalidationReason;
  }) => void;
  onBackgroundError?: (event: {
    sessionId: string;
    operation: "refresh" | "revoke";
    retryable: boolean;
    attempt: number;
    message: string;
  }) => void;
}

export interface BeforeAfterLatencyReport {
  surface?: CallConnectSurface;
  direct: CallConnectLatencySummary;
  instantConnect: CallConnectLatencySummary;
  fallbackCount: number;
  instantAttemptCount: number;
  fallbackRatePct: number | null;
  comparison: CallConnectLatencyComparison;
}

/**
 * Bounded in-memory ring buffer per `CallConnectSurface` for tracking tap-to-audio
 * latency across `direct`, `instant_connect`, and `instant_connect_fallback` calls.
 */
export class CallConnectLatencyStore {
  readonly #capacityPerSurface: number;
  readonly #rings: Record<CallConnectSurface, CallConnectLatencySample[]>;

  constructor(capacityPerSurface: number = DEFAULT_LATENCY_RING_CAPACITY_PER_SURFACE) {
    if (!Number.isInteger(capacityPerSurface) || capacityPerSurface < 1) {
      throw new RangeError("capacityPerSurface must be a positive integer");
    }
    this.#capacityPerSurface = capacityPerSurface;
    this.#rings = {
      desktop: [],
      android: [],
      ios: [],
      watch: [],
    };
  }

  get capacityPerSurface(): number {
    return this.#capacityPerSurface;
  }

  record(sample: CallConnectLatencySample): CallConnectLatencySample {
    const parsed = callConnectLatencySampleSchema.parse(sample);
    const ring = this.#rings[parsed.surface];
    ring.push(parsed);
    if (ring.length > this.#capacityPerSurface) {
      ring.splice(0, ring.length - this.#capacityPerSurface);
    }
    return parsed;
  }

  samples(filter: CallConnectLatencyFilter = {}): CallConnectLatencySample[] {
    const surfaces: readonly CallConnectSurface[] =
      filter.surface !== undefined ? [filter.surface] : CALL_CONNECT_SURFACES;
    const out: CallConnectLatencySample[] = [];
    for (const surface of surfaces) {
      for (const sample of this.#rings[surface]) {
        if (filter.connectMode !== undefined && sample.connectMode !== filter.connectMode) {
          continue;
        }
        out.push(sample);
      }
    }
    return out;
  }

  size(surface?: CallConnectSurface): number {
    if (surface !== undefined) return this.#rings[surface].length;
    return CALL_CONNECT_SURFACES.reduce((sum, key) => sum + this.#rings[key].length, 0);
  }

  summarize(filter: CallConnectLatencyFilter = {}): CallConnectLatencySummary {
    return summarizeCallConnectLatency(this.samples(filter), filter);
  }

  summarizeBySurface(
    filter: Omit<CallConnectLatencyFilter, "surface"> = {},
  ): Record<CallConnectSurface, CallConnectLatencySummary> {
    return summarizeCallConnectLatencyBySurface(this.samples(filter), filter);
  }

  compareBeforeAfter(surface?: CallConnectSurface): BeforeAfterLatencyReport {
    const directSamples = this.samples({ surface, connectMode: "direct" });
    const instantSamples = this.samples({ surface, connectMode: "instant_connect" });
    const fallbackSamples = this.samples({ surface, connectMode: "instant_connect_fallback" });
    const comparison = compareCallConnectLatency(directSamples, instantSamples, surface);
    const instantAttemptCount = instantSamples.length + fallbackSamples.length;
    const fallbackRatePct =
      instantAttemptCount > 0
        ? Math.round((fallbackSamples.length / instantAttemptCount) * 10_000) / 100
        : null;

    return {
      ...(surface !== undefined ? { surface } : {}),
      direct: comparison.before,
      instantConnect: comparison.after,
      fallbackCount: fallbackSamples.length,
      instantAttemptCount,
      fallbackRatePct,
      comparison,
    };
  }

  clear(surface?: CallConnectSurface): void {
    if (surface !== undefined) {
      this.#rings[surface].length = 0;
      return;
    }
    for (const key of CALL_CONNECT_SURFACES) {
      this.#rings[key].length = 0;
    }
  }
}

interface TicketEntry {
  slotKey: string;
  sessionId: string;
  principalKey: string;
  surface: CallConnectSurface;
  mediaProfile: InstantConnectMediaProfile;
  generation: number;
  offerSdp: string;
  sessionConfig?: Record<string, unknown> & { model: string };
  app?: Record<string, unknown>;
  configFingerprint?: string;
  warmedBriefing?: string;
  ticket: ManagedInstantConnectTicket;
  refreshedCount: number;
  consecutiveRefreshFailures: number;
  refreshTimer?: InstantConnectTimerHandle;
  refreshInFlight: boolean;
}

interface PendingWarmMeta {
  slotKey: string;
  sessionId: string;
  principalKey: string;
  surface: CallConnectSurface;
  mediaProfile: InstantConnectMediaProfile;
  generation: number;
}

interface RevokeTarget {
  ticketId: string;
  sessionId: string;
  principalKey: string;
  surface: CallConnectSurface;
  mediaProfile: InstantConnectMediaProfile;
  expiresAtMs: number;
  reason: InstantConnectInvalidationReason;
}

interface UnconfirmedRevocationEntry extends UnconfirmedRevocationRecord {
  mediaProfile: InstantConnectMediaProfile;
  retryTimer?: InstantConnectTimerHandle;
}

function isRetryableError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "retryable" in error) {
    return (error as { retryable?: unknown }).retryable === true;
  }
  return false;
}

function extractErrorStatus(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" && Number.isFinite(status)) return status;
  }
  return undefined;
}

function safeErrorSummary(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function validateFiniteNumberOption(
  value: number | undefined,
  defaultValue: number,
  minValue: number,
  name: string,
): number {
  const resolved = value ?? defaultValue;
  if (typeof resolved !== "number" || !Number.isFinite(resolved) || resolved < minValue) {
    throw new RangeError(`${name} must be a finite number >= ${minValue}`);
  }
  return resolved;
}

function snapshotFromEntry(entry: TicketEntry): CachedTicketSnapshot {
  return {
    sessionId: entry.sessionId,
    slotKey: entry.slotKey,
    principalKey: entry.principalKey,
    ticketId: entry.ticket.id,
    surface: entry.surface,
    mediaProfile: entry.mediaProfile,
    expiresAtMs: entry.ticket.expiresAtMs,
    createdAtMs: entry.ticket.createdAtMs,
    refreshedAtMs: entry.ticket.refreshedAtMs,
    refreshedCount: entry.refreshedCount,
    consecutiveRefreshFailures: entry.consecutiveRefreshFailures,
    ...(entry.configFingerprint !== undefined
      ? { configFingerprint: entry.configFingerprint }
      : {}),
    ...(entry.ticket.dcid !== undefined ? { dcid: entry.ticket.dcid } : {}),
  };
}

function publicUnconfirmedRecord(entry: UnconfirmedRevocationEntry): UnconfirmedRevocationRecord {
  return {
    ticketId: entry.ticketId,
    sessionId: entry.sessionId,
    principalKey: entry.principalKey,
    surface: entry.surface,
    reason: entry.reason,
    ...(entry.status !== undefined ? { status: entry.status } : {}),
    unsupportedByProvider: entry.unsupportedByProvider,
    retryable: entry.retryable,
    attempts: entry.attempts,
    expiresAtMs: entry.expiresAtMs,
    lastAttemptAtMs: entry.lastAttemptAtMs,
    ...(entry.error !== undefined ? { error: entry.error } : {}),
  };
}

/**
 * Manages pre-warmed OpenAI Instant Connect tickets keyed by composite device/media slots
 * `(sessionId, principalKey, surface, mediaProfile)` with:
 * - Simultaneous multi-device slots per session + bounded per-session and global LRU caps
 * - Unref'd proactive refresh timers (default 80% TTL) with exponential backoff
 * - Honest separation of local invalidation vs confirmed provider revocation + bounded diagnostics
 * - Automatic invalidation on settings, persona, session-reset, or device/phone-auth changes
 * - Atomic single-use consumption with clean fallback reasons
 * - Integrated rolling `CallConnectLatencyStore`
 */
export class InstantConnectManager {
  readonly latency: CallConnectLatencyStore;

  readonly #client: InstantConnectClientLike;
  readonly #refreshRatio: number;
  readonly #expirySafetyMarginMs: number;
  readonly #minRefreshDelayMs: number;
  readonly #baseBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #maxRefreshRetries: number;
  readonly #maxCachedSlots: number;
  readonly #maxSlotsPerSession: number;
  readonly #maxRevokeRetries: number;
  readonly #maxUnconfirmedRevocations: number;
  readonly #maxFallbackReasons: number;
  readonly #now: () => number;
  readonly #setTimer: (callback: () => void, delayMs: number) => InstantConnectTimerHandle;
  readonly #clearTimer: (handle: InstantConnectTimerHandle) => void;
  readonly #resolveRefreshInput?: InstantConnectManagerOptions["resolveRefreshInput"];
  readonly #onTicketReplaced?: InstantConnectManagerOptions["onTicketReplaced"];
  readonly #onTicketInvalidated?: InstantConnectManagerOptions["onTicketInvalidated"];
  readonly #onBackgroundError?: InstantConnectManagerOptions["onBackgroundError"];

  /** Active tickets keyed by composite `slotKey`, maintained in LRU order (oldest first). */
  readonly #entries = new Map<string, TicketEntry>();
  /** Secondary O(1) index: `ticketId -> slotKey`. */
  readonly #slotByTicketId = new Map<string, string>();
  /** Secondary O(1) index: `sessionId -> Set<slotKey>`. */
  readonly #slotsBySession = new Map<string, Set<string>>();
  /** Secondary O(1) index: `principalKey -> Set<slotKey>`. */
  readonly #slotsByPrincipal = new Map<string, Set<string>>();
  /** Active slot generations keyed by `slotKey`. */
  readonly #activeGenerations = new Map<string, number>();
  /** In-flight warmup generations keyed by `slotKey`. */
  readonly #pendingWarmMeta = new Map<string, PendingWarmMeta>();
  /** Bounded fallback reason history per `slotKey`. */
  readonly #lastSlotFallbackReason = new Map<string, InstantConnectFallbackReason>();
  /** Bounded fallback reason history per `sessionId`. */
  readonly #lastSessionFallbackReason = new Map<string, InstantConnectFallbackReason>();
  /** Bounded diagnostics & retry registry for revocations not confirmed at OpenAI. */
  readonly #unconfirmedRevocations = new Map<string, UnconfirmedRevocationEntry>();
  #nextGeneration = 0;
  #disposed = false;

  constructor(options: InstantConnectManagerOptions) {
    this.#client = options.client;
    const ratio = options.refreshRatio ?? DEFAULT_INSTANT_CONNECT_REFRESH_RATIO;
    if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) {
      throw new RangeError("refreshRatio must be strictly between 0 and 1");
    }
    this.#refreshRatio = ratio;
    this.#expirySafetyMarginMs = validateFiniteNumberOption(
      options.expirySafetyMarginMs,
      DEFAULT_INSTANT_CONNECT_EXPIRY_SAFETY_MARGIN_MS,
      0,
      "expirySafetyMarginMs",
    );
    this.#minRefreshDelayMs = validateFiniteNumberOption(
      options.minRefreshDelayMs,
      DEFAULT_INSTANT_CONNECT_MIN_REFRESH_DELAY_MS,
      1,
      "minRefreshDelayMs",
    );
    this.#baseBackoffMs = validateFiniteNumberOption(
      options.baseBackoffMs,
      DEFAULT_INSTANT_CONNECT_BASE_BACKOFF_MS,
      1,
      "baseBackoffMs",
    );
    const maxBackoffMs = validateFiniteNumberOption(
      options.maxBackoffMs,
      DEFAULT_INSTANT_CONNECT_MAX_BACKOFF_MS,
      1,
      "maxBackoffMs",
    );
    this.#maxBackoffMs = Math.max(this.#baseBackoffMs, maxBackoffMs);
    this.#maxRefreshRetries = Math.floor(
      validateFiniteNumberOption(
        options.maxRefreshRetries,
        DEFAULT_INSTANT_CONNECT_MAX_REFRESH_RETRIES,
        0,
        "maxRefreshRetries",
      ),
    );
    if (options.maxCachedSessions !== undefined) {
      validateFiniteNumberOption(
        options.maxCachedSessions,
        DEFAULT_INSTANT_CONNECT_MAX_CACHED_SESSIONS,
        1,
        "maxCachedSessions",
      );
    }
    this.#maxCachedSlots = Math.floor(
      validateFiniteNumberOption(
        options.maxCachedSlots ?? options.maxCachedSessions,
        DEFAULT_INSTANT_CONNECT_MAX_SLOTS,
        1,
        "maxCachedSlots",
      ),
    );
    this.#maxSlotsPerSession = Math.floor(
      validateFiniteNumberOption(
        options.maxSlotsPerSession,
        DEFAULT_INSTANT_CONNECT_MAX_SLOTS_PER_SESSION,
        1,
        "maxSlotsPerSession",
      ),
    );
    this.#maxRevokeRetries = Math.floor(
      validateFiniteNumberOption(
        options.maxRevokeRetries,
        DEFAULT_INSTANT_CONNECT_MAX_REVOKE_RETRIES,
        0,
        "maxRevokeRetries",
      ),
    );
    this.#maxUnconfirmedRevocations = Math.floor(
      validateFiniteNumberOption(
        options.maxUnconfirmedRevocations,
        DEFAULT_INSTANT_CONNECT_MAX_UNCONFIRMED_REVOCATIONS,
        1,
        "maxUnconfirmedRevocations",
      ),
    );
    this.#maxFallbackReasons = this.#maxCachedSlots * 4;
    this.#now = options.now ?? Date.now;
    this.#setTimer =
      options.setTimer ??
      ((callback, delayMs) => {
        const handle = setTimeout(callback, delayMs);
        handle.unref?.();
        return handle;
      });
    this.#clearTimer =
      options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.#resolveRefreshInput = options.resolveRefreshInput;
    this.#onTicketReplaced = options.onTicketReplaced;
    this.#onTicketInvalidated = options.onTicketInvalidated;
    this.#onBackgroundError = options.onBackgroundError;
    this.latency = new CallConnectLatencyStore(
      options.latencyCapacityPerSurface ?? DEFAULT_LATENCY_RING_CAPACITY_PER_SURFACE,
    );
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  get activeTicketCount(): number {
    return this.#entries.size;
  }

  peekTicket(ticketId: string): CachedTicketSnapshot | null {
    const normalizedTicketId = ticketId.trim();
    if (!normalizedTicketId) return null;
    const slotKey = this.#slotByTicketId.get(normalizedTicketId);
    if (!slotKey) return null;
    const entry = this.#entries.get(slotKey);
    if (!entry) return null;
    this.#touchEntry(entry);
    return snapshotFromEntry(entry);
  }

  listSessionTickets(sessionId: string): CachedTicketSnapshot[] {
    const normalizedId = sessionId.trim();
    if (!normalizedId) return [];
    const slotKeys = this.#slotsBySession.get(normalizedId);
    if (!slotKeys || slotKeys.size === 0) return [];
    const out: CachedTicketSnapshot[] = [];
    for (const slotKey of slotKeys) {
      const entry = this.#entries.get(slotKey);
      if (entry) out.push(snapshotFromEntry(entry));
    }
    return out;
  }

  peek(sessionId: string, selector?: PeekTicketSelector): CachedTicketSnapshot | null {
    const normalizedId = sessionId.trim();
    if (!normalizedId) return null;

    if (selector?.ticketId) {
      const slotKey = this.#slotByTicketId.get(selector.ticketId.trim());
      if (!slotKey) return null;
      const entry = this.#entries.get(slotKey);
      if (!entry || entry.sessionId !== normalizedId) return null;
      this.#touchEntry(entry);
      return snapshotFromEntry(entry);
    }

    if (selector?.surface) {
      const slotKey = buildInstantConnectSlotKey({
        sessionId: normalizedId,
        principalKey: selector.principalKey,
        surface: selector.surface,
        mediaProfile: selector.mediaProfile,
      });
      const entry = this.#entries.get(slotKey);
      if (!entry) return null;
      this.#touchEntry(entry);
      return snapshotFromEntry(entry);
    }

    const slotKeys = this.#slotsBySession.get(normalizedId);
    if (!slotKeys || slotKeys.size === 0) return null;
    let latestEntry: TicketEntry | undefined;
    for (const entry of this.#entries.values()) {
      if (entry.sessionId !== normalizedId) continue;
      if (
        selector?.principalKey !== undefined &&
        entry.principalKey !== normalizeInstantConnectPrincipalKey(selector.principalKey)
      ) {
        continue;
      }
      if (selector?.mediaProfile !== undefined && entry.mediaProfile !== selector.mediaProfile) {
        continue;
      }
      latestEntry = entry;
    }
    if (!latestEntry) return null;
    this.#touchEntry(latestEntry);
    return snapshotFromEntry(latestEntry);
  }

  fallbackReasonFor(
    sessionId: string,
    selector?: Omit<PeekTicketSelector, "ticketId">,
  ): InstantConnectFallbackReason {
    if (this.#disposed) return "disposed";
    const normalizedId = sessionId.trim();
    if (!normalizedId) return "not_warmed";
    if (selector?.surface) {
      const slotKey = buildInstantConnectSlotKey({
        sessionId: normalizedId,
        principalKey: selector.principalKey,
        surface: selector.surface,
        mediaProfile: selector.mediaProfile,
      });
      return (
        this.#lastSlotFallbackReason.get(slotKey) ??
        this.#lastSessionFallbackReason.get(normalizedId) ??
        "not_warmed"
      );
    }
    return this.#lastSessionFallbackReason.get(normalizedId) ?? "not_warmed";
  }

  listUnconfirmedRevocations(): UnconfirmedRevocationRecord[] {
    this.#pruneExpiredUnconfirmedRevocations();
    return Array.from(this.#unconfirmedRevocations.values(), publicUnconfirmedRecord);
  }

  diagnostics(): InstantConnectDiagnostics {
    this.#pruneExpiredUnconfirmedRevocations();
    return {
      activeTicketCount: this.#entries.size,
      activeTickets: Array.from(this.#entries.values(), snapshotFromEntry),
      unconfirmedRevocationCount: this.#unconfirmedRevocations.size,
      unconfirmedRevocations: Array.from(
        this.#unconfirmedRevocations.values(),
        publicUnconfirmedRecord,
      ),
      disposed: this.#disposed,
    };
  }

  /**
   * Pre-warms an Instant Connect ticket for `(sessionId, principalKey, surface, mediaProfile)`.
   * Replaces and revokes any previous cached ticket for THAT slot only after `createTicket`
   * succeeds (preserving other devices' warm slots on the same session and preserving an existing
   * valid ticket if replacement fails), while guarding against concurrent consumption, invalidation,
   * or shutdown while the network call is in flight.
   */
  async warmSession(input: WarmSessionTicketInput): Promise<ManagedInstantConnectTicket> {
    if (this.#disposed) {
      throw new Error("InstantConnectManager has been disposed");
    }
    const sessionId = input.sessionId.trim();
    if (!sessionId) {
      throw new Error("sessionId is required to warm an Instant Connect ticket");
    }
    const principalKey = normalizeInstantConnectPrincipalKey(input.principalKey);
    const mediaProfile: InstantConnectMediaProfile =
      input.mediaProfile ?? resolveInstantConnectMediaProfile({ surface: input.surface });
    const slotKey = buildInstantConnectSlotKey({
      sessionId,
      principalKey,
      surface: input.surface,
      mediaProfile,
    });

    const warmGeneration = ++this.#nextGeneration;
    this.#pendingWarmMeta.set(slotKey, {
      slotKey,
      sessionId,
      principalKey,
      surface: input.surface,
      mediaProfile,
      generation: warmGeneration,
    });

    let ticket: ManagedInstantConnectTicket;
    try {
      ticket = await this.#client.createTicket({
        sdp: input.sdp,
        dcid: input.dcid,
        session: input.session,
        app: input.app,
        signal: input.signal,
      });
    } catch (error) {
      if (this.#pendingWarmMeta.get(slotKey)?.generation === warmGeneration) {
        this.#pendingWarmMeta.delete(slotKey);
      }
      throw error;
    }

    // If invalidated, consumed, superseded by a newer warm for this slot, or disposed while
    // createTicket was in flight, revoke the newly created ticket immediately without touching
    // any newer state.
    if (this.#disposed || this.#pendingWarmMeta.get(slotKey)?.generation !== warmGeneration) {
      this.#revokeInBackground({
        ticketId: ticket.id,
        sessionId,
        principalKey,
        surface: input.surface,
        mediaProfile,
        expiresAtMs: ticket.expiresAtMs,
        reason: "superseded",
      });
      throw new Error("Instant Connect warmup superseded before completion");
    }
    this.#pendingWarmMeta.delete(slotKey);

    const existing = this.#entries.get(slotKey);
    if (existing) {
      this.#removeEntry(existing, "superseded", true);
    }

    this.#activeGenerations.set(slotKey, warmGeneration);
    this.#evictOverflowBeforeInsert(slotKey, sessionId);

    const entry: TicketEntry = {
      slotKey,
      sessionId,
      principalKey,
      surface: input.surface,
      mediaProfile,
      generation: warmGeneration,
      offerSdp: input.sdp,
      sessionConfig: input.session,
      app: input.app,
      configFingerprint: input.configFingerprint,
      warmedBriefing: input.warmedBriefing,
      ticket,
      refreshedCount: 0,
      consecutiveRefreshFailures: 0,
      refreshInFlight: false,
    };

    this.#insertEntry(entry);
    this.#lastSlotFallbackReason.delete(slotKey);
    this.#lastSessionFallbackReason.delete(sessionId);
    this.#scheduleProactiveRefresh(entry);
    return ticket;
  }

  /**
   * Atomically consumes a pre-warmed ticket for `sessionId` (single-use), targeting either an
   * explicit `ticketId`, an explicit slot `(principalKey, expectedSurface, mediaProfile)`, or the
   * matching/latest slot for `sessionId`.
   */
  consumeTicket(sessionId: string, options: ConsumeTicketOptions = {}): ConsumeTicketResult {
    if (this.#disposed) {
      return {
        ok: false,
        connectMode: "instant_connect_fallback",
        fallbackReason: "disposed",
      };
    }

    const normalizedId = sessionId.trim();
    if (!normalizedId) {
      return {
        ok: false,
        connectMode: "instant_connect_fallback",
        fallbackReason: "not_warmed",
      };
    }

    const entry = this.#resolveConsumeEntry(normalizedId, options);
    if (!entry) {
      if (!options.ticketId) {
        this.#clearPendingWarmsForSessionOrSlot(normalizedId, options);
      }
      return {
        ok: false,
        connectMode: "instant_connect_fallback",
        fallbackReason: this.fallbackReasonFor(normalizedId, {
          principalKey: options.principalKey,
          surface: options.expectedSurface,
          mediaProfile: options.mediaProfile,
        }),
      };
    }

    // Consume atomically: clear timer, drop pending warmups for this slot, and release generation
    // so any in-flight refresh drops.
    this.#pendingWarmMeta.delete(entry.slotKey);
    this.#releaseGenerationIfMatch(entry.slotKey, entry.generation);
    this.#clearEntryTimer(entry);
    this.#detachEntry(entry);

    if (entry.refreshInFlight) {
      // A proactive refresh is already in flight and may have replaced this ticket server-side;
      // fall back cleanly instead of handing out a potentially superseded ticket.
      this.#recordSlotFallbackReason(entry.slotKey, entry.sessionId, "refresh_in_flight");
      this.#notifyInvalidated(entry, "superseded");
      this.#revokeInBackground(this.#revokeTargetFor(entry, "superseded"));
      return {
        ok: false,
        connectMode: "instant_connect_fallback",
        fallbackReason: "refresh_in_flight",
        ticketId: entry.ticket.id,
      };
    }

    const nowMs = this.#now();
    if (nowMs >= entry.ticket.expiresAtMs - this.#expirySafetyMarginMs) {
      this.#recordSlotFallbackReason(entry.slotKey, entry.sessionId, "expired");
      this.#notifyInvalidated(entry, "expired");
      this.#revokeInBackground(this.#revokeTargetFor(entry, "expired"));
      return {
        ok: false,
        connectMode: "instant_connect_fallback",
        fallbackReason: "expired",
        ticketId: entry.ticket.id,
      };
    }

    const surfaceMismatch =
      options.expectedSurface !== undefined && entry.surface !== options.expectedSurface;
    const principalMismatch =
      options.principalKey !== undefined &&
      entry.principalKey !== normalizeInstantConnectPrincipalKey(options.principalKey);
    const mediaProfileMismatch =
      options.mediaProfile !== undefined && entry.mediaProfile !== options.mediaProfile;
    const dcidMismatch =
      options.expectedDcid !== undefined && entry.ticket.dcid !== options.expectedDcid;
    const fingerprintMismatch =
      options.expectedConfigFingerprint !== undefined &&
      entry.configFingerprint !== options.expectedConfigFingerprint;

    if (
      surfaceMismatch ||
      principalMismatch ||
      mediaProfileMismatch ||
      dcidMismatch ||
      fingerprintMismatch
    ) {
      this.#recordSlotFallbackReason(entry.slotKey, entry.sessionId, "config_mismatch");
      this.#notifyInvalidated(entry, "config_mismatch");
      this.#revokeInBackground(this.#revokeTargetFor(entry, "config_mismatch"));
      return {
        ok: false,
        connectMode: "instant_connect_fallback",
        fallbackReason: "config_mismatch",
        ticketId: entry.ticket.id,
      };
    }

    this.#recordSlotFallbackReason(entry.slotKey, entry.sessionId, "already_consumed");
    return {
      ok: true,
      connectMode: "instant_connect",
      ticket: entry.ticket,
      surface: entry.surface,
      principalKey: entry.principalKey,
      mediaProfile: entry.mediaProfile,
      slotKey: entry.slotKey,
      ...(entry.configFingerprint !== undefined
        ? { configFingerprint: entry.configFingerprint }
        : {}),
      ...(entry.warmedBriefing !== undefined ? { warmedBriefing: entry.warmedBriefing } : {}),
      ticketAgeMs: Math.max(0, nowMs - entry.ticket.createdAtMs),
      refreshedCount: entry.refreshedCount,
    };
  }

  /**
   * Invalidates a single active ticket by `ticketId` locally (cancelling its refresh timer and
   * removing it from the cache) and attempts provider revocation without disturbing other slots.
   */
  async invalidateTicket(
    ticketId: string,
    reason: InstantConnectInvalidationReason,
  ): Promise<TicketInvalidationOutcome | null> {
    const normalizedTicketId = ticketId.trim();
    if (!normalizedTicketId) return null;
    const slotKey = this.#slotByTicketId.get(normalizedTicketId);
    if (!slotKey) return null;
    const entry = this.#entries.get(slotKey);
    if (!entry) return null;
    this.#pendingWarmMeta.delete(slotKey);
    this.#activeGenerations.delete(slotKey);
    this.#removeEntry(entry, reason, false);
    this.#recordSlotFallbackReason(entry.slotKey, entry.sessionId, reason);
    return await this.#revokeSafe(this.#revokeTargetFor(entry, reason));
  }

  /**
   * Invalidates ONLY warm tickets (and in-flight warmups) owned by `principalKey`, leaving
   * other devices' warm slots on shared sessions intact.
   */
  async invalidatePrincipal(
    principalKey: string,
    reason: InstantConnectInvalidationReason,
  ): Promise<TicketInvalidationOutcome[]> {
    const normalizedPrincipal = normalizeInstantConnectPrincipalKey(principalKey);
    const affectedSlots = new Set<string>();

    for (const [slotKey, pending] of this.#pendingWarmMeta) {
      if (pending.principalKey === normalizedPrincipal) {
        this.#pendingWarmMeta.delete(slotKey);
        affectedSlots.add(slotKey);
      }
    }

    const entries: TicketEntry[] = [];
    const principalSlots = this.#slotsByPrincipal.get(normalizedPrincipal);
    if (principalSlots) {
      for (const slotKey of principalSlots) {
        const entry = this.#entries.get(slotKey);
        if (entry) {
          entries.push(entry);
          affectedSlots.add(slotKey);
        }
      }
    }

    for (const slotKey of affectedSlots) {
      this.#activeGenerations.delete(slotKey);
    }

    for (const entry of entries) {
      this.#removeEntry(entry, reason, false);
      this.#recordSlotFallbackReason(entry.slotKey, entry.sessionId, reason);
    }
    for (const slotKey of affectedSlots) {
      if (!this.#lastSlotFallbackReason.has(slotKey)) {
        this.#setBoundedFallback(this.#lastSlotFallbackReason, slotKey, reason);
      }
    }

    return await Promise.all(
      entries.map((entry) => this.#revokeSafe(this.#revokeTargetFor(entry, reason))),
    );
  }

  /** Cancels timers, removes all cached slots for `sessionId` across all devices, and revokes them. */
  async invalidateSession(
    sessionId: string,
    reason: InstantConnectInvalidationReason,
  ): Promise<boolean> {
    const normalizedId = sessionId.trim();
    if (!normalizedId) return false;

    const affectedSlots = new Set<string>();
    for (const [slotKey, pending] of this.#pendingWarmMeta) {
      if (pending.sessionId === normalizedId) {
        this.#pendingWarmMeta.delete(slotKey);
        affectedSlots.add(slotKey);
      }
    }

    const entries: TicketEntry[] = [];
    const sessionSlots = this.#slotsBySession.get(normalizedId);
    if (sessionSlots) {
      for (const slotKey of sessionSlots) {
        const entry = this.#entries.get(slotKey);
        if (entry) {
          entries.push(entry);
          affectedSlots.add(slotKey);
        }
      }
    }

    for (const slotKey of affectedSlots) {
      this.#activeGenerations.delete(slotKey);
      this.#setBoundedFallback(this.#lastSlotFallbackReason, slotKey, reason);
    }
    this.#setBoundedFallback(this.#lastSessionFallbackReason, normalizedId, reason);

    if (entries.length === 0) return false;
    for (const entry of entries) {
      this.#removeEntry(entry, reason, false);
    }
    await Promise.all(
      entries.map((entry) => this.#revokeSafe(this.#revokeTargetFor(entry, reason))),
    );
    return true;
  }

  /** Invalidates all cached slots across all sessions with the given reason. */
  async invalidateAll(reason: InstantConnectInvalidationReason): Promise<number> {
    const entries = Array.from(this.#entries.values());
    const activeSlots = new Set<string>([
      ...this.#activeGenerations.keys(),
      ...this.#pendingWarmMeta.keys(),
      ...entries.map((entry) => entry.slotKey),
    ]);
    const activeSessions = new Set<string>([
      ...entries.map((entry) => entry.sessionId),
      ...Array.from(this.#pendingWarmMeta.values(), (meta) => meta.sessionId),
    ]);

    this.#activeGenerations.clear();
    this.#pendingWarmMeta.clear();
    for (const slotKey of activeSlots) {
      this.#setBoundedFallback(this.#lastSlotFallbackReason, slotKey, reason);
    }
    for (const sessionId of activeSessions) {
      this.#setBoundedFallback(this.#lastSessionFallbackReason, sessionId, reason);
    }
    for (const entry of entries) {
      this.#removeEntry(entry, reason, false);
    }
    await Promise.all(
      entries.map((entry) => this.#revokeSafe(this.#revokeTargetFor(entry, reason))),
    );
    return entries.length;
  }

  onSettingsChanged(affectedSessionIds?: readonly string[]): Promise<number> {
    if (!affectedSessionIds) {
      return this.invalidateAll("settings_changed");
    }
    return this.#invalidateMany(affectedSessionIds, "settings_changed");
  }

  onPersonaChanged(sessionId: string): Promise<boolean> {
    return this.invalidateSession(sessionId, "persona_changed");
  }

  onSessionReset(sessionId: string): Promise<boolean> {
    return this.invalidateSession(sessionId, "session_reset");
  }

  onPhoneAuthChanged(affectedSessionIds?: readonly string[]): Promise<number> {
    if (!affectedSessionIds) {
      return this.invalidateAll("phone_auth_changed");
    }
    return this.#invalidateMany(affectedSessionIds, "phone_auth_changed");
  }

  /** Stops all proactive and retry timers, invalidates active tickets, and prevents new warmups. */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const unconfirmed of this.#unconfirmedRevocations.values()) {
      if (unconfirmed.retryTimer !== undefined) {
        this.#clearTimer(unconfirmed.retryTimer);
        unconfirmed.retryTimer = undefined;
      }
      unconfirmed.retryable = false;
    }
    await this.invalidateAll("shutdown");
    this.#activeGenerations.clear();
    this.#pendingWarmMeta.clear();
    this.#lastSlotFallbackReason.clear();
    this.#lastSessionFallbackReason.clear();
    this.#slotsBySession.clear();
    this.#slotsByPrincipal.clear();
    this.#slotByTicketId.clear();
  }

  async #invalidateMany(
    sessionIds: readonly string[],
    reason: InstantConnectInvalidationReason,
  ): Promise<number> {
    const results = await Promise.all(
      sessionIds.map((sessionId) => this.invalidateSession(sessionId, reason)),
    );
    return results.filter(Boolean).length;
  }

  #resolveConsumeEntry(
    normalizedId: string,
    options: ConsumeTicketOptions,
  ): TicketEntry | undefined {
    if (options.ticketId) {
      const slotKey = this.#slotByTicketId.get(options.ticketId.trim());
      if (!slotKey) return undefined;
      const entry = this.#entries.get(slotKey);
      if (!entry || entry.sessionId !== normalizedId) return undefined;
      if (
        options.principalKey !== undefined &&
        entry.principalKey !== normalizeInstantConnectPrincipalKey(options.principalKey)
      ) {
        return undefined;
      }
      return entry;
    }

    if (
      options.expectedSurface !== undefined &&
      (options.principalKey !== undefined || options.mediaProfile !== undefined)
    ) {
      const slotKey = buildInstantConnectSlotKey({
        sessionId: normalizedId,
        principalKey: options.principalKey,
        surface: options.expectedSurface,
        mediaProfile: options.mediaProfile,
      });
      return this.#entries.get(slotKey);
    }

    const sessionSlots = this.#slotsBySession.get(normalizedId);
    if (!sessionSlots || sessionSlots.size === 0) return undefined;

    let matchingSurfaceEntry: TicketEntry | undefined;
    let latestSessionEntry: TicketEntry | undefined;
    for (const entry of this.#entries.values()) {
      if (entry.sessionId !== normalizedId) continue;
      if (
        options.principalKey !== undefined &&
        entry.principalKey !== normalizeInstantConnectPrincipalKey(options.principalKey)
      ) {
        continue;
      }
      latestSessionEntry = entry;
      if (options.expectedSurface !== undefined && entry.surface === options.expectedSurface) {
        matchingSurfaceEntry = entry;
      }
    }
    return matchingSurfaceEntry ?? latestSessionEntry;
  }

  #clearPendingWarmsForSessionOrSlot(normalizedId: string, options: ConsumeTicketOptions): void {
    if (
      options.expectedSurface !== undefined &&
      (options.principalKey !== undefined || options.mediaProfile !== undefined)
    ) {
      const slotKey = buildInstantConnectSlotKey({
        sessionId: normalizedId,
        principalKey: options.principalKey,
        surface: options.expectedSurface,
        mediaProfile: options.mediaProfile,
      });
      this.#pendingWarmMeta.delete(slotKey);
      return;
    }
    const filterPrincipal =
      options.principalKey !== undefined
        ? normalizeInstantConnectPrincipalKey(options.principalKey)
        : undefined;
    for (const [slotKey, meta] of this.#pendingWarmMeta) {
      if (meta.sessionId !== normalizedId) continue;
      if (filterPrincipal !== undefined && meta.principalKey !== filterPrincipal) continue;
      if (options.expectedSurface !== undefined && meta.surface !== options.expectedSurface) {
        continue;
      }
      this.#pendingWarmMeta.delete(slotKey);
    }
  }

  #insertEntry(entry: TicketEntry): void {
    this.#entries.set(entry.slotKey, entry);
    this.#slotByTicketId.set(entry.ticket.id, entry.slotKey);

    let sessionSlots = this.#slotsBySession.get(entry.sessionId);
    if (!sessionSlots) {
      sessionSlots = new Set();
      this.#slotsBySession.set(entry.sessionId, sessionSlots);
    }
    sessionSlots.add(entry.slotKey);

    let principalSlots = this.#slotsByPrincipal.get(entry.principalKey);
    if (!principalSlots) {
      principalSlots = new Set();
      this.#slotsByPrincipal.set(entry.principalKey, principalSlots);
    }
    principalSlots.add(entry.slotKey);
  }

  #detachEntry(entry: TicketEntry): void {
    if (this.#entries.get(entry.slotKey) === entry) {
      this.#entries.delete(entry.slotKey);
    }
    if (this.#slotByTicketId.get(entry.ticket.id) === entry.slotKey) {
      this.#slotByTicketId.delete(entry.ticket.id);
    }
    const sessionSlots = this.#slotsBySession.get(entry.sessionId);
    if (sessionSlots) {
      sessionSlots.delete(entry.slotKey);
      if (sessionSlots.size === 0) {
        this.#slotsBySession.delete(entry.sessionId);
      }
    }
    const principalSlots = this.#slotsByPrincipal.get(entry.principalKey);
    if (principalSlots) {
      principalSlots.delete(entry.slotKey);
      if (principalSlots.size === 0) {
        this.#slotsByPrincipal.delete(entry.principalKey);
      }
    }
  }

  #releaseGenerationIfMatch(slotKey: string, generation: number): void {
    if (this.#activeGenerations.get(slotKey) === generation) {
      this.#activeGenerations.delete(slotKey);
    }
  }

  #touchEntry(entry: TicketEntry): void {
    if (this.#entries.get(entry.slotKey) === entry) {
      this.#entries.delete(entry.slotKey);
      this.#entries.set(entry.slotKey, entry);
    }
  }

  #setBoundedFallback(
    map: Map<string, InstantConnectFallbackReason>,
    key: string,
    reason: InstantConnectFallbackReason,
  ): void {
    if (this.#disposed) return;
    map.delete(key);
    map.set(key, reason);
    while (map.size > this.#maxFallbackReasons) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  #recordSlotFallbackReason(
    slotKey: string,
    sessionId: string,
    reason: InstantConnectFallbackReason,
  ): void {
    this.#setBoundedFallback(this.#lastSlotFallbackReason, slotKey, reason);
    const remaining = this.#slotsBySession.get(sessionId);
    if (!remaining || remaining.size === 0) {
      this.#setBoundedFallback(this.#lastSessionFallbackReason, sessionId, reason);
    }
  }

  #notifyInvalidated(entry: TicketEntry, reason: InstantConnectInvalidationReason): void {
    if (!this.#onTicketInvalidated) return;
    try {
      this.#onTicketInvalidated({
        sessionId: entry.sessionId,
        principalKey: entry.principalKey,
        surface: entry.surface,
        mediaProfile: entry.mediaProfile,
        slotKey: entry.slotKey,
        ticketId: entry.ticket.id,
        reason,
      });
    } catch {
      // Isolate listener errors so eviction and revocation still complete.
    }
  }

  #notifyTicketReplaced(
    entry: TicketEntry,
    previousTicketId: string,
    ticket: ManagedInstantConnectTicket,
  ): void {
    if (!this.#onTicketReplaced) return;
    try {
      this.#onTicketReplaced({
        sessionId: entry.sessionId,
        principalKey: entry.principalKey,
        surface: entry.surface,
        mediaProfile: entry.mediaProfile,
        slotKey: entry.slotKey,
        previousTicketId,
        ticket,
      });
    } catch {
      // Isolate listener errors so a valid replaced ticket is never revoked.
    }
  }

  #notifyBackgroundError(event: {
    sessionId: string;
    operation: "refresh" | "revoke";
    retryable: boolean;
    attempt: number;
    message: string;
  }): void {
    if (!this.#onBackgroundError) return;
    try {
      this.#onBackgroundError(event);
    } catch {
      // Isolate listener errors so retry/eviction scheduling still runs.
    }
  }

  #clearEntryTimer(entry: TicketEntry): void {
    if (entry.refreshTimer !== undefined) {
      this.#clearTimer(entry.refreshTimer);
      entry.refreshTimer = undefined;
    }
  }

  #revokeTargetFor(entry: TicketEntry, reason: InstantConnectInvalidationReason): RevokeTarget {
    return {
      ticketId: entry.ticket.id,
      sessionId: entry.sessionId,
      principalKey: entry.principalKey,
      surface: entry.surface,
      mediaProfile: entry.mediaProfile,
      expiresAtMs: entry.ticket.expiresAtMs,
      reason,
    };
  }

  #removeEntry(
    entry: TicketEntry,
    reason: InstantConnectInvalidationReason,
    revokeAsync: boolean,
  ): void {
    this.#clearEntryTimer(entry);
    this.#detachEntry(entry);
    this.#releaseGenerationIfMatch(entry.slotKey, entry.generation);
    this.#notifyInvalidated(entry, reason);
    if (revokeAsync) {
      this.#revokeInBackground(this.#revokeTargetFor(entry, reason));
    }
  }

  #evictOverflowBeforeInsert(incomingSlotKey: string, incomingSessionId: string): void {
    const sessionSlots = this.#slotsBySession.get(incomingSessionId);
    if (sessionSlots && !sessionSlots.has(incomingSlotKey)) {
      while (sessionSlots.size >= this.#maxSlotsPerSession) {
        let oldestForSession: TicketEntry | undefined;
        for (const candidate of this.#entries.values()) {
          if (candidate.sessionId === incomingSessionId && candidate.slotKey !== incomingSlotKey) {
            oldestForSession = candidate;
            break;
          }
        }
        if (!oldestForSession) break;
        this.#removeEntry(oldestForSession, "evicted", true);
        this.#recordSlotFallbackReason(
          oldestForSession.slotKey,
          oldestForSession.sessionId,
          "evicted",
        );
      }
    }

    while (this.#entries.size >= this.#maxCachedSlots) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey === undefined || oldestKey === incomingSlotKey) break;
      const oldest = this.#entries.get(oldestKey);
      if (!oldest) break;
      this.#removeEntry(oldest, "evicted", true);
      this.#recordSlotFallbackReason(oldest.slotKey, oldest.sessionId, "evicted");
    }
  }

  #scheduleProactiveRefresh(entry: TicketEntry): void {
    this.#clearEntryTimer(entry);
    if (this.#disposed || this.#entries.get(entry.slotKey) !== entry) return;

    const nowMs = this.#now();
    const remainingMs = entry.ticket.expiresAtMs - nowMs;
    const latestSafeDelayMs = remainingMs - this.#expirySafetyMarginMs;
    if (latestSafeDelayMs <= 0) {
      this.#removeEntry(entry, "expired", true);
      this.#recordSlotFallbackReason(entry.slotKey, entry.sessionId, "expired");
      return;
    }

    const targetDelayMs = Math.floor(remainingMs * this.#refreshRatio);
    const delayMs = Math.max(
      1,
      Math.min(
        MAX_TIMEOUT_DELAY_MS,
        Math.min(latestSafeDelayMs, Math.max(this.#minRefreshDelayMs, targetDelayMs)),
      ),
    );
    this.#armRefreshTimer(entry, delayMs);
  }

  #armRefreshTimer(entry: TicketEntry, delayMs: number): void {
    this.#clearEntryTimer(entry);
    const safeDelayMs = Math.max(1, Math.min(MAX_TIMEOUT_DELAY_MS, Math.floor(delayMs)));
    const handle = this.#setTimer(() => {
      entry.refreshTimer = undefined;
      void this.#runRefresh(entry);
    }, safeDelayMs);
    handle.unref?.();
    entry.refreshTimer = handle;
  }

  async #runRefresh(entry: TicketEntry): Promise<void> {
    if (
      this.#disposed ||
      entry.refreshInFlight ||
      this.#entries.get(entry.slotKey) !== entry ||
      this.#activeGenerations.get(entry.slotKey) !== entry.generation
    ) {
      return;
    }

    entry.refreshInFlight = true;
    try {
      const overrides = this.#resolveRefreshInput
        ? await this.#resolveRefreshInput({
            sessionId: entry.sessionId,
            principalKey: entry.principalKey,
            surface: entry.surface,
            mediaProfile: entry.mediaProfile,
            ticket: entry.ticket,
          })
        : null;

      if (
        this.#disposed ||
        this.#entries.get(entry.slotKey) !== entry ||
        this.#activeGenerations.get(entry.slotKey) !== entry.generation
      ) {
        return;
      }

      const nextOfferSdp = overrides?.sdp ?? entry.offerSdp;
      const nextSessionConfig =
        overrides?.session !== undefined ? overrides.session : entry.sessionConfig;
      const nextApp = overrides?.app !== undefined ? overrides.app : entry.app;

      const refreshed = await this.#client.refreshTicket({
        ticketId: entry.ticket.id,
        sdp: nextOfferSdp,
        dcid: entry.ticket.dcid,
        session: nextSessionConfig,
        app: nextApp,
        existingTicket: entry.ticket,
      });

      // If invalidated or consumed while refresh was in flight, revoke any newly replaced ticket.
      if (
        this.#disposed ||
        this.#entries.get(entry.slotKey) !== entry ||
        this.#activeGenerations.get(entry.slotKey) !== entry.generation
      ) {
        if (refreshed.outcome === "replaced") {
          this.#revokeInBackground({
            ticketId: refreshed.ticket.id,
            sessionId: entry.sessionId,
            principalKey: entry.principalKey,
            surface: entry.surface,
            mediaProfile: entry.mediaProfile,
            expiresAtMs: refreshed.ticket.expiresAtMs,
            reason: "superseded",
          });
        }
        return;
      }

      if (refreshed.outcome === "replaced") {
        entry.offerSdp = nextOfferSdp;
        if (this.#slotByTicketId.get(refreshed.previousTicketId) === entry.slotKey) {
          this.#slotByTicketId.delete(refreshed.previousTicketId);
        }
        this.#slotByTicketId.set(refreshed.ticket.id, entry.slotKey);
      }
      entry.sessionConfig = nextSessionConfig;
      entry.app = nextApp;
      if (overrides?.configFingerprint !== undefined) {
        entry.configFingerprint = overrides.configFingerprint;
      }
      if (overrides?.warmedBriefing !== undefined) {
        entry.warmedBriefing = overrides.warmedBriefing;
      }
      entry.ticket = refreshed.ticket;
      entry.refreshedCount += 1;
      entry.consecutiveRefreshFailures = 0;
      this.#touchEntry(entry);

      if (refreshed.outcome === "replaced") {
        this.#notifyTicketReplaced(entry, refreshed.previousTicketId, refreshed.ticket);
      }

      this.#scheduleProactiveRefresh(entry);
    } catch (error) {
      if (
        this.#disposed ||
        this.#entries.get(entry.slotKey) !== entry ||
        this.#activeGenerations.get(entry.slotKey) !== entry.generation
      ) {
        return;
      }

      const retryable = isRetryableError(error);
      entry.consecutiveRefreshFailures += 1;
      const attempt = entry.consecutiveRefreshFailures;
      this.#notifyBackgroundError({
        sessionId: entry.sessionId,
        operation: "refresh",
        retryable,
        attempt,
        message: safeErrorSummary(error),
      });

      const nowMs = this.#now();
      const backoffMs = Math.min(this.#maxBackoffMs, this.#baseBackoffMs * 2 ** (attempt - 1));
      const canRetry =
        retryable &&
        attempt <= this.#maxRefreshRetries &&
        nowMs + backoffMs < entry.ticket.expiresAtMs - this.#expirySafetyMarginMs;

      if (canRetry) {
        this.#armRefreshTimer(entry, backoffMs);
      } else {
        this.#removeEntry(entry, "refresh_failed", true);
        this.#recordSlotFallbackReason(entry.slotKey, entry.sessionId, "refresh_failed");
      }
    } finally {
      entry.refreshInFlight = false;
    }
  }

  #revokeInBackground(target: RevokeTarget): void {
    void this.#revokeSafe(target);
  }

  #pruneExpiredUnconfirmedRevocations(nowMs: number = this.#now()): void {
    for (const [ticketId, record] of this.#unconfirmedRevocations) {
      if (nowMs >= record.expiresAtMs) {
        if (record.retryTimer !== undefined) {
          this.#clearTimer(record.retryTimer);
          record.retryTimer = undefined;
        }
        this.#unconfirmedRevocations.delete(ticketId);
      }
    }
  }

  #clearUnconfirmedRevocation(ticketId: string): void {
    const existing = this.#unconfirmedRevocations.get(ticketId);
    if (!existing) return;
    if (existing.retryTimer !== undefined) {
      this.#clearTimer(existing.retryTimer);
      existing.retryTimer = undefined;
    }
    this.#unconfirmedRevocations.delete(ticketId);
  }

  #recordUnconfirmedRevocation(
    target: RevokeTarget,
    details: {
      status?: number;
      unsupportedByProvider: boolean;
      retryable: boolean;
      attempts: number;
      lastAttemptAtMs: number;
      error?: string;
    },
  ): UnconfirmedRevocationEntry | null {
    const nowMs = details.lastAttemptAtMs;
    this.#pruneExpiredUnconfirmedRevocations(nowMs);
    if (nowMs >= target.expiresAtMs) {
      this.#clearUnconfirmedRevocation(target.ticketId);
      return null;
    }

    const previous = this.#unconfirmedRevocations.get(target.ticketId);
    if (previous?.retryTimer !== undefined) {
      this.#clearTimer(previous.retryTimer);
      previous.retryTimer = undefined;
    }

    const entry: UnconfirmedRevocationEntry = {
      ticketId: target.ticketId,
      sessionId: target.sessionId,
      principalKey: target.principalKey,
      surface: target.surface,
      mediaProfile: target.mediaProfile,
      reason: target.reason,
      ...(details.status !== undefined ? { status: details.status } : {}),
      unsupportedByProvider: details.unsupportedByProvider,
      retryable: details.retryable,
      attempts: details.attempts,
      expiresAtMs: target.expiresAtMs,
      lastAttemptAtMs: details.lastAttemptAtMs,
      ...(details.error !== undefined ? { error: details.error } : {}),
    };

    this.#unconfirmedRevocations.delete(target.ticketId);
    this.#unconfirmedRevocations.set(target.ticketId, entry);
    while (this.#unconfirmedRevocations.size > this.#maxUnconfirmedRevocations) {
      const oldestKey = this.#unconfirmedRevocations.keys().next().value;
      if (oldestKey === undefined) break;
      this.#clearUnconfirmedRevocation(oldestKey);
    }
    return entry;
  }

  #scheduleRevokeRetry(entry: UnconfirmedRevocationEntry): void {
    if (entry.retryTimer !== undefined) {
      this.#clearTimer(entry.retryTimer);
      entry.retryTimer = undefined;
    }
    if (this.#disposed || entry.unsupportedByProvider || !entry.retryable) {
      entry.retryable = false;
      return;
    }
    if (entry.attempts > this.#maxRevokeRetries) {
      entry.retryable = false;
      return;
    }
    const nowMs = this.#now();
    const backoffMs = Math.min(this.#maxBackoffMs, this.#baseBackoffMs * 2 ** (entry.attempts - 1));
    if (nowMs + backoffMs >= entry.expiresAtMs) {
      entry.retryable = false;
      return;
    }
    const safeDelayMs = Math.max(1, Math.min(MAX_TIMEOUT_DELAY_MS, Math.floor(backoffMs)));
    const handle = this.#setTimer(() => {
      entry.retryTimer = undefined;
      if (this.#disposed || this.#unconfirmedRevocations.get(entry.ticketId) !== entry) return;
      void this.#revokeSafe(
        {
          ticketId: entry.ticketId,
          sessionId: entry.sessionId,
          principalKey: entry.principalKey,
          surface: entry.surface,
          mediaProfile: entry.mediaProfile,
          expiresAtMs: entry.expiresAtMs,
          reason: entry.reason,
        },
        entry.attempts + 1,
      );
    }, safeDelayMs);
    handle.unref?.();
    entry.retryTimer = handle;
  }

  async #revokeSafe(target: RevokeTarget, attempt: number = 1): Promise<TicketInvalidationOutcome> {
    const nowMs = this.#now();
    try {
      const result = await this.#client.revokeTicket(target.ticketId);
      const unsupportedByProvider =
        result.unsupportedByProvider === true ||
        result.status === 404 ||
        result.status === 405 ||
        result.status === 501;
      const confirmedAtProvider =
        !unsupportedByProvider && (result.confirmedAtProvider ?? result.revoked === true);

      if (confirmedAtProvider) {
        this.#clearUnconfirmedRevocation(target.ticketId);
        return {
          ticketId: target.ticketId,
          sessionId: target.sessionId,
          principalKey: target.principalKey,
          surface: target.surface,
          mediaProfile: target.mediaProfile,
          invalidatedLocally: true,
          revokedAtProvider: true,
          unsupportedByProvider: false,
          alreadyGone: result.alreadyGone === true,
          status: result.status,
        };
      }

      if (unsupportedByProvider) {
        // Provider does not support server-side ticket deletion (e.g. live OpenAI 404/405/501).
        // Record honestly in diagnostics until expiresAtMs without spinning retries.
        this.#recordUnconfirmedRevocation(target, {
          status: result.status,
          unsupportedByProvider: true,
          retryable: false,
          attempts: attempt,
          lastAttemptAtMs: nowMs,
        });
        return {
          ticketId: target.ticketId,
          sessionId: target.sessionId,
          principalKey: target.principalKey,
          surface: target.surface,
          mediaProfile: target.mediaProfile,
          invalidatedLocally: true,
          revokedAtProvider: false,
          unsupportedByProvider: true,
          alreadyGone: false,
          status: result.status,
        };
      }

      const retryable = result.retryable === true;
      const message = result.error ?? `Instant Connect revoke returned HTTP ${result.status}`;
      this.#notifyBackgroundError({
        sessionId: target.sessionId,
        operation: "revoke",
        retryable,
        attempt,
        message,
      });
      const recorded = this.#recordUnconfirmedRevocation(target, {
        status: result.status,
        unsupportedByProvider: false,
        retryable,
        attempts: attempt,
        lastAttemptAtMs: nowMs,
        error: message,
      });
      if (recorded && retryable) {
        this.#scheduleRevokeRetry(recorded);
      }
      return {
        ticketId: target.ticketId,
        sessionId: target.sessionId,
        principalKey: target.principalKey,
        surface: target.surface,
        mediaProfile: target.mediaProfile,
        invalidatedLocally: true,
        revokedAtProvider: false,
        unsupportedByProvider: false,
        alreadyGone: false,
        status: result.status,
        retryable: recorded?.retryable ?? false,
        error: message,
      };
    } catch (error) {
      const retryable = isRetryableError(error);
      const status = extractErrorStatus(error);
      const message = safeErrorSummary(error);
      this.#notifyBackgroundError({
        sessionId: target.sessionId,
        operation: "revoke",
        retryable,
        attempt,
        message,
      });
      const recorded = this.#recordUnconfirmedRevocation(target, {
        ...(status !== undefined ? { status } : {}),
        unsupportedByProvider: false,
        retryable,
        attempts: attempt,
        lastAttemptAtMs: nowMs,
        error: message,
      });
      if (recorded && retryable) {
        this.#scheduleRevokeRetry(recorded);
      }
      return {
        ticketId: target.ticketId,
        sessionId: target.sessionId,
        principalKey: target.principalKey,
        surface: target.surface,
        mediaProfile: target.mediaProfile,
        invalidatedLocally: true,
        revokedAtProvider: false,
        unsupportedByProvider: false,
        alreadyGone: false,
        ...(status !== undefined ? { status } : {}),
        retryable: recorded?.retryable ?? false,
        error: message,
      };
    }
  }
}

export type { CallConnectMode };
