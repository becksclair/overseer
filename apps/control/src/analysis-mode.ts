import type { BrainOperatorManager } from "@overseer/brain-operator";
import type {
  OperatorContract,
  OperatorModelSelection,
  OperatorToolBinding,
} from "@overseer/operator-contract";
import type { AnalysisSelfToolCallTiming } from "./analysis-self-diagnostics.ts";
import type { SpatialTraceRing } from "./analysis-spatial-trace.ts";
import type { VoiceLocale } from "@overseer/protocol";
import {
  analysisBrainSystemPrompt,
  buildAnalysisTurnSnapshot,
  collectAnalysisSecrets,
  createAnalysisToolBinding,
  type AnalysisPerformanceInspector,
  type AnalysisCompanionToolBridge,
  type AnalysisSessionStateSnapshot,
  type FlightRecorderReader,
  type TurnCausalInspector,
  type ContextAtTurnInspector,
  type LiveVideoInspector,
  type SubagentsInspector,
  type UsageCostInspector,
  type WorkGraphInspector,
} from "./analysis-tools.ts";
import { sanitize } from "./diagnostic-sanitize.ts";

export type AnalysisBrainFactory = Pick<BrainOperatorManager, "createEphemeral" | "discard">;

export type AnalysisModeTurnTimingObserver = {
  onSnapshotBuilt?: (durationMs: number) => void;
  onBrainFirstToken?: (durationMs: number) => void;
  onBrainFinished?: (durationMs: number, completedAtMs: number) => void;
  onToolCall?: (timing: AnalysisSelfToolCallTiming) => void;
};

export type AnalysisModeTurnDeps = {
  model: OperatorModelSelection;
  locale?: VoiceLocale;
  timeZone?: string;
  flightRecorder?: FlightRecorderReader;
  turnLedger?: TurnCausalInspector;
  companion?: AnalysisCompanionToolBridge;
  spatialTrace?: Pick<SpatialTraceRing, "query">;
  liveVideoInspector?: LiveVideoInspector;
  contextLedger?: ContextAtTurnInspector;
  subagents?: SubagentsInspector;
  usage?: UsageCostInspector;
  workGraph?: WorkGraphInspector;
  selfDiagnostics?: AnalysisPerformanceInspector;
  timing?: AnalysisModeTurnTimingObserver;
  getSessionState: () => AnalysisSessionStateSnapshot | Promise<AnalysisSessionStateSnapshot>;
  getSessionToolBinding?: () =>
    | OperatorToolBinding
    | undefined
    | Promise<OperatorToolBinding | undefined>;
  getSecrets?: () => Iterable<string>;
  onProtectText?: (text: string) => void;
};

export type AnalysisModeAnswer =
  | { ok: true; text: string }
  | { ok: false; reason: string; cancelled?: boolean };

type ActiveAnalysisExchange = {
  question: string;
  answer: string;
};

type ActiveAnalysisSession = {
  epoch: number;
  model: OperatorModelSelection;
  operatorPromise: Promise<OperatorContract>;
  activeAbort?: AbortController;
  onFirstTextDelta?: (atPerfMs: number) => void;
  queue: Promise<void>;
  exchanges: ActiveAnalysisExchange[];
};

const MAX_RETAINED_EXCHANGES = 3;
const MAX_EXIT_TAKEAWAY_CHARS = 1_100;
const MAX_TAKEAWAY_QUESTION_CHARS = 120;
const MAX_TAKEAWAY_ANSWER_CHARS = 360;

function compactTakeawayField(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/gu, " ").replace(/<{3,}/gu, "<").replace(/>{3,}/gu, ">").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function formatExitTakeaway(exchanges: readonly ActiveAnalysisExchange[]): string | undefined {
  if (exchanges.length === 0) return undefined;
  const formatted = exchanges
    .map(
      (item) =>
        `Q: ${compactTakeawayField(item.question, MAX_TAKEAWAY_QUESTION_CHARS)} | A: ${compactTakeawayField(item.answer, MAX_TAKEAWAY_ANSWER_CHARS)}`,
    )
    .filter((line) => line.length > 0);
  if (formatted.length === 0) return undefined;
  const kept: string[] = [];
  let total = 0;
  for (let index = formatted.length - 1; index >= 0; index -= 1) {
    const line = formatted[index]!;
    const sep = kept.length > 0 ? 1 : 0;
    if (kept.length > 0 && total + sep + line.length > MAX_EXIT_TAKEAWAY_CHARS) break;
    kept.unshift(line);
    total += sep + line.length;
  }
  const combined = kept.join("\n");
  if (combined.length <= MAX_EXIT_TAKEAWAY_CHARS) return combined;
  return `${combined.slice(0, MAX_EXIT_TAKEAWAY_CHARS - 1).trimEnd()}…`;
}

const safeChildSegment = (sessionId: string) =>
  sessionId.replace(/[^A-Za-z0-9._-]+/gu, "_") || "session";

/**
 * Owns the ephemeral Analysis Brain lifecycle per voice session.
 *
 * Each Analysis Mode entry spins up a fresh non-persisted Brain thread (`ephemeral:analysis-...`)
 * with its own diagnostic prompt and inspector tools (`inspect_flight_recorder`,
 * `inspect_spatial_history`, `inspect_session_state`, `replay_tool`), leaving the session's main
 * Brain thread, SQLite `brain_transcript_entries`, and Hindsight memory untouched.
 */
export class AnalysisModeCoordinator {
  readonly #brain: AnalysisBrainFactory;
  readonly #sessions = new Map<string, ActiveAnalysisSession>();
  #nextEpoch = 0;
  #commandSeq = 0;
  #closed = false;

  constructor(brain: AnalysisBrainFactory) {
    this.#brain = brain;
  }

  isActive(sessionId: string): boolean {
    return this.#sessions.has(sessionId);
  }

  epoch(sessionId: string): number | undefined {
    return this.#sessions.get(sessionId)?.epoch;
  }

  /**
   * Returns a bounded, secret-scrubbed RAM-only takeaway of recent Q&A from the active Analysis
   * Mode epoch so plain Exit (`forget: false`) can silently carry it into the restored call.
   * Never persisted to SQLite or Hindsight, and discarded on `exit()`, `reset`, or `close()`.
   */
  takeaway(sessionId: string): string | undefined {
    const active = this.#sessions.get(sessionId);
    if (!active) return undefined;
    return formatExitTakeaway(active.exchanges);
  }

  enter(
    sessionId: string,
    model: OperatorModelSelection,
    locale?: VoiceLocale,
    options: { reset?: boolean } = {},
  ): number {
    if (this.#closed) throw new Error("AnalysisModeCoordinator is closed");
    const existing = this.#sessions.get(sessionId);
    if (existing) {
      if (!options.reset) return existing.epoch;
      this.#sessions.delete(sessionId);
      existing.activeAbort?.abort();
      void existing.operatorPromise
        .then((operator) => this.#brain.discard(operator))
        .catch(() => undefined);
    }

    const epoch = ++this.#nextEpoch;
    const childId = `analysis-${safeChildSegment(sessionId)}-${epoch}`;
    const operatorPromise = this.#brain.createEphemeral(
      childId,
      model,
      analysisBrainSystemPrompt(locale),
      {
        allowTools: true,
        admit: () => !this.#closed && this.#sessions.get(sessionId)?.epoch === epoch,
        onFirstTextDelta: (atPerfMs) => {
          const live = this.#sessions.get(sessionId);
          if (live && live.epoch === epoch) {
            live.onFirstTextDelta?.(atPerfMs);
          }
        },
      },
    );
    // Avoid unhandled rejection if exit happens before ask awaits creation.
    void operatorPromise.catch(() => undefined);

    this.#sessions.set(sessionId, {
      epoch,
      model,
      operatorPromise,
      queue: Promise.resolve(),
      exchanges: [],
    });
    return epoch;
  }

  async exit(sessionId: string): Promise<void> {
    const active = this.#sessions.get(sessionId);
    if (!active) return;
    this.#sessions.delete(sessionId);
    active.activeAbort?.abort();
    const operator = await active.operatorPromise.catch(() => undefined);
    if (operator) {
      await this.#brain.discard(operator).catch(() => undefined);
    }
  }

  async ask(
    sessionId: string,
    question: string,
    deps: AnalysisModeTurnDeps,
  ): Promise<AnalysisModeAnswer> {
    if (this.#closed) return { ok: false, reason: "Analysis mode coordinator is closed." };
    const active = this.#sessions.get(sessionId);
    if (!active) {
      return { ok: false, reason: "Analysis mode is not active.", cancelled: true };
    }

    const epoch = active.epoch;
    const abort = new AbortController();
    const hadPrior = active.activeAbort !== undefined;
    active.activeAbort?.abort();
    active.activeAbort = abort;

    const run = async (): Promise<AnalysisModeAnswer> => {
      let brainStartedPerf: number | undefined;
      let brainFirstTokenRecorded = false;
      const firstTokenHandler = (atPerfMs: number) => {
        if (brainFirstTokenRecorded || brainStartedPerf === undefined) return;
        brainFirstTokenRecorded = true;
        deps.timing?.onBrainFirstToken?.(Math.max(0, Math.round(atPerfMs - brainStartedPerf)));
      };
      try {
        const current = this.#sessions.get(sessionId);
        if (this.#closed || !current || current.epoch !== epoch || abort.signal.aborted) {
          return { ok: false, reason: "Analysis query was cancelled.", cancelled: true };
        }

        let operator: OperatorContract;
        try {
          operator = await current.operatorPromise;
        } catch (error) {
          return {
            ok: false,
            reason:
              error instanceof Error
                ? `Analysis brain unavailable: ${error.message}`
                : "Analysis brain unavailable.",
          };
        }

        if (
          this.#closed ||
          this.#sessions.get(sessionId)?.epoch !== epoch ||
          abort.signal.aborted
        ) {
          return { ok: false, reason: "Analysis query was cancelled.", cancelled: true };
        }

        if (hadPrior) {
          const drainAbort = new AbortController();
          const onParentAbort = () => drainAbort.abort();
          abort.signal.addEventListener("abort", onParentAbort, { once: true });
          try {
            const abortStream = await operator.events(drainAbort.signal);
            const abortDispatch = await operator
              .dispatch({
                kind: "abort",
                commandId: `analysis-abort-${epoch}-${++this.#commandSeq}`,
              })
              .catch(() => undefined);
            if (abortDispatch?.kind === "accepted") {
              for await (const event of abortStream) {
                if (
                  event.kind === "completed" ||
                  event.kind === "failed" ||
                  event.kind === "cancelled"
                ) {
                  break;
                }
              }
            }
          } finally {
            abort.signal.removeEventListener("abort", onParentAbort);
            drainAbort.abort();
          }
          if (
            this.#closed ||
            this.#sessions.get(sessionId)?.epoch !== epoch ||
            abort.signal.aborted
          ) {
            return { ok: false, reason: "Analysis query was cancelled.", cancelled: true };
          }
        }

        const commandId = `analysis-${epoch}-${++this.#commandSeq}`;
        const toolDeps = {
          sessionId,
          locale: deps.locale,
          timeZone: deps.timeZone,
          flightRecorder: deps.flightRecorder,
          turnLedger: deps.turnLedger,
          companion: deps.companion,
          spatialTrace: deps.spatialTrace,
          liveVideoInspector: deps.liveVideoInspector,
          contextLedger: deps.contextLedger,
          subagents: deps.subagents,
          usage: deps.usage,
          workGraph: deps.workGraph,
          selfDiagnostics: deps.selfDiagnostics,
          onToolTiming: deps.timing?.onToolCall,
          getSessionState: deps.getSessionState,
          getSessionToolBinding: deps.getSessionToolBinding,
          getSecrets: deps.getSecrets,
          onProtectText: deps.onProtectText,
        };
        const tools = createAnalysisToolBinding(toolDeps);
        const snapshotStartedPerf = performance.now();
        const liveSnapshot = await buildAnalysisTurnSnapshot(toolDeps).catch(() => undefined);
        deps.timing?.onSnapshotBuilt?.(
          Math.max(0, Math.round(performance.now() - snapshotStartedPerf)),
        );
        if (
          this.#closed ||
          this.#sessions.get(sessionId)?.epoch !== epoch ||
          abort.signal.aborted
        ) {
          return { ok: false, reason: "Analysis query was cancelled.", cancelled: true };
        }

        const stream = await operator.events(abort.signal);
        brainStartedPerf = performance.now();
        current.onFirstTextDelta = firstTokenHandler;
        const dispatch = await operator.dispatch(
          {
            kind: "prompt",
            text: question,
            ...(liveSnapshot !== undefined ? { background: liveSnapshot } : {}),
            commandId,
            ingestionPolicy: "exclude",
          },
          { tools },
        );
        if (dispatch.kind !== "accepted") {
          return {
            ok: false,
            reason: `Analysis brain rejected the query: ${dispatch.reason}`,
          };
        }

        const recordTakeaway = (rawAnswer: string) => {
          const liveSession = this.#sessions.get(sessionId);
          if (!liveSession || liveSession.epoch !== epoch) return;
          const activeSecrets = collectAnalysisSecrets(toolDeps);
          const scrubbed = sanitize(
            { question: question.trim(), answer: rawAnswer.trim() },
            activeSecrets,
          ) as { question?: unknown; answer?: unknown };
          const q = typeof scrubbed.question === "string" ? scrubbed.question.trim() : "";
          const a = typeof scrubbed.answer === "string" ? scrubbed.answer.trim() : "";
          if (!a) return;
          // A re-entrant getSecrets() can reset or exit the session while the answer is being
          // scrubbed, so confirm the turn is still current before keeping it.
          if (this.#closed || abort.signal.aborted || this.#sessions.get(sessionId) !== liveSession)
            return;
          liveSession.exchanges.push({ question: q, answer: a });
          while (liveSession.exchanges.length > MAX_RETAINED_EXCHANGES) {
            liveSession.exchanges.shift();
          }
        };

        let answerText = "";
        for await (const event of stream) {
          if (
            this.#closed ||
            this.#sessions.get(sessionId)?.epoch !== epoch ||
            abort.signal.aborted
          ) {
            return { ok: false, reason: "Analysis query was cancelled.", cancelled: true };
          }
          if (event.kind === "assistant-text") {
            answerText = event.text.trim();
          } else if (event.kind === "completed") {
            if (!answerText)
              return { ok: false, reason: "Analysis brain returned no diagnostic text." };
            recordTakeaway(answerText);
            return { ok: true, text: answerText };
          } else if (event.kind === "failed") {
            return { ok: false, reason: event.message || "Analysis brain run failed." };
          } else if (event.kind === "cancelled") {
            return { ok: false, reason: "Analysis query was cancelled.", cancelled: true };
          }
        }
        // Only an explicit terminal `completed` event proves the diagnostic answer is whole. A
        // stream that merely reaches EOF may be truncated, so it never answers or records a takeaway.
        return {
          ok: false,
          reason: "Analysis stream ended before completion.",
          cancelled: abort.signal.aborted,
        };
      } finally {
        if (active.onFirstTextDelta === firstTokenHandler) {
          active.onFirstTextDelta = undefined;
        }
        if (brainStartedPerf !== undefined) {
          deps.timing?.onBrainFinished?.(
            Math.max(0, Math.round(performance.now() - brainStartedPerf)),
            Date.now(),
          );
        }
        if (active.activeAbort === abort) active.activeAbort = undefined;
        abort.abort();
      }
    };

    const resultPromise = active.queue.then(run, run);
    active.queue = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }

  async close(): Promise<void> {
    this.#closed = true;
    const ids = [...this.#sessions.keys()];
    await Promise.all(ids.map((sessionId) => this.exit(sessionId)));
  }
}
