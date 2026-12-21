import { createHash, randomUUID } from "node:crypto";
import { addDiagnosticSink, type DiagnosticFields } from "./diagnostic-note.ts";
import { environmentSecrets, registerRuntimeSecret, sanitize } from "./diagnostic-sanitize.ts";
import type { LiveVideoInspectionSnapshot } from "./analysis-tools.ts";
import type { AmbientDelivery } from "./ambient-delivery.ts";
import type { OwnerBriefingArea } from "./live-context-briefing.ts";

export type AnalysisMemoryProvenanceEntry = {
  refId: string;
  source: string;
  category?: string | null;
  relevanceScore?: number | null;
  injected: boolean;
  reason?: string | null;
  ageMs?: number | null;
};
export type AnalysisMemoryProvenance = {
  retrievalAttempted: boolean;
  retrievalStatus: "hit" | "empty" | "skipped" | "failed" | "unavailable";
  sourcesQueried: string[];
  retrievedCount: number;
  injectedCount: number;
  filteredCount: number;
  entries: AnalysisMemoryProvenanceEntry[];
};
export type AnalysisVisualContextAtTurn = {
  activeSource: "none" | "camera" | "screen";
  cameraActive: boolean;
  frameAvailableAtTurn: boolean;
  lastFrameTimestampMs?: number | null;
  lastFrameAgeMsAtTurn?: number | null;
  stale?: boolean;
  dimensions?: { width: number; height: number } | null;
};
export type AnalysisTaskResultTiming = {
  taskId: string;
  status: string;
  arrivedBeforeSpeech: boolean;
  arrivedAtMs?: number | null;
  deltaFromSpeechStartMs?: number | null;
};
export type AnalysisContextAtTurnRecord = {
  turnId: string;
  turnSeq: number;
  sessionId: string;
  capturedAt: string;
  capturedAtMs: number;
  memory: AnalysisMemoryProvenance;
  ambient?: ReturnType<AmbientDelivery["snapshot"]>;
  toolsAvailable: {
    boundCount: number;
    boundTools: string[];
    omittedToolCount?: number;
    desktopAccessMode: string;
  };
  visual: AnalysisVisualContextAtTurn;
  instructionCategories: string[];
  compaction: {
    occurredBeforeTurn: boolean;
    lastCompactionAtMs?: number | null;
    beforeRatio?: number | null;
    afterRatio?: number | null;
    liveContextUsageRatio?: number | null;
  };
  taskResultsTiming: AnalysisTaskResultTiming[];
  evidenceGrounding:
    | "observed_evidence"
    | "partial_evidence"
    | "no_supporting_evidence"
    | "unknown";
  unknowns: string[];
};

export type ContextSelection = {
  turnId?: string;
  turnSeq?: number;
  offsetFromLatest?: number;
  compareWithNow?: boolean;
};

type LiveContext = {
  personaId: string;
  register?: string;
  standby: boolean;
  analysis: boolean;
  usageRatio?: number | null;
  tools?: string[];
  desktopAccessMode: "on" | "read" | "off";
  video: LiveVideoInspectionSnapshot;
  briefing?: readonly OwnerBriefingArea[];
  ambient?: AnalysisContextAtTurnRecord["ambient"];
  recallAvailable: boolean;
};
type Source = "hindsight" | "background_lookup" | "late_briefing";
type Retrieval = {
  source: Source;
  status: AnalysisMemoryProvenance["retrievalStatus"];
  entries: AnalysisMemoryProvenanceEntry[];
  selected: number;
  filtered: number;
  sent: boolean;
  at: number;
};
type ContextSnapshot = Omit<AnalysisContextAtTurnRecord, "turnId" | "turnSeq">;
type Session = {
  seq: number;
  pendingResponse: boolean;
  provisional?: { replyId: number; snapshot: ContextSnapshot; toolHash: string };
  turns: { record: AnalysisContextAtTurnRecord; toolHash: string; replyId?: number }[];
  replyTurns: Map<number, string>;
  retrievals: Retrieval[];
  results: Delivery[];
  compaction?: {
    lastCompactionAtMs: number;
    beforeRatio: number | null;
    afterRatio: number | null;
  };
  truncated: boolean;
};

type Delivery = { taskId: string; status: string; at: number };
function timing({ taskId, status, at }: Delivery, start: number): AnalysisTaskResultTiming {
  return {
    taskId,
    status,
    arrivedAtMs: at,
    arrivedBeforeSpeech: at <= start,
    deltaFromSpeechStartMs: at - start,
  };
}

function grounding({
  memory,
  visual,
  taskResultsTiming,
  unknowns,
}: Pick<
  ContextSnapshot,
  "memory" | "visual" | "taskResultsTiming" | "unknowns"
>): ContextSnapshot["evidenceGrounding"] {
  if (
    memory.injectedCount > 0 ||
    visual.frameAvailableAtTurn ||
    taskResultsTiming.some((r) => r.arrivedBeforeSpeech)
  )
    return unknowns.length ? "partial_evidence" : "observed_evidence";
  return unknowns.length ? "unknown" : "no_supporting_evidence";
}

const retentionMs = 30 * 60_000;
const maxItems = 64;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const identifier = (value: string) => (/^[\w:.-]{1,128}$/u.test(value) ? value : "unknown");
const ratio = (value: unknown) =>
  typeof value === "number" && value >= 0 && value <= 1 ? value : null;

function visualAt(video: LiveVideoInspectionSnapshot, at: number): AnalysisVisualContextAtTurn {
  const { activeSource, cameraActive, latestFrame } = video;
  const frame =
    activeSource !== "none" && latestFrame && latestFrame.timestampMs <= at ? latestFrame : null;
  const age = frame ? at - frame.timestampMs : null;
  return {
    activeSource,
    cameraActive,
    frameAvailableAtTurn: !!frame,
    lastFrameTimestampMs: frame?.timestampMs ?? null,
    lastFrameAgeMsAtTurn: age,
    stale: activeSource !== "none" && (age === null || age > 5000),
    dimensions: frame ? { width: frame.width, height: frame.height } : null,
  };
}

/** Only metadata crosses this boundary. No event payload, tool arguments, frame, or instructions are copied. */
export class AnalysisContextLedger {
  readonly #sessions = new Map<string, Session>();
  readonly #salt = randomUUID();
  readonly #detach: () => void;
  #closed = false;

  constructor(
    private readonly sample: (sessionId: string) => LiveContext | undefined,
    private readonly clock = Date.now,
  ) {
    this.#detach = addDiagnosticSink(this);
  }

  #safe<T extends Record<string, unknown>>(value: T): T {
    return sanitize(value, environmentSecrets(process.env)) as T;
  }

  protect(text: string) {
    if (this.#closed || text.trim().length < 4) return;
    registerRuntimeSecret(text);
    for (const session of this.#sessions.values()) {
      for (const turn of session.turns) turn.record = this.#safe(turn.record);
      session.results = session.results.map((item) => this.#safe(item));
    }
  }

  #session(id: string) {
    const key = hash(id);
    let session = this.#sessions.get(key);
    if (!session) {
      session = {
        seq: 0,
        pendingResponse: false,
        turns: [],
        replyTurns: new Map(),
        retrievals: [],
        results: [],
        truncated: false,
      };
      if (this.#sessions.size >= maxItems)
        this.#sessions.delete(this.#sessions.keys().next().value!);
    }
    this.#sessions.delete(key);
    this.#sessions.set(key, session);
    const cutoff = this.clock() - retentionMs;
    session.turns = session.turns.filter((t) => t.record.capturedAtMs >= cutoff);
    if (
      (session.results[0]?.at ?? Infinity) < cutoff ||
      (session.retrievals[0]?.at ?? Infinity) < cutoff
    ) {
      session.truncated = true;
      session.results = session.results.filter((r) => r.at >= cutoff);
      session.retrievals = session.retrievals.filter((r) => r.at >= cutoff);
    }
    return session;
  }

  // Gateway start_ms is relative to a replaceable provider leg. Use the daemon clock at the
  // first assistant transcript delta, not transcript finalization or a later Analysis query.
  record(type: string, fields: DiagnosticFields) {
    const id = fields.session;
    if (
      this.#closed ||
      !id ||
      fields.analysis ||
      (type !== "turn.start" &&
        type !== "turn.discard" &&
        type !== "call.compacted" &&
        type !== "call.analysis")
    )
      return;
    const session = this.#session(id);
    if (type === "turn.discard" || type === "call.analysis" || fields.role === "user") {
      session.provisional = undefined;
      session.pendingResponse = type === "turn.start" && fields.role === "user";
      return;
    }
    if (type === "call.compacted") {
      session.compaction = {
        lastCompactionAtMs: this.clock(),
        beforeRatio: ratio(fields.before),
        afterRatio: ratio(fields.after),
      };
    } else if (fields.role === "assistant" && session.pendingResponse) {
      session.pendingResponse = false;
      const replyId =
        typeof fields.replyId === "number" && Number.isSafeInteger(fields.replyId)
          ? fields.replyId
          : undefined;
      if (fields.provisional) {
        const current = this.#snapshot(id, session);
        if (
          replyId !== undefined &&
          current &&
          !current.snapshot.instructionCategories.includes("analysis")
        )
          session.provisional = { replyId, ...current };
        return;
      }
      const boundTurnId = replyId !== undefined ? session.replyTurns.get(replyId) : undefined;
      this.capture(id, boundTurnId, { replyId, allowFollowUp: boundTurnId !== undefined });
    }
  }

  /** Associates a provider causal reply token with its canonical AnalysisTurnLedger turnId. */
  bindTurnId(id: string, replyId: number, turnId: string) {
    if (this.#closed || !Number.isSafeInteger(replyId)) return;
    const seq = Number(turnId.split(":").at(-1));
    if (!Number.isSafeInteger(seq) || seq < 1 || turnId !== `turn:${id}:${seq}`) return;
    const session = this.#session(id);
    const held = session.provisional;
    if (held?.replyId === replyId) {
      session.provisional = undefined;
      session.turns.push({
        replyId,
        toolHash: held.toolHash,
        record: { ...held.snapshot, turnId, turnSeq: seq },
      });
      if (session.turns.length > maxItems) session.turns.shift();
    }
    session.replyTurns.delete(replyId);
    session.replyTurns.set(replyId, turnId);
    if (session.replyTurns.size > maxItems)
      session.replyTurns.delete(session.replyTurns.keys().next().value!);
    if (seq > session.seq) session.seq = seq;
    for (const entry of session.turns) {
      if (entry.replyId === replyId) {
        entry.record.turnSeq = seq;
        entry.record.turnId = `turn:${entry.record.sessionId}:${seq}`;
      }
    }
  }

  /** The callback marks only a successful instructions append, not queue admission. */
  retrieval(
    id: string,
    source: Source,
    selected: number,
    filtered = 0,
    status: Retrieval["status"] = selected + filtered ? "hit" : "empty",
  ) {
    if (this.#closed) return;
    const session = this.#session(id);
    const entries = Array.from({ length: Math.min(maxItems, selected + filtered) }, (_, i) => ({
      refId: hash(randomUUID()),
      source,
      injected: false,
      reason: i < selected ? "pending_delivery" : "filtered",
    }));
    const batch = { source, status, entries, at: this.clock(), selected, filtered, sent: false };
    session.retrievals.push(batch);
    if (session.retrievals.length > maxItems) {
      session.retrievals.shift();
      session.truncated = true;
    }
    return () => {
      batch.sent = true;
      for (const entry of entries)
        if (entry.reason === "pending_delivery") {
          entry.injected = true;
          entry.reason = "injected";
        }
    };
  }

  delivered(id: string, taskId: string, status: string) {
    if (this.#closed) return;
    const session = this.#session(id);
    const delivery = this.#safe({
      taskId: identifier(taskId),
      status: identifier(status),
      at: this.clock(),
    });
    // A spoken result can follow an acknowledgement without another user turn.
    session.pendingResponse = true;
    session.results.push(delivery);
    const appendTiming = (record: ContextSnapshot) => {
      if (record.taskResultsTiming.length < maxItems)
        record.taskResultsTiming.push(timing(delivery, record.capturedAtMs));
      else if (!record.unknowns.includes("later_results_omitted")) {
        record.unknowns.push("later_results_omitted");
        record.evidenceGrounding = grounding(record);
      }
    };
    for (const { record } of session.turns) appendTiming(record);
    if (session.provisional) appendTiming(session.provisional.snapshot);
    if (session.results.length > maxItems) {
      session.results.shift();
      session.truncated = true;
    }
  }

  #memory(id: string, session: Session, live: LiveContext): AnalysisMemoryProvenance {
    const startup = (live.briefing ?? []).map((area) => {
      const source = `owner_briefing:${area}`;
      return {
        refId: hash(`${this.#salt}:${id}:${source}`),
        source,
        injected: true,
        reason: "injected",
      };
    });
    const { retrievals } = session;
    // Bound item detail independently of totals. Preserve startup coverage and newest references.
    const entries = [...startup, ...retrievals.flatMap((r) => r.entries).slice(-maxItems)];
    let retrievedCount = startup.length;
    let injectedCount = startup.length;
    let filteredCount = 0;
    for (const batch of retrievals) {
      retrievedCount += batch.selected + batch.filtered;
      filteredCount += batch.filtered;
      if (batch.sent) injectedCount += batch.selected;
    }
    let retrievalStatus: AnalysisMemoryProvenance["retrievalStatus"] = "skipped";
    if (startup.length) retrievalStatus = "hit";
    else if (!live.recallAvailable) retrievalStatus = "unavailable";
    else if (live.briefing) retrievalStatus = "empty";
    return {
      retrievalAttempted: !!(retrievals.length || live.briefing),
      retrievalStatus: retrievals.at(-1)?.status ?? retrievalStatus,
      sourcesQueried: [
        ...new Set([...startup.map((e) => e.source), ...retrievals.map((r) => r.source)]),
      ],
      retrievedCount,
      injectedCount,
      filteredCount,
      entries,
    };
  }

  #snapshot(id: string, session: Session) {
    const at = this.clock();
    const live = this.sample(id);
    if (!live) return;
    const tools = [...new Set(live.tools?.map(identifier))].toSorted();
    const memory = this.#memory(id, session, live);
    const visual = visualAt(live.video, at);
    const unknowns: string[] = [];
    if (!live.tools) unknowns.push("tool_binding_unavailable");
    if (!live.register) unknowns.push("register_unobserved");
    if (live.usageRatio == null) unknowns.push("live_context_usage_unobserved");
    if (!live.recallAvailable) unknowns.push("hindsight_unavailable");
    if (memory.retrievalStatus === "failed") unknowns.push("retrieval_failed");
    if (memory.entries.length < memory.retrievedCount) unknowns.push("memory_references_omitted");
    if (memory.retrievedCount > memory.injectedCount + memory.filteredCount)
      unknowns.push("delivery_pending");
    if (visual.stale) unknowns.push("fresh_frame_unavailable");
    if (session.truncated) unknowns.push("history_incomplete");
    const evidence = {
      memory,
      visual,
      unknowns,
      taskResultsTiming: session.results.map((result) => timing(result, at)),
    };
    const snapshot: ContextSnapshot = {
      sessionId: identifier(id),
      capturedAt: new Date(at).toISOString(),
      capturedAtMs: at,
      ...(live.ambient && { ambient: live.ambient }),
      ...evidence,
      evidenceGrounding: grounding(evidence),
      toolsAvailable: {
        boundCount: tools.length,
        boundTools: tools.slice(0, 40),
        omittedToolCount: Math.max(0, tools.length - 40),
        desktopAccessMode: live.desktopAccessMode,
      },
      instructionCategories: [
        ...(live.analysis
          ? ["analysis"]
          : [
              `persona:${identifier(live.personaId)}`,
              `register:${identifier(live.register ?? "unknown")}`,
              ...memory.sourcesQueried.filter((s) => s.startsWith("owner_briefing:")),
              ...(session.retrievals.some((r) => r.sent && r.selected > 0)
                ? ["background_brief"]
                : []),
            ]),
        ...(live.standby ? ["standby"] : []),
        ...(session.compaction ? ["compacted"] : []),
      ],
      compaction: {
        occurredBeforeTurn: !!session.compaction,
        ...session.compaction,
        liveContextUsageRatio: ratio(live.usageRatio),
      },
    };
    return { snapshot: this.#safe(snapshot), toolHash: hash(JSON.stringify(tools)) };
  }

  capture(id: string, turnId?: string, options?: { replyId?: number; allowFollowUp?: boolean }) {
    if (this.#closed) return;
    const session = this.#session(id);
    const current = this.#snapshot(id, session);
    if (!current || current.snapshot.instructionCategories.includes("analysis")) return;
    const seq = turnId === undefined ? session.seq + 1 : Number(turnId.split(":").at(-1));
    const allowSame = options?.allowFollowUp === true && turnId !== undefined && seq >= 1;
    if (
      !Number.isSafeInteger(seq) ||
      seq < 1 ||
      (seq <= session.seq && !allowSame) ||
      (turnId !== undefined && turnId !== `turn:${id}:${seq}`)
    )
      return;
    if (seq > session.seq) session.seq = seq;
    const record = {
      ...current.snapshot,
      turnSeq: seq,
      turnId: `turn:${current.snapshot.sessionId}:${seq}`,
    };
    session.turns.push({
      record,
      toolHash: current.toolHash,
      ...(options?.replyId !== undefined ? { replyId: options.replyId } : {}),
    });
    if (session.turns.length > maxItems) session.turns.shift();
    return record.turnId;
  }

  inspect(
    id: string,
    selection: ContextSelection = {},
  ): {
    available: boolean;
    atTurn: AnalysisContextAtTurnRecord | null;
    now?: ContextSnapshot;
    diffFromNow?: Record<string, boolean>;
    unknowns: string[];
  } {
    const session = !this.#closed && this.#sessions.has(hash(id)) ? this.#session(id) : undefined;
    const { turnId, turnSeq, offsetFromLatest = 0 } = selection;
    const turns = session?.turns;
    const turn =
      turnId !== undefined
        ? turns?.findLast((t) => t.record.turnId === turnId)
        : turnSeq !== undefined
          ? turns?.findLast((t) => t.record.turnSeq === turnSeq)
          : turns?.at(-1 - offsetFromLatest);
    if (!session || !turn)
      return { available: false as const, atTurn: null, unknowns: ["turn_unavailable"] };
    const atTurn = turn.record;
    const current = selection.compareWithNow === false ? undefined : this.#snapshot(id, session);
    const unknowns = [...atTurn.unknowns];
    if (!current && selection.compareWithNow !== false) unknowns.push("live_state_unavailable");
    const result = { available: true as const, atTurn, unknowns };
    if (!current) return this.#safe(result);
    const now = current.snapshot;
    const visualChanged =
      atTurn.visual.activeSource !== now.visual.activeSource ||
      atTurn.visual.cameraActive !== now.visual.cameraActive ||
      atTurn.visual.lastFrameTimestampMs !== now.visual.lastFrameTimestampMs ||
      atTurn.visual.stale !== now.visual.stale;
    return this.#safe({
      ...result,
      now,
      diffFromNow: {
        visualChanged,
        toolsChanged: current.toolHash !== turn.toolHash,
        compactionSinceTurn: (now.compaction.lastCompactionAtMs ?? 0) > atTurn.capturedAtMs,
        newTaskResultsArrived:
          atTurn.unknowns.includes("later_results_omitted") ||
          atTurn.taskResultsTiming.some((r) => !r.arrivedBeforeSpeech),
        memoryStatusChanged:
          atTurn.memory.retrievalStatus !== now.memory.retrievalStatus ||
          atTurn.memory.retrievedCount !== now.memory.retrievedCount ||
          atTurn.memory.injectedCount !== now.memory.injectedCount ||
          atTurn.memory.filteredCount !== now.memory.filteredCount,
        desktopAccessChanged:
          atTurn.toolsAvailable.desktopAccessMode !== now.toolsAvailable.desktopAccessMode,
      },
    });
  }

  clearSession(id: string) {
    this.#sessions.delete(hash(id));
  }
  close() {
    this.#closed = true;
    this.#detach();
    this.#sessions.clear();
  }
}
