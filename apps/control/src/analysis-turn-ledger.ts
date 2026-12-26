import type { CausalSink, FunctionCall, VisualQuestion } from "@overseer/provider-openai";
import { replaySettings } from "./analysis-replay.ts";
import { addDiagnosticSink, type DiagnosticFields } from "./diagnostic-note.ts";
import { environmentSecrets, sanitize } from "./diagnostic-sanitize.ts";
import { withoutTypedText } from "./diagnostic-tools.ts";

export type AnalysisProvenance = "observed" | "estimated" | "simulated" | "unknown";
export type AnalysisDecisionAlternative = { choice: string; probability: number };
export type AnalysisDecisionRecord = {
  evidenceId: string;
  kind: "intent" | "register" | "background" | "voice_trigger" | "route" | "other";
  at: string;
  timestampMs: number;
  durationMs?: number | null;
  choice: string;
  confidence?: number | null;
  threshold?: number | null;
  thresholdLabel?: string | null;
  alternatives: AnalysisDecisionAlternative[];
  outcome?: string | null;
  configSnapshot?: Record<string, unknown>;
  provenance: AnalysisProvenance;
};
export type AnalysisToolExecutionRecord = {
  evidenceId: string;
  toolName: string;
  at: string;
  timestampMs: number;
  durationMs?: number | null;
  gateStatus:
    | "allowed"
    | "denied"
    | "approval_required"
    | "withheld"
    | "failed"
    | "cancelled"
    | "unknown";
  gateReason?: string | null;
  resultSummary?: string | null;
  withheld?: boolean;
  withheldReason?: string | null;
  taskId?: string | null;
  provenance: AnalysisProvenance;
};
export type AnalysisTurnRecord = {
  turnId: string;
  turnSeq: number;
  sessionId: string;
  startedAt: string;
  startedAtMs: number;
  completedAt?: string | null;
  completedAtMs?: number | null;
  durationMs?: number | null;
  heardTranscript?: string | null;
  heardTranscriptTruncated?: boolean;
  route?: string | null;
  status: "in_progress" | "completed" | "interrupted" | "superseded" | "failed" | "swapped";
  interrupted?: boolean;
  concurrentTaskIds?: string[];
  decisions: AnalysisDecisionRecord[];
  tools: AnalysisToolExecutionRecord[];
  delivery?: {
    mode?: string | null;
    spokenResponse?: string | null;
    deliveredAtMs?: number | null;
    withheldReason?: string | null;
  } | null;
  unknowns: string[];
};

type EvidenceInput<T> = Omit<
  T,
  "evidenceId" | "at" | "timestampMs" | "provenance" | "alternatives"
> & { provenance?: AnalysisProvenance };
type ToolInput = EvidenceInput<AnalysisToolExecutionRecord>;
type DecisionInput = EvidenceInput<AnalysisDecisionRecord> & {
  alternatives?: AnalysisDecisionAlternative[];
};
type Options = {
  now?: () => number;
  maxSessions?: number;
  maxTurnsPerSession?: number;
  maxAgeMs?: number;
  environment?: NodeJS.ProcessEnv;
};
type Entry = {
  token: symbol;
  turn: AnalysisTurnRecord;
  tasks: Map<string, string>;
  decisionSeq: number;
  toolSeq: number;
};
type Ring = { seq: number; entries: Entry[] };
const TEXT_LIMIT = 8192;
const EVIDENCE_LIMIT = 128;

function unknown(turn: AnalysisTurnRecord, reason: string) {
  if (!turn.unknowns.includes(reason)) turn.unknowns.push(reason);
}

/** Only explicit outcomes count as permission evidence; a returned error is not an allow. */
function gate(fields: DiagnosticFields): AnalysisToolExecutionRecord["gateStatus"] {
  const result = fields.result as
    | {
        ok?: boolean;
        outcome?: string;
        kind?: string;
        code?: string;
        data?: { kind?: string; outcome?: string; ok?: boolean; code?: string };
      }
    | undefined;
  const value = result?.data ?? result;
  const status = value?.outcome ?? value?.kind ?? fields.outcome;
  const code = value?.code ?? fields.code;
  if (fields.aborted || status === "cancelled") return "cancelled";
  if (
    status === "approval_required" ||
    status === "approval-required" ||
    code === "APPROVAL_REQUIRED"
  )
    return "approval_required";
  if (result?.kind === "approval") {
    switch (status) {
      case "removed":
      case "absent":
      case "created":
      case "paused":
      case "moved":
        return "allowed";
      case "expired":
      case "superseded":
      case "elapsed":
      case "stale":
        return "cancelled";
    }
  }
  if (status === "denied" || status === "refused" || code === "PERMISSION_DENIED") return "denied";
  if (status === "withheld") return "withheld";
  if (status === "threw" || status === "failed" || status === "error" || value?.ok === false)
    return "failed";
  if (
    status === "allowed" ||
    status === "result" ||
    status === "completed" ||
    status === "success" ||
    value?.ok === true
  )
    return "allowed";
  return "unknown";
}

/** Session-local memory only. No transcript matching and no fallback to the newest turn for late events. */
export class AnalysisTurnLedger {
  readonly #sessions = new Map<string, Ring>();
  readonly #requests = new WeakMap<FunctionCall | VisualQuestion, { id: string; token: symbol }>();
  readonly #secrets: Set<string>;
  readonly #now: () => number;
  readonly #detach: () => void;
  readonly #expiry: ReturnType<typeof setInterval>;
  #closed = false;
  constructor(private readonly options: Options = {}) {
    this.#now = options.now ?? Date.now;
    this.#secrets = new Set(environmentSecrets(options.environment ?? process.env));
    this.#detach = addDiagnosticSink(this);
    // Expire idle sessions too, even if nobody asks to inspect them again.
    this.#expiry = setInterval(() => {
      for (const id of this.#sessions.keys()) this.#ring(id);
    }, 60_000);
    this.#expiry.unref();
  }
  #safe<T extends Record<string, unknown>>(value: T): T {
    return sanitize(value, this.#secrets) as T;
  }
  protect(text: string) {
    if (this.#closed || text.trim().length < 4 || this.#secrets.has(text)) return;
    this.#secrets.add(text);
    for (const ring of this.#sessions.values())
      for (const entry of ring.entries) {
        const turn = entry.turn;
        if (turn.route) turn.route = this.#safe({ route: turn.route }).route;
        turn.heardTranscript = this.#safe({ text: turn.heardTranscript }).text;
        turn.decisions = turn.decisions.map((d) => this.#safe(d));
        turn.tools = turn.tools.map((t) => this.#safe(t));
        if (turn.delivery) turn.delivery = this.#safe(turn.delivery);
      }
  }
  #ring(sessionId: string) {
    const ring = this.#sessions.get(sessionId);
    if (ring) {
      const cutoff = this.#now() - (this.options.maxAgeMs ?? 30 * 60_000);

      while (ring.entries.length && ring.entries[0]!.turn.startedAtMs < cutoff)
        ring.entries.shift();
    }
    return ring;
  }
  #get(turnId: string) {
    return this.#ring(turnId.slice(5, turnId.lastIndexOf(":")))?.entries.find(
      (e) => e.turn.turnId === turnId,
    );
  }
  startTurn(
    sessionId: string,
    input: { heardTranscript?: string; startedAtMs?: number; concurrentTaskIds?: string[] } = {},
  ) {
    if (this.#closed) return undefined;
    const ring = this.#ring(sessionId) ?? { seq: 0, entries: [] };
    this.#sessions.delete(sessionId);
    this.#sessions.set(sessionId, ring);
    if (this.#sessions.size > Math.max(1, this.options.maxSessions ?? 64))
      this.#sessions.delete(this.#sessions.keys().next().value!);
    const turnSeq = ++ring.seq;
    const turnId = `turn:${sessionId}:${turnSeq}`;
    const startedAtMs = input.startedAtMs ?? this.#now();
    const turn: AnalysisTurnRecord = {
      turnId,
      turnSeq,
      sessionId,
      startedAtMs,
      startedAt: new Date(startedAtMs).toISOString(),
      status: "in_progress",
      decisions: [],
      tools: [],
      unknowns: [],
      concurrentTaskIds: [...new Set(input.concurrentTaskIds)],
    };
    ring.entries.push({ token: Symbol(), turn, tasks: new Map(), decisionSeq: 0, toolSeq: 0 });
    if (ring.entries.length > Math.max(1, this.options.maxTurnsPerSession ?? 64))
      ring.entries.shift();
    this.updateTurn(turnId, input);
    return turnId;
  }
  updateTurn(turnId: string, input: { heardTranscript?: string; route?: string }) {
    const turn = this.#get(turnId)?.turn;
    if (!turn) return;
    if (input.heardTranscript !== undefined) {
      const { text } = this.#safe({ text: input.heardTranscript });
      turn.heardTranscript = text.slice(0, TEXT_LIMIT);
      turn.heardTranscriptTruncated = text.length > TEXT_LIMIT;
    }
    if (input.route !== undefined) turn.route = this.#safe({ route: input.route }).route;
  }
  completeTurn(
    turnId: string,
    status: Exclude<AnalysisTurnRecord["status"], "in_progress"> = "completed",
  ) {
    const turn = this.#get(turnId)?.turn;
    if (
      !turn ||
      (turn.status !== "in_progress" && !(turn.status === "completed" && status === "interrupted"))
    )
      return;
    const now = this.#now();
    turn.status = status;
    if (status === "interrupted") turn.interrupted = true;
    turn.completedAtMs = now;
    turn.completedAt = new Date(now).toISOString();
    turn.durationMs = now - turn.startedAtMs;
  }
  /** Forgets a turn that turned out to belong to Analysis Mode. */
  withdrawTurn(turnId: string) {
    const entries = this.#ring(turnId.slice(5, turnId.lastIndexOf(":")))?.entries;
    const index = entries?.findIndex((e) => e.turn.turnId === turnId) ?? -1;
    if (index >= 0) entries!.splice(index, 1);
  }
  interruptTurn(id: string) {
    this.completeTurn(id, "interrupted");
  }
  supersedeTurn(id: string) {
    this.completeTurn(id, "superseded");
  }
  swapTurn(id: string) {
    this.completeTurn(id, "swapped");
  }
  recordDecision(id: string, input: DecisionInput) {
    const entry = this.#get(id);
    if (!entry) return;
    const { turn } = entry;
    const timestampMs = this.#now();
    const { alternatives = [], ...fields } = input;
    const decision: AnalysisDecisionRecord = {
      threshold: null,
      thresholdLabel: null,
      provenance: "observed",
      ...this.#safe(fields),
      alternatives: this.#safe({ values: alternatives }).values.toSorted(
        (a, b) => b.probability - a.probability,
      ),
      timestampMs,
      at: new Date(timestampMs).toISOString(),
      evidenceId: `${id}:decision:${++entry.decisionSeq}`,
    };
    if (decision.kind === "route") turn.route = decision.outcome ?? decision.choice;
    turn.decisions.push(decision);
    if (turn.decisions.length > EVIDENCE_LIMIT) {
      turn.decisions.shift();
      unknown(turn, "Earlier decisions evicted");
    }
  }
  recordToolExecution(id: string, input: ToolInput) {
    const entry = this.#get(id);
    if (!entry) return;
    const { turn } = entry;
    const timestampMs = this.#now();
    const safe = this.#safe(input);
    if (safe.resultSummary) {
      const summary = withoutTypedText(input.toolName, safe.resultSummary);
      safe.resultSummary =
        typeof summary === "string" ? summary.slice(0, 512) : "[typed text omitted]";
      if (typeof summary === "string" && summary.length > 512)
        unknown(turn, "Tool summary truncated");
    }
    turn.tools.push({
      provenance: "observed",
      ...safe,
      timestampMs,
      at: new Date(timestampMs).toISOString(),
      evidenceId: `${id}:tool:${++entry.toolSeq}`,
    });
    if (turn.tools.length > EVIDENCE_LIMIT) {
      turn.tools.shift();
      unknown(turn, "Earlier tools evicted");
    }
    if (safe.withheld || safe.gateStatus === "withheld")
      this.recordDelivery(id, {
        withheldReason: safe.withheldReason ?? safe.gateReason ?? "Report withheld",
      });
  }
  recordDelivery(id: string, input: NonNullable<AnalysisTurnRecord["delivery"]>) {
    const turn = this.#get(id)?.turn;
    if (!turn) return;
    const delivery = { ...turn.delivery, ...this.#safe(input) };
    if (input.spokenResponse) {
      const text = [turn.delivery?.spokenResponse, delivery.spokenResponse]
        .filter(Boolean)
        .join(" ");
      delivery.spokenResponse = text.slice(0, TEXT_LIMIT);
      if (text.length > TEXT_LIMIT) unknown(turn, "Spoken response truncated");
      delivery.deliveredAtMs = input.deliveredAtMs ?? this.#now();
    }
    turn.delivery = delivery;
  }
  linkTaskToTurn(turnId: string, taskId: string, commandId?: string) {
    const tasks = this.#get(turnId)?.tasks;
    tasks?.set(taskId, taskId);
    if (commandId) tasks?.set(commandId, taskId);
  }
  linkRequest(request: FunctionCall | VisualQuestion, taskId: string, commandId: string) {
    const ref = this.#requests.get(request);
    if (ref && this.#get(ref.id)?.token === ref.token)
      this.linkTaskToTurn(ref.id, taskId, commandId);
  }
  observe(
    start: { sessionId: string; startedAtMs: number; heardTranscript: string },
    concurrentTaskIds: string[],
  ): CausalSink | undefined {
    const id = this.startTurn(start.sessionId, { ...start, concurrentTaskIds });
    if (!id) return;
    // Capture only opaque identity, never a reference keeping evicted transcripts alive.
    const token = this.#get(id)?.token;
    if (!token) return;
    return (event) => {
      if (this.#get(id)?.token !== token) return;
      switch (event.type) {
        case "decision":
          this.recordDecision(id, event.decision);
          break;
        case "request":
          this.#requests.set(event.request, { id, token });
          break;
        case "delivery":
          this.recordDelivery(id, {
            mode: "voice_transcript",
            spokenResponse: event.spokenResponse,
          });
          break;
        case "status":
          this.completeTurn(id, event.status);
          break;
        case "withdrawn":
          this.withdrawTurn(id);
          break;
      }
    };
  }
  record(type: string, fields: DiagnosticFields = {}) {
    const { session, task } = fields;
    if (
      !session ||
      !task ||
      fields.analysis ||
      !(
        type === "tool" ||
        type === "report.withheld" ||
        type === "report.allowed" ||
        type === "tools.bound" ||
        type === "judge.reply"
      )
    )
      return;
    const key = type === "tools.bound" && typeof fields.taskId === "string" ? fields.taskId : task;
    const entry = this.#ring(session)?.entries.findLast((e) => e.tasks.has(key));
    if (!entry) return;
    const taskId = entry.tasks.get(key)!;
    if (type === "tools.bound") {
      entry.tasks.set(task, taskId);
      return;
    }
    if (type === "judge.reply") {
      if (typeof fields.outcome === "string")
        this.recordDecision(entry.turn.turnId, { kind: "other", choice: fields.outcome });
      return;
    }
    if (
      (fields.result as { kind?: unknown } | null)?.kind === "approval" &&
      typeof fields.name === "string"
    ) {
      this.recordToolExecution(entry.turn.turnId, {
        toolName: fields.name,
        taskId,
        gateStatus: "approval_required",
      });
    }
    const gateStatus =
      type === "report.withheld"
        ? "withheld"
        : type === "report.allowed"
          ? "allowed"
          : gate(fields);
    const reason = fields.reason ?? fields.code;
    this.recordToolExecution(entry.turn.turnId, {
      toolName: typeof fields.name === "string" ? fields.name : "desktop_report",
      taskId,
      gateStatus,
      gateReason: typeof reason === "string" ? reason : null,
      durationMs: typeof fields.durationMs === "number" ? fields.durationMs : null,
      resultSummary: typeof fields.outcome === "string" ? fields.outcome : null,
      ...(gateStatus === "withheld" && {
        withheld: true,
        withheldReason: typeof reason === "string" ? reason : "Desktop report gate withheld claim",
      }),
    });
  }
  /** Check the actual retained entry, not just IDs (sequences restart after clear). */
  replaySource(sessionId: string, turnId: string, decisionId: string) {
    const entry = this.#get(turnId);
    if (!entry || entry.turn.sessionId !== sessionId) return;
    const decision = entry.turn.decisions.find((item) => item.evidenceId === decisionId);
    if (decision?.kind !== "intent" || decision.provenance !== "observed") return;
    const { choice, confidence, outcome, threshold, configSnapshot } = decision;
    return {
      token: entry.token,
      choice,
      confidence,
      outcome,
      threshold,
      settings: replaySettings.safeParse(configSnapshot).data,
    };
  }
  acceptsReplayWording(text: string) {
    return this.#safe({ text }).text === text;
  }
  listTurns(sessionId: string, limit = 3) {
    return (this.#ring(sessionId)?.entries ?? [])
      .toReversed()
      .slice(0, Math.max(0, limit))
      .map(({ turn: { turnId, turnSeq, route, status } }) => ({ turnId, turnSeq, route, status }));
  }
  inspectTurn(
    sessionId: string,
    query: { turnId?: string; turnSeq?: number; offsetFromLatest?: number } = {},
  ) {
    const entries = this.#ring(sessionId)?.entries;
    if (!entries) return;
    const entry =
      query.turnId !== undefined
        ? entries.find((e) => e.turn.turnId === query.turnId)
        : query.turnSeq !== undefined
          ? entries.find((e) => e.turn.turnSeq === query.turnSeq)
          : entries.at(-1 - (query.offsetFromLatest ?? 0));
    if (!entry) return;
    const turn = structuredClone(entry.turn);
    if (!turn.route) unknown(turn, "Routing outcome not recorded");
    if (!turn.decisions.some((d) => d.threshold != null))
      unknown(turn, "No numeric threshold recorded");
    if (!turn.decisions.some((d) => d.kind === "intent"))
      unknown(turn, "No recorded intent classification");
    for (const d of turn.decisions)
      if (d.threshold == null && d.kind !== "route" && d.kind !== "voice_trigger")
        unknown(turn, `${d.kind}: no numeric threshold recorded`);
    if (!turn.tools.length || turn.tools.some((t) => t.gateStatus === "unknown"))
      unknown(turn, "Tool gate not recorded");
    if (!turn.delivery?.spokenResponse) unknown(turn, "No spoken response recorded");
    unknown(turn, "Model internal reasoning and listener playback are not observed");
    return turn;
  }
  clearSession(sessionId: string) {
    this.#sessions.delete(sessionId);
  }
  close() {
    this.#closed = true;
    clearInterval(this.#expiry);
    this.#detach();
    this.#sessions.clear();
    this.#secrets.clear();
  }
}
