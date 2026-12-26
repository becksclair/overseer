import { addDiagnosticSink, type DiagnosticFields } from "./diagnostic-note.ts";
import { environmentSecrets, sanitize } from "./diagnostic-sanitize.ts";
import { withoutTypedText } from "./diagnostic-tools.ts";

const DEFAULT_MAX_EVENTS_PER_SESSION = 300;
const DEFAULT_MAX_AGE_MS = 10 * 60_000;
const DEFAULT_MAX_SESSIONS = 64;
const MAX_TASK_MAPPINGS = 500;
const DEFAULT_QUERY_LIMIT = 50;
const MAX_QUERY_LIMIT = 300;

export type FlightRecorderCategory =
  | "gateway"
  | "judge"
  | "brain"
  | "tool"
  | "desktop"
  | "plugin"
  | "other";

export type FlightRecorderEvent = {
  seq: number;
  at: string;
  timestampMs: number;
  type: string;
  category: FlightRecorderCategory;
  session?: string;
  task?: string;
  step?: string;
  fields: Record<string, unknown>;
};

export type FlightRecorderQuery = {
  sinceSeconds?: number;
  category?: FlightRecorderCategory | "all";
  limit?: number;
};

export type FlightRecorderQueryResult = {
  sessionId: string;
  totalRecorded: number;
  retained: number;
  evicted: number;
  events: FlightRecorderEvent[];
};

export type FlightRecorderOptions = {
  environment?: NodeJS.ProcessEnv;
  maxEventsPerSession?: number; // default 300
  maxAgeMs?: number; // default 10 * 60_000 (10 minutes)
  maxSessions?: number; // default 64
  now?: () => number;
  /** Optional fallback for unscoped events (such as judge fetches outside a session scope). */
  resolveUnscopedSession?: () => string | undefined;
};

type SessionRing = {
  events: FlightRecorderEvent[];
  totalRecorded: number;
  updatedAt: number;
};

export function categorizeFlightEvent(type: string): FlightRecorderCategory {
  if (type === "judge" || type.startsWith("judge.")) return "judge";
  if (type.startsWith("plugin.") || type.startsWith("subagent.")) return "plugin";
  if (
    type === "tool" ||
    type === "tool.start" ||
    type === "tools.bound" ||
    type === "voice_call.tool" ||
    type === "phone_call.tool"
  )
    return "tool";
  if (type.startsWith("desktop.") || type.startsWith("computer_use.") || type === "DESKTOP_EXPIRED")
    return "desktop";
  if (
    type.startsWith("brain.") ||
    type === "report.withheld" ||
    type === "report.allowed" ||
    type.startsWith("proposal.")
  )
    return "brain";
  if (
    type === "told" ||
    type === "register" ||
    type === "turn" ||
    type === "speech" ||
    type === "request" ||
    type === "request.failed" ||
    type.startsWith("analysis.") ||
    type.startsWith("call.") ||
    type.startsWith("turn.") ||
    type.startsWith("route.") ||
    type.startsWith("live.") ||
    type.startsWith("voice.") ||
    type === "compacted"
  )
    return "gateway";
  return "other";
}

/**
 * A RAM-only ring of recent diagnostic events, one ring per session. It never writes to disk or
 * SQLite, and drops everything it buffered and every secret it learned when closed.
 */
export class SessionFlightRecorder {
  readonly #maxEventsPerSession: number;
  readonly #maxAgeMs: number;
  readonly #maxSessions: number;
  readonly #now: () => number;
  readonly #resolveUnscopedSession?: () => string | undefined;
  readonly #secrets: Set<string>;
  readonly #tasks = new Map<string, { session: string }>();
  readonly #sessions = new Map<string, SessionRing>();
  /** When each session was last cleared. */
  readonly #clearedAt = new Map<string, number>();
  readonly #detach: () => void;
  #seq = 0;
  #closed = false;

  constructor(options: FlightRecorderOptions = {}) {
    this.#maxEventsPerSession = Math.max(
      1,
      Math.floor(options.maxEventsPerSession ?? DEFAULT_MAX_EVENTS_PER_SESSION),
    );
    this.#maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
    this.#maxSessions = Math.max(1, Math.floor(options.maxSessions ?? DEFAULT_MAX_SESSIONS));
    this.#now = options.now ?? Date.now;
    this.#resolveUnscopedSession = options.resolveUnscopedSession;
    this.#secrets = new Set(environmentSecrets(options.environment ?? process.env));
    this.#detach = addDiagnosticSink(this);
  }

  /** Text that a protected field received. It is removed from old and future events. */
  protect(text: string): void {
    if (this.#closed || text.trim().length < 4) return;
    this.#secrets.add(text);
    for (const ring of this.#sessions.values()) {
      for (const event of ring.events)
        event.fields = scrub(event.fields, text) as Record<string, unknown>;
    }
  }

  record(type: string, fields: DiagnosticFields = {}): void {
    if (this.#closed) return;
    const { session, task, step, ...rest } = fields;
    // Skip Analysis Brain's own meta-diagnostics so querying telemetry doesn't feed back into the ring.
    if (
      rest.analysis === true ||
      (typeof rest.thread === "string" && rest.thread.startsWith("ephemeral:analysis-"))
    )
      return;
    const known = task === undefined ? undefined : this.#tasks.get(task);
    if (task !== undefined && session !== undefined && known?.session !== session) {
      this.#tasks.set(task, { session });
      if (this.#tasks.size > MAX_TASK_MAPPINGS)
        this.#tasks.delete(this.#tasks.keys().next().value!);
    }
    const sessionId = session ?? known?.session ?? this.#resolveUnscopedSession?.();
    if (sessionId === undefined) return;

    const now = this.#now();
    // A judge can answer after the clearing with what it was asked before.
    if (
      typeof rest.latencyMs === "number" &&
      now - rest.latencyMs <= (this.#clearedAt.get(sessionId) ?? -Infinity)
    )
      return;
    let ring = this.#sessions.get(sessionId);
    if (ring) {
      this.#sessions.delete(sessionId);
      this.#sessions.set(sessionId, ring);
    } else {
      ring = { events: [], totalRecorded: 0, updatedAt: now };
      this.#sessions.set(sessionId, ring);
      while (this.#sessions.size > this.#maxSessions) {
        const oldest = this.#sessions.keys().next().value;
        if (oldest === undefined) break;
        this.#sessions.delete(oldest);
      }
    }

    this.#prune(ring, now);
    ring.updatedAt = now;

    let safeFields: Record<string, unknown> = rest;
    if (
      (type === "tool" || type === "tool.start") &&
      typeof safeFields.name === "string" &&
      "args" in safeFields
    ) {
      safeFields = { ...safeFields, args: withoutTypedText(safeFields.name, safeFields.args) };
    }

    ring.events.push({
      seq: this.#seq++,
      at: new Date(now).toISOString(),
      timestampMs: now,
      type,
      category: categorizeFlightEvent(type),
      session: sessionId,
      ...(task !== undefined && { task }),
      ...(step !== undefined && { step }),
      fields: sanitize(safeFields, this.#secrets),
    });
    ring.totalRecorded++;
    while (ring.events.length > this.#maxEventsPerSession) ring.events.shift();
  }

  query(sessionId: string, filter: FlightRecorderQuery = {}): FlightRecorderQueryResult {
    const ring = this.#sessions.get(sessionId);
    if (!ring) return { sessionId, totalRecorded: 0, retained: 0, evicted: 0, events: [] };

    const now = this.#now();
    this.#prune(ring, now);

    let events = ring.events;
    if (filter.category !== undefined && filter.category !== "all")
      events = events.filter((event) => event.category === filter.category);
    if (filter.sinceSeconds !== undefined && filter.sinceSeconds > 0) {
      const earliest = now - filter.sinceSeconds * 1000;
      events = events.filter((event) => event.timestampMs >= earliest);
    }

    const requested = filter.limit ?? DEFAULT_QUERY_LIMIT;
    const limit = Number.isFinite(requested)
      ? Math.max(0, Math.min(MAX_QUERY_LIMIT, Math.floor(requested)))
      : DEFAULT_QUERY_LIMIT;
    return {
      sessionId,
      totalRecorded: ring.totalRecorded,
      retained: ring.events.length,
      evicted: ring.totalRecorded - ring.events.length,
      events: limit === 0 ? [] : events.slice(-limit),
    };
  }

  clearSession(sessionId: string): void {
    this.#sessions.delete(sessionId);
    this.#clearedAt.delete(sessionId);
    this.#clearedAt.set(sessionId, this.#now());
    if (this.#clearedAt.size > this.#maxSessions)
      this.#clearedAt.delete(this.#clearedAt.keys().next().value!);
    for (const [task, mapping] of this.#tasks)
      if (mapping.session === sessionId) this.#tasks.delete(task);
  }

  activeSessionCount(): number {
    return this.#sessions.size;
  }

  /** Detaches from diagnostics and wipes every buffered event, task mapping and secret. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#detach();
    this.#sessions.clear();
    this.#clearedAt.clear();
    this.#tasks.clear();
    this.#secrets.clear();
  }

  #prune(ring: SessionRing, now: number): void {
    ring.events = ring.events.filter((event) => now - event.timestampMs <= this.#maxAgeMs);
  }
}

function scrub(value: unknown, secret: string): unknown {
  if (typeof value === "string") return value.replaceAll(secret, "[redacted]");
  if (Array.isArray(value)) return value.map((item) => scrub(item, secret));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key.replaceAll(secret, "[redacted]"),
        scrub(item, secret),
      ]),
    );
  }
  return value;
}
