import {
  analysisCompanionControlMessageSchema,
  emptyAnalysisCompanionLiveSnapshot,
  type AnalysisActionClientMessage,
  type AnalysisCompanionControlMessage,
  type AnalysisCompanionLiveSnapshot,
  type AnalysisCompanionView,
  type AnalysisContextAtTurnRecord,
  type AnalysisOmission,
  type AnalysisPinView,
  type AnalysisSelectionSource,
  type AnalysisSelfQueryTiming,
  type AnalysisSimulationView,
  type AnalysisTurnRecord,
  type AnalysisTurnSummary,
  type VoiceLocale,
} from "@overseer/protocol";
import {
  formatAnalysisLocalTime,
  type AnalysisSessionStateSnapshot,
  type TurnCausalInspector,
  type LiveVideoInspectionSnapshot,
} from "./analysis-tools.ts";
import type { AnalysisContextLedger } from "./analysis-context-ledger.ts";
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

  getPins?: (sessionId: string) => AnalysisPinView[] | Promise<AnalysisPinView[]>;
  getOmissions?: (
    sessionId: string,
    turnId: string | null,
  ) => AnalysisOmission[] | Promise<AnalysisOmission[]>;
}

export interface AnalysisCompanionSelectionState {
  selectionExpired?: boolean;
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

type ActionResult = { ok: true } | { ok: false; reason: string };

type ActiveCompanionEntry = {
  simulations: AnalysisSimulationView[];
  evictedSimulations: number;
  actionInFlight?: boolean;
  completedActionRevision?: number;
  selectionExpired?: boolean;
  generation: number;
  sessionId: string;
  connectionEpoch: number;
  analysisEpoch: number;
  revision: number;
  selectedTurnId: string | null;
  selectedView: AnalysisCompanionView;
  selectionSource: AnalysisSelectionSource;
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
      ...(entry.selectionExpired && { selectionExpired: true }),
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

    const generation = ++this.#nextGeneration;
    const entry: ActiveCompanionEntry = {
      generation,
      sessionId,
      connectionEpoch: input.connectionEpoch,
      analysisEpoch: input.analysisEpoch,
      revision: 1,
      simulations: [],
      evictedSimulations: 0,
      selectedTurnId: null,
      selectedView: input.initialView ?? "live",
      selectionSource: "auto",
    };
    this.#sessions.set(sessionId, entry);

    const timeline = (await this.#providers.listTurns(sessionId)).slice(0, 64);
    if (!this.#isCurrentEntry(entry, 1)) return null;

    entry.selectedTurnId = timeline.at(-1)?.turnId ?? null;
    return this.#buildMessage(entry, 1, timeline);
  }

  /** Owner authentication is performed on the socket. Bind its action to the evidence shown. */
  async runAction(
    request: AnalysisActionClientMessage,
    perform: (isCurrent: () => boolean) => ActionResult | Promise<ActionResult>,
  ): Promise<ActionResult> {
    const { sessionId, analysisEpoch, connectionEpoch, revision, turnId, action } = request;
    const entry = this.#sessions.get(sessionId);
    const stale = {
      ok: false as const,
      reason: "This view has changed. Check the current turn and try again.",
    };
    if (
      !entry ||
      entry.analysisEpoch !== analysisEpoch ||
      entry.connectionEpoch !== connectionEpoch ||
      entry.selectedTurnId !== turnId ||
      entry.revision !== revision ||
      entry.completedActionRevision === revision ||
      entry.actionInFlight
    )
      return stale;
    const isCurrent = () => this.#isCurrentEntry(entry, revision);
    entry.actionInFlight = true;
    try {
      if (action.kind !== "discard") {
        if (!turnId || entry.selectionExpired) return stale;
        const turn = await this.#providers.getTurn(sessionId, turnId);
        if (!isCurrent() || turn?.turnId !== turnId) return stale;
        if (
          action.kind !== "pin" &&
          !turn.decisions.some(
            (decision) =>
              decision.decisionId === action.decisionId &&
              decision.provenance === "observed" &&
              typeof decision.confidence === "number",
          )
        )
          return { ok: false, reason: "No recorded score for this decision." };
      }
      const result = await perform(isCurrent);
      if (result.ok) entry.completedActionRevision = revision;
      return result;
    } finally {
      entry.actionInFlight = false;
    }
  }

  /** Capture this exact session instance, not merely the numeric epoch of a later reconnect. */
  simulationPublisher(sessionId: string, connectionEpoch: number, analysisEpoch: number) {
    const entry = this.#sessions.get(sessionId);
    return (result: AnalysisSimulationView): boolean => {
      if (
        !entry ||
        !this.#isCurrentEntry(entry) ||
        entry.connectionEpoch !== connectionEpoch ||
        entry.analysisEpoch !== analysisEpoch
      )
        return false;
      entry.simulations.unshift({ ...result });
      if (entry.simulations.length > 24) {
        entry.simulations.pop();
        entry.evictedSimulations++;
      }
      return true;
    };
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
    const expected = input.source === "assistant" ? entry.revision : undefined;
    const timeline = (await this.#providers.listTurns(entry.sessionId)).slice(0, 64);
    if (!this.#isCurrentEntry(entry, expected)) {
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
      if (!this.#isCurrentEntry(entry, expected)) {
        return {
          ok: false,
          code: "INACTIVE",
          reason: "Analysis mode exited before selection completed.",
        };
      }
      if (
        !exists &&
        input.source === "user" &&
        input.turnId === entry.selectedTurnId &&
        input.view
      ) {
        entry.selectionExpired = true;
        input.turnId = null;
      } else if (!exists) {
        return {
          ok: false,
          code: "TURN_NOT_FOUND",
          reason: "That turn is not available in this session.",
        };
      }
    }

    if (input.turnId !== null) entry.selectionExpired = false;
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

  async refresh(sessionId: string): Promise<AnalysisCompanionControlMessage | null> {
    const entry = this.#sessions.get(sessionId);
    if (!entry) return null;
    const startingRevision = entry.revision;
    const timeline = (await this.#providers.listTurns(sessionId)).slice(0, 64);
    if (!this.#isCurrentEntry(entry, startingRevision)) return null;
    if (entry.selectedTurnId !== null && !timeline.some((t) => t.turnId === entry.selectedTurnId)) {
      const retained = await this.#providers.getTurn(sessionId, entry.selectedTurnId);
      if (!this.#isCurrentEntry(entry, startingRevision)) return null;
      if (!retained) {
        entry.selectedTurnId = null;
        entry.selectionExpired = true;
      }
    }
    if (!entry.selectionExpired && entry.selectedTurnId === null && timeline.length > 0) {
      entry.selectedTurnId = timeline.at(-1)!.turnId;
    }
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
    const [liveBase, inspectedTurn, inspectedContext, pins, omissions] = await Promise.all([
      this.#providers.getLive(entry.sessionId),
      selectedTurnId ? this.#providers.getTurn(entry.sessionId, selectedTurnId) : null,
      selectedTurnId ? this.#providers.getContextAtTurn(entry.sessionId, selectedTurnId) : null,
      this.#providers.getPins ? this.#providers.getPins(entry.sessionId) : undefined,
      this.#providers.getOmissions
        ? this.#providers.getOmissions(entry.sessionId, selectedTurnId)
        : undefined,
    ]);

    if (!this.#isCurrentEntry(entry, expectedRevision)) return null;

    const live = liveBase;
    const missing: AnalysisOmission[] = [...(omissions ?? [])];
    if (entry.evictedSimulations)
      missing.unshift({
        field: "session simulations",
        reason: "evicted",
        omittedCount: entry.evictedSimulations,
      });
    if (entry.selectionExpired) missing.unshift({ field: "selectedTurn", reason: "evicted" });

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
      simulations: entry.simulations.filter((result) => result.turnId === selectedTurnId),
      ...(pins !== undefined ? { pins: pins.slice(0, 32) } : {}),
      ...(missing.length ? { omissions: missing.slice(0, 32) } : {}),
    };
    return sanitizeMessage(message, this.#getSecrets);
  }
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

function projection(unknowns: string[], retrieveWith: string) {
  const omissions: AnalysisOmission[] = unknowns.map((field) => ({
    field: clampText(field, 160),
    reason: "unavailable",
  }));
  function bounded<T extends string | unknown[]>(field: string, value: T, limit: number): T {
    if (value.length <= limit) return value;
    omissions.push({
      field,
      reason: "budget",
      omittedCount: value.length - limit,
      totalCount: value.length,
      retrieveWith,
    });
    return (typeof value === "string" ? clampText(value, limit) : value.slice(0, limit)) as T;
  }
  return { bounded, omissions };
}

/** The view accepts 24. The count of the rest stays visible. */
function withinLimit(omissions: AnalysisOmission[]): AnalysisOmission[] {
  if (omissions.length <= 24) return omissions;
  return [
    ...omissions.slice(0, 23),
    {
      field: "omissions",
      reason: "budget",
      omittedCount: omissions.length - 23,
      totalCount: omissions.length,
      retrieveWith: "inspect_context_at_turn",
    },
  ];
}

export function createLedgerCompanionProviders(deps: {
  getSessionState: (
    sessionId: string,
  ) => Promise<AnalysisSessionStateSnapshot> | AnalysisSessionStateSnapshot;
  inspectLiveVideo?: (
    sessionId: string,
  ) => LiveVideoInspectionSnapshot | undefined | Promise<LiveVideoInspectionSnapshot | undefined>;
  turnLedger?: TurnCausalInspector;
  contextLedger?: Pick<AnalysisContextLedger, "inspect">;
  timing?: (sessionId: string) => AnalysisSelfQueryTiming | null;
  getLocale?: (sessionId: string) => VoiceLocale | undefined;
  timeZone?: string;
  now?: () => number;
}): AnalysisCompanionEvidenceProviders {
  const now = deps.now ?? (() => Date.now());
  const tz = deps.timeZone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");

  function projectTurn(sessionId: string, turnId: string): AnalysisTurnRecord | null {
    const t = deps.turnLedger?.inspectTurn(sessionId, { turnId });
    if (!t) return null;
    const { bounded, omissions } = projection(t.unknowns, "inspect_turn");
    if (t.heardTranscriptTruncated) omissions.push({ field: "heardTranscript", reason: "budget" });
    return {
      turnId: t.turnId,
      turnSeq: t.turnSeq,
      timestampMs: t.startedAtMs,
      localTime: formatAnalysisLocalTime(t.startedAtMs, now(), tz, deps.getLocale?.(sessionId)),
      heardTranscript: bounded("heardTranscript", t.heardTranscript ?? "", 2000),
      responseExcerpt: bounded("spokenResponse", t.delivery?.spokenResponse ?? "", 2000),
      route: t.route ? bounded("route", t.route, 80) : null,
      status: t.status,
      interrupted: t.interrupted,
      durationMs: nonNegDuration(t.durationMs),
      provenance: "observed",
      decisions: bounded("decisions", t.decisions, 24).map((d) => ({
        decisionId: d.evidenceId,
        kind: d.kind,
        chosen: bounded("choice", d.choice, 160),
        confidence: d.confidence,
        threshold: d.threshold,
        provenance: d.provenance,
        timestampMs: d.timestampMs,
        summary: d.outcome ? bounded("outcome", d.outcome, 600) : undefined,
        alternatives: bounded("alternatives", d.alternatives, 16).map((a) => ({
          choice: bounded("alternative", a.choice, 160),
          probability: a.probability,
          selected: a.choice === d.choice,
        })),
      })),
      toolExecutions: bounded("tools", t.tools, 48).map((tool) => {
        const reason = tool.withheldReason ?? tool.gateReason;
        return {
          executionId: tool.evidenceId,
          toolName: bounded("toolName", tool.toolName, 160),
          gateStatus: tool.gateStatus === "approval_required" ? "approval" : tool.gateStatus,
          durationMs: nonNegDuration(tool.durationMs),
          summary: tool.resultSummary ?? undefined,
          reason: reason ? bounded("gateReason", reason, 400) : undefined,
          provenance: tool.provenance,
          timestampMs: tool.timestampMs,
        };
      }),
      omissions,
    };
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
        latestQueryTiming: deps.timing?.(sessionId) ?? null,
      };
    },
    listTurns(sessionId) {
      const ledger = deps.turnLedger;
      if (!ledger) return [];
      return ledger
        .listTurns(sessionId, 64)
        .toReversed()
        .flatMap(({ turnId }): AnalysisTurnSummary[] => {
          const t = ledger.inspectTurn(sessionId, { turnId });
          if (!t) return [];
          const primary =
            t.decisions.find((d) => d.kind === "intent" && d.confidence != null) ??
            t.decisions.find((d) => d.confidence != null) ??
            t.decisions[0];
          return [
            {
              turnId: t.turnId,
              turnSeq: t.turnSeq,
              localTime: formatAnalysisLocalTime(
                t.startedAtMs,
                now(),
                tz,
                deps.getLocale?.(sessionId),
              ),
              timestampMs: t.startedAtMs,
              heardExcerpt: clampText(t.heardTranscript ?? "", 160),
              route: t.route ? clampText(t.route, 80) : null,
              status: t.status,
              interrupted: t.interrupted,
              decisionConfidence: primary?.confidence ?? null,
              decisionProvenance: primary?.provenance ?? "unknown",
              durationMs: nonNegDuration(t.durationMs),
              toolCount: t.tools.length,
              hasDeniedTool: t.tools.some((tool) => tool.gateStatus === "denied"),
            },
          ];
        });
    },
    getTurn: projectTurn,
    getContextAtTurn(sessionId, turnId) {
      const c = deps.contextLedger?.inspect(sessionId, { turnId, compareWithNow: false }).atTurn;
      if (!c) return null;
      const { bounded, omissions } = projection(c.unknowns, "inspect_context_at_turn");
      const { visual, toolsAvailable } = c;
      const states = [
        ...Object.entries(c.ambient?.sources ?? {}).map(([source, state]) => ({
          source,
          state: state.outcome,
          available: state.itemsAvailable,
          held: state.itemsHeldAtAnswer,
          late: state.delivery === "late",
        })),
        ...Object.entries(c.lookups).map(([source, lookup]) => ({
          source: `${source}_lookup`,
          state: lookup.latest,
          available: lookup.itemsFound - lookup.itemsFiltered,
          held: lookup.itemsHeldAtAnswer,
          late: lookup.itemsFound - lookup.itemsFiltered > lookup.itemsSent,
        })),
      ];
      const found = states.filter(({ available, held }) => available || held);
      const others = new Map<string, string[]>();
      for (const { source, state, available, held } of states)
        if (!available && !held && state !== "not_run")
          others.set(state, [...(others.get(state) ?? []), source]);
      const refs = bounded("memory.refs", found, 24).map(
        ({ source, state, available, held, late }) => ({
          refId: source,
          source,
          injected: held > 0,
          label: `${source}: ${state}, ${held} held of ${available}${late ? ", update late" : ""}`,
        }),
      );
      if (toolsAvailable.omittedToolCount)
        omissions.push({
          field: "boundTools",
          reason: "budget",
          omittedCount: toolsAvailable.omittedToolCount,
          totalCount: toolsAvailable.boundCount,
        });
      return {
        turnId: c.turnId,
        // One reference per source. Its contents never reach this view.
        memory: {
          hitCount: found.length,
          injectedCount: found.filter(({ held }) => held > 0).length,
          refs,
          provenance: c.ambient || found.length ? "observed" : "unknown",
          note: others.size
            ? clampText(
                [...others]
                  .map(([state, sources]) => `${state}: ${sources.join(", ")}`)
                  .join(" · "),
                300,
              )
            : undefined,
        },
        visual: {
          source: visual.activeSource,
          active: visual.activeSource !== "none",
          frameAgeMs: nonNegDuration(visual.lastFrameAgeMsAtTurn),
          stale: visual.stale,
          provenance: "observed",
        },
        instructionCategories: bounded("instructionCategories", c.instructionCategories, 32),
        compactionBeforeTurn: c.compaction.occurredBeforeTurn,
        taskTimings: bounded("taskResultsTiming", c.taskResultsTiming, 16).map((t) => ({
          taskId: t.taskId,
          state: t.status,
          completedAtMs: t.arrivedAtMs ?? undefined,
          arrivedAfterTurn: !t.arrivedBeforeSpeech,
        })),
        grounding: (
          {
            observed_evidence: "grounded",
            partial_evidence: "partial",
            no_supporting_evidence: "ungrounded",
            unknown: "unknown",
          } as const
        )[c.evidenceGrounding],
        groundingNote: `${toolsAvailable.boundCount} tools bound · desktop ${toolsAvailable.desktopAccessMode}`,
        provenance: "observed",
        omissions: withinLimit(omissions),
      };
    },
  };
}
