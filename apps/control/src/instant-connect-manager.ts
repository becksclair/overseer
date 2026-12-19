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
export const DEFAULT_INSTANT_CONNECT_MAX_CACHED_SESSIONS = 64 as const;
export const DEFAULT_LATENCY_RING_CAPACITY_PER_SURFACE = 200 as const;
const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;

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
  alreadyGone: boolean;
  status: number;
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
  surface: CallConnectSurface;
  sdp: string;
  dcid?: number;
  session?: Record<string, unknown> & { model: string };
  app?: Record<string, unknown>;
  /** Opaque hash/version of effective persona + settings + phone-auth state. */
  configFingerprint?: string;
  /** Cached startup briefing baked into the ticket's instructions/input for delta computation. */
  warmedBriefing?: string;
  signal?: AbortSignal;
}

export interface ConsumeTicketOptions {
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
  ticketId: string;
  surface: CallConnectSurface;
  expiresAtMs: number;
  createdAtMs: number;
  refreshedAtMs: number;
  refreshedCount: number;
  consecutiveRefreshFailures: number;
  configFingerprint?: string;
  dcid?: number;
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
  maxCachedSessions?: number;
  latencyCapacityPerSurface?: number;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => InstantConnectTimerHandle;
  clearTimer?: (handle: InstantConnectTimerHandle) => void;
  /** Optional provider for a fresh SDP/session payload during background refresh. */
  resolveRefreshInput?: (context: {
    sessionId: string;
    surface: CallConnectSurface;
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
    surface: CallConnectSurface;
    previousTicketId: string;
    ticket: ManagedInstantConnectTicket;
  }) => void;
  onTicketInvalidated?: (event: {
    sessionId: string;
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
  sessionId: string;
  generation: number;
  surface: CallConnectSurface;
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

function isRetryableError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "retryable" in error) {
    return (error as { retryable?: unknown }).retryable === true;
  }
  return false;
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

/**
 * Manages per-session pre-warmed OpenAI Instant Connect tickets with:
 * - Bounded 1-ticket-per-session cache + global LRU cap
 * - Unref'd proactive refresh timers (default 80% TTL) with exponential backoff
 * - Automatic invalidation on settings, persona, session-reset, or phone-auth changes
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
  readonly #maxCachedSessions: number;
  readonly #maxFallbackReasons: number;
  readonly #now: () => number;
  readonly #setTimer: (callback: () => void, delayMs: number) => InstantConnectTimerHandle;
  readonly #clearTimer: (handle: InstantConnectTimerHandle) => void;
  readonly #resolveRefreshInput?: InstantConnectManagerOptions["resolveRefreshInput"];
  readonly #onTicketReplaced?: InstantConnectManagerOptions["onTicketReplaced"];
  readonly #onTicketInvalidated?: InstantConnectManagerOptions["onTicketInvalidated"];
  readonly #onBackgroundError?: InstantConnectManagerOptions["onBackgroundError"];

  readonly #entries = new Map<string, TicketEntry>();
  readonly #activeGenerations = new Map<string, number>();
  readonly #pendingWarmGenerations = new Map<string, number>();
  readonly #lastFallbackReason = new Map<string, InstantConnectFallbackReason>();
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
    this.#maxCachedSessions = Math.floor(
      validateFiniteNumberOption(
        options.maxCachedSessions,
        DEFAULT_INSTANT_CONNECT_MAX_CACHED_SESSIONS,
        1,
        "maxCachedSessions",
      ),
    );
    this.#maxFallbackReasons = this.#maxCachedSessions * 4;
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

  peek(sessionId: string): CachedTicketSnapshot | null {
    const normalizedId = sessionId.trim();
    if (!normalizedId) return null;
    const entry = this.#entries.get(normalizedId);
    if (!entry) return null;
    this.#touchEntry(entry);
    return {
      sessionId: entry.sessionId,
      ticketId: entry.ticket.id,
      surface: entry.surface,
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

  /**
   * Pre-warms an Instant Connect ticket for `sessionId`. Enforces max 1 active ticket per
   * session by replacing and revoking any previous cached ticket only after `createTicket`
   * succeeds (preserving an existing valid ticket if replacement fails), while guarding against
   * concurrent consumption, invalidation, or shutdown while the network call is in flight.
   */
  async warmSession(input: WarmSessionTicketInput): Promise<ManagedInstantConnectTicket> {
    if (this.#disposed) {
      throw new Error("InstantConnectManager has been disposed");
    }
    const sessionId = input.sessionId.trim();
    if (!sessionId) {
      throw new Error("sessionId is required to warm an Instant Connect ticket");
    }

    const warmGeneration = ++this.#nextGeneration;
    this.#pendingWarmGenerations.set(sessionId, warmGeneration);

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
      if (this.#pendingWarmGenerations.get(sessionId) === warmGeneration) {
        this.#pendingWarmGenerations.delete(sessionId);
      }
      throw error;
    }

    // If invalidated, consumed, superseded by a newer warm, or disposed while createTicket was in
    // flight, revoke the newly created ticket immediately without touching any newer state.
    if (this.#disposed || this.#pendingWarmGenerations.get(sessionId) !== warmGeneration) {
      this.#revokeInBackground(sessionId, ticket.id);
      throw new Error("Instant Connect warmup superseded before completion");
    }
    this.#pendingWarmGenerations.delete(sessionId);

    const existing = this.#entries.get(sessionId);
    if (existing) {
      this.#removeEntry(existing, "superseded", true);
    }

    this.#activeGenerations.set(sessionId, warmGeneration);
    this.#evictOverflowBeforeInsert(sessionId);

    const entry: TicketEntry = {
      sessionId,
      generation: warmGeneration,
      surface: input.surface,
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

    this.#entries.set(sessionId, entry);
    this.#lastFallbackReason.delete(sessionId);
    this.#scheduleProactiveRefresh(entry);
    return ticket;
  }

  /**
   * Atomically consumes the pre-warmed ticket for `sessionId` (single-use).
   * Returns clean fallback metadata if missing, already consumed, expired, invalidated,
   * or mismatched against the current surface/dcid/config fingerprint.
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

    const entry = this.#entries.get(normalizedId);
    if (!entry) {
      this.#pendingWarmGenerations.delete(normalizedId);
      return {
        ok: false,
        connectMode: "instant_connect_fallback",
        fallbackReason: this.#lastFallbackReason.get(normalizedId) ?? "not_warmed",
      };
    }

    // Consume atomically: clear timer, drop pending warmups, and release generation so any
    // in-flight refresh drops.
    this.#pendingWarmGenerations.delete(normalizedId);
    this.#releaseGenerationIfMatch(normalizedId, entry.generation);
    this.#clearEntryTimer(entry);
    this.#entries.delete(normalizedId);

    if (entry.refreshInFlight) {
      // A proactive refresh is already in flight and may have replaced this ticket server-side;
      // fall back cleanly instead of handing out a potentially superseded ticket.
      this.#recordFallbackReason(normalizedId, "refresh_in_flight");
      this.#notifyInvalidated(normalizedId, entry.ticket.id, "superseded");
      this.#revokeInBackground(normalizedId, entry.ticket.id);
      return {
        ok: false,
        connectMode: "instant_connect_fallback",
        fallbackReason: "refresh_in_flight",
        ticketId: entry.ticket.id,
      };
    }

    const nowMs = this.#now();
    if (nowMs >= entry.ticket.expiresAtMs - this.#expirySafetyMarginMs) {
      this.#recordFallbackReason(normalizedId, "expired");
      this.#notifyInvalidated(normalizedId, entry.ticket.id, "expired");
      this.#revokeInBackground(normalizedId, entry.ticket.id);
      return {
        ok: false,
        connectMode: "instant_connect_fallback",
        fallbackReason: "expired",
        ticketId: entry.ticket.id,
      };
    }

    const surfaceMismatch =
      options.expectedSurface !== undefined && entry.surface !== options.expectedSurface;
    const dcidMismatch =
      options.expectedDcid !== undefined && entry.ticket.dcid !== options.expectedDcid;
    const fingerprintMismatch =
      options.expectedConfigFingerprint !== undefined &&
      entry.configFingerprint !== options.expectedConfigFingerprint;

    if (surfaceMismatch || dcidMismatch || fingerprintMismatch) {
      this.#recordFallbackReason(normalizedId, "config_mismatch");
      this.#notifyInvalidated(normalizedId, entry.ticket.id, "config_mismatch");
      this.#revokeInBackground(normalizedId, entry.ticket.id);
      return {
        ok: false,
        connectMode: "instant_connect_fallback",
        fallbackReason: "config_mismatch",
        ticketId: entry.ticket.id,
      };
    }

    this.#recordFallbackReason(normalizedId, "already_consumed");
    return {
      ok: true,
      connectMode: "instant_connect",
      ticket: entry.ticket,
      surface: entry.surface,
      ...(entry.configFingerprint !== undefined
        ? { configFingerprint: entry.configFingerprint }
        : {}),
      ...(entry.warmedBriefing !== undefined ? { warmedBriefing: entry.warmedBriefing } : {}),
      ticketAgeMs: Math.max(0, nowMs - entry.ticket.createdAtMs),
      refreshedCount: entry.refreshedCount,
    };
  }

  /** Cancels timers, removes cached ticket for `sessionId`, and revokes it remotely. */
  async invalidateSession(
    sessionId: string,
    reason: InstantConnectInvalidationReason,
  ): Promise<boolean> {
    const normalizedId = sessionId.trim();
    if (!normalizedId) return false;
    this.#activeGenerations.delete(normalizedId);
    this.#pendingWarmGenerations.delete(normalizedId);
    this.#recordFallbackReason(normalizedId, reason);
    const entry = this.#entries.get(normalizedId);
    if (!entry) return false;
    this.#removeEntry(entry, reason, false);
    await this.#revokeSafe(normalizedId, entry.ticket.id);
    return true;
  }

  /** Invalidates all cached session tickets with the given reason. */
  async invalidateAll(reason: InstantConnectInvalidationReason): Promise<number> {
    const entries = Array.from(this.#entries.values());
    const activeSessions = new Set<string>([
      ...this.#activeGenerations.keys(),
      ...this.#pendingWarmGenerations.keys(),
      ...entries.map((entry) => entry.sessionId),
    ]);
    this.#activeGenerations.clear();
    this.#pendingWarmGenerations.clear();
    for (const sessionId of activeSessions) {
      this.#recordFallbackReason(sessionId, reason);
    }
    for (const entry of entries) {
      this.#removeEntry(entry, reason, false);
    }
    await Promise.all(entries.map((entry) => this.#revokeSafe(entry.sessionId, entry.ticket.id)));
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

  /** Stops all proactive timers, revokes active tickets, and prevents new warmups. */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    await this.invalidateAll("shutdown");
    this.#activeGenerations.clear();
    this.#pendingWarmGenerations.clear();
    this.#lastFallbackReason.clear();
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

  #releaseGenerationIfMatch(sessionId: string, generation: number): void {
    if (this.#activeGenerations.get(sessionId) === generation) {
      this.#activeGenerations.delete(sessionId);
    }
  }

  #touchEntry(entry: TicketEntry): void {
    if (this.#entries.get(entry.sessionId) === entry) {
      this.#entries.delete(entry.sessionId);
      this.#entries.set(entry.sessionId, entry);
    }
  }

  #recordFallbackReason(sessionId: string, reason: InstantConnectFallbackReason): void {
    if (this.#disposed) return;
    this.#lastFallbackReason.delete(sessionId);
    this.#lastFallbackReason.set(sessionId, reason);
    while (this.#lastFallbackReason.size > this.#maxFallbackReasons) {
      const oldest = this.#lastFallbackReason.keys().next().value;
      if (oldest === undefined) break;
      this.#lastFallbackReason.delete(oldest);
    }
  }

  #notifyInvalidated(
    sessionId: string,
    ticketId: string,
    reason: InstantConnectInvalidationReason,
  ): void {
    if (!this.#onTicketInvalidated) return;
    try {
      this.#onTicketInvalidated({ sessionId, ticketId, reason });
    } catch {
      // Isolate listener errors so eviction and revocation still complete.
    }
  }

  #notifyTicketReplaced(
    sessionId: string,
    surface: CallConnectSurface,
    previousTicketId: string,
    ticket: ManagedInstantConnectTicket,
  ): void {
    if (!this.#onTicketReplaced) return;
    try {
      this.#onTicketReplaced({ sessionId, surface, previousTicketId, ticket });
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

  #removeEntry(
    entry: TicketEntry,
    reason: InstantConnectInvalidationReason,
    revokeAsync: boolean,
  ): void {
    this.#clearEntryTimer(entry);
    if (this.#entries.get(entry.sessionId) === entry) {
      this.#entries.delete(entry.sessionId);
    }
    this.#releaseGenerationIfMatch(entry.sessionId, entry.generation);
    this.#notifyInvalidated(entry.sessionId, entry.ticket.id, reason);
    if (revokeAsync) {
      this.#revokeInBackground(entry.sessionId, entry.ticket.id);
    }
  }

  #evictOverflowBeforeInsert(incomingSessionId: string): void {
    while (this.#entries.size >= this.#maxCachedSessions) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey === undefined || oldestKey === incomingSessionId) break;
      const oldest = this.#entries.get(oldestKey);
      if (!oldest) break;
      this.#recordFallbackReason(oldestKey, "evicted");
      this.#removeEntry(oldest, "evicted", true);
    }
  }

  #scheduleProactiveRefresh(entry: TicketEntry): void {
    this.#clearEntryTimer(entry);
    if (this.#disposed || this.#entries.get(entry.sessionId) !== entry) return;

    const nowMs = this.#now();
    const remainingMs = entry.ticket.expiresAtMs - nowMs;
    const latestSafeDelayMs = remainingMs - this.#expirySafetyMarginMs;
    if (latestSafeDelayMs <= 0) {
      this.#recordFallbackReason(entry.sessionId, "expired");
      this.#removeEntry(entry, "expired", true);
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
      this.#entries.get(entry.sessionId) !== entry ||
      this.#activeGenerations.get(entry.sessionId) !== entry.generation
    ) {
      return;
    }

    entry.refreshInFlight = true;
    try {
      const overrides = this.#resolveRefreshInput
        ? await this.#resolveRefreshInput({
            sessionId: entry.sessionId,
            surface: entry.surface,
            ticket: entry.ticket,
          })
        : null;

      if (
        this.#disposed ||
        this.#entries.get(entry.sessionId) !== entry ||
        this.#activeGenerations.get(entry.sessionId) !== entry.generation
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
        this.#entries.get(entry.sessionId) !== entry ||
        this.#activeGenerations.get(entry.sessionId) !== entry.generation
      ) {
        if (refreshed.outcome === "replaced") {
          this.#revokeInBackground(entry.sessionId, refreshed.ticket.id);
        }
        return;
      }

      if (refreshed.outcome === "replaced") {
        entry.offerSdp = nextOfferSdp;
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
        this.#notifyTicketReplaced(
          entry.sessionId,
          entry.surface,
          refreshed.previousTicketId,
          refreshed.ticket,
        );
      }

      this.#scheduleProactiveRefresh(entry);
    } catch (error) {
      if (
        this.#disposed ||
        this.#entries.get(entry.sessionId) !== entry ||
        this.#activeGenerations.get(entry.sessionId) !== entry.generation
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
        this.#recordFallbackReason(entry.sessionId, "refresh_failed");
        this.#removeEntry(entry, "refresh_failed", true);
      }
    } finally {
      entry.refreshInFlight = false;
    }
  }

  #revokeInBackground(sessionId: string, ticketId: string): void {
    void this.#revokeSafe(sessionId, ticketId);
  }

  async #revokeSafe(sessionId: string, ticketId: string): Promise<void> {
    try {
      await this.#client.revokeTicket(ticketId);
    } catch (error) {
      this.#notifyBackgroundError({
        sessionId,
        operation: "revoke",
        retryable: isRetryableError(error),
        attempt: 1,
        message: safeErrorSummary(error),
      });
    }
  }
}

export type { CallConnectMode };
