import type { Database } from "bun:sqlite";
import {
  currentModelToolName,
  requestedModelSchema,
  type OperatorToolBinding,
} from "@overseer/operator-contract";
import { PERSONA_VOICE_PATTERNS } from "@overseer/personas";
import { voiceProviderSchema } from "@overseer/protocol";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { brainThreadId } from "../brain-transcript-store.ts";
import { daemonToolScopeKey, type DaemonToolScope } from "../daemon-tool-approvals.ts";
import {
  correctionInput,
  correctionRecorded,
  markCorrectionToolName,
} from "./brain-learning-tools.ts";
import { findProceduresToolName } from "./discovery.ts";
import { sha256 } from "./skill.ts";
import { isToldTask } from "../source-labels.ts";

const reads = {
  get_daemon_health: "daemon health",
  [currentModelToolName]: "requested model and effort",
  get_session_voice: "saved session voice",
} as const;
type ReadTool = keyof typeof reads;

const confirmedReads = {
  get_daemon_health: z.strictObject({
    kind: z.literal("result"),
    ok: z.literal(true),
    operator: z
      .strictObject({ status: z.enum(["connecting", "available", "unavailable", "failed"]) })
      .optional(),
  }),
  [currentModelToolName]: z.strictObject({
    kind: z.literal("untrusted"),
    source: z.literal("current-model"),
    data: requestedModelSchema,
  }),
  get_session_voice: z.strictObject({
    kind: z.literal("untrusted"),
    source: z.literal("session-voice"),
    data: z
      .strictObject({ provider: voiceProviderSchema, voice: z.string() })
      .refine((value) => PERSONA_VOICE_PATTERNS[value.provider].test(value.voice)),
  }),
} satisfies Record<ReadTool, z.ZodType>;
// The one search result that puts no saved text in the conversation.
const emptySearch = z.strictObject({ kind: z.literal("unavailable"), reason: z.string() });
const refusal = z.strictObject({ kind: z.literal("denied"), reason: z.string() });
const maxActions = 16;

export const MAX_EVIDENCE_PACKET_TOKENS = 24_000;
export const EVIDENCE_ITEM_OVERHEAD_TOKENS = 24;
export const EVIDENCE_METADATA_RESERVE_TOKENS = 256;
export const CONTEXT_PRECEDING_TURNS = 6;
export const CONTEXT_FOLLOWING_TURNS = 2;

export type EvidenceContextTurn = {
  sourceRef: string;
  sequence: number;
  status: "completed" | "failed";
  completedAt: string;
  request: string;
  outcome: string;
  role: "root" | "preceding" | "following";
};

export type EvidenceContext = {
  root?: EvidenceContextTurn;
  preceding: EvidenceContextTurn[];
  following: EvidenceContextTurn[];
};

export type EvidenceBudgetMetadata = {
  maxTokens: number;
  estimatedTokens: number;
  baseTokens: number;
  candidateItems: number;
  includedItems: number;
  droppedItems: number;
  highSignalCandidates: number;
  highSignalPreserved: number;
  truncated: boolean;
  sampled: boolean;
  stride?: number;
  truncatedFields?: string[];
};

export type BudgetedEvidenceItem<T> = {
  value: T;
  highSignal?: boolean;
};

export type ContextTurnInput = {
  sourceRef: string;
  sequence: number;
  status: "completed" | "failed";
  completedAt: string;
  request: string;
  outcome: string;
  highSignal?: boolean;
};

/** Deterministic estimate: four characters per token, rounded up. */
export function estimateEvidenceTokens(value: unknown): number {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  return Math.ceil(text.length / 4);
}

/** A bound item carries safe framing overhead beyond its serialized characters. */
export function estimateEvidenceItemTokens(value: unknown): number {
  return estimateEvidenceTokens(value) + EVIDENCE_ITEM_OVERHEAD_TOKENS;
}

/**
 * Deterministically thin a batch of evidence to a hard token budget. High-signal items
 * (corrections, retries) are kept first; the remaining items are chosen with a deterministic
 * stride across their original order. The same input always returns the same packet.
 */
export function selectEvidenceWithinBudget<T>(
  candidates: readonly BudgetedEvidenceItem<T>[],
  options: {
    maxTokens?: number;
    baseTokens?: number;
    metadataReserve?: number;
    estimateItem?: (value: T) => number;
  } = {},
): { selected: T[]; metadata: EvidenceBudgetMetadata } {
  const maxTokens = options.maxTokens ?? MAX_EVIDENCE_PACKET_TOKENS;
  const baseTokens = Math.max(0, options.baseTokens ?? 0);
  const metadataReserve = Math.max(0, options.metadataReserve ?? 0);
  const estimateItem = options.estimateItem ?? ((value: T) => estimateEvidenceItemTokens(value));
  const available = Math.max(0, maxTokens - baseTokens - metadataReserve);
  const costs = candidates.map((candidate) => estimateItem(candidate.value));
  const totalCost = costs.reduce((sum, cost) => sum + cost, 0);
  const highSignalCandidates = candidates.filter(
    (candidate) => candidate.highSignal === true,
  ).length;

  if (totalCost <= available) {
    return {
      selected: candidates.map((candidate) => candidate.value),
      metadata: {
        maxTokens,
        estimatedTokens: baseTokens + totalCost,
        baseTokens,
        candidateItems: candidates.length,
        includedItems: candidates.length,
        droppedItems: 0,
        highSignalCandidates,
        highSignalPreserved: highSignalCandidates,
        truncated: false,
        sampled: false,
      },
    };
  }

  const included = new Set<number>();
  let selectedCost = 0;
  let highSignalPreserved = 0;
  for (let index = 0; index < candidates.length; index++) {
    if (!candidates[index]!.highSignal) continue;
    const cost = costs[index]!;
    if (selectedCost + cost > available) continue;
    included.add(index);
    selectedCost += cost;
    highSignalPreserved++;
  }

  const remaining = candidates.map((_, index) => index).filter((index) => !included.has(index));
  let stride: number | undefined;
  if (remaining.length && selectedCost < available) {
    const remainingBudget = available - selectedCost;
    const remainingCosts = remaining.map((index) => costs[index]!);
    const average =
      remainingCosts.reduce((sum, cost) => sum + cost, 0) / Math.max(1, remaining.length);
    const slots = Math.max(1, Math.floor(remainingBudget / Math.max(1, average)));
    stride = Math.max(1, Math.ceil(remaining.length / slots));
    for (let position = 0; position < remaining.length; position += stride) {
      const index = remaining[position]!;
      const cost = costs[index]!;
      if (selectedCost + cost > available) continue;
      included.add(index);
      selectedCost += cost;
    }
  }

  const selected = candidates
    .map((candidate, index) => ({ candidate, index }))
    .filter(({ index }) => included.has(index))
    .map(({ candidate }) => candidate.value);
  const truncated = selected.length < candidates.length;
  return {
    selected,
    metadata: {
      maxTokens,
      estimatedTokens: baseTokens + selectedCost,
      baseTokens,
      candidateItems: candidates.length,
      includedItems: selected.length,
      droppedItems: candidates.length - selected.length,
      highSignalCandidates,
      highSignalPreserved,
      truncated,
      sampled: truncated && selected.length > 0,
      ...(stride !== undefined ? { stride } : {}),
    },
  };
}

/** Alias for callers sampling a batch of eligible evidence packets or turns. */
export const sampleEvidenceBatch = selectEvidenceWithinBudget;

function contextTurn(
  turn: ContextTurnInput,
  role: EvidenceContextTurn["role"],
): EvidenceContextTurn {
  return {
    sourceRef: turn.sourceRef,
    sequence: turn.sequence,
    status: turn.status,
    completedAt: turn.completedAt,
    request: turn.request,
    outcome: turn.outcome,
    role,
  };
}

/**
 * Build the bounded turn window around a target: up to six preceding and two following turns,
 * plus the generation's root turn when it falls outside that lookback. The caller supplies only
 * eligible turns from the same session/thread generation, ordered by sequence.
 */
export function buildEvidenceContext(
  turns: readonly ContextTurnInput[],
  target: { sourceRef: string; sequence?: number },
  options: { maxTokens?: number; baseTokens?: number } = {},
): { context: EvidenceContext; budget: EvidenceBudgetMetadata } {
  let targetIndex = turns.findIndex((turn) => turn.sourceRef === target.sourceRef);
  if (targetIndex < 0 && target.sequence !== undefined)
    targetIndex = turns.findIndex((turn) => turn.sequence === target.sequence);
  if (targetIndex < 0) {
    const empty = selectEvidenceWithinBudget([], {
      maxTokens: options.maxTokens,
      baseTokens: options.baseTokens,
    });
    return { context: { preceding: [], following: [] }, budget: empty.metadata };
  }
  const items: { value: EvidenceContextTurn; highSignal: boolean }[] = [];
  const rootOutside =
    targetIndex > CONTEXT_PRECEDING_TURNS && turns[0] && turns[0].sourceRef !== target.sourceRef;
  if (rootOutside) {
    const root = turns[0]!;
    items.push({
      value: contextTurn(root, "root"),
      highSignal: root.highSignal === true,
    });
  }
  const start = Math.max(0, targetIndex - CONTEXT_PRECEDING_TURNS);
  for (let index = start; index < targetIndex; index++) {
    const turn = turns[index]!;
    items.push({
      value: contextTurn(turn, "preceding"),
      highSignal: turn.highSignal === true,
    });
  }
  for (
    let index = targetIndex + 1;
    index < Math.min(turns.length, targetIndex + 1 + CONTEXT_FOLLOWING_TURNS);
    index++
  ) {
    const turn = turns[index]!;
    items.push({
      value: contextTurn(turn, "following"),
      highSignal: turn.highSignal === true,
    });
  }
  const selection = selectEvidenceWithinBudget(items, {
    maxTokens: options.maxTokens,
    baseTokens: options.baseTokens,
    estimateItem: (value) => estimateEvidenceItemTokens(value),
  });
  const selected = selection.selected;
  const root = selected.find((turn) => turn.role === "root");
  const preceding = selected.filter((turn) => turn.role === "preceding");
  const following = selected.filter((turn) => turn.role === "following");
  return {
    context: {
      ...(root ? { root } : {}),
      preceding,
      following,
    },
    budget: selection.metadata,
  };
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as T;
  if (value && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) copy[key] = cloneValue(item);
    return copy as T;
  }
  return value;
}

const TRIM_TEXT_KEYS = new Set(["request", "outcome"]);

function longestTrimmableText(
  value: unknown,
  path: string,
  best: { path: string; length: number } | null,
): { path: string; length: number } | null {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++)
      best = longestTrimmableText(value[index], `${path}[${index}]`, best);
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      const nextPath = path ? `${path}.${key}` : key;
      if (typeof item === "string") {
        if (TRIM_TEXT_KEYS.has(key) && (!best || item.length > best.length))
          best = { path: nextPath, length: item.length };
      } else {
        best = longestTrimmableText(item, nextPath, best);
      }
    }
  }
  return best;
}

function truncateAtPath(value: unknown, path: string, next: string): unknown {
  const segments = path.replace(/\[(\d+)\]/g, ".$1").split(".");
  const clone = cloneValue(value) as Record<string, unknown>;
  let cursor: Record<string, unknown> | unknown[] = clone;
  for (let index = 0; index < segments.length - 1; index++) {
    cursor = (cursor as Record<string, unknown>)[segments[index]!] as
      | Record<string, unknown>
      | unknown[];
  }
  const key = segments.at(-1)!;
  if (Array.isArray(cursor)) cursor[Number(key)] = next;
  else cursor[key] = next;
  return clone;
}

function thinActionList(
  actions: unknown[],
  maxTokens: number,
): { actions: unknown[]; changed: boolean } {
  const candidates = actions.map((item, index) => {
    const status =
      item && typeof item === "object" && "status" in item
        ? (item as { status?: unknown }).status
        : undefined;
    return {
      value: item,
      highSignal:
        index === 0 ||
        index === actions.length - 1 ||
        (typeof status === "string" && status !== "completed"),
    };
  });
  const selection = selectEvidenceWithinBudget(candidates, {
    maxTokens,
    baseTokens: 0,
    metadataReserve: 0,
    // Account for array comma separation alongside the item's JSON size.
    estimateItem: (item) => estimateEvidenceTokens(item) + 1,
  });
  return { actions: selection.selected, changed: selection.selected.length < actions.length };
}

function trimFreeText(
  initial: unknown,
  targetTokens: number,
  minKeep: number,
  truncatedFields: string[],
): unknown {
  let value = initial;
  let estimate = estimateEvidenceTokens(value);
  for (let attempt = 0; attempt < 64 && estimate > targetTokens; attempt++) {
    const longest = longestTrimmableText(value, "", null);
    if (!longest || longest.length <= minKeep) break;
    const keep = Math.max(minKeep, Math.floor(longest.length / 2));
    const segments = longest.path.replace(/\[(\d+)\]/g, ".$1").split(".");
    const current = segments.reduce<unknown>(
      (node, segment) => (node as Record<string, unknown>)[segment],
      value,
    ) as string;
    const next = current.slice(0, keep) + "…";
    value = truncateAtPath(value, longest.path, next);
    if (!truncatedFields.includes(longest.path)) truncatedFields.push(longest.path);
    estimate = estimateEvidenceTokens(value);
  }
  return value;
}

function trimEvidenceToBudget<T>(
  base: T,
  targetTokens: number,
): { value: T; truncatedFields: string[] } {
  let value = cloneValue(base);
  const truncatedFields: string[] = [];
  if (estimateEvidenceTokens(value) <= targetTokens) return { value, truncatedFields };

  value = trimFreeText(value, targetTokens, 32, truncatedFields) as T;
  if (estimateEvidenceTokens(value) <= targetTokens) return { value, truncatedFields };

  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const previous =
      record.previous && typeof record.previous === "object" && !Array.isArray(record.previous)
        ? (record.previous as Record<string, unknown>)
        : undefined;
    const hasMainActions = Array.isArray(record.actions) && record.actions.length > 0;
    const hasPrevActions = Array.isArray(previous?.actions) && previous.actions.length > 0;

    if (hasPrevActions || hasMainActions) {
      const skeleton: Record<string, unknown> = {
        ...record,
        ...(hasMainActions ? { actions: [] } : {}),
        ...(hasPrevActions ? { previous: { ...previous, actions: [] } } : {}),
      };
      const remainingForActions = Math.max(0, targetTokens - estimateEvidenceTokens(skeleton));
      if (hasPrevActions && previous) {
        const prevBudget = hasMainActions
          ? Math.floor(remainingForActions * 0.25)
          : remainingForActions;
        const thinned = thinActionList(previous.actions as unknown[], prevBudget);
        if (thinned.changed) {
          previous.actions = thinned.actions;
          truncatedFields.push("previous.actions");
        }
      }
      if (hasMainActions) {
        const mainSkeleton: Record<string, unknown> = { ...record, actions: [] };
        const mainBudget = Math.max(0, targetTokens - estimateEvidenceTokens(mainSkeleton));
        const thinned = thinActionList(record.actions as unknown[], mainBudget);
        if (thinned.changed) {
          record.actions = thinned.actions;
          truncatedFields.push("actions");
        }
      }
    }
  }

  if (estimateEvidenceTokens(value) > targetTokens) {
    value = trimFreeText(value, targetTokens, 1, truncatedFields) as T;
  }
  return { value, truncatedFields };
}

/** Attach a bounded context window and enforce the hard packet budget on the final packet. */
export function attachEvidenceContext<P extends object>(
  base: P,
  turns: readonly ContextTurnInput[],
  target: { sourceRef: string; sequence?: number },
  options: { maxTokens?: number } = {},
): P & { context: EvidenceContext; budget: EvidenceBudgetMetadata } {
  const maxTokens = options.maxTokens ?? MAX_EVIDENCE_PACKET_TOKENS;
  const reserve = EVIDENCE_METADATA_RESERVE_TOKENS;
  let truncationFields: string[] = [];
  let trimmedBase = cloneValue(base);
  if (estimateEvidenceTokens(trimmedBase) + reserve > maxTokens) {
    const trimmed = trimEvidenceToBudget(trimmedBase, Math.max(0, maxTokens - reserve));
    trimmedBase = trimmed.value;
    truncationFields = trimmed.truncatedFields;
  }
  const baseTokens = estimateEvidenceTokens(trimmedBase) + reserve;
  const built = buildEvidenceContext(turns, target, { maxTokens, baseTokens });
  let packet = {
    ...trimmedBase,
    context: built.context,
    budget: {
      ...built.budget,
      truncated: built.budget.truncated || truncationFields.length > 0,
      ...(truncationFields.length ? { truncatedFields: truncationFields } : {}),
    },
  } as P & { context: EvidenceContext; budget: EvidenceBudgetMetadata };
  let estimated = estimateEvidenceTokens(packet);
  for (let attempt = 0; attempt < 4; attempt++) {
    packet.budget.estimatedTokens = estimated;
    const next = estimateEvidenceTokens(packet);
    if (next === estimated) break;
    estimated = next;
  }
  if (estimated > maxTokens) {
    const trimmed = trimEvidenceToBudget(trimmedBase, Math.max(0, maxTokens - reserve * 2));
    const rebuilt = buildEvidenceContext(turns, target, {
      maxTokens,
      baseTokens: estimateEvidenceTokens(trimmed.value) + reserve * 2,
    });
    const fields = [...new Set([...truncationFields, ...trimmed.truncatedFields])];
    packet = {
      ...trimmed.value,
      context: rebuilt.context,
      budget: {
        ...rebuilt.budget,
        truncated: true,
        ...(fields.length ? { truncatedFields: fields } : {}),
      },
    } as P & { context: EvidenceContext; budget: EvidenceBudgetMetadata };
    estimated = estimateEvidenceTokens(packet);
    for (let attempt = 0; attempt < 4; attempt++) {
      packet.budget.estimatedTokens = estimated;
      const next = estimateEvidenceTokens(packet);
      if (next === estimated) break;
      estimated = next;
    }
  }
  return packet;
}

// Schema 55 stores a closed set of stamps in the tool column. A successful health
// read can still leave operator readiness pending. Never infer this from an error,
// a missing snapshot or "unavailable" (which can mean missing credentials).
const pending = "get_daemon_health:pending";
const ready = "get_daemon_health:ready";
function readStamp(
  tool: string,
  result: unknown,
): ReadTool | typeof pending | typeof ready | undefined {
  if (!Object.hasOwn(confirmedReads, tool)) return;
  const name = tool as ReadTool;
  const parsed = confirmedReads[name].safeParse(result);
  if (!parsed.success) return;
  if (parsed.data.kind === "result") {
    if (parsed.data.operator?.status === "connecting") return pending;
    if (parsed.data.operator?.status === "available") return ready;
  }
  return name;
}

/** The Brain's own structured claim that the owner corrected the previous task's read. */
function correctionStamp(tool: string, args: unknown, result: unknown) {
  if (tool !== markCorrectionToolName || !isDeepStrictEqual(result, correctionRecorded)) return;
  const parsed = correctionInput.safeParse(args);
  return parsed.success ? `${markCorrectionToolName}:${parsed.data.previousRead}` : undefined;
}

/**
 * An empty search or a refused correction proves nothing, but its stamp keeps it from looking like an
 * unexplained step.
 */
const didNothing = (tool: string, result: unknown) =>
  (tool === findProceduresToolName && emptySearch.safeParse(result).success) ||
  (tool === markCorrectionToolName && refusal.safeParse(result).success);

export function migrateBrainEvidence(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS brain_learning_actions (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      dispatch_id TEXT NOT NULL REFERENCES task_dispatches(command_id) ON DELETE CASCADE,
      owner_hash TEXT NOT NULL, source_ref TEXT NOT NULL,
      action_id TEXT NOT NULL, tool TEXT NOT NULL,
      PRIMARY KEY (dispatch_id, action_id)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS brain_learning_source ON brain_learning_actions(source_ref);
  `);
}

/** Names one task of one app, as the ledger knows both. Who else may answer its cards is no part. */
const reference = ({ holder: _holder, requestEpoch: _requestEpoch, ...task }: DaemonToolScope) =>
  `brain:${sha256(daemonToolScopeKey(task))}`;
const actionId = (ref: string, id: string) => sha256(JSON.stringify([ref, id]));

/** Wrap only the local owner's foreground registry. Stamping cannot change a tool's result. */
export function bindBrainEvidence(
  db: Database,
  scope: DaemonToolScope,
  binding: OperatorToolBinding,
  isCurrent: () => boolean,
): OperatorToolBinding {
  const ownerId = sha256(scope.ownerId);
  const ref = reference({ ...scope, ownerId });
  return {
    ...binding,
    async invoke(name, args, call) {
      const result = await binding.invoke(name, args, call);
      try {
        const stamp = didNothing(name, result)
          ? name
          : (correctionStamp(name, args, result) ?? readStamp(name, result));
        if (
          scope.ownerId &&
          call.toolCallId &&
          !call.signal?.aborted &&
          !call.untrustedSources?.length &&
          stamp &&
          isCurrent()
        ) {
          db.query(`INSERT OR IGNORE INTO brain_learning_actions
            SELECT session_id, command_id, ?, ?, ?, ? FROM command_receipts
            WHERE session_id = ? AND command_id = ? AND command_type = 'TaskSteer'
              AND envelope_json ->> '$.ingestionPolicy' = 'eligible'
              AND envelope_json ->> '$.source' IN ('desktop', 'android')
              AND envelope_json ->> '$.taskId' = ?
              AND envelope_json ->> '$.connectionEpoch' = ?`).run(
            ownerId,
            ref,
            actionId(ref, call.toolCallId),
            stamp,
            scope.sessionId,
            scope.dispatchId,
            scope.taskId,
            scope.connectionEpoch,
          );
        }
      } catch {
        // Missing proof makes the whole task ineligible, even if its other reads succeeded.
      }
      return result;
    },
  };
}

export type BrainFilter = {
  sessionId?: string;
  ownerId?: string;
  threadGeneration?: number;
  dispatchId?: string;
  recoveryOnly?: boolean;
  /**
   * Pass over single reads that needed no recovery. A scheduled review learns nothing from one,
   * and it stays unreviewed so the owner can still ask the Brain to learn it.
   */
  skipRoutineReads?: boolean;
  latestOnly?: boolean;
  /** Report a prior review to the owner without offering it for publication again. */
  reviewedOnly?: boolean;
  /** When the learning tool runs inside this admitted dispatch, resolve the task before it. */
  beforeDispatchId?: string;
};

type Action = {
  actionId: string;
  tool: ReadTool;
  kind: "dynamic_tool";
  status: "completed";
  readiness?: "pending" | "ready";
};
export type BrainEvidence = {
  sourceRef: string;
  threadId: string;
  completedAt: string;
  status: "completed";
  request: string;
  requestedTools: ReadTool[];
  outcome: string;
  actions: Action[];
  recovered: boolean;
  retry?: { basis: "operator readiness recheck"; earlier: Action; verified: Action };
  /** The Brain marked an owner correction and the record grounds it in the previous task. */
  correction?: { basis: "owner correction"; earlier: Action; verified: Action };
  context?: EvidenceContext;
  budget?: EvidenceBudgetMetadata;
};

type Task = DaemonToolScope & {
  sourceRef: string;
  completedAt: string;
  accepted: number;
  terminal: number;
  historyGeneration: number;
};

const threadRef = (task: Task) => sha256(brainThreadId(task.sessionId, task.threadGeneration));

// This view remains live through acknowledgement and publication. A pre-migration
// ledger has no server proofs. Its existing T3 reader and checkpoint still work.
export function installBrainHistory(db: Database) {
  if (
    !db
      .query(
        "SELECT 1 FROM ledger.sqlite_schema WHERE type='table' AND name='brain_learning_actions'",
      )
      .get()
  )
    return;
  db.exec(`
    CREATE TEMP VIEW brainAdmissions AS
    SELECT d.session_id AS sessionId, d.command_id AS dispatchId, d.task_id AS taskId,
      d.connection_epoch AS connectionEpoch, b.thread_generation AS threadGeneration,
      b.context_epoch AS contextEpoch, a.sequence AS accepted, c.history_generation AS historyGeneration,
      d.state
    FROM ledger.task_dispatches d
    JOIN ledger.operator_thread_bindings b ON b.voice_session_id = d.session_id AND b.lane = d.lane
    JOIN ledger.command_receipts c ON c.command_id = d.command_id AND c.session_id = d.session_id
    JOIN ledger.session_events a ON a.session_id = d.session_id AND a.command_id = d.command_id
    WHERE b.status = 'active' AND b.driver = 'brain' AND b.agent = 'brain'
      AND b.opencode_session_id = d.session_id || '/' || b.thread_generation
      AND a.sequence > b.context_start_sequence AND a.event_type = 'TaskAccepted'
      AND a.connection_epoch = d.connection_epoch AND a.history_generation = c.history_generation
      AND a.envelope_json ->> '$.taskId' = d.task_id
      AND a.envelope_json ->> '$.source' = 'operator'
      AND a.envelope_json ->> '$.ingestionPolicy' = 'eligible'
      -- What was said on the call comes along with some typed requests. If any words did, none of
      -- its reads is stamped.
      AND (d.transcript_tail_json IS NULL
        OR a.envelope_json ->> '$.payload.submission' IS NOT NULL)
      AND d.queued_at IS NULL
      AND c.command_type = 'TaskSteer' AND c.state = 'succeeded'
      AND c.content_erased_at IS NULL AND c.envelope_json IS NOT NULL
      AND c.envelope_json ->> '$.commandId' = d.command_id
      AND c.envelope_json ->> '$.sessionId' = d.session_id
      AND c.envelope_json ->> '$.source' IN ('desktop', 'android')
      AND c.envelope_json ->> '$.ingestionPolicy' = 'eligible'
      AND c.envelope_json ->> '$.taskId' = d.task_id
      AND c.envelope_json ->> '$.connectionEpoch' = d.connection_epoch
      AND c.envelope_json ->> '$.payload.instruction' = d.instruction
      AND c.envelope_json ->> '$.payload.includeTranscriptTail' IS NOT 1
      -- The Mac composer sends [] for a plain typed request. Other clients can omit the field.
      AND coalesce(c.envelope_json -> '$.payload.attachmentIds', '[]') = '[]'
      AND NOT EXISTS (SELECT 1 FROM ledger.session_events x
        WHERE x.session_id = d.session_id AND x.command_id = d.command_id
          AND (x.envelope_json ->> '$.ingestionPolicy' IS NOT 'eligible'
            OR x.history_generation <> c.history_generation
            OR x.event_type IN ('TaskFailed', 'TaskCancelled')
            OR (x.event_type = 'TaskAccepted' AND x.sequence <> a.sequence)))
      AND NOT EXISTS (SELECT 1 FROM ledger.delegation_steers x
        WHERE x.session_id = d.session_id AND x.task_id = d.task_id
          AND x.state IN ('dispatching','completed','indeterminate'))
      AND NOT EXISTS (SELECT 1 FROM ledger.deletion_operation_sessions x WHERE x.session_id = d.session_id)
      AND ${isToldTask(db)};

    CREATE TEMP VIEW brainTasks AS
    SELECT DISTINCT s.source_ref AS sourceRef, s.owner_hash AS ownerId, a.*,
      e.sequence AS terminal, e.created_at AS completedAt
    FROM ledger.brain_learning_actions s
    JOIN brainAdmissions a ON a.dispatchId = s.dispatch_id AND a.sessionId = s.session_id
    JOIN ledger.session_events e ON e.session_id = a.sessionId AND e.command_id = a.dispatchId
    WHERE a.state = 'completed' AND e.event_type = 'TaskCompleted' AND e.sequence > a.accepted
      AND e.connection_epoch = a.connectionEpoch AND e.history_generation = a.historyGeneration
      AND e.envelope_json ->> '$.taskId' = a.taskId
      AND e.envelope_json ->> '$.source' = 'operator'
      AND e.envelope_json ->> '$.ingestionPolicy' = 'eligible'
      AND NOT EXISTS (SELECT 1 FROM ledger.session_events x
        WHERE x.session_id = a.sessionId AND x.command_id = a.dispatchId
          AND x.event_type = 'TaskCompleted' AND x.sequence <> e.sequence);
  `);
}

const available = (db: Database) =>
  !!db.query("SELECT 1 FROM sqlite_temp_schema WHERE name='brainTasks'").get();

function actionsFor(
  db: Database,
  task: Task,
): { actions: Action[]; correctionOf?: ReadTool } | undefined {
  if (reference(task) !== task.sourceRef) return;
  const stamps = db
    .query<
      {
        action_id: string;
        tool: string;
        source_ref: string;
        owner_hash: string;
        session_id: string;
      },
      [string]
    >(`
    SELECT action_id, tool, source_ref, owner_hash, session_id FROM ledger.brain_learning_actions WHERE dispatch_id = ? LIMIT ${maxActions + 1}
  `)
    .all(task.dispatchId);
  if (!stamps.length || stamps.length > maxActions) return;
  const steps = db
    .query<
      { itemId: string | null; tool: string | null },
      [string, string, number, number, number, string]
    >(`
    SELECT CASE WHEN event_type = 'TaskProgress' AND sequence > ?3 AND sequence < ?4
      AND connection_epoch = ?5 AND envelope_json ->> '$.source' = 'operator'
      AND envelope_json ->> '$.ingestionPolicy' = 'eligible'
      AND envelope_json ->> '$.taskId' = ?6 THEN envelope_json ->> '$.payload.itemId' END AS itemId,
      CASE WHEN envelope_json ->> '$.ingestionPolicy' = 'eligible'
        THEN envelope_json ->> '$.payload.message' END AS tool
    FROM ledger.session_events WHERE session_id = ?1 AND command_id = ?2
      AND event_type IN ('TaskProgress','TaskDisplay','TaskQuestion','TaskApprovalRequired','TaskArtifact')
    ORDER BY sequence LIMIT ${maxActions + 1}
  `)
    .all(
      task.sessionId,
      task.dispatchId,
      task.accepted,
      task.terminal,
      task.connectionEpoch,
      task.taskId,
    );
  if (steps.length !== stamps.length) return;
  const remaining = new Map(stamps.map((stamp) => [stamp.action_id, stamp]));
  const actions: Action[] = [];
  let correctionOf: ReadTool | undefined;
  for (const step of steps) {
    if (!step.itemId || typeof step.itemId !== "string") return;
    const id = actionId(task.sourceRef, step.itemId);
    const stamp = remaining.get(id);
    if (
      !stamp ||
      stamp.source_ref !== task.sourceRef ||
      stamp.owner_hash !== task.ownerId ||
      stamp.session_id !== task.sessionId
    )
      return;
    const readiness =
      stamp.tool === pending ? "pending" : stamp.tool === ready ? "ready" : undefined;
    const marker = markCorrectionToolName + ":";
    const corrected = stamp.tool.startsWith(marker) ? stamp.tool.slice(marker.length) : undefined;
    const tool = readiness
      ? "get_daemon_health"
      : corrected !== undefined
        ? markCorrectionToolName
        : stamp.tool;
    if (tool !== step.tool) return;
    remaining.delete(id);
    if (stamp.tool === findProceduresToolName || stamp.tool === markCorrectionToolName) continue;
    if (corrected !== undefined) {
      if (correctionOf || !Object.hasOwn(reads, corrected)) return;
      correctionOf = corrected as ReadTool;
      continue;
    }
    if (!Object.hasOwn(reads, tool)) return;
    actions.push({
      actionId: id,
      tool: tool as ReadTool,
      kind: "dynamic_tool",
      status: "completed",
      ...(readiness && { readiness }),
    });
  }
  return { actions, ...(correctionOf && { correctionOf }) };
}

/** What the task right before this one read, if that is all it did. */
function onlyReadBefore(
  db: Database,
  task: Pick<Task, "sessionId" | "ownerId" | "connectionEpoch" | "accepted">,
): Action | undefined {
  const previous = db
    .query<Task, [string, number]>(`
    SELECT * FROM brainTasks WHERE sessionId = ?1 AND accepted = (
      SELECT MAX(sequence) FROM ledger.session_events WHERE session_id = ?1
        AND event_type = 'TaskAccepted' AND sequence < ?2)
      AND completedAt >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')
  `)
    .get(task.sessionId, task.accepted);
  if (
    !previous ||
    previous.ownerId !== task.ownerId ||
    previous.connectionEpoch !== task.connectionEpoch ||
    previous.terminal >= task.accepted
  )
    return;
  const found = actionsFor(db, previous);
  if (found && !found.correctionOf && found.actions.length === 1) return found.actions[0];
}

/** The record allows that this request corrects that read of the task right before it. */
export function isCorrectable(
  db: Database,
  { sessionId, ownerId, connectionEpoch, dispatchId }: DaemonToolScope,
  read: string,
): boolean {
  if (!available(db)) return false;
  const admitted = db
    .query<{ accepted: number }, [string, string]>(
      "SELECT accepted FROM brainAdmissions WHERE dispatchId = ? AND sessionId = ?",
    )
    .get(dispatchId, sessionId);
  if (!admitted) return false;
  const { accepted } = admitted;
  const task = { sessionId, ownerId: sha256(ownerId), connectionEpoch, accepted };
  return onlyReadBefore(db, task)?.tool === read;
}

// The stamped actions are the evidence. Every step of the task must be a confirmed read, so the
// reads the Brain chose stand for what was asked; the instruction's wording is never parsed.
function episode(db: Database, task: Task): BrainEvidence | null {
  const found = actionsFor(db, task);
  if (!found?.actions.length) return null;
  const { actions, correctionOf } = found;
  // A fixed order keeps one procedure name for the same reads, whichever came first.
  const requestedTools = (Object.keys(reads) as ReadTool[]).filter((tool) =>
    actions.some((action) => action.tool === tool),
  );
  const [earlier, verified] = actions;
  // A connecting snapshot then an available one is a readiness recheck, shown by the stamps alone.
  const retry: BrainEvidence["retry"] =
    actions.length === 2 && earlier!.readiness === "pending" && verified!.readiness === "ready"
      ? { basis: "operator readiness recheck", earlier: earlier!, verified: verified! }
      : undefined;
  let correction: BrainEvidence["correction"];
  if (correctionOf) {
    // The Brain's marker is a claim. The record must show the previous task made exactly that
    // read and this one made a different one, or the task is not evidence at all.
    const prior = onlyReadBefore(db, task);
    if (prior?.tool !== correctionOf || actions.length !== 1 || earlier!.tool === correctionOf)
      return null;
    correction = { basis: "owner correction", earlier: prior, verified: earlier! };
  }
  return {
    sourceRef: task.sourceRef,
    threadId: threadRef(task),
    completedAt: task.completedAt,
    status: "completed",
    request: retry
      ? "Check daemon health and operator availability"
      : `Check ${requestedTools.map((tool) => reads[tool]).join(" and ")}`,
    requestedTools,
    outcome: retry
      ? "Confirmed aggregate operator availability"
      : `Confirmed read of ${requestedTools.map((tool) => reads[tool]).join(" and ")}`,
    actions,
    recovered: !!retry || !!correction,
    ...(retry && { retry }),
    ...(correction && { correction }),
  };
}

function withBrainContext(db: Database, task: Task, packet: BrainEvidence): BrainEvidence {
  const rows = db
    .query<Task, [string, number, number, number, string]>(`
    SELECT * FROM brainTasks
    WHERE sessionId = ? AND threadGeneration = ? AND contextEpoch = ? AND historyGeneration = ? AND ownerId = ?
    ORDER BY accepted ASC, sourceRef ASC
  `)
    .all(
      task.sessionId,
      task.threadGeneration,
      task.contextEpoch,
      task.historyGeneration,
      task.ownerId,
    );
  const turns: ContextTurnInput[] = [];
  for (const row of rows) {
    if (row.sourceRef === packet.sourceRef) {
      turns.push({
        sourceRef: packet.sourceRef,
        sequence: row.accepted,
        status: "completed",
        completedAt: row.completedAt,
        request: packet.request,
        outcome: packet.outcome,
        highSignal: packet.recovered,
      });
      continue;
    }
    const context = episode(db, row);
    if (!context) continue;
    turns.push({
      sourceRef: context.sourceRef,
      sequence: row.accepted,
      status: "completed",
      completedAt: row.completedAt,
      request: context.request,
      outcome: context.outcome,
      highSignal: context.recovered,
    });
  }
  return attachEvidenceContext(packet, turns, {
    sourceRef: packet.sourceRef,
    sequence: task.accepted,
  });
}

/** Re-evaluate the exact proof inside the publisher's ledger snapshot. */
export function eligibleBrainSource(db: Database, ref: string) {
  if (!available(db)) return false;
  const task = db.query<Task, [string]>("SELECT * FROM brainTasks WHERE sourceRef = ?").get(ref);
  return !!task && !!episode(db, task);
}

export function findBrainEvidence(
  db: Database,
  filter: BrainFilter,
  oldest = false,
  threadId?: string | null,
) {
  if (!available(db)) return null;
  const { sessionId, threadGeneration, ownerId, dispatchId, latestOnly, beforeDispatchId } = filter;
  if (beforeDispatchId !== undefined && !latestOnly) return null;
  let latest: string | undefined;
  if (latestOnly) {
    if (!sessionId || !threadGeneration || !ownerId) return null;
    const accepted = db
      .query<{ command_id: string }, [string]>(`
      SELECT command_id FROM ledger.session_events WHERE session_id = ? AND event_type = 'TaskAccepted'
      ORDER BY sequence DESC LIMIT 2
    `)
      .all(sessionId);
    if (beforeDispatchId !== undefined) {
      // Only the learning tool, called inside the latest admitted owner dispatch, may select
      // the task immediately before it. Its wording is the Brain's to read, not this query's.
      if (accepted[0]?.command_id !== beforeDispatchId) return null;
      const command = db
        .query<{ dispatchId: string }, [string, string, number]>(`
        SELECT dispatchId FROM brainAdmissions
        WHERE dispatchId = ? AND sessionId = ? AND threadGeneration = ?
          AND state IN ('pending','dispatching','active','completed')
      `)
        .get(beforeDispatchId, sessionId, threadGeneration);
      if (!command) return null;
    }
    latest = accepted[beforeDispatchId === undefined ? 0 : 1]?.command_id;
    if (!latest || (dispatchId !== undefined && dispatchId !== latest)) return null;
  }
  const direction = oldest ? "ASC" : "DESC";
  const candidates = db
    .query<Task, [string | null, number | null, string | null, string | null]>(`
    SELECT * FROM brainTasks WHERE completedAt >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')
      AND sourceRef ${filter.reviewedOnly ? "" : "NOT"} IN (SELECT source_ref FROM reviewed)
      AND (?1 IS NULL OR sessionId = ?1) AND (?2 IS NULL OR threadGeneration = ?2)
      AND (?3 IS NULL OR ownerId = ?3) AND (?4 IS NULL OR dispatchId = ?4)
    ORDER BY completedAt ${direction}, accepted ${direction}, sourceRef
  `)
    .iterate(
      sessionId ?? null,
      threadGeneration ?? null,
      ownerId === undefined ? null : sha256(ownerId),
      latest ?? dispatchId ?? null,
    );
  for (const task of candidates) {
    if (
      threadId != null &&
      threadId !== threadRef(task) &&
      threadId !== brainThreadId(task.sessionId, task.threadGeneration)
    )
      continue;
    const packet = episode(db, task);
    if (!packet) continue;
    if (
      packet.recovered ||
      (!filter.recoveryOnly && !(filter.skipRoutineReads && packet.requestedTools.length === 1))
    )
      return withBrainContext(db, task, packet);
  }
  return null;
}
