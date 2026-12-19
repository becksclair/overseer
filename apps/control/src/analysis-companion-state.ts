import {
  analysisCompanionControlMessageSchema,
  emptyAnalysisCompanionLiveSnapshot,
  type AnalysisCompanionControlMessage,
  type AnalysisCompanionLiveSnapshot,
  type AnalysisCompanionView,
  type AnalysisContextAtTurnRecord,
  type AnalysisOmission,
  type AnalysisPinView,
  type AnalysisSelectionSource,
  type AnalysisSelfQueryTiming,
  type AnalysisSimulationView,
  type AnalysisToolExecutionRecord,
  type AnalysisToolGateStatus,
  type AnalysisTurnRecord,
  type AnalysisTurnSummary,
  type VoiceLocale,
} from "@overseer/protocol";
import {
  formatAnalysisLocalTime,
  type AnalysisSessionStateSnapshot,
  type FlightRecorderReader,
  type LiveVideoInspectionSnapshot,
} from "./analysis-tools.ts";
import { environmentSecrets, sanitize } from "./diagnostic-sanitize.ts";

export interface AnalysisCompanionEvidenceProviders {
  getLive: (
    sessionId: string,
  ) => AnalysisCompanionLiveSnapshot | Promise<AnalysisCompanionLiveSnapshot>;
  listTurns: (sessionId: string) => AnalysisTurnSummary[] | Promise<AnalysisTurnSummary[]>;
  getTurn: (
    sessionId: string,
    turnId: string,
  ) => AnalysisTurnRecord | null | Promise<AnalysisTurnRecord | null>;
  getContextAtTurn: (
    sessionId: string,
    turnId: string,
  ) => AnalysisContextAtTurnRecord | null | Promise<AnalysisContextAtTurnRecord | null>;
  getSimulations?: (
    sessionId: string,
    turnId: string | null,
  ) => AnalysisSimulationView[] | Promise<AnalysisSimulationView[]>;
  getPins?: (sessionId: string) => AnalysisPinView[] | Promise<AnalysisPinView[]>;
  getOmissions?: (
    sessionId: string,
    turnId: string | null,
  ) => AnalysisOmission[] | Promise<AnalysisOmission[]>;
}

export interface AnalysisCompanionSelectionState {
  sessionId: string;
  connectionEpoch: number;
  analysisEpoch: number;
  revision: number;
  selectedTurnId: string | null;
  selectedView: AnalysisCompanionView;
  selectionSource: AnalysisSelectionSource;
}

export type AnalysisCompanionRejectCode =
  | "NOT_OWNER"
  | "INACTIVE"
  | "STALE_CONNECTION_EPOCH"
  | "STALE_ANALYSIS_EPOCH"
  | "TURN_NOT_FOUND";

export type AnalysisCompanionSelectResult =
  | { ok: true; message: AnalysisCompanionControlMessage }
  | { ok: false; code: AnalysisCompanionRejectCode; reason: string };

type ActiveCompanionEntry = {
  generation: number;
  sessionId: string;
  connectionEpoch: number;
  analysisEpoch: number;
  revision: number;
  selectedTurnId: string | null;
  selectedView: AnalysisCompanionView;
  selectionSource: AnalysisSelectionSource;
  latestQueryTiming: AnalysisSelfQueryTiming | null;
};

export interface AnalysisCompanionStateManagerOptions {
  providers?: Partial<AnalysisCompanionEvidenceProviders>;
  getSecrets?: () => Iterable<string>;
}

const DEFAULT_PROVIDERS: AnalysisCompanionEvidenceProviders = {
  getLive: () => emptyAnalysisCompanionLiveSnapshot(),
  listTurns: () => [],
  getTurn: () => null,
  getContextAtTurn: () => null,
};

function sanitizeMessage(
  message: AnalysisCompanionControlMessage,
  getSecrets?: () => Iterable<string>,
): AnalysisCompanionControlMessage {
  const secrets = [...new Set(getSecrets?.() ?? environmentSecrets(process.env))].filter(
    (item) => typeof item === "string" && item.length > 0,
  );
  const scrubbed = sanitize(message, secrets);
  return analysisCompanionControlMessageSchema.parse(scrubbed);
}

/**
 * RAM-only state manager for the Analysis Mode Interactive Visual Diagnostic Companion.
 *
 * Keyed by `sessionId` with strict `connectionEpoch`, `analysisEpoch`, and per-entry
 * `generation` fencing so stale connections, non-owners, and async races with exit/forget/
 * disconnect can never resurrect RAM state or emit late `active: true` snapshots.
 * Pluggable evidence providers allow Lanes B/C/D/F/G to supply the exact same evidence
 * backing the spoken Analysis Brain.
 */
export class AnalysisCompanionStateManager {
  readonly #sessions = new Map<string, ActiveCompanionEntry>();
  readonly #getSecrets?: () => Iterable<string>;
  #providers: AnalysisCompanionEvidenceProviders;
  #nextGeneration = 0;

  constructor(options: AnalysisCompanionStateManagerOptions = {}) {
    this.#providers = {
      ...DEFAULT_PROVIDERS,
      ...options.providers,
    };
    this.#getSecrets = options.getSecrets;
  }

  /** Plug in or replace evidence providers (used during Lane B/C/D/F/G integration). */
  setProviders(providers: Partial<AnalysisCompanionEvidenceProviders>): void {
    this.#providers = {
      ...this.#providers,
      ...providers,
    };
  }

  isActive(sessionId: string): boolean {
    return this.#sessions.has(sessionId);
  }

  getSelection(sessionId: string): AnalysisCompanionSelectionState | undefined {
    const entry = this.#sessions.get(sessionId);
    if (!entry) return undefined;
    return {
      sessionId: entry.sessionId,
      connectionEpoch: entry.connectionEpoch,
      analysisEpoch: entry.analysisEpoch,
      revision: entry.revision,
      selectedTurnId: entry.selectedTurnId,
      selectedView: entry.selectedView,
      selectionSource: entry.selectionSource,
    };
  }

  #isCurrentEntry(entry: ActiveCompanionEntry, expectedRevision?: number): boolean {
    const live = this.#sessions.get(entry.sessionId);
    if (!live || live !== entry || live.generation !== entry.generation) return false;
    if (expectedRevision !== undefined && live.revision !== expectedRevision) return false;
    return true;
  }

  async enter(
    sessionId: string,
    input: {
      connectionEpoch: number;
      analysisEpoch: number;
      initialView?: AnalysisCompanionView;
      isOwner?: boolean;
    },
  ): Promise<AnalysisCompanionControlMessage | null> {
    if (input.isOwner === false) return null;

    // Reserve entry synchronously BEFORE any await so an immediate exit/disconnect invalidates it.
    const generation = ++this.#nextGeneration;
    const entry: ActiveCompanionEntry = {
      generation,
      sessionId,
      connectionEpoch: input.connectionEpoch,
      analysisEpoch: input.analysisEpoch,
      revision: 1,
      selectedTurnId: null,
      selectedView: input.initialView ?? "live",
      selectionSource: "auto",
      latestQueryTiming: null,
    };
    this.#sessions.set(sessionId, entry);

    const timeline = (await this.#providers.listTurns(sessionId)).slice(0, 64);
    if (!this.#isCurrentEntry(entry, 1)) return null;

    entry.selectedTurnId = timeline.at(-1)?.turnId ?? null;
    return this.#buildMessage(entry, 1, timeline);
  }

  async selectFromClient(
    sessionId: string,
    input: {
      connectionEpoch: number;
      analysisEpoch: number;
      turnId: string | null;
      view?: AnalysisCompanionView;
      isOwner: boolean;
    },
  ): Promise<AnalysisCompanionSelectResult> {
    if (!input.isOwner) {
      return {
        ok: false,
        code: "NOT_OWNER",
        reason: "Analysis companion selection is restricted to the owning session principal.",
      };
    }
    const entry = this.#sessions.get(sessionId);
    if (!entry) {
      return {
        ok: false,
        code: "INACTIVE",
        reason: "Analysis mode is not active for this session.",
      };
    }
    if (entry.connectionEpoch !== input.connectionEpoch) {
      return {
        ok: false,
        code: "STALE_CONNECTION_EPOCH",
        reason: "Control connection epoch is stale.",
      };
    }
    if (entry.analysisEpoch !== input.analysisEpoch) {
      return {
        ok: false,
        code: "STALE_ANALYSIS_EPOCH",
        reason: "Analysis mode epoch is stale.",
      };
    }
    return this.#applySelection(entry, {
      turnId: input.turnId,
      view: input.view,
      source: "user",
    });
  }

  async selectFromAssistant(
    sessionId: string,
    input: {
      turnId: string | null;
      view?: AnalysisCompanionView;
    },
  ): Promise<AnalysisCompanionSelectResult> {
    const entry = this.#sessions.get(sessionId);
    if (!entry) {
      return {
        ok: false,
        code: "INACTIVE",
        reason: "Analysis mode is not active for this session.",
      };
    }
    return this.#applySelection(entry, {
      turnId: input.turnId,
      view: input.view ?? (input.turnId !== null ? "inspector" : undefined),
      source: "assistant",
    });
  }

  async #applySelection(
    entry: ActiveCompanionEntry,
    input: {
      turnId: string | null;
      view?: AnalysisCompanionView;
      source: AnalysisSelectionSource;
    },
  ): Promise<AnalysisCompanionSelectResult> {
    const timeline = (await this.#providers.listTurns(entry.sessionId)).slice(0, 64);
    if (!this.#isCurrentEntry(entry)) {
      return {
        ok: false,
        code: "INACTIVE",
        reason: "Analysis mode exited before selection completed.",
      };
    }

    if (input.turnId !== null) {
      const inTimeline = timeline.some((item) => item.turnId === input.turnId);
      const exists =
        inTimeline || (await this.#providers.getTurn(entry.sessionId, input.turnId)) !== null;
      if (!this.#isCurrentEntry(entry)) {
        return {
          ok: false,
          code: "INACTIVE",
          reason: "Analysis mode exited before selection completed.",
        };
      }
      if (!exists) {
        return {
          ok: false,
          code: "TURN_NOT_FOUND",
          reason: `Turn "${input.turnId}" is not available in this session.`,
        };
      }
    }

    entry.selectedTurnId = input.turnId;
    if (input.view) entry.selectedView = input.view;
    entry.selectionSource = input.source;
    entry.revision += 1;
    const expectedRevision = entry.revision;
    const message = await this.#buildMessage(entry, expectedRevision, timeline);
    if (!message) {
      return {
        ok: false,
        code: "INACTIVE",
        reason: "Analysis mode state changed before selection completed.",
      };
    }
    return { ok: true, message };
  }

  recordQueryTiming(sessionId: string, timing: AnalysisSelfQueryTiming): boolean {
    const entry = this.#sessions.get(sessionId);
    if (!entry) return false;
    entry.latestQueryTiming = timing;
    return true;
  }

  async refresh(sessionId: string): Promise<AnalysisCompanionControlMessage | null> {
    const entry = this.#sessions.get(sessionId);
    if (!entry) return null;
    const startingRevision = entry.revision;
    const timeline = (await this.#providers.listTurns(sessionId)).slice(0, 64);
    if (!this.#isCurrentEntry(entry, startingRevision)) return null;
    if (entry.selectedTurnId === null && timeline.length > 0) {
      entry.selectedTurnId = timeline.at(-1)!.turnId;
    }
    // Routine telemetry refreshes must not re-fire assistant auto-expand highlights.
    if (entry.selectionSource === "assistant") {
      entry.selectionSource = "auto";
    }
    entry.revision += 1;
    return this.#buildMessage(entry, entry.revision, timeline);
  }

  /**
   * Immediately clears all RAM state for `sessionId` and returns a teardown broadcast message
   * with `active: false` and empty arrays/nulls so the owning client clears and collapses.
   */
  exit(
    sessionId: string,
    options?: { expectedConnectionEpoch?: number },
  ): AnalysisCompanionControlMessage | null {
    const entry = this.#sessions.get(sessionId);
    if (!entry) return null;
    if (
      options?.expectedConnectionEpoch !== undefined &&
      entry.connectionEpoch !== options.expectedConnectionEpoch
    ) {
      return null;
    }
    this.#sessions.delete(sessionId);
    return analysisCompanionControlMessageSchema.parse({
      type: "analysis-mode.companion",
      sessionId,
      connectionEpoch: entry.connectionEpoch,
      analysisEpoch: entry.analysisEpoch,
      revision: entry.revision + 1,
      active: false,
      selectedTurnId: null,
      live: emptyAnalysisCompanionLiveSnapshot(),
      timeline: [],
      inspectedTurn: null,
      inspectedContext: null,
      simulations: [],
      pins: [],
      omissions: [],
    });
  }

  clearAll(): void {
    this.#sessions.clear();
  }

  async #buildMessage(
    entry: ActiveCompanionEntry,
    expectedRevision: number,
    preloadedTimeline?: AnalysisTurnSummary[],
  ): Promise<AnalysisCompanionControlMessage | null> {
    const timeline = (
      preloadedTimeline ?? (await this.#providers.listTurns(entry.sessionId))
    ).slice(0, 64);
    if (!this.#isCurrentEntry(entry, expectedRevision)) return null;

    const selectedTurnId = entry.selectedTurnId;
    const [liveBase, inspectedTurn, inspectedContext, simulations, pins, omissions] =
      await Promise.all([
        this.#providers.getLive(entry.sessionId),
        selectedTurnId ? this.#providers.getTurn(entry.sessionId, selectedTurnId) : null,
        selectedTurnId ? this.#providers.getContextAtTurn(entry.sessionId, selectedTurnId) : null,
        this.#providers.getSimulations
          ? this.#providers.getSimulations(entry.sessionId, selectedTurnId)
          : undefined,
        this.#providers.getPins ? this.#providers.getPins(entry.sessionId) : undefined,
        this.#providers.getOmissions
          ? this.#providers.getOmissions(entry.sessionId, selectedTurnId)
          : undefined,
      ]);

    if (!this.#isCurrentEntry(entry, expectedRevision)) return null;

    const live: AnalysisCompanionLiveSnapshot = {
      ...liveBase,
      latestQueryTiming: entry.latestQueryTiming ?? liveBase.latestQueryTiming ?? null,
    };

    const message: AnalysisCompanionControlMessage = {
      type: "analysis-mode.companion",
      sessionId: entry.sessionId,
      connectionEpoch: entry.connectionEpoch,
      analysisEpoch: entry.analysisEpoch,
      revision: expectedRevision,
      active: true,
      selectedTurnId,
      selectedView: entry.selectedView,
      selectionSource: entry.selectionSource,
      live,
      timeline,
      inspectedTurn: inspectedTurn ?? null,
      inspectedContext: inspectedContext ?? null,
      ...(simulations !== undefined ? { simulations: simulations.slice(0, 24) } : {}),
      ...(pins !== undefined ? { pins: pins.slice(0, 32) } : {}),
      ...(omissions !== undefined ? { omissions: omissions.slice(0, 32) } : {}),
    };
    return sanitizeMessage(message, this.#getSecrets);
  }
}

type RawFlightEvent = {
  seq?: unknown;
  at?: unknown;
  timestampMs?: unknown;
  type?: unknown;
  category?: unknown;
  fields?: unknown;
  // Legacy/synthetic fallback keys
  event?: unknown;
  summary?: unknown;
  data?: unknown;
};

function eventTimestampMs(event: RawFlightEvent, fallbackMs: number): number {
  if (typeof event.timestampMs === "number" && Number.isFinite(event.timestampMs)) {
    return Math.max(0, Math.round(event.timestampMs));
  }
  if (typeof event.at === "string") {
    const parsed = Date.parse(event.at);
    if (Number.isFinite(parsed)) return Math.max(0, Math.round(parsed));
  }
  return fallbackMs;
}

function eventTypeOf(event: RawFlightEvent): string {
  if (typeof event.type === "string" && event.type) return event.type;
  if (typeof event.event === "string" && event.event) return event.event;
  return "";
}

function eventFieldsOf(event: RawFlightEvent): Record<string, unknown> {
  if (event.fields && typeof event.fields === "object" && !Array.isArray(event.fields)) {
    return event.fields as Record<string, unknown>;
  }
  if (event.data && typeof event.data === "object" && !Array.isArray(event.data)) {
    return event.data as Record<string, unknown>;
  }
  return {};
}

function deriveToolGateStatus(
  eventType: string,
  fields: Record<string, unknown>,
): AnalysisToolGateStatus {
  const raw = String(fields.outcome ?? fields.gateStatus ?? eventType).toLowerCase();
  if (
    raw.includes("denied") ||
    raw.includes("refused") ||
    raw.includes("blocked") ||
    raw.includes("expired")
  )
    return "denied";
  if (raw.includes("approval")) return "approval";
  if (raw.includes("withheld")) return "withheld";
  if (raw.includes("fail") || raw.includes("error") || raw.includes("threw")) return "failed";
  if (
    raw.includes("action") ||
    raw.includes("allow") ||
    raw.includes("ok") ||
    raw.includes("return") ||
    raw.includes("end")
  ) {
    return "allowed";
  }
  return "unknown";
}

function clampText(text: string, max: number): string {
  const cleaned = text.replace(/\s+/gu, " ").trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function clampRatio(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(1, value))
    : null;
}

function nonNegDuration(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null;
}

/**
 * Default evidence adapter derived from live session state, live video telemetry, and the
 * RAM `SessionFlightRecorder` (`FlightRecorderEvent` shape: `type` + `fields`).
 *
 * Current live video/compaction telemetry is reported strictly in `getLive()`. Historical
 * turn context (`getContextAtTurn()`) marks visual/memory/compaction fields unavailable until
 * turn-specific providers (Lanes B/C) are plugged in.
 */
export function createFlightRecorderCompanionProviders(deps: {
  getSessionState: (
    sessionId: string,
  ) => Promise<AnalysisSessionStateSnapshot> | AnalysisSessionStateSnapshot;
  inspectLiveVideo?: (
    sessionId: string,
  ) => LiveVideoInspectionSnapshot | undefined | Promise<LiveVideoInspectionSnapshot | undefined>;
  flightRecorder?: FlightRecorderReader;
  getLocale?: (sessionId: string) => VoiceLocale | undefined;
  timeZone?: string;
  now?: () => number;
}): AnalysisCompanionEvidenceProviders {
  const now = deps.now ?? (() => Date.now());
  const tz = deps.timeZone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");

  async function extractTurns(sessionId: string): Promise<AnalysisTurnRecord[]> {
    if (!deps.flightRecorder) return [];
    const raw = (await deps.flightRecorder.query(sessionId, { limit: 120 })) as
      | { events?: RawFlightEvent[] }
      | undefined;
    const events = Array.isArray(raw?.events) ? raw.events : [];
    if (events.length === 0) return [];

    const nowMs = now();
    const locale = deps.getLocale?.(sessionId);
    const turns: AnalysisTurnRecord[] = [];
    const turnsByStartMs = new Map<number, AnalysisTurnRecord>();
    let seq = 0;

    const latestTurn = (): AnalysisTurnRecord | null => turns.at(-1) ?? null;

    const findOrCreateUserTurn = (
      ts: number,
      fields: Record<string, unknown>,
      item: RawFlightEvent,
      defaults: {
        transcript?: string;
        status?: AnalysisTurnRecord["status"];
        interrupted?: boolean;
        route?: string | null;
      } = {},
    ): AnalysisTurnRecord => {
      const startMs =
        typeof fields.startMs === "number" && Number.isFinite(fields.startMs)
          ? Math.round(fields.startMs)
          : undefined;
      if (startMs !== undefined) {
        const existing = turnsByStartMs.get(startMs);
        if (existing) return existing;
      }
      seq += 1;
      const turn: AnalysisTurnRecord = {
        turnId:
          typeof fields.turnId === "string" && fields.turnId.trim()
            ? fields.turnId.trim()
            : startMs !== undefined
              ? `turn-${startMs}`
              : `flight-turn-${item.seq ?? seq}`,
        turnSeq: seq,
        localTime: formatAnalysisLocalTime(startMs ?? ts, nowMs, tz, locale),
        timestampMs: startMs ?? ts,
        heardTranscript: defaults.transcript ? clampText(defaults.transcript, 1_800) : "",
        route: defaults.route ?? null,
        status: defaults.status ?? "completed",
        ...(defaults.interrupted ? { interrupted: true } : {}),
        durationMs: nonNegDuration(fields.durationMs),
        decisions: [],
        toolExecutions: [],
        provenance: "observed",
        omissions: [
          {
            field: "decisions.alternatives",
            reason: "unavailable",
            retrieveWith: "inspect_flight_recorder",
          },
        ],
      };
      turns.push(turn);
      if (startMs !== undefined) turnsByStartMs.set(startMs, turn);
      return turn;
    };

    const resolveTargetTurn = (fields: Record<string, unknown>): AnalysisTurnRecord | null => {
      const startMs =
        typeof fields.startMs === "number" && Number.isFinite(fields.startMs)
          ? Math.round(fields.startMs)
          : undefined;
      if (startMs !== undefined) {
        const matched = turnsByStartMs.get(startMs);
        if (matched) return matched;
      }
      return latestTurn();
    };

    for (const item of events) {
      const eventType = eventTypeOf(item);
      const category = typeof item.category === "string" ? item.category : "other";
      const fields = eventFieldsOf(item);
      const ts = eventTimestampMs(item, nowMs);

      if (eventType === "route.selected" && typeof fields.route === "string") {
        const target = resolveTargetTurn(fields);
        const route = fields.route.trim();
        if (target && route) target.route = route;
        continue;
      }

      // Production provider-openai emits `turn.start` for both user and assistant speech.
      // Ignore assistant `turn.start` as a user turn; correlate user `turn.start` by `startMs`.
      if (eventType === "turn.start") {
        if (fields.role === "assistant") continue;
        findOrCreateUserTurn(ts, fields, item, {
          status: "in_progress",
        });
        continue;
      }

      // Production `turn.verdict` enriches the correlated user turn with intent + choice probabilities.
      if (eventType === "turn.verdict") {
        const target =
          resolveTargetTurn(fields) ??
          findOrCreateUserTurn(ts, fields, item, {
            transcript: typeof fields.text === "string" ? fields.text : undefined,
          });
        if (!target.heardTranscript && typeof fields.text === "string" && fields.text.trim()) {
          target.heardTranscript = clampText(fields.text, 1_800);
        }
        if (typeof fields.intent === "string" && fields.intent.trim() && !target.route) {
          target.route = fields.intent.trim();
        }
        const chosen =
          typeof fields.choice === "string" && fields.choice.trim()
            ? fields.choice.trim()
            : typeof fields.intent === "string" && fields.intent.trim()
              ? fields.intent.trim()
              : undefined;
        const confidence = clampRatio(fields.confidence);
        const threshold = clampRatio(fields.threshold);
        const rawProbs =
          fields.probabilities &&
          typeof fields.probabilities === "object" &&
          !Array.isArray(fields.probabilities)
            ? Object.entries(fields.probabilities as Record<string, unknown>)
                .map(([choice, prob]) => ({
                  choice,
                  probability: clampRatio(prob),
                  selected: choice === chosen,
                }))
                .filter((entry) => entry.choice.length > 0)
            : [];
        if (chosen) {
          target.decisions.push({
            kind: "turn_verdict",
            chosen,
            confidence,
            threshold,
            alternatives:
              rawProbs.length > 0
                ? rawProbs
                : confidence !== null
                  ? [{ choice: chosen, probability: confidence, selected: true }]
                  : [],
            provenance: "observed",
            timestampMs: ts,
          });
          if (rawProbs.length > 0 && target.omissions) {
            target.omissions = target.omissions.filter((o) => o.field !== "decisions.alternatives");
          }
        }
        continue;
      }

      // Production `turn.routed` / `turn.route_failed` enrich the correlated user turn rather than spawning a new row.
      if (eventType === "turn.routed" || eventType === "turn.route_failed") {
        const target = resolveTargetTurn(fields);
        if (target) {
          if (!target.heardTranscript && typeof fields.text === "string" && fields.text.trim()) {
            target.heardTranscript = clampText(fields.text, 1_800);
          }
          if (eventType === "turn.route_failed") {
            target.status = "failed";
          } else if (fields.handedOff === true) {
            target.route = "delegation";
          } else if (
            typeof fields.heldBack === "string" &&
            fields.heldBack.trim() &&
            !target.route
          ) {
            target.route = `held:${fields.heldBack.trim()}`;
          } else if (fields.acted === true && !target.route) {
            target.route = "acted";
          }
        }
        continue;
      }

      const activeTurn = latestTurn();
      if (
        (eventType === "turn" && fields.role === "assistant") ||
        (eventType === "told" && activeTurn && fields.role !== "user")
      ) {
        const spoken =
          typeof fields.text === "string"
            ? fields.text
            : typeof fields.content === "string"
              ? fields.content
              : undefined;
        if (activeTurn && spoken && !activeTurn.responseExcerpt) {
          activeTurn.responseExcerpt = clampText(spoken, 1_800);
        }
        continue;
      }

      const isUserTurnAnchor =
        (eventType === "turn" && fields.role !== "assistant") ||
        (eventType.includes("transcript") && fields.role !== "assistant") ||
        (category === "gateway" &&
          (typeof fields.transcript === "string" ||
            (eventType === "told" && !activeTurn && typeof fields.content === "string")));

      if (isUserTurnAnchor) {
        const transcriptRaw =
          typeof fields.transcript === "string"
            ? fields.transcript
            : typeof fields.text === "string"
              ? fields.text
              : typeof fields.content === "string"
                ? fields.content
                : typeof item.summary === "string"
                  ? item.summary
                  : eventType || `Turn ${seq + 1}`;
        const interrupted =
          eventType.includes("interrupt") ||
          fields.interrupted === true ||
          fields.status === "interrupted";
        const route =
          typeof fields.route === "string" && fields.route.trim()
            ? fields.route.trim()
            : fields.handedOff === true
              ? "delegation"
              : null;
        const turn = findOrCreateUserTurn(ts, fields, item, {
          transcript: transcriptRaw,
          status: interrupted ? "interrupted" : "completed",
          interrupted,
          route,
        });
        turn.heardTranscript = clampText(transcriptRaw, 1_800);
        turn.status = interrupted ? "interrupted" : "completed";
        if (interrupted) turn.interrupted = true;
        if (route && !turn.route) turn.route = route;
        const startMs =
          typeof fields.startMs === "number" && Number.isFinite(fields.startMs)
            ? fields.startMs
            : undefined;
        const endMs =
          typeof fields.endMs === "number" && Number.isFinite(fields.endMs)
            ? fields.endMs
            : undefined;
        const computedDuration =
          nonNegDuration(fields.durationMs) ??
          (startMs !== undefined && endMs !== undefined && endMs >= startMs
            ? Math.round(endMs - startMs)
            : null);
        if (computedDuration !== null) turn.durationMs = computedDuration;
        continue;
      }

      const judgeTarget = resolveTargetTurn(fields);
      if (category === "judge" && judgeTarget) {
        const questions = Array.isArray(fields.questions) ? fields.questions : [];
        const answerObj =
          fields.answer && typeof fields.answer === "object"
            ? (fields.answer as { answers?: unknown[] })
            : undefined;
        const answers = Array.isArray(answerObj?.answers) ? answerObj.answers : [];

        if (answers.length > 0) {
          for (const [idx, entry] of answers.entries()) {
            if (!entry || typeof entry !== "object") continue;
            const rec = entry as Record<string, unknown>;
            const chosen =
              typeof rec.choice === "string" && rec.choice.trim()
                ? rec.choice.trim()
                : typeof rec.decision === "string" && rec.decision.trim()
                  ? rec.decision.trim()
                  : "recorded";
            const confidence = clampRatio(rec.confidence);
            const threshold = clampRatio(rec.threshold ?? fields.threshold);
            const kind =
              typeof questions[idx] === "string" && questions[idx].trim()
                ? questions[idx].trim()
                : eventType || "judge";
            judgeTarget.decisions.push({
              kind,
              chosen,
              confidence,
              threshold,
              alternatives:
                confidence !== null
                  ? [{ choice: chosen, probability: confidence, selected: true }]
                  : [],
              provenance: "observed",
              timestampMs: ts,
            });
          }
          continue;
        }

        const chosen =
          typeof fields.choice === "string"
            ? fields.choice
            : typeof fields.decision === "string"
              ? fields.decision
              : eventType || "recorded";
        const confidence = clampRatio(fields.confidence);
        const threshold = clampRatio(fields.threshold);
        const summary =
          typeof fields.summary === "string"
            ? fields.summary
            : typeof item.summary === "string"
              ? item.summary
              : undefined;
        judgeTarget.decisions.push({
          kind: eventType || "judge",
          chosen,
          confidence,
          threshold,
          alternatives:
            confidence !== null
              ? [{ choice: chosen, probability: confidence, selected: true }]
              : [],
          provenance: "observed",
          ...(summary?.trim() ? { summary: clampText(summary, 500) } : {}),
          timestampMs: ts,
        });
        continue;
      }

      const toolTarget = resolveTargetTurn(fields);
      if ((category === "tool" || category === "desktop" || category === "plugin") && toolTarget) {
        if (eventType === "tools.bound" || eventType === "tool.start") continue;
        const toolName =
          typeof fields.name === "string" && fields.name.trim()
            ? fields.name.trim()
            : typeof fields.toolName === "string" && fields.toolName.trim()
              ? fields.toolName.trim()
              : typeof fields.tool === "string" && fields.tool.trim()
                ? fields.tool.trim()
                : eventType || category;
        const summaryText =
          typeof fields.summary === "string"
            ? fields.summary
            : typeof item.summary === "string"
              ? item.summary
              : undefined;
        const reasonText =
          typeof fields.reason === "string"
            ? fields.reason
            : typeof fields.error === "string"
              ? fields.error
              : undefined;
        const exec: AnalysisToolExecutionRecord = {
          toolName,
          gateStatus: deriveToolGateStatus(eventType, fields),
          durationMs: nonNegDuration(fields.durationMs ?? fields.latencyMs),
          ...(summaryText?.trim() ? { summary: clampText(summaryText, 500) } : {}),
          ...(typeof fields.code === "string" && fields.code.trim()
            ? { code: fields.code.trim() }
            : {}),
          ...(reasonText?.trim() ? { reason: clampText(reasonText, 360) } : {}),
          provenance: "observed",
          timestampMs: ts,
        };
        toolTarget.toolExecutions.push(exec);
      }
    }

    return turns.slice(-40);
  }

  return {
    async getLive(sessionId) {
      const [state, video] = await Promise.all([
        deps.getSessionState(sessionId),
        deps.inspectLiveVideo ? deps.inspectLiveVideo(sessionId) : undefined,
      ]);
      const activeTasks = (state.tasks.active ? 1 : 0) + (state.tasks.waiting ? 1 : 0);
      const latestFrameAgeMs =
        video?.latestFrame?.ageMs !== undefined
          ? Math.max(0, Math.round(video.latestFrame.ageMs))
          : video?.latestFrame?.timestampMs !== undefined
            ? Math.max(0, Math.round(now() - video.latestFrame.timestampMs))
            : null;
      return {
        register: state.register ?? null,
        standby: state.standby === true,
        liveContextUsageRatio: clampRatio(state.liveContextUsageRatio),
        desktopAccessMode: state.desktopAccess.mode || "off",
        cameraActive: video?.cameraActive ?? state.camera.active,
        videoSource: video?.activeSource ?? (state.camera.active ? "camera" : "none"),
        latestFrameAgeMs,
        boundToolCount: state.boundSessionTools?.length ?? state.availableReplayTools.length,
        activeTaskCount: activeTasks,
        callCostFormatted: state.callCost?.callCostFormatted ?? null,
        callDurationFormatted: state.callCost?.callDurationFormatted ?? null,
        latestQueryTiming: null,
      };
    },
    async listTurns(sessionId) {
      const turns = await extractTurns(sessionId);
      return turns.map((turn): AnalysisTurnSummary => {
        const primaryDecision = turn.decisions[0];
        const summary: AnalysisTurnSummary = {
          turnId: turn.turnId,
          turnSeq: turn.turnSeq,
          localTime: turn.localTime,
          heardExcerpt: clampText(turn.heardTranscript, 160),
          route: turn.route ?? null,
          status: turn.status,
          decisionConfidence: primaryDecision?.confidence ?? null,
          decisionProvenance: primaryDecision?.provenance ?? turn.provenance ?? "unknown",
          durationMs: turn.durationMs ?? null,
          toolCount: turn.toolExecutions.length,
          hasDeniedTool: turn.toolExecutions.some(
            (tool) => tool.gateStatus === "denied" || tool.gateStatus === "failed",
          ),
        };
        if (turn.timestampMs !== undefined) summary.timestampMs = turn.timestampMs;
        if (turn.interrupted) summary.interrupted = true;
        return summary;
      });
    },
    async getTurn(sessionId, turnId) {
      const turns = await extractTurns(sessionId);
      return turns.find((turn) => turn.turnId === turnId) ?? null;
    },
    async getContextAtTurn(_sessionId, turnId) {
      // Do NOT stamp current live video or compaction telemetry onto historical turns.
      // Live telemetry stays in `getLive()`; historical per-turn context is supplied by Lane C.
      return {
        turnId,
        memory: null,
        visual: null,
        instructionCategories: [],
        compactionBeforeTurn: null,
        taskTimings: [],
        grounding: "unknown",
        provenance: "unknown",
        omissions: [
          {
            field: "inspectedContext.memory",
            reason: "unavailable",
          },
          {
            field: "inspectedContext.visual",
            reason: "unavailable",
          },
          {
            field: "inspectedContext.compactionBeforeTurn",
            reason: "unavailable",
          },
          {
            field: "inspectedContext.instructionCategories",
            reason: "unavailable",
          },
        ],
      };
    },
  };
}
