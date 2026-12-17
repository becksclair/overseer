import { environmentSecrets, sanitize } from "./diagnostic-sanitize.ts";

export type AffectTraceEntry = {
  seq: number;
  at: string;
  timestampMs: number;
  triggerReason: string;
  baselineReady: boolean;
  baselineSamples?: number;
  smoothedDeltas?: Record<string, number>;
  fatigue?: {
    perclos30s?: number;
    blinkCount?: number;
    blinksPerMin?: number;
    yawnCount?: number;
    [key: string]: unknown;
  };
  contradictions?: string[];
  perceivedState?: Record<string, number>;
  topState?: string;
  socialAction?: string;
  effectiveAction?: string;
  suppressedReason?: string | null;
  cueText?: string | null;
  ownerGateStatus?: string;
  cooldownRemainingMs?: number;
  analysisSuppressed?: boolean;
};

export type AffectTraceInput = Omit<AffectTraceEntry, "seq" | "at" | "timestampMs"> & {
  timestampMs?: number;
};

export type AffectTraceQuery = {
  sinceSeconds?: number;
  limit?: number;
};

export type AffectTraceQueryResult = {
  sessionId: string;
  totalRecorded: number;
  retained: number;
  evicted: number;
  entries: AffectTraceEntry[];
};

type SessionTrace = {
  entries: AffectTraceEntry[];
  totalRecorded: number;
  evicted: number;
  nextSeq: number;
};

const DEFAULT_MAX_ENTRIES_PER_SESSION = 40;
const DEFAULT_MAX_SESSIONS = 64;
const DEFAULT_QUERY_LIMIT = 20;
const MAX_QUERY_LIMIT = 40;

const positiveInteger = (value: number | undefined, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : fallback;

/**
 * A bounded, RAM-only ring of affect transitions per session. Entries are sanitized on the way
 * in, never written to disk, SQLite, or Hindsight, and never offered to the diagnostic log.
 */
export class AffectTraceRing {
  private readonly sessions = new Map<string, SessionTrace>();
  private readonly maxEntriesPerSession: number;
  private readonly maxSessions: number;
  private readonly now: () => number;

  constructor(
    options: {
      maxEntriesPerSession?: number;
      maxSessions?: number;
      now?: () => number;
    } = {},
  ) {
    this.maxEntriesPerSession = positiveInteger(
      options.maxEntriesPerSession,
      DEFAULT_MAX_ENTRIES_PER_SESSION,
    );
    this.maxSessions = positiveInteger(options.maxSessions, DEFAULT_MAX_SESSIONS);
    this.now = options.now ?? Date.now;
  }

  record(sessionId: string, input: AffectTraceInput): AffectTraceEntry {
    const timestampMs =
      typeof input.timestampMs === "number" && Number.isFinite(input.timestampMs)
        ? input.timestampMs
        : this.now();
    const secrets = environmentSecrets(process.env);
    // Sanitize each field value individually under a neutral key so disk-log key redaction
    // (which scrubs `perceivedState` / `cueText` in persistent diagnostics) never blanks out
    // the RAM-only affect trace, while credentials, data URIs, and encoded blobs stay scrubbed.
    const cleanValue = <T>(value: T): T => {
      const wrapped = sanitize({ value }, secrets);
      return wrapped.value as T;
    };
    const safe: Record<string, unknown> = {};
    for (const [key, value] of Object.entries({
      triggerReason: input.triggerReason,
      baselineReady: input.baselineReady,
      baselineSamples: input.baselineSamples,
      smoothedDeltas: input.smoothedDeltas,
      fatigue: input.fatigue,
      contradictions: input.contradictions,
      perceivedState: input.perceivedState,
      topState: input.topState,
      socialAction: input.socialAction,
      effectiveAction: input.effectiveAction,
      suppressedReason: input.suppressedReason,
      cueText: input.cueText,
      ownerGateStatus: input.ownerGateStatus,
      cooldownRemainingMs: input.cooldownRemainingMs,
      analysisSuppressed: input.analysisSuppressed,
    })) {
      if (value !== undefined) safe[key] = cleanValue(value);
    }

    let trace = this.sessions.get(sessionId);
    if (!trace) {
      if (this.sessions.size >= this.maxSessions) {
        const oldest = this.sessions.keys().next().value;
        if (oldest !== undefined) this.sessions.delete(oldest);
      }
      trace = { entries: [], totalRecorded: 0, evicted: 0, nextSeq: 0 };
      this.sessions.set(sessionId, trace);
    }

    const entry = {
      ...safe,
      seq: ++trace.nextSeq,
      timestampMs,
      at: new Date(timestampMs).toISOString(),
    } as AffectTraceEntry;

    if (trace.entries.length >= this.maxEntriesPerSession) {
      trace.entries.shift();
      trace.evicted++;
    }
    trace.entries.push(entry);
    trace.totalRecorded++;
    return structuredClone(entry);
  }

  query(sessionId: string, filter: AffectTraceQuery = {}): AffectTraceQueryResult {
    const trace = this.sessions.get(sessionId);
    const requested = filter.limit ?? DEFAULT_QUERY_LIMIT;
    const limit = Math.max(
      1,
      Math.min(
        MAX_QUERY_LIMIT,
        this.maxEntriesPerSession,
        Number.isFinite(requested) ? Math.floor(requested) : DEFAULT_QUERY_LIMIT,
      ),
    );
    const sinceSeconds =
      typeof filter.sinceSeconds === "number" && Number.isFinite(filter.sinceSeconds)
        ? Math.max(0, filter.sinceSeconds)
        : undefined;
    const cutoff = sinceSeconds === undefined ? undefined : this.now() - sinceSeconds * 1000;
    const entries =
      trace === undefined
        ? []
        : trace.entries
            .filter((entry) => cutoff === undefined || entry.timestampMs >= cutoff)
            .slice(-limit)
            .map((entry) => structuredClone(entry));

    return {
      sessionId,
      totalRecorded: trace?.totalRecorded ?? 0,
      retained: trace?.entries.length ?? 0,
      evicted: trace?.evicted ?? 0,
      entries,
    };
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  clearAll(): void {
    this.sessions.clear();
  }

  size(sessionId: string): number {
    return this.sessions.get(sessionId)?.entries.length ?? 0;
  }
}
