import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import type {
  OperatorLane,
  OperatorToolBinding,
  TrustTier,
  VoiceQuote,
  VoiceRecall,
} from "@overseer/operator-contract";
import {
  ContextSources,
  joinSources,
  voiceTurnLeg,
  type Objective,
  type Sources,
} from "@overseer/protocol";
import type { T3ReadOnlyInspector } from "@overseer/t3-operator";
import { z } from "zod";
import { endedSentence, shortEnded } from "./call-episodes.ts";
import type { EndedWork } from "./ended-work.ts";
import type { BrainSubagentRecord, BrainSubagentStore } from "./brain-subagent-store.ts";
import { readCleared } from "./call-limits.ts";
import {
  buildPointerRelationshipContext,
  computePointerSalience,
  containsWordBoundaryToken,
  contextPointerKindSchema,
  extractFtsTerms,
  foldPointerSearchText,
  isNamedRecap,
  isUntrustedPointerTrust,
  pointerState,
  pointerSources,
  recapOrigin,
  scorePointerRelationshipBoost,
  scoreRecentTurnsAgainstPointer,
  scrubOwnerPointerText,
  sliceUtf16Safe,
  takeEntriesWithinBytes,
  tokenizePointerSearchText,
  type ContextPointer,
  type ContextPointerStore,
  type ContextPointerTrust,
  type PointerSalienceConfig,
  type PointerSalienceTier,
} from "./context-pointers.ts";
import { readArchivedText } from "./conversation-archive.ts";
import { recordLegReads, type Opened } from "./leg-reads.ts";
import { EVENT_TASK, KEEPS_TASK_OUT_OF_RECAPS } from "./main-conversation.ts";
import { discoverPortablePluginPackages } from "./portable-plugins.ts";
import { ObjectiveStore } from "./objective-store.ts";
import { objectiveText, seenByOthers } from "./objective-changes.ts";
import type { RoutineTranscriptStore } from "./routine-transcripts.ts";
import { findSaid, isSaidHandle, openSaid, readTypedSince } from "./said-elsewhere.ts";
import {
  callOf,
  isHiddenReply,
  isHiddenTask,
  untitledTasks,
  withoutLookedUp,
  lentSources,
  recordedSources,
  LATER_WORDS_NOT_SHOWN,
  REPLY_NOT_SHOWN,
} from "./source-labels.ts";
import { inSpokenOrder } from "./spoken-order.ts";

export const PEEK_CONTEXT_TOOL_NAME = "peek_context" as const;
export const SEARCH_POINTERS_TOOL_NAME = "search_pointers" as const;

export const contextPointerToolNames = [PEEK_CONTEXT_TOOL_NAME, SEARCH_POINTERS_TOOL_NAME] as const;

export const DEFAULT_PEEK_MAX_CHARS = 2_400;
export const MIN_PEEK_MAX_CHARS = 200;
export const MAX_PEEK_MAX_CHARS = 6_000;

export const DEFAULT_FAST_PEEK_MAX_HITS = 2;
export const DEFAULT_FAST_PEEK_MAX_BYTES = 900;
export const DEFAULT_FAST_PEEK_MIN_SCORE = 5;
export const DEFAULT_FAST_PEEK_FADED_EXACT_MIN_SCORE = 9;

export const UNTRUSTED_POINTER_FENCE_RE =
  /^<<<untrusted_pointer_([0-9a-f]{32}) trust="(untrusted_external|fenced_phone_caller)" data_only="true">>>\n([\s\S]*)\n<<<end_untrusted_pointer_\1>>>$/;

const BUILTIN_PHONE_CALL_ONLY_PLUGINS: ReadonlySet<string> = new Set(["skyphone"]);

export type PeekSubagentMetadata = {
  voiceSessionId: string;
  agentType?: "plugin" | "general";
  plugins?: readonly string[];
  isPhoneCallOnly?: boolean;
};

export const peekContextArgsSchema = z.strictObject({
  pointerId: z.string().trim().min(1).max(128),
  focus: z.string().trim().min(1).max(240).optional(),
  maxChars: z.number().int().min(MIN_PEEK_MAX_CHARS).max(MAX_PEEK_MAX_CHARS).optional(),
  from: z.number().int().min(0).optional(),
});

const searchedKindSchema = contextPointerKindSchema.exclude(["objective"]);

export const searchPointersArgsSchema = z.strictObject({
  query: z.string().trim().min(1).max(240),
  kinds: z.array(searchedKindSchema).min(1).max(searchedKindSchema.options.length).optional(),
  includeFaded: z.boolean().optional(),
  limit: z.number().int().min(1).max(20).optional(),
});

const withObjectives = searchPointersArgsSchema.extend({
  kinds: z
    .array(contextPointerKindSchema)
    .min(1)
    .max(contextPointerKindSchema.options.length)
    .optional(),
});

export type PeekContextArgs = z.infer<typeof peekContextArgsSchema>;
export type SearchPointersArgs = z.infer<typeof searchPointersArgsSchema>;

export type FastPeekInput = {
  store: ContextPointerStore;
  parentSessionId: string;
  utterance: string;
  nowMs?: number;
  maxHits?: number;
  maxBytes?: number;
  minScore?: number;
  fadedExactMinScore?: number;
  salienceConfig?: PointerSalienceConfig;
  extraSecrets?: readonly string[];
  allowUntrusted?: boolean;
  /** Optional subagent store so plugin subagents are forced to untrusted fencing and phone-only subagents stay excluded. */
  subagents?: Pick<BrainSubagentStore, "get">;
  /** Optional phone-call-only plugin names to exclude from owner fast peeks (always unioned with built-in phone-only plugins). */
  phoneCallOnlyPlugins?: ReadonlySet<string> | readonly string[];
  /** Optional synchronous subagent metadata resolver for fast peeks. */
  inspectSubagent?: (pointer: ContextPointer) => PeekSubagentMetadata | undefined;
  /** Optional recent conversation turns used to resolve indirect utterances (e.g. "that thing from yesterday"). */
  recentTurns?: readonly string[];
  /** Optional active pointer IDs used to boost parent/child and sibling relationships. */
  activePointerIds?: readonly string[];
  /** Optional active ref IDs (threads, episodes, tasks) used to boost shared-reference pointers. */
  activeRefIds?: readonly string[];
};

export type FastPeekHit = {
  pointer: ContextPointer;
  previousTier: PointerSalienceTier;
  score: number;
  matchedFields: string[];
  excerpt: string;
  fenced: boolean;
  fenceNonce?: string;
  privateContext: boolean;
  preserveCapture: boolean;
};

export type FastPeekResult = {
  hits: FastPeekHit[];
  thinkingAppendText?: string;
  hasUntrusted: boolean;
  privateContext: boolean;
  preserveCapture: boolean;
  durationMs: number;
};

type PeekTurn = {
  role: "user" | "assistant";
  text: string;
  createdAt?: string;
  /** As in a quote: something was said after this that is kept out of memory. */
  laterWordsNotShown?: true;
};

export type PeekEpisodeSlice = {
  /** There is more than this slice holds. */
  omitted?: boolean;
  turns?: readonly PeekTurn[];
  taskOutcomes?: readonly { status: string; title?: string; summary?: string }[];
  /** What the tasks that were read drew on. */
  sources?: Sources;
  note?: string;
};

export type PeekSubagentSlice = {
  /** There is more than this slice holds. */
  omitted?: boolean;
  agentId: string;
  voiceSessionId: string;
  threadGeneration: number;
  taskName: string;
  status: string;
  agentType?: "plugin" | "general";
  plugins?: readonly string[];
  summary?: string | null;
  lastError?: string | null;
  turns?: readonly { role: "user" | "assistant"; text: string; committedAt?: string }[];
  scratchpad?: Record<string, unknown>;
  /** What it has read until now. Its pointer has only what it had read when it last stopped. */
  sources?: Sources;
  /** Its words are kept from this reader, so the slice has none. */
  isHidden?: boolean;
};

export type PeekPhoneCallSlice = {
  /** There is more than this slice holds. */
  omitted?: boolean;
  callerLabel?: string;
  outcome?: string;
  turns?: readonly {
    role: "caller" | "assistant" | "user";
    text: string;
    createdAt?: string;
  }[];
  note?: string;
};

export type PeekRoutineRunSlice = {
  /** There is more than this slice holds. */
  omitted?: boolean;
  runId: string;
  status?: string;
  summary?: string;
  turns?: readonly { role: "user" | "assistant"; text: string }[];
};

export type PeekReadOptions = {
  focus?: string;
  maxChars: number;
  /** Another leg reads. It gets nothing of a task that is kept out of memory in part. */
  shared?: boolean;
  /** The reader goes through all of it, not only what is recent or in focus. */
  whole?: boolean;
};

/** The part of the whole text that an excerpt shows. */
export type ExcerptRange = { from: number; to: number; total: number };

/**
 * What is stored here is read without waiting, once the pointer was checked for the last time. A
 * part of it that is kept out of memory meanwhile would not change the pointer.
 */
export type ContextPointerPeekResolvers = {
  /** What was said elsewhere, by a handle that a thread was given with it. */
  openSaid?: (
    reader: Parameters<typeof openSaid>[1],
    handle: string,
    cut: Parameters<typeof openSaid>[3],
  ) => ReturnType<typeof openSaid>;
  /** The handle of the page of `openSaid` that has the most of what is looked for. */
  findSaid?: (
    reader: Parameters<typeof findSaid>[1],
    handle: string,
    shareIn: Parameters<typeof findSaid>[3],
    isOver: () => boolean,
  ) => ReturnType<typeof findSaid>;
  /** All of an archived session that may be read now, in order. */
  readArchivedSession?: (pointer: ContextPointer) => string | undefined;
  /** As others than the owner may read it. */
  readObjective?: (pointer: ContextPointer) => Objective | undefined;
  readEpisode?: (pointer: ContextPointer, options: PeekReadOptions) => PeekEpisodeSlice | undefined;
  readSubagent?: (
    pointer: ContextPointer,
    options: PeekReadOptions,
  ) => PeekSubagentSlice | undefined;
  inspectSubagent?: (
    pointer: ContextPointer,
  ) => Promise<PeekSubagentMetadata | undefined> | PeekSubagentMetadata | undefined;
  t3Inspector?: Pick<T3ReadOnlyInspector, "readThreadActivity"> &
    Partial<Pick<T3ReadOnlyInspector, "listPendingQuestions">>;
  readPhoneCall?: (
    pointer: ContextPointer,
    options: PeekReadOptions,
  ) => PeekPhoneCallSlice | undefined;
  readRoutineRun?: (
    pointer: ContextPointer,
    options: PeekReadOptions,
  ) => PeekRoutineRunSlice | undefined;
};

export type PhoneCallOnlyPluginsSource =
  | ReadonlySet<string>
  | readonly string[]
  | (() =>
      | ReadonlySet<string>
      | readonly string[]
      | Promise<ReadonlySet<string> | readonly string[]>);

export type ContextPointerToolBindingOptions = {
  objectives?: boolean;
  store: ContextPointerStore;
  currentSessionId: string;
  /** The lane of the request that asks, whose thread is told what is read. */
  lane?: OperatorLane;
  trustTier?: TrustTier;
  isPhoneCallSession?: boolean;
  resolvers?: ContextPointerPeekResolvers;
  phoneCallOnlyPlugins?: PhoneCallOnlyPluginsSource;
  extraSecrets?: readonly string[] | (() => readonly string[]);
  now?: () => number;
  salienceConfig?: PointerSalienceConfig;
};

export type PeekContextOwnerResult = {
  kind: "ok";
  pointerId: string;
  pointerKind: ContextPointer["kind"];
  refId: string;
  state: ReturnType<typeof pointerState>;
  trust: "owner_memory";
  title: string;
  summary: string;
  openLoops: string[];
  topics: string[];
  excerpt: string;
  truncated: boolean;
  range?: ExcerptRange;
  lastTouchedAt: string;
  preserveCapture: true;
  privateContext: false;
  sourceLabels: Sources;
};

export type PeekContextUntrustedPayload = {
  pointerId: string;
  pointerKind: ContextPointer["kind"];
  refId: string;
  state: ReturnType<typeof pointerState>;
  trust: "untrusted_external" | "fenced_phone_caller";
  title: string;
  summary: string;
  openLoops: string[];
  topics: string[];
  fenceNonce: string;
  excerpt: string;
  truncated: boolean;
  range?: ExcerptRange;
  lastTouchedAt: string;
  preserveCapture: false;
  privateContext: true;
};

export type PeekContextUntrustedResult = {
  kind: "untrusted";
  source: "phone_caller" | "context_pointer_untrusted";
  preserveCapture: false;
  privateContext: true;
  /** If they are named, memory can keep an answer that draws on it, whatever the two above say. */
  sourceLabels: Sources;
  data: PeekContextUntrustedPayload;
};

export type ContextPointerDeniedResult = {
  kind: "denied";
  reason: string;
};

export type PeekContextResult =
  | PeekContextOwnerResult
  | PeekContextUntrustedResult
  | ContextPointerDeniedResult;

function effectiveTrustOf(pointer: ContextPointer): ContextPointerTrust {
  return pointer.kind === "phone_call" ? "fenced_phone_caller" : pointer.trust;
}

/**
 * Scrubs known secrets and fence-breaking delimiters, then wraps untrusted
 * pointer excerpts in a per-call random 32-hex nonce fence.
 */
export function fenceUntrustedPointerExcerpt(
  rawText: string,
  options: {
    trust: "untrusted_external" | "fenced_phone_caller";
    nonce?: string;
    extraSecrets?: readonly string[];
    maxChars?: number;
  },
): { nonce: string; fenced: string } {
  const nonce = options.nonce ?? randomBytes(16).toString("hex");
  if (!/^[0-9a-f]{32}$/.test(nonce)) {
    throw new Error("Untrusted pointer fence nonce must be 32 lowercase hex characters");
  }
  const scrubbed = scrubOwnerPointerText(rawText, {
    extraSecrets: options.extraSecrets,
    maxChars: options.maxChars,
    preserveNewlines: true,
  })
    .replaceAll(/untrusted_pointer_[0-9a-f]{8,64}/gi, "redacted_fence")
    .replaceAll(/untrusted_data_[0-9a-f]{8,64}/gi, "redacted_fence")
    .replaceAll(/<{2,}/g, "<")
    .replaceAll(/>{2,}/g, ">");

  const fenced = [
    `<<<untrusted_pointer_${nonce} trust="${options.trust}" data_only="true">>>`,
    scrubbed || "(empty)",
    `<<<end_untrusted_pointer_${nonce}>>>`,
  ].join("\n");
  return { nonce, fenced };
}

function scoreUtteranceAgainstPointer(
  utterance: string,
  pointer: ContextPointer,
  tier: PointerSalienceTier,
): { score: number; matchedFields: string[]; exactIdHit: boolean } {
  const foldedUtterance = foldPointerSearchText(utterance);
  const tokens = tokenizePointerSearchText(utterance);
  if (tokens.length === 0 && !foldedUtterance.includes(pointer.pointerId.toLowerCase())) {
    return { score: 0, matchedFields: [], exactIdHit: false };
  }

  let score = 0;
  const matchedFields = new Set<string>();
  let exactIdHit = false;

  const pointerIdLower = pointer.pointerId.toLowerCase();
  if (foldedUtterance.includes(pointerIdLower)) {
    score += 12;
    matchedFields.add("pointerId");
    exactIdHit = true;
  }

  const titleFolded = foldPointerSearchText(pointer.title);
  const titleTokens = tokenizePointerSearchText(pointer.title);
  const topicsFolded = pointer.topics.map(foldPointerSearchText);
  const loopsFolded = pointer.openLoops.map(foldPointerSearchText);
  const summaryFolded = foldPointerSearchText(pointer.summary);

  if (titleFolded.length >= 4 && foldedUtterance.includes(titleFolded)) {
    score += 7;
    matchedFields.add("title");
  }

  for (const topic of topicsFolded) {
    if (topic.length >= 3 && foldedUtterance.includes(topic)) {
      score += 4.5;
      matchedFields.add("topics");
    }
  }

  let tokenHits = 0;
  for (const token of tokens) {
    let matchedThisToken = false;
    if (titleTokens.some((t) => t === token || (token.length >= 4 && t.includes(token)))) {
      score += 3.5;
      matchedFields.add("title");
      matchedThisToken = true;
    }
    if (topicsFolded.some((t) => t === token || (token.length >= 4 && t.includes(token)))) {
      score += 3;
      matchedFields.add("topics");
      matchedThisToken = true;
    }
    if (
      loopsFolded.some((l) =>
        token.length >= 3 ? l.includes(token) : containsWordBoundaryToken(l, token),
      )
    ) {
      score += 2.5;
      matchedFields.add("openLoops");
      matchedThisToken = true;
    }
    if (token.length >= 4 && summaryFolded.includes(token)) {
      score += 1.25;
      matchedFields.add("summary");
      matchedThisToken = true;
    }
    if (matchedThisToken) tokenHits += 1;
  }

  if (tokenHits >= 2) {
    score += 1.5;
  }

  if (score > 0) {
    if (tier === "hot") score += 1;
    else if (tier === "warm") score += 0.5;
  }

  return {
    score: Number(score.toFixed(3)),
    matchedFields: [...matchedFields],
    exactIdHit,
  };
}

const FAST_PEEK_HEADER = "[Silent context pointer peek — background reference only:]";

/** What a call is told about these hits. */
export const fastPeekText = (hits: readonly FastPeekHit[]) =>
  [FAST_PEEK_HEADER, ...hits.map(({ excerpt }) => excerpt)].join("\n");

/**
 * Speed 1 — Fast Silent Local SQLite Peek (<5 ms, pure local scoring, ZERO `OperatorSlot` claim).
 *
 * Scores a caller utterance against Hot/Warm (and optionally Faded on strong exact match)
 * pointers in SQLite, formats a bounded `session.thinking.append` slice with strict trust fencing
 * for untrusted pointers, and re-warms `last_touched_at` on every hit.
 */
export function fastPeekPointers(input: FastPeekInput): FastPeekResult {
  const startedAt = performance.now();
  const nowMs = input.nowMs ?? Date.now();
  const maxHits = Math.max(1, Math.min(3, Math.floor(input.maxHits ?? DEFAULT_FAST_PEEK_MAX_HITS)));
  const maxBytes = Math.max(
    160,
    Math.min(1_550, Math.floor(input.maxBytes ?? DEFAULT_FAST_PEEK_MAX_BYTES)),
  );
  const minScore = input.minScore ?? DEFAULT_FAST_PEEK_MIN_SCORE;
  const fadedExactMinScore = input.fadedExactMinScore ?? DEFAULT_FAST_PEEK_FADED_EXACT_MIN_SCORE;
  const allowUntrusted = input.allowUntrusted ?? true;

  const utterance = input.utterance.trim();
  if (!utterance) {
    return {
      hits: [],
      hasUntrusted: false,
      privateContext: false,
      preserveCapture: true,
      durationMs: Number((performance.now() - startedAt).toFixed(3)),
    };
  }

  const { candidates, anchorPointers } = input.store.retrieveSearchCandidates(
    input.parentSessionId,
    {
      query: utterance,
      recentTurns: input.recentTurns,
      activePointerIds: input.activePointerIds,
      activeRefIds: input.activeRefIds,
      quick: true,
    },
  );
  const salienceConfig = { ...input.salienceConfig, viewerSessionId: input.parentSessionId };
  const directTokenSet = new Set(tokenizePointerSearchText(utterance));
  const relContext = buildPointerRelationshipContext({
    recentTurns: input.recentTurns,
    activePointerIds: input.activePointerIds,
    activeRefIds: input.activeRefIds,
    anchorPointers,
  });

  const phoneCallOnlySet = new Set(BUILTIN_PHONE_CALL_ONLY_PLUGINS);
  if (input.phoneCallOnlyPlugins) {
    for (const pluginName of input.phoneCallOnlyPlugins) {
      phoneCallOnlySet.add(pluginName);
    }
  }

  // Pass 1: trust checks + direct utterance & recentTurns scoring.
  const pass1: Array<{
    pointer: ContextPointer;
    trust: ContextPointerTrust;
    tier: PointerSalienceTier;
    baseScore: number;
    matchedFields: Set<string>;
    exactIdHit: boolean;
  }> = [];
  const matchedCandidateScores = new Map<string, number>();

  for (const pointer of candidates) {
    let trust = effectiveTrustOf(pointer);
    if (pointer.kind === "subagent") {
      const meta: PeekSubagentMetadata | undefined =
        input.inspectSubagent?.(pointer) ??
        (() => {
          const record = input.subagents?.get(pointer.refId);
          if (!record) return undefined;
          return {
            voiceSessionId: record.voiceSessionId,
            agentType: record.agentType,
            plugins: record.plugins,
          };
        })();
      if (meta) {
        if (meta.voiceSessionId !== pointer.parentSessionId) continue;
        const isPhoneOnly =
          meta.isPhoneCallOnly === true ||
          Boolean(meta.plugins?.some((pluginName) => phoneCallOnlySet.has(pluginName)));
        if (isPhoneOnly) continue;
        if (
          ((meta.plugins && meta.plugins.length > 0) || meta.agentType === "plugin") &&
          !isUntrustedPointerTrust(trust)
        ) {
          trust = "untrusted_external";
        }
      } else if (!isUntrustedPointerTrust(trust)) {
        // Fail closed when subagent metadata is unavailable: force untrusted fencing & no capture.
        trust = "untrusted_external";
      }
    }
    const isLent = pointer.parentSessionId !== input.parentSessionId;
    if (((isLent && !isNamedRecap(pointer)) || !allowUntrusted) && isUntrustedPointerTrust(trust))
      continue;
    const salience = computePointerSalience(pointer, nowMs, salienceConfig);
    const match = scoreUtteranceAgainstPointer(utterance, pointer, salience.tier);
    const matchedFields = new Set(match.matchedFields);
    let baseScore = match.score;

    const recent = scoreRecentTurnsAgainstPointer(
      pointer,
      relContext.recentTurnTokens,
      directTokenSet,
    );
    if (recent.matched) {
      baseScore = Number((baseScore + recent.boost).toFixed(3));
      matchedFields.add("recentTurns");
    }

    if (baseScore > 0) {
      matchedCandidateScores.set(pointer.pointerId, baseScore);
    }
    pass1.push({
      pointer,
      trust,
      tier: salience.tier,
      baseScore,
      matchedFields,
      exactIdHit: match.exactIdHit,
    });
  }

  // Pass 2: relationship & pending open-loop boosts + salience thresholds.
  const scored: Array<{
    pointer: ContextPointer;
    trust: ContextPointerTrust;
    tier: PointerSalienceTier;
    score: number;
    matchedFields: string[];
  }> = [];

  for (const item of pass1) {
    const rel = scorePointerRelationshipBoost(
      item.pointer,
      item.baseScore,
      relContext,
      matchedCandidateScores,
    );
    if (rel.matchedRelationship) item.matchedFields.add("relationship");
    if (rel.boostedOpenLoops) item.matchedFields.add("openLoops");

    let totalScore = item.baseScore + rel.boost;
    if (item.baseScore === 0 && totalScore > 0) {
      if (item.tier === "hot") totalScore += 1;
      else if (item.tier === "warm") totalScore += 0.5;
    }
    totalScore = Number(totalScore.toFixed(3));

    const matchedFields = [...item.matchedFields];
    const threshold = item.tier === "faded" ? fadedExactMinScore : minScore;
    if (totalScore < threshold) continue;
    if (
      item.tier === "faded" &&
      !item.exactIdHit &&
      matchedFields.length < 2 &&
      totalScore < fadedExactMinScore + 1
    ) {
      continue;
    }
    scored.push({
      pointer: item.pointer,
      trust: item.trust,
      tier: item.tier,
      score: totalScore,
      matchedFields,
    });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      Date.parse(b.pointer.lastTouchedAt) - Date.parse(a.pointer.lastTouchedAt) ||
      a.pointer.pointerId.localeCompare(b.pointer.pointerId),
  );

  const selected = scored.slice(0, maxHits);
  const hits: FastPeekHit[] = [];
  const lines: Array<{ text: string; hitIndex?: number }> = [];

  if (selected.length > 0) {
    lines.push({ text: FAST_PEEK_HEADER });
  }

  for (const item of selected) {
    const trust = item.trust;
    const untrusted = isUntrustedPointerTrust(trust);
    const pointer = item.pointer;

    const loops =
      pointer.openLoops.length > 0 ? ` Open loops: ${pointer.openLoops.join("; ")}.` : "";
    // First, and with room of its own: what follows can be cut and does not know of it.
    const ended = endedSentence(input.store.endedSince(pointer));
    const rawExcerpt = `[${pointer.pointerId} · ${pointer.kind} · ${pointerState(pointer)}]${recapOrigin(pointer)}${ended} ${pointer.title} — ${pointer.summary}${loops}`;

    let excerpt: string;
    let fenceNonce: string | undefined;
    if (untrusted) {
      const fenced = fenceUntrustedPointerExcerpt(rawExcerpt, {
        trust: trust as "untrusted_external" | "fenced_phone_caller",
        extraSecrets: input.extraSecrets,
        maxChars: 340 + ended.length,
      });
      excerpt = fenced.fenced;
      fenceNonce = fenced.nonce;
    } else {
      excerpt = scrubOwnerPointerText(rawExcerpt, {
        extraSecrets: input.extraSecrets,
        maxChars: 360 + ended.length,
      });
    }

    const hit: FastPeekHit = {
      pointer,
      previousTier: item.tier,
      score: item.score,
      matchedFields: item.matchedFields,
      excerpt,
      fenced: untrusted,
      ...(fenceNonce ? { fenceNonce } : {}),
      privateContext: untrusted,
      preserveCapture: !untrusted,
    };
    const hitIndex = hits.length;
    hits.push(hit);
    lines.push({ text: excerpt, hitIndex });
  }

  const packed = takeEntriesWithinBytes(lines, maxBytes);
  const keptIndices = new Set(
    packed.map((entry) => entry.hitIndex).filter((idx): idx is number => idx !== undefined),
  );
  const keptHits = hits.filter((_, index) => keptIndices.has(index));
  for (const hit of keptHits) {
    hit.pointer = input.store.touchPointer(hit.pointer.pointerId, nowMs) ?? hit.pointer;
  }
  const keptHasUntrusted = keptHits.some((hit) => hit.privateContext);
  const thinkingAppendText = keptHits.length > 0 ? fastPeekText(keptHits) : undefined;

  return {
    hits: keptHits,
    ...(thinkingAppendText ? { thinkingAppendText } : {}),
    hasUntrusted: keptHasUntrusted,
    privateContext: keptHasUntrusted,
    preserveCapture: !keptHasUntrusted,
    durationMs: Number((performance.now() - startedAt).toFixed(3)),
  };
}

/**
 * More than an owner says in a call. Beyond it no quote is given: a cut could hide a correction. What
 * they typed since has its place in what is left of it, or else a sign that it is missing.
 */
const CURRENT_CALL_MAX_CHARS = 12_000;

/** Look only for details missing from a directly matched call summary. Never fall back
 * to a time window or the session as a whole when the provider leg is unknown. What it gives are the
 * owner's own words alone, so it does not matter what else the call heard. Those that are kept out of
 * memory leave only a mark on what was said before them.
 *
 * Anything said since can correct a quote. If the request, `current`, lacks any of what the owner
 * said on its call, all of that follows the quotes, so that the order is plain. What they typed since,
 * in any session, is in between. */
export const recallVoiceTurns = (...request: Parameters<typeof findQuotes>): VoiceQuote[] =>
  findQuotes(...request).quotes;

type Quotes = { quotes: VoiceQuote[]; given: readonly Opened[] };
const NO_QUOTES: Quotes = { quotes: [], given: [] };

/** Puts what the owner typed after the first of these quotes where it was typed. */
function withTyped(database: Database, sessionId: string, quotes: VoiceQuote[]): Quotes {
  const { typed, given } = readTypedSince(database, sessionId, quotes[0]!.createdAt);
  if (typed.length === 0) return { quotes, given: [] };
  const chars = [...quotes, ...typed].reduce((sum, { text }) => sum + text.length, 0);
  if (chars <= CURRENT_CALL_MAX_CHARS) {
    const marked = typed.map((words) => Object.assign(words, { typed: true as const }));
    const all = [...quotes, ...marked];
    return { quotes: all.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt)), given };
  }
  for (const { createdAt } of typed)
    quotes.findLast((quote) => quote.createdAt < createdAt)!.laterWordsNotShown = true;
  return { quotes, given: [] };
}

function findQuotes(
  database: Database,
  store: ContextPointerStore,
  sessionId: string,
  instruction: string,
  current?: { providerSessionId: string; userTurns: readonly string[] },
): Quotes {
  const query = tokenizePointerSearchText(instruction);
  if (query.length < 3) return NO_QUOTES;
  const pointer = store.getLatestCompletedEpisode(sessionId);
  const leg = pointer?.providerSessionId;
  if (
    !pointer ||
    pointer.trust === "fenced_phone_caller" ||
    !leg ||
    leg.includes(":") ||
    leg === current?.providerSessionId ||
    readCleared(database, sessionId).legs.has(leg)
  )
    return NO_QUOTES;
  const known = new Set(
    tokenizePointerSearchText(
      [pointer.title, pointer.summary, ...pointer.topics, ...pointer.openLoops].join(" "),
    ),
  );
  const topic = query.filter((token) => known.has(token));
  if (topic.length < 2 || topic.length === query.length) return NO_QUOTES;

  const missing = query.filter((token) => !known.has(token));
  const rows = database
    .query<{ eventId: string; sequence: number; createdAt: string; text: string | null }, [string]>(
      `SELECT e.event_id AS eventId, e.sequence, e.created_at AS createdAt,
         CASE WHEN json_extract(e.envelope_json, '$.ingestionPolicy') = 'eligible'
           THEN json_extract(e.envelope_json, '$.payload.text') END AS text
       FROM session_events e JOIN operator_thread_bindings b ON b.voice_session_id = e.session_id
       WHERE e.session_id = ? AND b.lane = 'work' AND b.status = 'active'
         AND e.sequence > b.context_start_sequence
         AND e.event_id GLOB 'voice:*:user:*' AND e.event_type = 'UserTurnFinal'
         AND json_extract(e.envelope_json, '$.source') = 'openai'
       ORDER BY e.sequence DESC`,
    )
    .iterate(sessionId);
  const callId = current && callOf(database, sessionId, current.providerSessionId);
  const sinceThen: VoiceQuote[] = [];
  let sinceChars = 0;
  let isIncomplete = false;
  let isAnyHidden = false;
  const suffix: VoiceQuote[] = [];
  let isLaterHidden = false;
  let next: string | undefined;
  let through = 0;
  let chars = 0;
  let recent = current?.userTurns.length ?? 0;
  for (const row of inSpokenOrder(database, sessionId, rows)) {
    if (row.text === null) {
      isLaterHidden = true;
      continue;
    }
    // Words can be recorded after what followed them. They were said before it.
    const createdAt: string = next && next < row.createdAt ? next : row.createdAt;
    const from = voiceTurnLeg(row.eventId)!;
    if (current && from !== leg && callOf(database, sessionId, from) === callId) {
      isIncomplete ||= row.text !== current.userTurns[--recent];
      isAnyHidden ||= isLaterHidden;
      const text = scrubOwnerPointerText(row.text);
      sinceChars += text.length;
      sinceThen.push({
        createdAt: (next = createdAt),
        text,
        fromThisCall: true,
        ...(isLaterHidden && { laterWordsNotShown: true }),
      });
      isLaterHidden = false;
      continue;
    }
    if (from !== leg) break;
    const text = scrubOwnerPointerText(row.text);
    const words = new Set(tokenizePointerSearchText(text));
    if (!topic.some((token) => words.has(token))) break;
    if (query.filter((token) => words.has(token)).length < 2) break;
    chars += text.length;
    if (chars > DEFAULT_PEEK_MAX_CHARS) return NO_QUOTES;
    suffix.push({
      pointerId: pointer.pointerId,
      createdAt: (next = createdAt),
      text,
      ...(isLaterHidden && { laterWordsNotShown: true }),
    });
    isLaterHidden = false;
    if (missing.some((token) => words.has(token))) through = suffix.length;
  }
  if (through === 0) return NO_QUOTES;
  const quotes = suffix.slice(0, through).toReversed();
  if (isIncomplete && sinceChars > CURRENT_CALL_MAX_CHARS) return NO_QUOTES;
  if (isIncomplete) quotes.push(...sinceThen.toReversed());
  // The request has the rest of the call, but not that something in it is missing.
  else if (isAnyHidden) quotes.at(-1)!.laterWordsNotShown = true;
  return withTyped(database, sessionId, quotes);
}

/**
 * The quotes for a request, for as long as nothing is said that they lack. Whoever sends them later
 * than that reads them again.
 */
export async function readVoiceRecall(options: {
  database: Database;
  store: ContextPointerStore;
  sessionId: string;
  threadId: string;
  instruction: string;
  current: { providerSessionId: string; userTurns: readonly string[] };
  canRecall: () => boolean;
  scrub: (text: string) => string | Promise<string>;
}): Promise<VoiceRecall | undefined> {
  const { database, store, sessionId, threadId, instruction, current, canRecall, scrub } = options;
  if (!canRecall()) return;
  const { quotes: turns, given } = findQuotes(database, store, sessionId, instruction, current);
  if (!turns.length) return;
  recordLegReads(database, { sessionId, threadId }, given);
  const read = () => recallVoiceTurns(database, store, sessionId, instruction, current);
  // Words can also be kept out after they were read, or their call cleared.
  const asRead = JSON.stringify(turns);
  for (const turn of turns) turn.text = await scrub(turn.text);
  return {
    turns,
    isCurrent: () => canRecall() && JSON.stringify(read()) === asRead,
    // A request goes without its quotes rather than not at all.
    again: () => readVoiceRecall(options).catch(() => undefined),
  };
}

function prioritizeLinesByFocus(lines: readonly string[], focus: string | undefined): string[] {
  if (!focus?.trim() || lines.length <= 2) return [...lines];
  const focusTokens = tokenizePointerSearchText(focus);
  if (focusTokens.length === 0) return [...lines];

  const matched: string[] = [];
  const rest: string[] = [];
  for (const line of lines) {
    const folded = foldPointerSearchText(line);
    if (focusTokens.some((token) => folded.includes(token))) {
      matched.push(line);
    } else {
      rest.push(line);
    }
  }
  // Keep focus hits first, followed by the newest remaining lines for surrounding context.
  return [...matched, ...rest.slice(-6)];
}

function clipExcerpt(text: string, maxChars: number): { excerpt: string; truncated: boolean } {
  const normalized = text.trim();
  if (normalized.length <= maxChars) {
    return { excerpt: normalized, truncated: false };
  }
  const slice = sliceUtf16Safe(normalized, Math.max(1, maxChars - 14)).trimEnd();
  return { excerpt: `${slice}\n…[truncated]`, truncated: true };
}

/** What a pointer opens to, before it is cut to size. */
type PeekText = { text: string; omitted: boolean };
type PeekList = { title: string; lines: readonly string[] };

function composePeek(
  sections: readonly (string | PeekList | false | null | undefined)[],
  focus: string | undefined,
  omitted = false,
): PeekText {
  const text: string[] = [];
  for (const section of sections) {
    if (!section) continue;
    if (typeof section === "string") {
      text.push(section);
      continue;
    }
    if (section.lines.length === 0) continue;
    const kept = prioritizeLinesByFocus(section.lines, focus);
    if (kept.length < section.lines.length) omitted = true;
    text.push(`${section.title}\n${kept.join("\n")}`);
  }
  return { text: text.join("\n"), omitted };
}

const turnLines = (turns: readonly (Omit<PeekTurn, "role"> & { role: string })[] = []) =>
  turns.map(
    (turn) =>
      `${turn.role}: ${turn.text}${turn.laterWordsNotShown ? ` ${LATER_WORDS_NOT_SHOWN}` : ""}`,
  );

const composeEpisode = (
  pointer: ContextPointer,
  endedAfterCall: readonly EndedWork[],
  slice: PeekEpisodeSlice | undefined,
  focus: string | undefined,
): PeekText =>
  composePeek(
    [
      `Pointer: ${pointer.pointerId} (${pointer.kind}, state=${pointer.state})`,
      `Title: ${pointer.title}`,
      `Summary: ${pointer.summary}`,
      pointer.parentPointerId && `Parent pointer: ${pointer.parentPointerId}`,
      pointer.providerSessionId && `Provider session: ${pointer.providerSessionId}`,
      pointer.openLoops.length > 0 && `Open loops: ${pointer.openLoops.join("; ")}`,
      endedSentence(endedAfterCall, "en", { whole: true }).trim(),
      slice?.note && `Note: ${slice.note}`,
      {
        title: "Task outcomes:",
        lines: (slice?.taskOutcomes ?? []).map(
          (task) =>
            `- [${task.status}] ${task.title ?? task.summary ?? "task"}${task.title && task.summary ? `: ${task.summary}` : ""}`,
        ),
      },
      { title: "Transcript slice:", lines: turnLines(slice?.turns) },
    ],
    focus,
    slice?.omitted,
  );

const composeSubagent = (
  pointer: ContextPointer,
  slice: PeekSubagentSlice | undefined,
  focus: string | undefined,
): PeekText =>
  composePeek(
    [
      `Subagent pointer: ${pointer.pointerId} (agent=${pointer.refId}, state=${pointer.state})`,
      `Title: ${pointer.title}`,
      `Summary: ${slice?.summary?.trim() || pointer.summary}`,
      slice &&
        `Subagent record: task="${slice.taskName}", status=${slice.status}, threadGeneration=${slice.threadGeneration}`,
      slice?.lastError && `Last error: ${slice.lastError}`,
      {
        title: "Scratchpad:",
        lines: Object.entries(slice?.scratchpad ?? {}).map(
          ([k, v]) => `- ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`,
        ),
      },
      slice?.isHidden && REPLY_NOT_SHOWN,
      { title: "Subagent transcript:", lines: turnLines(slice?.turns) },
    ],
    focus,
    slice?.omitted,
  );

const composeT3Thread = (
  pointer: ContextPointer,
  activity: Awaited<ReturnType<T3ReadOnlyInspector["readThreadActivity"]>> | undefined,
  pendingQuestionIds: readonly string[],
  focus: string | undefined,
  omitted: boolean,
): PeekText => {
  const movedTo = activity?.thread.movedTo;
  return composePeek(
    [
      `T3 thread pointer: ${pointer.pointerId} (thread=${pointer.refId}, state=${pointer.state})`,
      `Title: ${activity?.thread.title ?? pointer.title}`,
      `Summary: ${pointer.summary}`,
      movedTo &&
        `Moved: this thread continues on ${movedTo.label} as thread ${movedTo.threadId}. What follows is from the copy left here.`,
      activity &&
        !movedTo &&
        `Live status: ${activity.thread.status}` +
          (activity.thread.blockedOnThreadWait ? " (blocked on thread wait)" : "") +
          (activity.thread.pendingRequestCount
            ? ` (${activity.thread.pendingRequestCount} pending request(s))`
            : ""),
      activity &&
        !movedTo &&
        pendingQuestionIds.length > 0 &&
        `Pending question request IDs: ${pendingQuestionIds.join(", ")}`,
      {
        title: "Recent activity:",
        lines: (activity?.items ?? []).map((item) => {
          const label = [item.type, item.status].filter(Boolean).join("/");
          const body = [item.title, item.text].filter(Boolean).join(": ");
          return `- [${label}] ${body || item.itemId}`;
        }),
      },
    ],
    focus,
    omitted,
  );
};

const composePhoneCall = (
  pointer: ContextPointer,
  slice: PeekPhoneCallSlice | undefined,
  focus: string | undefined,
): PeekText =>
  composePeek(
    [
      `Phone call pointer: ${pointer.pointerId} (call=${pointer.refId}, state=${pointerState(pointer)})`,
      `Title: ${pointer.title}`,
      `Summary: ${pointer.summary}`,
      slice?.callerLabel && `Caller: ${slice.callerLabel}`,
      slice?.outcome && `Outcome: ${slice.outcome}`,
      slice?.note && `Note: ${slice.note}`,
      { title: "Call transcript:", lines: turnLines(slice?.turns) },
    ],
    focus,
    slice?.omitted,
  );

const composeRoutineRun = (
  pointer: ContextPointer,
  slice: PeekRoutineRunSlice | undefined,
  focus: string | undefined,
): PeekText =>
  composePeek(
    [
      `Routine run pointer: ${pointer.pointerId} (run=${pointer.refId}, state=${pointer.state})`,
      `Title: ${pointer.title}`,
      `Summary: ${slice?.summary?.trim() || pointer.summary}`,
      slice?.status && `Run status: ${slice.status}`,
      { title: "Routine transcript:", lines: turnLines(slice?.turns) },
    ],
    focus,
    slice?.omitted,
  );

/**
 * Where an excerpt has to begin to show as many of the words as fit, with room on both sides, and
 * the share of the words that it then has.
 */
function findFocus(text: string, focus: string, room: number): { at?: number; share: number } {
  const terms = extractFtsTerms(focus);
  if (terms.length === 0) return { share: 1 };
  const hits: { term: string; at: number; end: number }[] = [];
  for (const { 0: word, index: at } of text.matchAll(/\S+/gu)) {
    const parts = foldPointerSearchText(word).split(/[^a-z0-9]+/u);
    for (const term of terms)
      if (parts.some((part) => (term.length < 3 ? part === term : part.startsWith(term))))
        hits.push({ term, at, end: at + word.length });
  }

  let best: { words: number; from: number; to: number } | undefined;
  const inside = new Map<string, number>();
  let first = 0;
  for (const hit of hits) {
    inside.set(hit.term, (inside.get(hit.term) ?? 0) + 1);
    // Drop what no longer fits, and repeats that only make the passage longer.
    for (; hits[first] !== hit; first += 1) {
      const { term, at } = hits[first]!;
      const count = inside.get(term)!;
      if (hit.end - at <= room && count === 1) break;
      if (count === 1) inside.delete(term);
      else inside.set(term, count - 1);
    }
    const from = hits[first]!.at;
    const isBetter =
      !best ||
      inside.size > best.words ||
      (inside.size === best.words && hit.end - from < best.to - best.from);
    if (isBetter) best = { words: inside.size, from, to: hit.end };
  }
  if (!best) return { share: 0 };
  const at = Math.max(0, Math.floor((best.from + best.to - room) / 2));
  return { at, share: best.words / terms.length };
}

/** A passage of a long text, around the words in focus or from a given place, and what it leaves out. */
export function cutPassage(
  text: string,
  { from, focus, maxChars }: { from?: number; focus?: string; maxChars: number },
): { excerpt: string; truncated: boolean; range: ExcerptRange } {
  const total = text.length;
  const isLowSurrogate = (at: number) => /[\uDC00-\uDFFF]/.test(text.charAt(at));
  if (from !== undefined && from >= total)
    return { excerpt: "", truncated: false, range: { from: total, to: total, total } };

  let start = from ?? 0;
  if (from === undefined && total > maxChars)
    // Room for an ellipsis on each side, or only in front of the end.
    start = Math.min(findFocus(text, focus ?? "", maxChars - 2).at ?? 0, total - maxChars + 1);
  if (isLowSurrogate(start)) start -= 1;
  const room = start > 0 ? maxChars - 1 : maxChars;
  let end = total;
  if (total - start > room) {
    end = start + room - 1;
    if (isLowSurrogate(end)) end -= 1;
    const space = text.lastIndexOf(" ", end);
    if (space > start + room / 2) end = space;
  }
  return {
    excerpt: `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < total ? "…" : ""}`,
    truncated: start > 0 || end < total,
    range: { from: start, to: end, total },
  };
}

function extractTextFromPiPayload(
  payload: string,
): { role: "user" | "assistant"; text: string } | undefined {
  try {
    const parsed = JSON.parse(payload) as {
      message?: { role?: unknown; content?: unknown };
    };
    const msg = parsed?.message;
    if (!msg || (msg.role !== "user" && msg.role !== "assistant")) return undefined;
    if (typeof msg.content === "string" && msg.content.trim()) {
      return { role: msg.role, text: msg.content.trim() };
    }
    if (Array.isArray(msg.content)) {
      const text = msg.content
        .map((block) =>
          block &&
          typeof block === "object" &&
          (block as Record<string, unknown>).type === "text" &&
          typeof (block as Record<string, unknown>).text === "string"
            ? ((block as Record<string, unknown>).text as string)
            : "",
        )
        .filter(Boolean)
        .join("\n")
        .trim();
      if (text) return { role: msg.role, text };
    }
  } catch {
    // Ignore malformed transcript payloads.
  }
  return undefined;
}

/** Reads rows from the newest on until `limit` of them hold something. Returns those, oldest first. */
function readNewest<Row, Item>(
  rows: Iterable<Row>,
  limit: number,
  read: (row: Row) => Item | undefined,
): Item[] {
  const items: Item[] = [];
  for (const row of rows) {
    const item = read(row);
    if (item !== undefined && items.push(item) >= limit) break;
  }
  return items.toReversed();
}

function escapeLike(value: string): string {
  return value.replaceAll(/[\\%_]/g, "\\$&");
}

function selectFocusedTurns<T extends { text: string }>(
  allTurns: readonly T[],
  focus: string | undefined,
  maxTurns: number,
): T[] {
  if (allTurns.length <= maxTurns) return [...allTurns];
  const trimmedFocus = focus?.trim();
  if (!trimmedFocus) return allTurns.slice(-maxTurns);

  const foldedFocus = foldPointerSearchText(trimmedFocus);
  const focusTokens = tokenizePointerSearchText(trimmedFocus);
  const effectiveTokens =
    focusTokens.length > 0 ? focusTokens : foldedFocus.length >= 2 ? [foldedFocus] : [];
  if (effectiveTokens.length === 0) return allTurns.slice(-maxTurns);

  const scoredIndices: Array<{ index: number; score: number }> = [];
  for (let i = 0; i < allTurns.length; i += 1) {
    const foldedText = foldPointerSearchText(allTurns[i]!.text);
    let score = 0;
    if (foldedFocus.length >= 3 && foldedText.includes(foldedFocus)) {
      score += 5;
    }
    for (const token of effectiveTokens) {
      if (
        token.length >= 3
          ? foldedText.includes(token)
          : containsWordBoundaryToken(foldedText, token)
      ) {
        score += 2;
      }
    }
    if (score > 0) {
      scoredIndices.push({ index: i, score });
    }
  }

  if (scoredIndices.length === 0) return allTurns.slice(-maxTurns);

  scoredIndices.sort((a, b) => b.score - a.score || b.index - a.index);
  const reservedRecent = Math.min(8, Math.floor(maxTurns / 4));
  const maxFocusSlots = Math.max(1, maxTurns - reservedRecent);
  const selected = new Set<number>();

  for (const item of scoredIndices.slice(0, maxFocusSlots)) {
    selected.add(item.index);
  }
  // Fill remaining budget with newest turns for recent surrounding context.
  for (let i = allTurns.length - 1; i >= 0 && selected.size < maxTurns; i -= 1) {
    selected.add(i);
  }

  return [...selected].toSorted((a, b) => a - b).map((idx) => allTurns[idx]!);
}

async function resolvePluginNameSet(
  source: PhoneCallOnlyPluginsSource | undefined,
): Promise<{ ok: true; plugins: ReadonlySet<string> } | { ok: false }> {
  if (!source) return { ok: true, plugins: new Set() };
  try {
    const resolved = typeof source === "function" ? await source() : source;
    return {
      ok: true,
      plugins: resolved instanceof Set ? resolved : new Set(resolved),
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Builds read-only SQLite-backed resolvers for `createContextPointerToolBinding` across all
 * local ledger tables (`session_events`, `call_episode_summaries`, `brain_transcript_entries`,
 * `brain_subagents`, `routine_transcript_entries`) plus an optional `T3ReadOnlyInspector`.
 */
export function createSqliteContextPointerResolvers(options: {
  database: Database;
  subagents?: Pick<
    BrainSubagentStore,
    "get" | "readTranscriptTurns" | "getScratchpad" | "sourcesOf"
  >;
  routineTranscripts?: Pick<RoutineTranscriptStore, "records">;
  t3Inspector?: ContextPointerPeekResolvers["t3Inspector"];
  phoneCallOnlyPlugins?: PhoneCallOnlyPluginsSource;
  isPhoneCallOnlySubagent?: (
    record: Pick<
      BrainSubagentRecord,
      "agentId" | "voiceSessionId" | "threadGeneration" | "plugins"
    >,
  ) => boolean | Promise<boolean>;
  /** Authoritative predicate confirming that a separate sessionId is a phone-call session safe for `readPhoneCall`. */
  isPhoneCallSession?: (sessionId: string) => boolean;
  pluginsRoots?: readonly string[];
  discoverPlugins?: typeof discoverPortablePluginPackages;
  /** Where the owner is, for the times of what was said. */
  timeZone?: () => string | undefined;
}): ContextPointerPeekResolvers {
  let cachedDiscoveredPhoneCallOnlyPlugins:
    | Promise<{ ok: true; plugins: ReadonlySet<string> } | { ok: false }>
    | undefined;
  const discover = options.discoverPlugins ?? discoverPortablePluginPackages;

  const loadDiscoveredPhoneCallOnlyPlugins = (): Promise<
    { ok: true; plugins: ReadonlySet<string> } | { ok: false }
  > => {
    if (!cachedDiscoveredPhoneCallOnlyPlugins) {
      const pending = discover(options.pluginsRoots, {
        includePhoneCallOnly: true,
      })
        .then((discovered) => {
          const set = new Set(BUILTIN_PHONE_CALL_ONLY_PLUGINS);
          for (const pkg of discovered.plugins) {
            if (pkg.sessionScope === "phone-call-only") set.add(pkg.name);
          }
          return { ok: true as const, plugins: set as ReadonlySet<string> };
        })
        .catch(() => {
          // Do not poison the cache permanently on transient discovery errors; fail closed for this call.
          if (cachedDiscoveredPhoneCallOnlyPlugins === pending) {
            cachedDiscoveredPhoneCallOnlyPlugins = undefined;
          }
          return { ok: false as const };
        });
      cachedDiscoveredPhoneCallOnlyPlugins = pending;
    }
    return cachedDiscoveredPhoneCallOnlyPlugins;
  };

  const classifySubagentIsPhoneCallOnly = async (
    record: Pick<
      BrainSubagentRecord,
      "agentId" | "voiceSessionId" | "threadGeneration" | "plugins"
    >,
  ): Promise<boolean> => {
    if (options.isPhoneCallOnlySubagent) {
      try {
        if (await options.isPhoneCallOnlySubagent(record)) return true;
      } catch {
        // Fail closed if the isolation predicate throws.
        return true;
      }
    }
    if (record.plugins.length === 0) return false;
    if (record.plugins.some((name) => BUILTIN_PHONE_CALL_ONLY_PLUGINS.has(name))) {
      return true;
    }
    if (options.phoneCallOnlyPlugins !== undefined) {
      const configured = await resolvePluginNameSet(options.phoneCallOnlyPlugins);
      if (!configured.ok) return true;
      return record.plugins.some((name) => configured.plugins.has(name));
    }
    const discovered = await loadDiscoveredPhoneCallOnlyPlugins();
    // Fail closed if plugin discovery fails: cannot prove a plugin subagent is not phone-call-only.
    if (!discovered.ok) return true;
    return record.plugins.some((name) => discovered.plugins.has(name));
  };

  const tableExists = (tableName: string): boolean =>
    Boolean(
      options.database
        .query<{ name: string }, [string]>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .get(tableName),
    );

  const readSessionTurnsAndTasks = (
    sessionId: string,
    window?: { startedAt?: string | null; endedAt?: string | null },
    readOptions?: Partial<PeekReadOptions> & {
      providerSessionId?: string | null;
      /** Read by a later call, which does not get what was said from a camera or screen. */
      isLaterRead?: boolean;
    },
  ): {
    turns: PeekTurn[];
    taskOutcomes: Array<{ status: string; title?: string; summary?: string }>;
    omitted: boolean;
    note?: string;
    sources: Sources;
  } => {
    const cleared = readCleared(options.database, sessionId);
    /** The task that each turn and outcome belongs to, for what it drew on. */
    const taskOf = new Map<object, string>();
    const ofTask = <T extends object>(item: T, taskId?: string): T => {
      if (taskId) taskOf.set(item, taskId);
      return item;
    };
    let turns: PeekTurn[] = [];
    let taskOutcomes: Array<{ status: string; title?: string; summary?: string }> = [];
    const focus = readOptions?.focus?.trim() || undefined;
    // One past the limit tells that there are more. A focus may be anywhere, so it reads all.
    const enough = (limit: number) => (focus || readOptions?.whole ? Infinity : limit + 1);
    const most = (limit: number) => (readOptions?.whole ? Infinity : limit);
    let omitted = false;
    const providerSessionId = readOptions?.providerSessionId?.trim() || undefined;
    let hasProviderScopedEvents = false;

    if (tableExists("session_events")) {
      // The tasks of this session that are kept out whole, so partial task outcomes never leak.
      const excludedTaskIds = new Set<string>();
      const taintedTaskRows = options.database
        .query<{ task_id: string | null }, [string]>(
          `SELECT DISTINCT ${EVENT_TASK("e")} AS task_id
           FROM session_events e
           WHERE e.session_id = ? AND ${KEEPS_TASK_OUT_OF_RECAPS(options.database, "e")}
             AND ${EVENT_TASK("e")} IS NOT NULL`,
        )
        .all(sessionId);
      for (const row of taintedTaskRows) {
        if (typeof row.task_id === "string" && row.task_id) {
          excludedTaskIds.add(row.task_id);
        }
      }
      // A task from before a Reset can still end after it.
      for (const { taskId } of options.database
        .query<{ taskId: string }, [string, number]>(
          `SELECT json_extract(envelope_json, '$.taskId') AS taskId FROM session_events
           WHERE session_id = ? AND event_type = 'TaskAccepted' AND sequence <= ?`,
        )
        .iterate(sessionId, cleared.through))
        excludedTaskIds.add(taskId);

      // Isolate episode/live_fork turns by `voice:${providerSessionId}:` prefix when events exist for it.
      const voicePrefixPattern = providerSessionId
        ? `voice:${escapeLike(providerSessionId)}:%`
        : undefined;
      if (voicePrefixPattern) {
        hasProviderScopedEvents = Boolean(
          options.database
            .query<{ found: number }, [string, string]>(
              `SELECT 1 AS found
               FROM session_events
               WHERE session_id = ? AND event_id LIKE ? ESCAPE '\\'
               LIMIT 1`,
            )
            .get(sessionId, voicePrefixPattern),
        );
      }

      // 1. Read eligible voice turns (filtered in SQL by event_type & ingestionPolicy BEFORE any row cap).
      const turnClauses = [
        "session_id = ?",
        "event_type IN ('UserTurnFinal', 'AssistantTurnFinal')",
        // Of the owner's words that are kept out, the reader below takes only that there are some.
        `(COALESCE(json_extract(envelope_json, '$.ingestionPolicy'), 'eligible') != 'exclude'
          OR (event_type = 'UserTurnFinal' AND event_id GLOB 'voice:*'))`,
      ];
      const turnParams: string[] = [sessionId];
      if (hasProviderScopedEvents && voicePrefixPattern) {
        turnClauses.push("event_id LIKE ? ESCAPE '\\'");
        turnParams.push(voicePrefixPattern);
      } else {
        if (voicePrefixPattern) {
          // If this provider leg wrote zero `voice:<id>:` events, never pull in turns belonging
          // to a DIFFERENT overlapping `voice:*` leg during the same time window.
          turnClauses.push("event_id NOT LIKE 'voice:%'");
        }
        if (window?.startedAt) {
          turnClauses.push("created_at >= ?");
          turnParams.push(window.startedAt);
        }
        if (window?.endedAt) {
          turnClauses.push("created_at <= ?");
          turnParams.push(window.endedAt);
        }
      }

      const turnRows = options.database
        .query<
          {
            sequence: number;
            eventId: string;
            event_type: string;
            envelope_json: string;
            createdAt: string;
          },
          string[]
        >(
          `SELECT sequence, event_id AS eventId, event_type, envelope_json, created_at AS createdAt
           FROM session_events
           WHERE ${turnClauses.join(" AND ")}
           ORDER BY sequence DESC`,
        )
        .iterate(...turnParams);

      const spokenRows = inSpokenOrder(options.database, sessionId, turnRows);
      let isLaterHidden = false;
      const allEligibleTurns = readNewest(spokenRows, enough(40), (row): PeekTurn | undefined => {
        try {
          const envelope = JSON.parse(row.envelope_json) as {
            type?: string;
            taskId?: string;
            ingestionPolicy?: string;
            payload?: Record<string, unknown>;
          };
          if (cleared.hides(row)) return;
          if (envelope.ingestionPolicy === "exclude") {
            isLaterHidden = readOptions?.isLaterRead === true;
            return;
          }
          if (readOptions?.shared && envelope.taskId && excludedTaskIds.has(envelope.taskId))
            return;
          const text = envelope.payload?.text;
          if (typeof text !== "string" || !text.trim()) return;
          const role: PeekTurn["role"] = row.event_type === "UserTurnFinal" ? "user" : "assistant";
          const isHidden =
            readOptions?.isLaterRead && isHiddenReply(options.database, sessionId, row.eventId);
          const isMarked = role === "user" && isLaterHidden;
          if (role === "user") isLaterHidden = false;
          return ofTask(
            {
              role,
              text: isHidden
                ? REPLY_NOT_SHOWN
                : withoutLookedUp(
                    options.database,
                    sessionId,
                    envelope.taskId ?? row.eventId,
                    text.trim(),
                  ),
              createdAt: row.createdAt,
              ...(isMarked && { laterWordsNotShown: true as const }),
            },
            isHidden ? undefined : envelope.taskId,
          );
        } catch {
          // Skip unparseable event payloads.
        }
      });
      turns = selectFocusedTurns(allEligibleTurns, focus, most(40));
      omitted = turns.length < allEligibleTurns.length;

      // 2. Read eligible task outcomes in the window, excluding any tainted taskId entirely.
      const taskClauses = [
        "session_id = ?",
        "event_type IN ('TaskAccepted', 'TaskCompleted', 'TaskFailed', 'TaskCancelled')",
        "COALESCE(json_extract(envelope_json, '$.ingestionPolicy'), 'eligible') != 'exclude'",
      ];
      const taskParams: string[] = [sessionId];
      if (excludedTaskIds.size > 0 && excludedTaskIds.size <= 500) {
        const excludedList = [...excludedTaskIds];
        taskClauses.push(
          `COALESCE(json_extract(envelope_json, '$.taskId'), '') NOT IN (${excludedList.map(() => "?").join(", ")})`,
        );
        taskParams.push(...excludedList);
      }
      if (window?.startedAt) {
        taskClauses.push("created_at >= ?");
        taskParams.push(window.startedAt);
      }
      if (window?.endedAt) {
        // Work that was taken up in this time is followed to its end.
        taskClauses.push(`(created_at <= ? OR (event_type <> 'TaskAccepted' AND EXISTS (
          SELECT 1 FROM session_events accepted INDEXED BY session_events_task_projection
          WHERE accepted.session_id = session_events.session_id
            AND accepted.event_type = 'TaskAccepted'
            AND ${EVENT_TASK("accepted")} = ${EVENT_TASK("session_events")}
            AND accepted.created_at >= ? AND accepted.created_at <= ?)))`);
        taskParams.push(window.endedAt, window.startedAt ?? "", window.endedAt);
      }
      const taskRows = options.database
        .query<{ event_type: string; envelope_json: string; created_at: string }, string[]>(
          `SELECT event_type, envelope_json, created_at
           FROM session_events
           WHERE ${taskClauses.join(" AND ")}
           ORDER BY sequence DESC`,
        )
        .iterate(...taskParams);

      const isUntitledTask = untitledTasks(options.database, sessionId);
      taskOutcomes = readNewest(taskRows, enough(40), (row) => {
        try {
          const envelope = JSON.parse(row.envelope_json) as {
            type?: string;
            taskId?: string;
            ingestionPolicy?: string;
            payload?: Record<string, unknown>;
          };
          if (envelope.ingestionPolicy === "exclude") return;
          if (typeof envelope.taskId === "string" && excludedTaskIds.has(envelope.taskId)) return;
          const payload = envelope.payload;
          if (!payload || typeof payload !== "object") return;
          const isLater = readOptions?.isLaterRead && !!envelope.taskId;
          const isHidden = isLater && isHiddenTask(options.database, sessionId, envelope.taskId!);
          const isUntitled = isLater && isUntitledTask(envelope.taskId!);
          const summary = isHidden ? undefined : (payload.summary ?? payload.message);
          return ofTask(
            {
              status:
                row.event_type === "TaskCompleted"
                  ? "completed"
                  : row.event_type === "TaskFailed"
                    ? "failed"
                    : row.event_type === "TaskCancelled"
                      ? "cancelled"
                      : "accepted",
              ...(typeof payload.title === "string" && !isUntitled ? { title: payload.title } : {}),
              ...(typeof summary === "string" && {
                summary: envelope.taskId
                  ? withoutLookedUp(options.database, sessionId, envelope.taskId, summary)
                  : summary,
              }),
            },
            isHidden ? undefined : envelope.taskId,
          );
        } catch {
          // Skip unparseable event payloads.
        }
      });
    }

    if (!focus && taskOutcomes.length > most(40)) {
      taskOutcomes.splice(0, taskOutcomes.length - 40);
      omitted = true;
    }

    // 3. Brain transcript fallback: strictly read rows with non-null capture_role & capture_text;
    // NEVER reconstruct excluded/private messages from raw `payload`!
    // Whoever cleared the call gets none of it from here either.
    const isPartial = providerSessionId !== undefined && cleared.legs.has(providerSessionId);
    if (
      turns.length === 0 &&
      !hasProviderScopedEvents &&
      !isPartial &&
      tableExists("brain_transcript_entries")
    ) {
      const clauses = [
        "voice_session_id = ?",
        "kind = 'message'",
        "capture_role IS NOT NULL",
        "capture_text IS NOT NULL",
      ];
      const params: string[] = [sessionId];
      if (window?.startedAt) {
        clauses.push("committed_at >= ?");
        params.push(window.startedAt);
      }
      if (window?.endedAt) {
        clauses.push("committed_at <= ?");
        params.push(window.endedAt);
      }
      const rows = options.database
        .query<
          { capture_role: "user" | "assistant"; capture_text: string; committed_at: string },
          string[]
        >(
          `SELECT capture_role, capture_text, committed_at
           FROM brain_transcript_entries
           WHERE ${clauses.join(" AND ")}
           ORDER BY thread_generation DESC, sequence DESC`,
        )
        .iterate(...params);

      const brainTurns = readNewest(rows, enough(30), (row) => {
        const text = row.capture_text.trim();
        return text ? { role: row.capture_role, text, createdAt: row.committed_at } : undefined;
      });
      turns = selectFocusedTurns(brainTurns, focus, most(30));
      omitted ||= turns.length < brainTurns.length;
    }

    // Whatever the pointer says. One from before labels adds nothing, as with the owner's recaps.
    const readTasks = new Set(
      [...turns, ...taskOutcomes].flatMap((item) => taskOf.get(item) ?? []),
    );
    const sources = joinSources(
      [...readTasks]
        .map((taskId) => recordedSources(options.database, sessionId, taskId))
        .filter((recorded) => recorded !== "unknown"),
    );
    return {
      turns,
      taskOutcomes,
      omitted,
      sources,
      ...(isPartial && { note: "Part of this call is not shown here." }),
    };
  };

  const resolveEpisodeWindow = (
    pointer: ContextPointer,
  ): { startedAt?: string | null; endedAt?: string | null } => {
    if (tableExists("call_episode_summaries")) {
      const byEpisodeId = options.database
        .query<{ started_at: string; ended_at: string }, [string, string]>(
          `SELECT started_at, ended_at
           FROM call_episode_summaries
           WHERE voice_session_id = ? AND episode_id = ?
           LIMIT 1`,
        )
        .get(pointer.parentSessionId, pointer.refId);
      if (byEpisodeId) {
        return { startedAt: byEpisodeId.started_at, endedAt: byEpisodeId.ended_at };
      }
      if (pointer.providerSessionId) {
        const byProviderSession = options.database
          .query<{ started_at: string; ended_at: string }, [string, string]>(
            `SELECT started_at, ended_at
             FROM call_episode_summaries
             WHERE voice_session_id = ? AND provider_session_id = ?
             LIMIT 1`,
          )
          .get(pointer.parentSessionId, pointer.providerSessionId);
        if (byProviderSession) {
          return { startedAt: byProviderSession.started_at, endedAt: byProviderSession.ended_at };
        }
      }
    }
    return {
      startedAt: pointer.createdAt,
      endedAt: pointer.completedAt,
    };
  };

  return {
    readEpisode: (pointer, peekOptions) => {
      // Always stay strictly scoped to pointer.parentSessionId bounded by providerSessionId prefix
      // (when voice:${providerSessionId}: events exist) or the episode/fork time window.
      const window = resolveEpisodeWindow(pointer);
      return readSessionTurnsAndTasks(pointer.parentSessionId, window, {
        ...peekOptions,
        providerSessionId: pointer.providerSessionId,
        isLaterRead: true,
      });
    },
    readObjective: ({ refId }) => {
      const objective = new ObjectiveStore(options.database).readable(refId);
      return objective && seenByOthers(objective);
    },
    openSaid: (reader, handle, cut) =>
      openSaid(options.database, { ...reader, timeZone: options.timeZone?.() }, handle, cut),
    findSaid: (reader, ...looked) =>
      findSaid(options.database, { ...reader, timeZone: options.timeZone?.() }, ...looked),
    readArchivedSession: (pointer) => readArchivedText(options.database, pointer.parentSessionId),
    inspectSubagent: async (pointer) => {
      if (!options.subagents) return undefined;
      const record = options.subagents.get(pointer.refId);
      if (!record) return undefined;
      const isPhoneCallOnly = await classifySubagentIsPhoneCallOnly(record);
      return {
        voiceSessionId: record.voiceSessionId,
        agentType: record.agentType,
        plugins: record.plugins,
        isPhoneCallOnly,
      };
    },
    readSubagent: (pointer, peekOptions) => {
      if (!options.subagents) return undefined;
      const record = options.subagents.get(pointer.refId);
      if (!record) return undefined;
      const newest = peekOptions?.whole ? Infinity : 20;
      const turns = options.subagents.readTranscriptTurns(record.agentId, newest + 1);
      const sources = options.subagents.sourcesOf(record.agentId);
      // What it said of its work is not for a model that was not there. What was asked stays.
      const isHidden = joinSources([pointer.sources ?? [], sources]) === "kept-out";
      // Explicitly allow reading across threadGeneration boundaries, while still pinning voiceSessionId.
      return {
        sources: isHidden ? [] : sources,
        ...(isHidden && { isHidden }),
        agentId: record.agentId,
        voiceSessionId: record.voiceSessionId,
        threadGeneration: record.threadGeneration,
        taskName: record.taskName,
        status: record.status,
        agentType: record.agentType,
        plugins: record.plugins,
        ...(!isHidden && {
          summary: record.summary,
          lastError: record.lastError,
          turns: turns.slice(-newest),
          omitted: turns.length > newest,
          scratchpad: options.subagents.getScratchpad(record.agentId),
        }),
      };
    },
    ...(options.t3Inspector ? { t3Inspector: options.t3Inspector } : {}),
    readPhoneCall: (pointer, peekOptions) => {
      // Only read turns from an explicitly authorized phone-call session (or the parent session
      // bounded to the pointer's window); never read an arbitrary foreign standard session_id.
      const isOwnParent = pointer.refId === pointer.parentSessionId;
      const isVerifiedPhoneSession =
        !isOwnParent && options.isPhoneCallSession?.(pointer.refId) === true;
      if (!isOwnParent && !isVerifiedPhoneSession) return undefined;
      const window = isOwnParent
        ? { startedAt: pointer.createdAt, endedAt: pointer.completedAt }
        : undefined;
      const { turns, omitted } = readSessionTurnsAndTasks(pointer.refId, window, peekOptions);
      if (turns.length === 0) return undefined;
      return {
        omitted,
        turns: turns.map((turn) => ({
          role: turn.role === "user" ? "caller" : "assistant",
          text: turn.text,
          createdAt: turn.createdAt,
        })),
      };
    },
    readRoutineRun: (pointer, peekOptions) => {
      if (!options.routineTranscripts) return undefined;
      const records = options.routineTranscripts.records(pointer.refId);
      const turns: Array<{ role: "user" | "assistant"; text: string }> = [];
      for (const record of records) {
        if (record.kind !== "message") continue;
        const extracted = extractTextFromPiPayload(record.payload);
        if (extracted) turns.push(extracted);
      }
      const newest = peekOptions?.whole ? turns.length : 20;
      return {
        runId: pointer.refId,
        summary: pointer.summary,
        turns: turns.slice(-newest),
        omitted: turns.length > newest,
      };
    },
  };
}

/** The outside sources behind a pointer that is read here. */
export function sourcesOfPointer(
  { kind, sources }: ContextPointer,
  trust: ContextPointerTrust,
  isLent: boolean,
): Sources {
  if (trust === "fenced_phone_caller") return "kept-out";
  const known = pointerSources({ kind, sources, trust });
  return isLent ? joinSources([lentSources(known), [{ kind: "session" }]]) : known;
}

/**
 * Speed 2 — Deep Brain Tools (`peek_context` & `search_pointers`) exposed as an `OperatorToolBinding`.
 *
 * Enforces:
 * - Session isolation: a pointer is the session's own, or shared by another leg of its conversation.
 * - Strict `external_phone` isolation (phone calls can never peek or search owner pointers).
 * - Cross-`threadGeneration` read-only subagent peek within the same owner session.
 * - Re-warming `last_touched_at` on every `peek_context` hit.
 * - `owner_memory` peeks preserve Hindsight capture (`preserveCapture: true, privateContext: false`).
 * - `untrusted_external` and `fenced_phone_caller` peeks scrub known secrets, wrap
 *   excerpts in a per-call random nonce fence, and return `preserveCapture: false, privateContext: true`.
 */
export function createContextPointerToolBinding(
  options: ContextPointerToolBindingOptions,
): OperatorToolBinding {
  const isExternalPhone =
    options.trustTier === "external_phone" || options.isPhoneCallSession === true;

  const getSecrets = (): readonly string[] => {
    if (!options.extraSecrets) return [];
    return typeof options.extraSecrets === "function"
      ? options.extraSecrets()
      : options.extraSecrets;
  };

  type Helper = { meta?: PeekSubagentMetadata; isPhoneCallOnly: boolean };
  const searchSchema = options.objectives ? withObjectives : searchPointersArgsSchema;
  /** What the trust in a helper depends on. It never changes, and may take a while to look up. */
  const inspectHelper = async (pointer: ContextPointer): Promise<Helper | undefined> => {
    if (pointer.kind !== "subagent") return undefined;
    const meta = await options.resolvers?.inspectSubagent?.(pointer);
    const plugins = meta?.plugins ?? [];
    let isPhoneCallOnly =
      meta?.isPhoneCallOnly === true ||
      plugins.some((plugin) => BUILTIN_PHONE_CALL_ONLY_PLUGINS.has(plugin));
    if (!isPhoneCallOnly && plugins.length > 0) {
      const phoneOnly = await resolvePluginNameSet(options.phoneCallOnlyPlugins);
      isPhoneCallOnly = !phoneOnly.ok || plugins.some((plugin) => phoneOnly.plugins.has(plugin));
    }
    return { meta, isPhoneCallOnly };
  };

  /** How far a pointer is trusted as it is now, or why it is not read here. */
  const judge = (
    pointer: ContextPointer,
    helper: Helper | undefined,
  ): ContextPointerTrust | "foreign" | "phone-call-only" => {
    if (pointer.kind === "objective" && options.objectives === false) return "foreign";
    const trust = effectiveTrustOf(pointer);
    if (pointer.kind !== "subagent") return trust;
    const meta = helper?.meta;
    // Without its record nothing tells where it read, so it counts as an outside source.
    if (!meta) return isUntrustedPointerTrust(trust) ? trust : "untrusted_external";
    if (meta.voiceSessionId !== pointer.parentSessionId) return "foreign";
    if (helper.isPhoneCallOnly) return "phone-call-only";
    const readOutside = (meta.plugins ?? []).length > 0 || meta.agentType === "plugin";
    return readOutside && !isUntrustedPointerTrust(trust) ? "untrusted_external" : trust;
  };

  return {
    tools: [
      {
        name: PEEK_CONTEXT_TOOL_NAME,
        description:
          "Read bounded details from a context pointer (`ptr_...`) of this session or of an earlier " +
          "one with the owner, including past call episodes, archived sessions, live forks, prior-generation subagents, T3 threads, " +
          "fenced phone calls, or routine runs. Re-warms the pointer on hit. If the result is `truncated`, " +
          "`from: 0` reads it from the start, and `from: range.to` goes on after an excerpt, both " +
          "with the `pointerId` of the result. `earlier` is the pointer to what came before. " +
          "Nothing is left once `range.to` equals `range.total`.",
        inputSchema: peekContextArgsSchema,
        validateRawArguments: true,
      },
      {
        name: SEARCH_POINTERS_TOOL_NAME,
        description:
          "Search all context pointers of this session and of earlier ones with the owner (including " +
          "older faded pointers omitted from the prompt index) by keywords, topic, or pointer ID. " +
          "A match on `transcript` has the words somewhere in that session: peek with them as focus.",
        inputSchema: searchSchema,
        validateRawArguments: true,
      },
    ],

    async invoke(name, rawArgs, call): Promise<unknown> {
      if (isExternalPhone) {
        return {
          kind: "denied",
          reason: "External phone sessions cannot access owner context pointers.",
        } satisfies ContextPointerDeniedResult;
      }

      const nowMs = options.now?.() ?? Date.now();
      const extraSecrets = getSecrets();
      const threadId = options.store.threadOf(options.currentSessionId, options.lane);
      /** Whether nobody waits for the answer any more. It must not count as read then. */
      const isOver = () =>
        call.signal?.aborted === true ||
        options.store.threadOf(options.currentSessionId, options.lane) !== threadId;
      const over: ContextPointerDeniedResult = { kind: "denied", reason: "This request is over." };

      if (name === PEEK_CONTEXT_TOOL_NAME) {
        const parsed = peekContextArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            kind: "denied",
            reason: "Invalid peek_context arguments.",
          } satisfies ContextPointerDeniedResult;
        }
        const { pointerId, from } = parsed.data;
        const focus = from === undefined ? parsed.data.focus : undefined;
        const maxChars = parsed.data.maxChars ?? DEFAULT_PEEK_MAX_CHARS;

        const inaccessible: ContextPointerDeniedResult = {
          kind: "denied",
          reason: "Context pointer not found or inaccessible in this session.",
        };
        if (isSaidHandle(pointerId)) {
          const reader = { sessionId: options.currentSessionId, lane: options.lane };
          const shareIn = (text: string) => findFocus(text, focus ?? "", maxChars - 2).share;
          const handle =
            focus === undefined
              ? pointerId
              : await options.resolvers?.findSaid?.(reader, pointerId, shareIn, isOver);
          if (isOver()) return over;
          const said = options.resolvers?.openSaid?.(
            { ...reader, threadId },
            handle ?? pointerId,
            (text) => cutPassage(text, { from, focus, maxChars }),
          );
          if (!said) return inaccessible;
          const { sources: sourceLabels, ...page } = said;
          return {
            kind: "ok",
            ...page,
            preserveCapture: true,
            privateContext: false,
            sourceLabels,
          };
        }
        const found = options.store.getVisiblePointer(options.currentSessionId, pointerId);
        if (!found) return inaccessible;

        const helper = await inspectHelper(found);
        const resolvers = options.resolvers;
        let activity: Awaited<ReturnType<T3ReadOnlyInspector["readThreadActivity"]>> | undefined;
        let pendingQuestionIds: readonly string[] = [];
        const newestActivity = from === undefined ? 20 : 100;
        if (found.kind === "t3_thread" && resolvers?.t3Inspector) {
          const { t3Inspector } = resolvers;
          activity = await t3Inspector
            .readThreadActivity(found.refId, newestActivity)
            .catch(() => undefined);
          const pending = await t3Inspector.listPendingQuestions?.(found.refId).catch(() => null);
          pendingQuestionIds = pending?.requestIds ?? [];
        }

        // Nothing is awaited from here on. A Reset, a deletion, an exclusion or a revoked phone may
        // have come before, so the pointer and what it opens to are read as they are now.
        if (isOver()) return over;
        const pointer = options.store.getVisiblePointer(options.currentSessionId, pointerId);
        if (!pointer) return inaccessible;
        const effectiveTrust = judge(pointer, helper);
        if (effectiveTrust === "foreign") return inaccessible;
        // External phone-call sessions are already fenced above (their own phone-only subagents
        // remain accessible via `read_agent`); owner sessions can never peek them.
        if (effectiveTrust === "phone-call-only")
          return {
            kind: "denied",
            reason: `Subagent "${pointer.refId}" is only available in phone-call sessions.`,
          } satisfies ContextPointerDeniedResult;
        const read = {
          focus,
          maxChars,
          shared: pointer.parentSessionId !== options.currentSessionId,
          whole: from !== undefined,
        };

        let opened: PeekText;
        let sources = sourcesOfPointer(pointer, effectiveTrust, read.shared);

        switch (pointer.kind) {
          case "episode":
          case "live_fork": {
            const slice = resolvers?.readEpisode?.(pointer, read);
            opened = composeEpisode(pointer, options.store.endedSince(pointer), slice, focus);
            if (slice?.sources)
              sources = joinSources([
                sources,
                read.shared ? lentSources(slice.sources) : slice.sources,
              ]);
            break;
          }
          case "subagent": {
            const slice = resolvers?.readSubagent?.(pointer, read);
            opened = composeSubagent(pointer, slice, focus);
            // Without the words, the call draws nothing from it.
            if (slice?.isHidden) sources = read.shared ? lentSources([]) : [];
            else if (slice) sources = joinSources([sources, slice.sources ?? "unknown"]);
            break;
          }
          case "t3_thread": {
            opened = composeT3Thread(
              pointer,
              activity,
              pendingQuestionIds,
              focus,
              (activity?.items.length ?? 0) >= newestActivity,
            );
            break;
          }
          case "archived_session": {
            const text = resolvers?.readArchivedSession?.(pointer);
            opened = { text: text ?? pointer.summary, omitted: false };
            break;
          }
          case "objective": {
            const objective = resolvers?.readObjective?.(pointer);
            opened = {
              text: objective ? objectiveText(objective) : pointer.summary,
              omitted: false,
            };
            break;
          }
          case "phone_call": {
            const slice = resolvers?.readPhoneCall?.(pointer, read);
            opened = composePhoneCall(pointer, slice, focus);
            break;
          }
          case "routine_run": {
            const slice = resolvers?.readRoutineRun?.(pointer, read);
            opened = composeRoutineRun(pointer, slice, focus);
            break;
          }
        }

        options.store.recordRead(options.currentSessionId, threadId, [pointer]);
        const touched = options.store.touchPointer(pointer.pointerId, nowMs) ?? pointer;

        // Secrets go first, so that no cut can leave half of one, and the length is the final one.
        const text = scrubOwnerPointerText(opened.text, { extraSecrets, preserveNewlines: true });
        const cut: { excerpt: string; truncated: boolean; range?: ExcerptRange } =
          pointer.kind === "archived_session" || from !== undefined
            ? cutPassage(text, { from, focus, maxChars })
            : clipExcerpt(text, maxChars);
        const shown = {
          truncated: cut.truncated || opened.omitted,
          ...(cut.range && { range: cut.range }),
        };

        if (isUntrustedPointerTrust(effectiveTrust)) {
          const safeTitle = scrubOwnerPointerText(touched.title, { extraSecrets, maxChars: 120 });
          const safeSummary = scrubOwnerPointerText(touched.summary, {
            extraSecrets,
            maxChars: 420,
          });
          const safeOpenLoops = touched.openLoops
            .map((loop) => scrubOwnerPointerText(loop, { extraSecrets, maxChars: 160 }))
            .filter(Boolean);
          const safeTopics = touched.topics
            .map((topic) => scrubOwnerPointerText(topic, { extraSecrets, maxChars: 48 }))
            .filter(Boolean);
          const fenced = fenceUntrustedPointerExcerpt(cut.excerpt, {
            trust: effectiveTrust as "untrusted_external" | "fenced_phone_caller",
            extraSecrets,
            maxChars,
          });
          return {
            kind: "untrusted",
            source:
              effectiveTrust === "fenced_phone_caller"
                ? "phone_caller"
                : "context_pointer_untrusted",
            preserveCapture: false,
            privateContext: true,
            sourceLabels: sources,
            data: {
              pointerId: touched.pointerId,
              pointerKind: touched.kind,
              refId: touched.refId,
              state: pointerState(touched),
              trust: effectiveTrust as "untrusted_external" | "fenced_phone_caller",
              title: safeTitle,
              summary: safeSummary,
              openLoops: safeOpenLoops,
              topics: safeTopics,
              fenceNonce: fenced.nonce,
              excerpt: fenced.fenced,
              ...shown,
              lastTouchedAt: touched.lastTouchedAt,
              preserveCapture: false,
              privateContext: true,
            },
          } satisfies PeekContextUntrustedResult;
        }

        return {
          kind: "ok",
          pointerId: touched.pointerId,
          pointerKind: touched.kind,
          refId: touched.refId,
          state: pointerState(touched),
          trust: "owner_memory",
          title: touched.title,
          summary: touched.summary,
          openLoops: touched.openLoops,
          topics: touched.topics,
          excerpt: cut.excerpt,
          ...shown,
          lastTouchedAt: touched.lastTouchedAt,
          preserveCapture: true,
          privateContext: false,
          sourceLabels: sources,
        } satisfies PeekContextOwnerResult;
      }

      if (name === SEARCH_POINTERS_TOOL_NAME) {
        const parsed = searchSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            kind: "denied",
            reason: "Invalid search_pointers arguments.",
          } satisfies ContextPointerDeniedResult;
        }

        const requestedLimit = parsed.data.limit ?? 8;
        const search = () =>
          options.store.searchPointers(options.currentSessionId, parsed.data.query, {
            kinds: parsed.data.kinds,
            includeFaded: parsed.data.includeFaded ?? true,
            limit: Math.min(40, requestedLimit * 2 + 4),
            nowMs,
            salienceConfig: options.salienceConfig,
          });
        let matches = search();
        const helpers = new Map<string, Helper | undefined>();
        for (const { pointer } of matches)
          if (pointer.kind === "subagent")
            helpers.set(pointer.pointerId, await inspectHelper(pointer));

        // Nothing is awaited from here on. A Reset, a deletion, an exclusion or a revoked phone may
        // have come before, so what matches is asked again. A helper that turns up only now is left out.
        if (isOver()) return over;
        if (helpers.size > 0)
          matches = search().filter(
            ({ pointer }) => pointer.kind !== "subagent" || helpers.has(pointer.pointerId),
          );
        let hasUntrusted = false;
        const read: ContextPointer[] = [];
        const sources = new ContextSources();
        const formattedMatches: Array<Record<string, unknown>> = [];
        for (const match of matches) {
          if (formattedMatches.length >= requestedLimit) break;
          const trust = judge(match.pointer, helpers.get(match.pointer.pointerId));
          if (trust === "foreign" || trust === "phone-call-only") continue;
          read.push(match.pointer);
          const endedAfterCall = shortEnded(options.store.endedSince(match.pointer));
          sources.add(
            sourcesOfPointer(
              match.pointer,
              trust,
              match.pointer.parentSessionId !== options.currentSessionId,
            ),
          );
          if (isUntrustedPointerTrust(trust)) {
            hasUntrusted = true;
            const fencedSummary = fenceUntrustedPointerExcerpt(match.pointer.summary, {
              trust: trust as "untrusted_external" | "fenced_phone_caller",
              extraSecrets,
              maxChars: 320,
            });
            formattedMatches.push({
              pointerId: match.pointer.pointerId,
              kind: match.pointer.kind,
              refId: match.pointer.refId,
              state: pointerState(match.pointer),
              tier: match.tier,
              trust,
              score: match.score,
              matchedFields: match.matchedFields,
              title: scrubOwnerPointerText(match.pointer.title, { extraSecrets, maxChars: 120 }),
              summary: fencedSummary.fenced,
              fenceNonce: fencedSummary.nonce,
              openLoops: match.pointer.openLoops
                .map((loop) => scrubOwnerPointerText(loop, { extraSecrets, maxChars: 140 }))
                .filter(Boolean),
              ...(endedAfterCall.length > 0 && {
                endedAfterCall: endedAfterCall.map((work) =>
                  scrubOwnerPointerText(work, { extraSecrets }),
                ),
              }),
              topics: match.pointer.topics
                .map((topic) => scrubOwnerPointerText(topic, { extraSecrets, maxChars: 48 }))
                .filter(Boolean),
              lastTouchedAt: match.pointer.lastTouchedAt,
            });
            continue;
          }
          formattedMatches.push({
            pointerId: match.pointer.pointerId,
            kind: match.pointer.kind,
            refId: match.pointer.refId,
            state: pointerState(match.pointer),
            tier: match.tier,
            trust: "owner_memory" as const,
            score: match.score,
            matchedFields: match.matchedFields,
            title: match.pointer.title,
            summary: match.pointer.summary,
            openLoops: match.pointer.openLoops,
            ...(endedAfterCall.length > 0 && { endedAfterCall }),
            topics: match.pointer.topics,
            lastTouchedAt: match.pointer.lastTouchedAt,
          });
        }

        options.store.recordRead(options.currentSessionId, threadId, read);
        if (hasUntrusted) {
          return {
            kind: "untrusted",
            source: "context_pointer_untrusted",
            preserveCapture: false,
            privateContext: true,
            sourceLabels: sources.current,
            data: {
              query: parsed.data.query,
              totalMatches: formattedMatches.length,
              matches: formattedMatches,
              preserveCapture: false,
              privateContext: true,
            },
          };
        }

        return {
          kind: "ok",
          query: parsed.data.query,
          totalMatches: formattedMatches.length,
          matches: formattedMatches,
          preserveCapture: true,
          privateContext: false,
          sourceLabels: sources.current,
        };
      }

      return {
        kind: "denied",
        reason: `Unknown context pointer tool "${name}".`,
      } satisfies ContextPointerDeniedResult;
    },
  };
}
