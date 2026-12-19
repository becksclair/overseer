/**
 * Separate, RAM-only, strictly metadata-only self-diagnostics ring for Analysis Mode.
 *
 * Completely isolated from `SessionFlightRecorder` and `diagnostic-note` sinks so querying
 * Analysis Mode's own latency never causes telemetry recursion or leaks conversation payloads.
 *
 * STRICT PRIVACY INVARIANT:
 *   NEVER stores transcripts, question text, spoken answers, tool arguments, tool results,
 *   camera frames, or memory payloads.
 */

export type AnalysisSelfQueryStatus =
  | "in_progress"
  | "completed"
  | "interrupted"
  | "superseded"
  | "failed"
  | "cancelled";

export type AnalysisSelfAudioGatePhase = "open" | "greeting" | "muted" | "readout";

export type AnalysisSelfSwapOutcome = "none" | "succeeded" | "failed" | "fallback";

export type AnalysisSelfQueryStagesMs = {
  recognitionToDispatchMs?: number | null;
  snapshotBuildMs?: number | null;
  pluginInventoryMs?: number | null;
  brainTimeToFirstTokenMs?: number | null;
  brainTotalMs?: number | null;
  readoutAuthMs?: number | null;
  observedAudioOnsetMs?: number | null; // measured when client/realtime observes first audible frame; null when unmeasured
  totalToReadoutAuthMs?: number | null;
  totalToAudioOnsetMs?: number | null;
};

export type AnalysisSelfToolCallTiming = {
  toolName: string;
  durationMs: number;
  ok: boolean;
};

export type AnalysisSelfAudioGateEvent = {
  phase: AnalysisSelfAudioGatePhase;
  atMs: number;
  reason?: string;
};

export type AnalysisSelfQueryTiming = {
  analysisEpoch: number;
  querySeq: number;
  startedAt: string;
  startedAtMs: number;
  status: AnalysisSelfQueryStatus;
  stagesMs: AnalysisSelfQueryStagesMs;
  toolCalls: Array<AnalysisSelfToolCallTiming>;
  audioGateEvents: Array<AnalysisSelfAudioGateEvent>;
  swapOutcome?: AnalysisSelfSwapOutcome;
  note?: string | null; // bounded sanitized metadata note (e.g. error code), never user/assistant speech
};

export type AnalysisSelfStageSummaryMs = {
  recognitionToDispatchMs: number | null;
  snapshotBuildMs: number | null;
  pluginInventoryMs: number | null;
  brainTimeToFirstTokenMs: number | null;
  brainTotalMs: number | null;
  readoutAuthMs: number | null;
  observedAudioOnsetMs: number | null;
  totalToReadoutAuthMs: number | null;
  totalToAudioOnsetMs: number | null;
};

export type AnalysisSelfDiagnosticsQueryResult = {
  sessionId: string;
  available: boolean;
  totalRecorded: number;
  retained: number;
  evicted: number;
  summary: {
    count: number;
    completedCount: number;
    p50Ms: AnalysisSelfStageSummaryMs;
    latest: AnalysisSelfQueryTiming | null;
    latestCompleted: AnalysisSelfQueryTiming | null;
  };
  queries: AnalysisSelfQueryTiming[];
};

export type AnalysisSelfDiagnosticsOptions = {
  maxQueriesPerSession?: number;
  maxSessions?: number;
  now?: () => number;
};

const DEFAULT_MAX_QUERIES_PER_SESSION = 40;
const DEFAULT_MAX_SESSIONS = 64;
const MAX_TOOL_CALLS_PER_QUERY = 32;
const MAX_AUDIO_GATE_EVENTS_PER_QUERY = 32;
const MAX_NOTE_CHARS = 80;
const MAX_REASON_CHARS = 48;
const MAX_TOOL_NAME_CHARS = 64;
const DEFAULT_QUERY_LIMIT = 15;
const MAX_QUERY_LIMIT = 40;

const STAGE_KEYS: readonly (keyof AnalysisSelfStageSummaryMs)[] = [
  "recognitionToDispatchMs",
  "snapshotBuildMs",
  "pluginInventoryMs",
  "brainTimeToFirstTokenMs",
  "brainTotalMs",
  "readoutAuthMs",
  "observedAudioOnsetMs",
  "totalToReadoutAuthMs",
  "totalToAudioOnsetMs",
];

type InternalQueryEntry = {
  record: AnalysisSelfQueryTiming;
  brainCompletedAtMs?: number;
  readoutAuthAtMs?: number;
};

type SessionSelfDiagnosticsRing = {
  entries: InternalQueryEntry[];
  totalRecorded: number;
  updatedAtMs: number;
  lastSwapOutcome?: AnalysisSelfSwapOutcome;
  activeEpoch?: number;
};

function nonNegativeMs(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.round(value));
}

export function emptyAnalysisSelfStages(): AnalysisSelfStageSummaryMs {
  return {
    recognitionToDispatchMs: null,
    snapshotBuildMs: null,
    pluginInventoryMs: null,
    brainTimeToFirstTokenMs: null,
    brainTotalMs: null,
    readoutAuthMs: null,
    observedAudioOnsetMs: null,
    totalToReadoutAuthMs: null,
    totalToAudioOnsetMs: null,
  };
}

const STRICT_METADATA_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/u;

/**
 * Validates that a metadata note or reason is a strict machine-readable identifier
 * (`[A-Za-z0-9][A-Za-z0-9_.:/-]*`). Rejects freeform prose, whitespace, quotes, or
 * arbitrary text so speech or secret payloads can never enter self-diagnostics.
 */
export function sanitizeSelfDiagnosticsNote(
  raw: string | null | undefined,
  maxChars = MAX_NOTE_CHARS,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_METADATA_TOKEN_RE.test(trimmed)) return null;
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(0, maxChars);
}

function sanitizeToolName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_METADATA_TOKEN_RE.test(trimmed)) return "unknown_tool";
  return trimmed.length <= MAX_TOOL_NAME_CHARS ? trimmed : trimmed.slice(0, MAX_TOOL_NAME_CHARS);
}

function cloneRecord(record: AnalysisSelfQueryTiming): AnalysisSelfQueryTiming {
  return {
    analysisEpoch: record.analysisEpoch,
    querySeq: record.querySeq,
    startedAt: record.startedAt,
    startedAtMs: record.startedAtMs,
    status: record.status,
    stagesMs: { ...record.stagesMs },
    toolCalls: record.toolCalls.map((t) => ({ ...t })),
    audioGateEvents: record.audioGateEvents.map((e) => ({ ...e })),
    ...(record.swapOutcome !== undefined ? { swapOutcome: record.swapOutcome } : {}),
    note: record.note ?? null,
  };
}

function medianMs(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function computeP50Stages(records: readonly AnalysisSelfQueryTiming[]): AnalysisSelfStageSummaryMs {
  const result = emptyAnalysisSelfStages();
  for (const key of STAGE_KEYS) {
    const vals: number[] = [];
    for (const record of records) {
      const v = record.stagesMs[key];
      if (typeof v === "number" && Number.isFinite(v)) vals.push(v);
    }
    result[key] = medianMs(vals);
  }
  return result;
}

export class AnalysisSelfDiagnostics {
  readonly #maxQueriesPerSession: number;
  readonly #maxSessions: number;
  readonly #now: () => number;
  readonly #sessions = new Map<string, SessionSelfDiagnosticsRing>();
  #closed = false;

  constructor(options: AnalysisSelfDiagnosticsOptions = {}) {
    this.#maxQueriesPerSession = Math.max(
      1,
      Math.min(200, options.maxQueriesPerSession ?? DEFAULT_MAX_QUERIES_PER_SESSION),
    );
    this.#maxSessions = Math.max(1, Math.min(256, options.maxSessions ?? DEFAULT_MAX_SESSIONS));
    this.#now = options.now ?? (() => Date.now());
  }

  #getOrCreateRing(sessionId: string): SessionSelfDiagnosticsRing {
    const existing = this.#sessions.get(sessionId);
    if (existing) {
      existing.updatedAtMs = this.#now();
      return existing;
    }
    const ring: SessionSelfDiagnosticsRing = {
      entries: [],
      totalRecorded: 0,
      updatedAtMs: this.#now(),
    };
    this.#sessions.set(sessionId, ring);
    this.#evictSessionsIfNeeded();
    return ring;
  }

  #evictSessionsIfNeeded(): void {
    while (this.#sessions.size > this.#maxSessions) {
      let oldestKey: string | undefined;
      let oldestTime = Infinity;
      for (const [key, ring] of this.#sessions) {
        if (ring.updatedAtMs < oldestTime) {
          oldestTime = ring.updatedAtMs;
          oldestKey = key;
        }
      }
      if (!oldestKey) break;
      this.#sessions.delete(oldestKey);
    }
  }

  #findEntry(
    ring: SessionSelfDiagnosticsRing,
    querySeq: number,
    analysisEpoch?: number,
  ): InternalQueryEntry | undefined {
    for (let i = ring.entries.length - 1; i >= 0; i -= 1) {
      const entry = ring.entries[i]!;
      if (entry.record.querySeq !== querySeq) continue;
      if (analysisEpoch !== undefined && entry.record.analysisEpoch !== analysisEpoch) continue;
      return entry;
    }
    return undefined;
  }

  /** Record the swap outcome for the active Analysis Mode epoch in a session. */
  recordSwapOutcome(
    sessionId: string,
    outcome: AnalysisSelfSwapOutcome,
    options: { analysisEpoch?: number; querySeq?: number } = {},
  ): void {
    if (this.#closed || !sessionId) return;
    const ring = this.#getOrCreateRing(sessionId);
    ring.lastSwapOutcome = outcome;
    if (options.analysisEpoch !== undefined) ring.activeEpoch = options.analysisEpoch;
    if (options.querySeq !== undefined) {
      const entry = this.#findEntry(ring, options.querySeq, options.analysisEpoch);
      if (entry) entry.record.swapOutcome = outcome;
    }
  }

  /** Begin tracking one Analysis Mode diagnostic query. */
  beginQuery(
    sessionId: string,
    input: {
      analysisEpoch: number;
      querySeq: number;
      startedAtMs?: number;
      recognitionToDispatchMs?: number | null;
      swapOutcome?: AnalysisSelfSwapOutcome;
    },
  ): AnalysisSelfQueryTiming {
    const startedAtMs = Math.round(input.startedAtMs ?? this.#now());
    const analysisEpoch = Math.max(1, Math.round(input.analysisEpoch));
    const querySeq = Math.max(0, Math.round(input.querySeq));

    const record: AnalysisSelfQueryTiming = {
      analysisEpoch,
      querySeq,
      startedAt: new Date(startedAtMs).toISOString(),
      startedAtMs,
      status: "in_progress",
      stagesMs: {
        ...emptyAnalysisSelfStages(),
        recognitionToDispatchMs: nonNegativeMs(input.recognitionToDispatchMs),
      },
      toolCalls: [],
      audioGateEvents: [],
      swapOutcome: input.swapOutcome,
      note: null,
    };

    if (this.#closed || !sessionId) return cloneRecord(record);

    const ring = this.#getOrCreateRing(sessionId);
    ring.activeEpoch = analysisEpoch;
    if (record.swapOutcome === undefined && ring.lastSwapOutcome !== undefined) {
      record.swapOutcome = ring.lastSwapOutcome;
    }

    // Any older still-in-progress query in this session was superseded by this query.
    for (const prev of ring.entries) {
      if (
        prev.record.status === "in_progress" &&
        (prev.record.analysisEpoch < analysisEpoch ||
          (prev.record.analysisEpoch === analysisEpoch && prev.record.querySeq < querySeq))
      ) {
        prev.record.status = "superseded";
        prev.record.note ??= "superseded_by_newer_query";
      }
    }

    ring.entries.push({ record });
    ring.totalRecorded += 1;
    while (ring.entries.length > this.#maxQueriesPerSession) {
      ring.entries.shift();
    }
    return cloneRecord(record);
  }

  /** Merge measured stage timings (ms) onto a query. */
  recordStages(
    sessionId: string,
    querySeq: number,
    stages: Partial<AnalysisSelfQueryStagesMs>,
    options: { analysisEpoch?: number; brainCompletedAtMs?: number } = {},
  ): void {
    if (this.#closed || !sessionId) return;
    const ring = this.#sessions.get(sessionId);
    if (!ring) return;
    const entry = this.#findEntry(ring, querySeq, options.analysisEpoch);
    if (!entry) return;
    ring.updatedAtMs = this.#now();

    for (const key of STAGE_KEYS) {
      if (key in stages) {
        const val = stages[key];
        entry.record.stagesMs[key] = val === null ? null : nonNegativeMs(val);
      }
    }
    if (
      typeof options.brainCompletedAtMs === "number" &&
      Number.isFinite(options.brainCompletedAtMs)
    ) {
      entry.brainCompletedAtMs = Math.round(options.brainCompletedAtMs);
    }
  }

  /** Append one inspector tool call timing (metadata only: toolName, durationMs, ok). */
  recordToolCall(
    sessionId: string,
    querySeq: number,
    toolCall: AnalysisSelfToolCallTiming,
    options: { analysisEpoch?: number } = {},
  ): void {
    if (this.#closed || !sessionId) return;
    const ring = this.#sessions.get(sessionId);
    if (!ring) return;
    const entry = this.#findEntry(ring, querySeq, options.analysisEpoch);
    if (!entry) return;
    ring.updatedAtMs = this.#now();
    if (entry.record.toolCalls.length >= MAX_TOOL_CALLS_PER_QUERY) return;
    entry.record.toolCalls.push({
      toolName: sanitizeToolName(toolCall.toolName),
      durationMs: nonNegativeMs(toolCall.durationMs) ?? 0,
      ok: Boolean(toolCall.ok),
    });
  }

  /** Append an audio gate phase transition event to a specific query or the latest query in session. */
  recordAudioGateEvent(
    sessionId: string,
    event: {
      phase: AnalysisSelfAudioGatePhase;
      atMs?: number;
      reason?: string;
      querySeq?: number;
      analysisEpoch?: number;
    },
  ): void {
    if (this.#closed || !sessionId) return;
    const ring = this.#sessions.get(sessionId);
    if (!ring || ring.entries.length === 0) return;
    const entry =
      event.querySeq !== undefined
        ? this.#findEntry(ring, event.querySeq, event.analysisEpoch)
        : ring.entries.at(-1);
    if (!entry) return;
    ring.updatedAtMs = this.#now();
    if (entry.record.audioGateEvents.length >= MAX_AUDIO_GATE_EVENTS_PER_QUERY) return;
    const reason = sanitizeSelfDiagnosticsNote(event.reason, MAX_REASON_CHARS);
    entry.record.audioGateEvents.push({
      phase: event.phase,
      atMs: Math.round(event.atMs ?? this.#now()),
      ...(reason ? { reason } : {}),
    });
  }

  /** Record readout authorization (`analysis-mode.readout` open) and compute readout/total latencies. */
  recordReadoutAuthorized(
    sessionId: string,
    querySeq: number,
    options: { analysisEpoch?: number; atMs?: number; reason?: string } = {},
  ): void {
    if (this.#closed || !sessionId) return;
    const ring = this.#sessions.get(sessionId);
    if (!ring) return;
    const entry = this.#findEntry(ring, querySeq, options.analysisEpoch);
    if (!entry) return;
    const atMs = Math.round(options.atMs ?? this.#now());
    ring.updatedAtMs = atMs;
    entry.readoutAuthAtMs = atMs;

    if (entry.brainCompletedAtMs !== undefined) {
      entry.record.stagesMs.readoutAuthMs = nonNegativeMs(atMs - entry.brainCompletedAtMs);
    }
    entry.record.stagesMs.totalToReadoutAuthMs = nonNegativeMs(atMs - entry.record.startedAtMs);
    this.recordAudioGateEvent(sessionId, {
      phase: "readout",
      atMs,
      reason: options.reason ?? "readout_authorized",
      querySeq,
      analysisEpoch: options.analysisEpoch,
    });
  }

  /** Record first observed realtime output audio/transcript onset for a readout query (first onset wins). */
  recordAudioOnset(
    sessionId: string,
    querySeq: number,
    options: { analysisEpoch?: number; atMs?: number } = {},
  ): void {
    if (this.#closed || !sessionId) return;
    const ring = this.#sessions.get(sessionId);
    if (!ring) return;
    const entry = this.#findEntry(ring, querySeq, options.analysisEpoch);
    if (!entry) return;
    // First audible/transcript frame wins; never overwrite on later deltas.
    if (entry.record.stagesMs.observedAudioOnsetMs !== null) return;
    const atMs = Math.round(options.atMs ?? this.#now());
    ring.updatedAtMs = atMs;

    if (entry.readoutAuthAtMs !== undefined) {
      entry.record.stagesMs.observedAudioOnsetMs = nonNegativeMs(atMs - entry.readoutAuthAtMs);
    }
    entry.record.stagesMs.totalToAudioOnsetMs = nonNegativeMs(atMs - entry.record.startedAtMs);
  }

  /** Transition a query to a terminal status with an optional bounded sanitized metadata note. */
  finishQuery(
    sessionId: string,
    querySeq: number,
    status: Exclude<AnalysisSelfQueryStatus, "in_progress">,
    options: {
      analysisEpoch?: number;
      note?: string | null;
      swapOutcome?: AnalysisSelfSwapOutcome;
    } = {},
  ): void {
    if (this.#closed || !sessionId) return;
    const ring = this.#sessions.get(sessionId);
    if (!ring) return;
    const entry = this.#findEntry(ring, querySeq, options.analysisEpoch);
    if (!entry) return;
    ring.updatedAtMs = this.#now();

    // Preserve an earlier terminal status unless upgrading from `in_progress` or marking a
    // completed query as superseded/interrupted/cancelled/failed during readout delivery or speech.
    if (
      entry.record.status === "in_progress" ||
      (entry.record.status === "completed" &&
        (status === "superseded" ||
          status === "interrupted" ||
          status === "cancelled" ||
          status === "failed"))
    ) {
      entry.record.status = status;
    }
    if (options.note !== undefined) {
      entry.record.note = sanitizeSelfDiagnosticsNote(options.note);
    }
    if (options.swapOutcome !== undefined) {
      entry.record.swapOutcome = options.swapOutcome;
    }
  }

  /** Read bounded recent timing records and summary statistics for a session. */
  query(
    sessionId: string,
    options: { limit?: number; analysisEpoch?: number } = {},
  ): AnalysisSelfDiagnosticsQueryResult {
    const ring = this.#sessions.get(sessionId);
    if (!ring) {
      return {
        sessionId,
        available: true,
        totalRecorded: 0,
        retained: 0,
        evicted: 0,
        summary: {
          count: 0,
          completedCount: 0,
          p50Ms: emptyAnalysisSelfStages(),
          latest: null,
          latestCompleted: null,
        },
        queries: [],
      };
    }

    const filtered =
      options.analysisEpoch !== undefined
        ? ring.entries.filter((e) => e.record.analysisEpoch === options.analysisEpoch)
        : ring.entries;
    const limit = Math.max(
      1,
      Math.min(MAX_QUERY_LIMIT, Math.round(options.limit ?? DEFAULT_QUERY_LIMIT)),
    );
    const sliced = filtered
      .slice(Math.max(0, filtered.length - limit))
      .map((e) => cloneRecord(e.record));
    const allFilteredRecords = filtered.map((e) => e.record);
    const completed = allFilteredRecords.filter((r) => r.status === "completed");
    const latestCompleted = completed.length > 0 ? cloneRecord(completed.at(-1)!) : null;
    const latest = allFilteredRecords.length > 0 ? cloneRecord(allFilteredRecords.at(-1)!) : null;

    return {
      sessionId,
      available: true,
      totalRecorded: ring.totalRecorded,
      retained: ring.entries.length,
      evicted: Math.max(0, ring.totalRecorded - ring.entries.length),
      summary: {
        count: allFilteredRecords.length,
        completedCount: completed.length,
        p50Ms: computeP50Stages(completed.length > 0 ? completed : allFilteredRecords),
        latest,
        latestCompleted,
      },
      queries: sliced,
    };
  }

  clearSession(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }

  clearAll(): void {
    this.#sessions.clear();
  }

  close(): void {
    this.#closed = true;
    this.#sessions.clear();
  }
}
