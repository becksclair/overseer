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
  readonly #now: () => number;
  readonly #setTimer: (callback: () => void, delayMs: number) => InstantConnectTimerHandle;
  readonly #clearTimer: (handle: InstantConnectTimerHandle) => void;
  readonly #resolveRefreshInput?: InstantConnectManagerOptions["resolveRefreshInput"];
  readonly #onTicketReplaced?: InstantConnectManagerOptions["onTicketReplaced"];
  readonly #onTicketInvalidated?: InstantConnectManagerOptions["onTicketInvalidated"];
  readonly #onBackgroundError?: InstantConnectManagerOptions["onBackgroundError"];

  readonly #entries = new Map<string, TicketEntry>();
  readonly #generations = new Map<string, number>();
  readonly #lastFallbackReason = new Map<string, InstantConnectFallbackReason>();
  #disposed = false;

  constructor(options: InstantConnectManagerOptions) {
    this.#client = options.client;
    const ratio = options.refreshRatio ?? DEFAULT_INSTANT_CONNECT_REFRESH_RATIO;
    if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) {
      throw new RangeError("refreshRatio must be strictly between 0 and 1");
    }
    this.#refreshRatio = ratio;
    this.#expirySafetyMarginMs = Math.max(
      0,
      options.expirySafetyMarginMs ?? DEFAULT_INSTANT_CONNECT_EXPIRY_SAFETY_MARGIN_MS,
    );
    this.#minRefreshDelayMs = Math.max(
      1,
      options.minRefreshDelayMs ?? DEFAULT_INSTANT_CONNECT_MIN_REFRESH_DELAY_MS,
    );
    this.#baseBackoffMs = Math.max(
      1,
      options.baseBackoffMs ?? DEFAULT_INSTANT_CONNECT_BASE_BACKOFF_MS,
    );
    this.#maxBackoffMs = Math.max(
      this.#baseBackoffMs,
      options.maxBackoffMs ?? DEFAULT_INSTANT_CONNECT_MAX_BACKOFF_MS,
    );
    this.#maxRefreshRetries = Math.max(
      0,
      Math.floor(options.maxRefreshRetries ?? DEFAULT_INSTANT_CONNECT_MAX_REFRESH_RETRIES),
    );
    this.#maxCachedSessions = Math.max(
      1,
      Math.floor(options.maxCachedSessions ?? DEFAULT_INSTANT_CONNECT_MAX_CACHED_SESSIONS),
    );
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
    const entry = this.#entries.get(sessionId);
    if (!entry) return null;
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
   * session by revoking any previous cached ticket for that session and guarding against
   * concurrent invalidation or shutdown while the network call is in flight.
   */
  async warmSession(input: WarmSessionTicketInput): Promise<ManagedInstantConnectTicket> {
    if (this.#disposed) {
      throw new Error("InstantConnectManager has been disposed");
    }
    const sessionId = input.sessionId.trim();
    if (!sessionId) {
      throw new Error("sessionId is required to warm an Instant Connect ticket");
    }

    const generation = this.#bumpGeneration(sessionId);
    const existing = this.#entries.get(sessionId);
    if (existing) {
      this.#removeEntry(existing, "superseded", true);
    }

    const ticket = await this.#client.createTicket({
      sdp: input.sdp,
      dcid: input.dcid,
      session: input.session,
      app: input.app,
      signal: input.signal,
    });

    // If invalidated, superseded, or disposed while createTicket was in flight, revoke immediately.
    if (this.#disposed || this.#generations.get(sessionId) !== generation) {
      this.#revokeInBackground(sessionId, ticket.id);
      throw new Error("Instant Connect warmup superseded before completion");
    }

    this.#evictOverflowBeforeInsert(sessionId);

    const entry: TicketEntry = {
      sessionId,
      generation,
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

    const entry = this.#entries.get(sessionId);
    if (!entry) {
      return {
        ok: false,
        connectMode: "instant_connect_fallback",
        fallbackReason: this.#lastFallbackReason.get(sessionId) ?? "not_warmed",
      };
    }

    // Consume atomically: clear timer, advance generation so any in-flight refresh drops.
    this.#bumpGeneration(sessionId);
    this.#clearEntryTimer(entry);
    this.#entries.delete(sessionId);

    const nowMs = this.#now();
    if (nowMs >= entry.ticket.expiresAtMs - this.#expirySafetyMarginMs) {
      this.#lastFallbackReason.set(sessionId, "expired");
      this.#onTicketInvalidated?.({
        sessionId,
        ticketId: entry.ticket.id,
        reason: "expired",
      });
      this.#revokeInBackground(sessionId, entry.ticket.id);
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
      this.#lastFallbackReason.set(sessionId, "config_mismatch");
      this.#onTicketInvalidated?.({
        sessionId,
        ticketId: entry.ticket.id,
        reason: "config_mismatch",
      });
      this.#revokeInBackground(sessionId, entry.ticket.id);
      return {
        ok: false,
        connectMode: "instant_connect_fallback",
        fallbackReason: "config_mismatch",
        ticketId: entry.ticket.id,
      };
    }

    this.#lastFallbackReason.set(sessionId, "already_consumed");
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
    this.#bumpGeneration(sessionId);
    this.#lastFallbackReason.set(sessionId, reason);
    const entry = this.#entries.get(sessionId);
    if (!entry) return false;
    this.#removeEntry(entry, reason, false);
    await this.#revokeSafe(sessionId, entry.ticket.id);
    return true;
  }

  /** Invalidates all cached session tickets with the given reason. */
  async invalidateAll(reason: InstantConnectInvalidationReason): Promise<number> {
    const entries = Array.from(this.#entries.values());
    const knownSessions = new Set<string>([
      ...this.#generations.keys(),
      ...entries.map((entry) => entry.sessionId),
    ]);
    for (const sessionId of knownSessions) {
      this.#bumpGeneration(sessionId);
      this.#lastFallbackReason.set(sessionId, reason);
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

  #bumpGeneration(sessionId: string): number {
    const next = (this.#generations.get(sessionId) ?? 0) + 1;
    this.#generations.set(sessionId, next);
    return next;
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
    this.#onTicketInvalidated?.({
      sessionId: entry.sessionId,
      ticketId: entry.ticket.id,
      reason,
    });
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
      this.#bumpGeneration(oldestKey);
      this.#lastFallbackReason.set(oldestKey, "evicted");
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
      this.#bumpGeneration(entry.sessionId);
      this.#lastFallbackReason.set(entry.sessionId, "expired");
      this.#removeEntry(entry, "expired", true);
      return;
    }

    const targetDelayMs = Math.floor(remainingMs * this.#refreshRatio);
    const delayMs = Math.max(this.#minRefreshDelayMs, Math.min(targetDelayMs, latestSafeDelayMs));
    this.#armRefreshTimer(entry, delayMs);
  }

  #armRefreshTimer(entry: TicketEntry, delayMs: number): void {
    this.#clearEntryTimer(entry);
    const handle = this.#setTimer(() => {
      entry.refreshTimer = undefined;
      void this.#runRefresh(entry);
    }, delayMs);
    handle.unref?.();
    entry.refreshTimer = handle;
  }

  async #runRefresh(entry: TicketEntry): Promise<void> {
    if (
      this.#disposed ||
      entry.refreshInFlight ||
      this.#entries.get(entry.sessionId) !== entry ||
      this.#generations.get(entry.sessionId) !== entry.generation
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
        this.#generations.get(entry.sessionId) !== entry.generation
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
        this.#generations.get(entry.sessionId) !== entry.generation
      ) {
        if (refreshed.outcome === "replaced") {
          this.#revokeInBackground(entry.sessionId, refreshed.ticket.id);
        }
        return;
      }

      entry.offerSdp = nextOfferSdp;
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

      if (refreshed.outcome === "replaced") {
        this.#onTicketReplaced?.({
          sessionId: entry.sessionId,
          surface: entry.surface,
          previousTicketId: refreshed.previousTicketId,
          ticket: refreshed.ticket,
        });
      }

      this.#scheduleProactiveRefresh(entry);
    } catch (error) {
      if (
        this.#disposed ||
        this.#entries.get(entry.sessionId) !== entry ||
        this.#generations.get(entry.sessionId) !== entry.generation
      ) {
        return;
      }

      const retryable = isRetryableError(error);
      entry.consecutiveRefreshFailures += 1;
      const attempt = entry.consecutiveRefreshFailures;
      this.#onBackgroundError?.({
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
        this.#bumpGeneration(entry.sessionId);
        this.#lastFallbackReason.set(entry.sessionId, "refresh_failed");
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
      this.#onBackgroundError?.({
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
