import { createHash } from "node:crypto";
import { addDiagnosticSink, type DiagnosticFields } from "./diagnostic-note.ts";
import { environmentSecrets, registerRuntimeSecret, sanitize } from "./diagnostic-sanitize.ts";
import type { LiveVideoInspectionSnapshot } from "./analysis-tools.ts";
import type {
  AmbientOutcome,
  AmbientSlots,
  AmbientSource,
  AmbientSourceMetrics,
} from "./ambient-context.ts";

type AmbientSnapshot = ReturnType<AmbientSlots["snapshot"]> & { startedAtMs?: number };
type SourceMetrics = AmbientSourceMetrics & {
  lastReadyMs?: number;
  itemsUnsent?: number;
  itemsOutdated?: number;
  partlySent?: boolean;
};

/** One source of the call's context, as it stood when an answer started. */
export type AnalysisSourceAtTurn = Partial<Omit<SourceMetrics, "outcome" | "itemsDelivered">> & {
  /** How its latest read ended. `not_ready` when no read had finished. */
  outcome: AmbientOutcome | "not_ready";
  /** Only when it differs from `outcome`. */
  outcomeAtSpeech?: AmbientOutcome | "not_ready";
  /**
   * When what she held had reached her. `late` when current contents, or a withdrawal, had not.
   * `before_answer` when the start of the caller's speech is unknown.
   */
  delivery: "nothing" | "before_speech" | "during_turn" | "before_answer" | "late";
  itemsAvailable: number;
  bytesAvailable: number;
  /** Absent when the start of the caller's speech is unknown. */
  itemsHeldAtSpeech?: number;
  itemsHeldAtAnswer: number;
};
/** Times are milliseconds from the start of the call. */
export type AnalysisAmbientAtTurn = Pick<
  AmbientSnapshot,
  "device" | "firstSpeechMs" | "sinceDaemonStart"
> & {
  speechMs?: number;
  answerMs?: number;
  /** Everything the sources sent in this call, up to this answer. */
  sent: { bytes: number; bytesRepeated: number; itemsRepeated: number; superseded: number };
  sources: Partial<Record<AmbientSource, AnalysisSourceAtTurn>>;
};

export type AnalysisLookupSource = "hindsight" | "background_lookup";
type LookupStatus = "found" | "empty" | "failed" | "timeout";
/** Lookups prompted by the conversation, counted over the call up to this answer. */
export type AnalysisLookupsAtTurn = Record<LookupStatus, number> & {
  /** How the latest one ended. `disabled` when none can run, `not_run` when none was needed yet. */
  latest: LookupStatus | "disabled" | "not_run";
  itemsFound: number;
  /** Already known, irrelevant or over the limit, so never meant for her. */
  itemsFiltered: number;
  itemsSent: number;
  bytesSent: number;
  /** Sent to the current provider session since its last compaction. */
  itemsHeldAtSpeech?: number;
  itemsHeldAtAnswer: number;
  lastAtMs?: number;
  lastSentAtMs?: number;
};
/** Something that reached her only after the answer had started. */
export type AnalysisLaterDelivery = {
  source: AmbientSource | AnalysisLookupSource;
  /** How many messages, or items for a lookup. */
  deliveries: number;
  /** From the start of the answer to the latest of them. */
  latestAfterMs?: number;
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
  /**
   * When the caller began speaking. `voice` is the detected onset. `first_words` is the first
   * transcript, which comes a little later. Null when the answer followed no observed speech.
   */
  speech: { startedAtMs: number; basis: "voice" | "first_words" } | null;
  ambient?: AnalysisAmbientAtTurn;
  lookups: Partial<Record<AnalysisLookupSource, AnalysisLookupsAtTurn>>;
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
  /** Called only for an answer, since listing them takes work. */
  tools?: () => string[] | undefined;
  desktopAccessMode: "on" | "read" | "off";
  video: LiveVideoInspectionSnapshot;
  ambient?: AmbientSnapshot;
  /** Size of each source's usable contents. */
  bytesAvailable?: Partial<Record<AmbientSource, number>>;
  /** Sources the model holds in full. */
  complete?: readonly AmbientSource[];
  /** Sources read for every call. One that has not reported is `not_ready`. */
  expected?: readonly AmbientSource[];
  providerSessionId?: string;
  recallAvailable: boolean;
};
type Lookup = {
  status: LookupStatus;
  selected?: number;
  filtered?: number;
  bytes?: number;
  providerSessionId?: string;
};
type LookupTally = Omit<
  AnalysisLookupsAtTurn,
  "latest" | "itemsHeldAtSpeech" | "itemsHeldAtAnswer"
> & {
  latest: LookupStatus;
  held: { providerSessionId?: string; items: number };
};
/** What had reached her when the caller began to speak. */
type SpeechStart = {
  at: number;
  basis: "voice" | "first_words";
  replyId?: number;
  used?: boolean;
  sources: ReadonlyMap<
    string,
    Pick<AmbientSourceMetrics, "outcome" | "deliveries"> & { held: number }
  >;
  lookups: ReadonlyMap<AnalysisLookupSource, number>;
};
type ContextSnapshot = Omit<AnalysisContextAtTurnRecord, "turnId" | "turnSeq">;
type Captured = { snapshot: ContextSnapshot; toolHash: string; callStartedAtMs?: number };
type Turn = Omit<Captured, "snapshot"> & { record: AnalysisContextAtTurnRecord; replyId?: number };
type Session = {
  seq: number;
  pendingResponse: boolean;
  /** The latest detected voice, until words confirm that the caller is speaking. */
  onset?: SpeechStart;
  speech?: SpeechStart;
  provisional?: Captured & { replyId: number };
  turns: Turn[];
  replyTurns: Map<number, string>;
  lookups: Map<AnalysisLookupSource, LookupTally>;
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

/** Whether she had anything to answer from. Holding something does not prove that she used it. */
function grounding({
  ambient,
  lookups,
  visual,
  taskResultsTiming,
  unknowns,
}: Pick<
  ContextSnapshot,
  "ambient" | "lookups" | "visual" | "taskResultsTiming" | "unknowns"
>): ContextSnapshot["evidenceGrounding"] {
  const sources = Object.values(ambient?.sources ?? {});
  const held =
    visual.frameAvailableAtTurn ||
    taskResultsTiming.some((r) => r.arrivedBeforeSpeech) ||
    [...sources, ...Object.values(lookups)].some((source) => source.itemsHeldAtAnswer > 0);
  if (!held) return unknowns.length ? "unknown" : "no_supporting_evidence";
  const incomplete = sources.some(
    ({ outcome, delivery, partlySent }) =>
      delivery === "late" || outcome === "overflow" || partlySent,
  );
  return unknowns.length || incomplete ? "partial_evidence" : "observed_evidence";
}

/** Outcomes that leave the present contents of a source unknown. The others are answers. */
const unread = new Set<AnalysisSourceAtTurn["outcome"]>([
  "not_ready",
  "unavailable",
  "timeout",
  "offline",
  "stale",
  "cancelled",
]);
/** Nothing outside these fields leaves the slots. A counter at zero is left out. */
const counters = [
  "itemsUnsent",
  "itemsOutdated",
  "deliveries",
  "bytesSent",
  "itemsRepeated",
  "bytesRepeated",
  "itemsShared",
  "superseded",
] as const;
const details = [
  "readyMs",
  "lastReadyMs",
  "latencyMs",
  "sentMs",
  "lastSentMs",
  "path",
  "sentOutcome",
] as const;
/** By definition there is nothing usable, whatever an earlier read had found. */
const withoutContents = new Set<AnalysisSourceAtTurn["outcome"]>([
  "not_ready",
  "unavailable",
  "timeout",
  "empty",
  "cleared",
  "disabled",
]);

function sourceAt(
  source: AmbientSource,
  metrics: SourceMetrics | undefined,
  { complete = [], bytesAvailable = {} }: LiveContext,
  speech: SpeechStart | undefined,
): AnalysisSourceAtTurn {
  const outcome = metrics?.outcome ?? "not_ready";
  const held = metrics?.itemsDelivered ?? 0;
  const { itemsUnsent, itemsOutdated } = metrics ?? {};
  const itemsAvailable = withoutContents.has(outcome) ? 0 : (metrics?.itemsAvailable ?? 0);
  // These say nothing about whether what she holds still matches the source.
  const comparable =
    outcome !== "overflow" &&
    outcome !== "not_ready" &&
    outcome !== "unavailable" &&
    outcome !== "timeout" &&
    outcome !== "stale";
  const behind =
    comparable &&
    (itemsUnsent !== undefined && itemsOutdated !== undefined
      ? itemsUnsent + itemsOutdated > 0
      : itemsAvailable
        ? !complete.includes(source)
        : held > 0);
  const before = speech?.sources.get(source);
  const heldAtSpeech = speech && (before?.held ?? 0);
  const outcomeAtSpeech = speech && (before?.outcome ?? "not_ready");
  const reached = metrics?.deliveries !== (before?.deliveries ?? 0) || heldAtSpeech !== held;
  const recorded = Object.fromEntries([
    ...counters.flatMap((key) => (metrics?.[key] ? [[key, metrics[key]]] : [])),
    ...details.flatMap((key) => (metrics?.[key] === undefined ? [] : [[key, metrics[key]]])),
    ...(metrics?.partlySent ? [["partlySent", true]] : []),
    ...(metrics?.deliveries && metrics.sentBeforeFirstSpeech !== undefined
      ? [["sentBeforeFirstSpeech", metrics.sentBeforeFirstSpeech]]
      : []),
  ]) as Partial<SourceMetrics>;
  return {
    ...recorded,
    outcome,
    ...(outcomeAtSpeech && outcomeAtSpeech !== outcome && { outcomeAtSpeech }),
    delivery: behind
      ? "late"
      : !held
        ? "nothing"
        : !speech
          ? "before_answer"
          : reached
            ? "during_turn"
            : "before_speech",
    itemsAvailable,
    bytesAvailable: itemsAvailable ? (bytesAvailable[source] ?? 0) : 0,
    ...(heldAtSpeech !== undefined && { itemsHeldAtSpeech: heldAtSpeech }),
    itemsHeldAtAnswer: held,
  };
}

function ambientAt(
  live: LiveContext,
  at: number,
  speech: SpeechStart | undefined,
): AnalysisAmbientAtTurn | undefined {
  const { ambient, expected = [] } = live;
  if (!ambient) return;
  const { device, firstSpeechMs, sinceDaemonStart, startedAtMs } = ambient;
  const reported = Object.keys(ambient.sources) as AmbientSource[];
  const sources: AnalysisAmbientAtTurn["sources"] = {};
  const sent = { bytes: 0, bytesRepeated: 0, itemsRepeated: 0, superseded: 0 };
  for (const source of new Set([...expected, ...reported])) {
    const metrics = ambient.sources[source];
    sources[source] = sourceAt(source, metrics, live, speech);
    sent.bytes += metrics?.bytesSent ?? 0;
    sent.bytesRepeated += metrics?.bytesRepeated ?? 0;
    sent.itemsRepeated += metrics?.itemsRepeated ?? 0;
    sent.superseded += metrics?.superseded ?? 0;
  }
  return {
    device,
    firstSpeechMs,
    ...(startedAtMs !== undefined && {
      ...(speech && { speechMs: speech.at - startedAtMs }),
      answerMs: at - startedAtMs,
    }),
    sinceDaemonStart,
    sent,
    sources,
  };
}

/** What later turns can add to. The start of speech is left out, as it belongs to its own turn. */
const contextState = ({ ambient, lookups }: ContextSnapshot) =>
  JSON.stringify([
    Object.entries(ambient?.sources ?? {}).map(([source, state]) => [
      source,
      state.outcome,
      state.itemsAvailable,
      state.itemsHeldAtAnswer,
      state.deliveries,
    ]),
    Object.entries(lookups).map(([source, state]) => [
      source,
      state.latest,
      state.lastAtMs,
      state.itemsSent,
      state.itemsHeldAtAnswer,
    ]),
  ]);

function deliveredAfter(turn: ContextSnapshot, now: ContextSnapshot): AnalysisLaterDelivery[] {
  const later: AnalysisLaterDelivery[] = [];
  const sources = Object.entries(now.ambient?.sources ?? {}) as [
    AmbientSource,
    AnalysisSourceAtTurn,
  ][];
  const answerMs = turn.ambient?.answerMs;
  for (const [source, { deliveries = 0, lastSentMs }] of sources) {
    const added = deliveries - (turn.ambient?.sources[source]?.deliveries ?? 0);
    if (added > 0)
      later.push({
        source,
        deliveries: added,
        ...(answerMs !== undefined &&
          lastSentMs !== undefined && { latestAfterMs: lastSentMs - answerMs }),
      });
  }
  const lookups = Object.entries(now.lookups) as [AnalysisLookupSource, AnalysisLookupsAtTurn][];
  for (const [source, { itemsSent, lastSentAtMs }] of lookups) {
    const added = itemsSent - (turn.lookups[source]?.itemsSent ?? 0);
    if (added > 0)
      later.push({
        source,
        deliveries: added,
        ...(lastSentAtMs !== undefined && { latestAfterMs: lastSentAtMs - turn.capturedAtMs }),
      });
  }
  return later;
}

const noLookups = {
  found: 0,
  empty: 0,
  failed: 0,
  timeout: 0,
  itemsFound: 0,
  itemsFiltered: 0,
  itemsSent: 0,
  bytesSent: 0,
};
const retentionMs = 30 * 60_000;
const maxItems = 64;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const identifier = (value: string) => (/^[\w:.-]{1,128}$/u.test(value) ? value : "unknown");
const ratio = (value: unknown) =>
  typeof value === "number" && value >= 0 && value <= 1 ? value : null;

/** A new provider session starts without what an earlier one was told. Analysis borrows the call. */
const heldItems = ({ held }: LookupTally, live: LiveContext) =>
  live.analysis || held.providerSessionId === live.providerSessionId ? held.items : 0;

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
        lookups: new Map(),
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
    if ((session.results[0]?.at ?? Infinity) < cutoff) {
      session.truncated = true;
      session.results = session.results.filter((r) => r.at >= cutoff);
    }
    return session;
  }

  /** The provider detected the caller's voice. Words confirm it later, or it was only noise. */
  speechStarted(id: string) {
    const live = this.#closed ? undefined : this.sample(id);
    if (!live || live.analysis) return;
    const session = this.#session(id);
    session.onset = this.#speech(session, live, "voice");
  }

  #speech(session: Session, live: LiveContext, basis: SpeechStart["basis"]): SpeechStart {
    const { ambient } = live;
    const { firstSpeechMs, startedAtMs } = ambient ?? {};
    // The slots saw the first voice of the call, even when it came before the call was ready.
    const first = basis === "first_words" && !session.speech && firstSpeechMs !== undefined;
    const known = first && startedAtMs !== undefined;
    return {
      at: known ? startedAtMs + firstSpeechMs : this.clock(),
      basis: known ? "voice" : basis,
      sources: new Map(
        Object.entries(ambient?.sources ?? {}).map(([source, metrics]) => {
          const { outcome, deliveries, itemsDelivered, sentBeforeFirstSpeech } = metrics;
          const later = first && deliveries > 0 && !sentBeforeFirstSpeech;
          return [
            source,
            { outcome, deliveries: later ? 0 : deliveries, held: later ? 0 : itemsDelivered },
          ];
        }),
      ),
      lookups: new Map(
        [...session.lookups].map(([source, tally]) => [source, heldItems(tally, live)]),
      ),
    };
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
    const replyId =
      typeof fields.replyId === "number" && Number.isSafeInteger(fields.replyId)
        ? fields.replyId
        : undefined;
    if (type === "turn.discard" || type === "call.analysis" || fields.role === "user") {
      session.provisional = undefined;
      session.pendingResponse = type === "turn.start" && fields.role === "user";
      if (session.pendingResponse) {
        const live = session.onset ? undefined : this.sample(id);
        const speech = session.onset ?? (live && this.#speech(session, live, "first_words"));
        session.speech = speech && { ...speech, replyId };
        session.onset = undefined;
      } else if (type === "call.analysis" && session.speech) {
        session.speech.used = true;
        session.speech.replyId = undefined;
        session.onset = undefined;
      }
      return;
    }
    if (type === "call.compacted") {
      session.compaction = {
        lastCompactionAtMs: this.clock(),
        beforeRatio: ratio(fields.before),
        afterRatio: ratio(fields.after),
      };
      // The sources send theirs again. Nothing repeats a lookup.
      for (const tally of session.lookups.values()) tally.held.items = 0;
    } else if (fields.role === "assistant" && session.pendingResponse) {
      session.pendingResponse = false;
      if (fields.provisional) {
        const current = this.#snapshot(id, session, this.#speechFor(session, replyId));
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
    const { provisional } = session;
    if (provisional?.replyId === replyId) {
      const { snapshot, ...captured } = provisional;
      session.provisional = undefined;
      session.turns.push({ ...captured, record: { ...snapshot, turnId, turnSeq: seq } });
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

  /** Counts one lookup. The callback marks a successful send, not admission to the queue. */
  lookup(id: string, source: AnalysisLookupSource, lookup: Lookup) {
    if (this.#closed) return;
    const { status, selected = 0, filtered = 0, bytes = 0, providerSessionId } = lookup;
    const session = this.#session(id);
    const tally: LookupTally = session.lookups.get(source) ?? {
      ...noLookups,
      latest: status,
      held: { items: 0 },
    };
    session.lookups.set(source, tally);
    tally.latest = status;
    tally[status]++;
    tally.itemsFound += selected + filtered;
    tally.itemsFiltered += filtered;
    tally.lastAtMs = this.clock();
    let sent = false;
    return () => {
      if (sent) return;
      sent = true;
      tally.itemsSent += selected;
      tally.bytesSent += bytes;
      tally.lastSentAtMs = this.clock();
      if (tally.held.providerSessionId !== providerSessionId)
        tally.held = { providerSessionId, items: 0 };
      tally.held.items += selected;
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

  /** The speech an answer responds to. A later readout without new speech has none. */
  #speechFor({ speech }: Session, replyId?: number) {
    if (!speech || (speech.used && (replyId === undefined || speech.replyId !== replyId))) return;
    if (replyId !== undefined && speech.replyId !== undefined && speech.replyId !== replyId) return;
    speech.used = true;
    return speech;
  }

  #lookups({ lookups }: Session, live: LiveContext, speech?: SpeechStart) {
    const result: AnalysisContextAtTurnRecord["lookups"] = {};
    for (const [source, tally] of lookups) {
      const { held: _, ...counts } = tally;
      result[source] = {
        ...counts,
        ...(speech && { itemsHeldAtSpeech: speech.lookups.get(source) ?? 0 }),
        itemsHeldAtAnswer: heldItems(tally, live),
      };
    }
    result.hindsight ??= {
      ...noLookups,
      latest: live.recallAvailable ? "not_run" : "disabled",
      itemsHeldAtAnswer: 0,
    };
    return result;
  }

  #snapshot(id: string, session: Session, speech?: SpeechStart): Captured | undefined {
    const at = this.clock();
    const live = this.sample(id);
    if (!live) return;
    const boundTools = live.tools?.();
    const tools = [...new Set(boundTools?.map(identifier))].toSorted();
    const ambient = ambientAt(live, at, speech);
    const lookups = this.#lookups(session, live, speech);
    const visual = visualAt(live.video, at);
    const unknowns: string[] = [];
    if (!boundTools) unknowns.push("tool_binding_unavailable");
    if (!live.register) unknowns.push("register_unobserved");
    if (live.usageRatio == null) unknowns.push("live_context_usage_unobserved");
    for (const [source, { outcome }] of Object.entries(ambient?.sources ?? {}))
      if (unread.has(outcome)) unknowns.push(`${source}:${outcome}`);
    for (const [source, { failed, timeout }] of Object.entries(lookups))
      if (failed + timeout) unknowns.push(`${source}:lookup_failed`);
    if (visual.stale) unknowns.push("fresh_frame_unavailable");
    if (session.truncated) unknowns.push("history_incomplete");
    const evidence = {
      ...(ambient && { ambient }),
      lookups,
      visual,
      unknowns,
      taskResultsTiming: session.results.map((result) => timing(result, at)),
    };
    const held = Object.entries(ambient?.sources ?? {}).filter(
      ([, { itemsHeldAtAnswer }]) => itemsHeldAtAnswer > 0,
    );
    const snapshot: ContextSnapshot = {
      sessionId: identifier(id),
      capturedAt: new Date(at).toISOString(),
      capturedAtMs: at,
      speech: speech ? { startedAtMs: speech.at, basis: speech.basis } : null,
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
              ...held.map(([source]) => `owner_briefing:${source}`),
              ...(Object.values(lookups).some((lookup) => lookup.itemsHeldAtAnswer > 0)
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
    return {
      snapshot: this.#safe(snapshot),
      toolHash: hash(JSON.stringify(tools)),
      callStartedAtMs: live.ambient?.startedAtMs,
    };
  }

  capture(id: string, turnId?: string, options?: { replyId?: number; allowFollowUp?: boolean }) {
    if (this.#closed) return;
    const session = this.#session(id);
    const current = this.#snapshot(id, session, this.#speechFor(session, options?.replyId));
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
    const { snapshot, ...captured } = current;
    const record = { ...snapshot, turnSeq: seq, turnId: `turn:${snapshot.sessionId}:${seq}` };
    session.turns.push({
      ...captured,
      record,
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
    /** Too late for this answer. Kept apart, so the turn itself never changes. */
    deliveredLater?: AnalysisLaterDelivery[];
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
    const sameCall = current.callStartedAtMs === turn.callStartedAtMs;
    return this.#safe({
      ...result,
      now,
      ...(sameCall && { deliveredLater: deliveredAfter(atTurn, now) }),
      diffFromNow: {
        visualChanged,
        toolsChanged: current.toolHash !== turn.toolHash,
        compactionSinceTurn: (now.compaction.lastCompactionAtMs ?? 0) > atTurn.capturedAtMs,
        newTaskResultsArrived:
          atTurn.unknowns.includes("later_results_omitted") ||
          atTurn.taskResultsTiming.some((r) => !r.arrivedBeforeSpeech),
        contextChanged: contextState(atTurn) !== contextState(now),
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
