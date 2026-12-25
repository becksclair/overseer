import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import type { OperatorToolBinding, TrustTier } from "@overseer/operator-contract";
import type { T3ReadOnlyInspector } from "@overseer/t3-operator";
import { z } from "zod";
import type { BrainSubagentRecord, BrainSubagentStore } from "./brain-subagent-store.ts";
import {
  buildPointerRelationshipContext,
  computePointerSalience,
  CONTEXT_POINTER_KINDS,
  containsWordBoundaryToken,
  contextPointerKindSchema,
  extractFtsTerms,
  foldPointerSearchText,
  isUntrustedPointerTrust,
  scorePointerRelationshipBoost,
  scoreRecentTurnsAgainstPointer,
  scrubOwnerPointerText,
  scrubPointerText,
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
import { discoverPortablePluginPackages } from "./portable-plugins.ts";
import type { RoutineTranscriptStore } from "./routine-transcripts.ts";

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

export const searchPointersArgsSchema = z.strictObject({
  query: z.string().trim().min(1).max(240),
  kinds: z.array(contextPointerKindSchema).min(1).max(CONTEXT_POINTER_KINDS.length).optional(),
  includeFaded: z.boolean().optional(),
  limit: z.number().int().min(1).max(20).optional(),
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

export type PeekEpisodeSlice = {
  /** There is more than this slice holds. */
  omitted?: boolean;
  turns?: readonly { role: "user" | "assistant"; text: string; createdAt?: string }[];
  taskOutcomes?: readonly { status: string; title?: string; summary?: string }[];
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
  isPhoneCallOnly?: boolean;
  summary?: string | null;
  lastError?: string | null;
  turns?: readonly { role: "user" | "assistant"; text: string; committedAt?: string }[];
  scratchpad?: Record<string, unknown>;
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

export type ContextPointerPeekResolvers = {
  /** All of an archived session that may be read now, in order. */
  readArchivedSession?: (pointer: ContextPointer) => Promise<string> | string;
  readEpisode?: (
    pointer: ContextPointer,
    options: PeekReadOptions,
  ) => Promise<PeekEpisodeSlice | undefined> | PeekEpisodeSlice | undefined;
  readSubagent?: (
    pointer: ContextPointer,
    options: PeekReadOptions,
  ) => Promise<PeekSubagentSlice | undefined> | PeekSubagentSlice | undefined;
  inspectSubagent?: (
    pointer: ContextPointer,
  ) => Promise<PeekSubagentMetadata | undefined> | PeekSubagentMetadata | undefined;
  t3Inspector?: Pick<T3ReadOnlyInspector, "readThreadActivity"> &
    Partial<Pick<T3ReadOnlyInspector, "listPendingQuestions">>;
  readPhoneCall?: (
    pointer: ContextPointer,
    options: PeekReadOptions,
  ) => Promise<PeekPhoneCallSlice | undefined> | PeekPhoneCallSlice | undefined;
  readRoutineRun?: (
    pointer: ContextPointer,
    options: PeekReadOptions,
  ) => Promise<PeekRoutineRunSlice | undefined> | PeekRoutineRunSlice | undefined;
};

export type PhoneCallOnlyPluginsSource =
  | ReadonlySet<string>
  | readonly string[]
  | (() =>
      | ReadonlySet<string>
      | readonly string[]
      | Promise<ReadonlySet<string> | readonly string[]>);

export type ContextPointerToolBindingOptions = {
  store: ContextPointerStore;
  currentSessionId: string;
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
  state: ContextPointer["state"];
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
};

export type PeekContextUntrustedPayload = {
  pointerId: string;
  pointerKind: ContextPointer["kind"];
  refId: string;
  state: ContextPointer["state"];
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
 * Scrubs passphrases, OTPs, secrets, and fence-breaking delimiters, then wraps untrusted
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
  const scrubbed = scrubPointerText(rawText, {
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
    if ((isLent || !allowUntrusted) && isUntrustedPointerTrust(trust)) continue;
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
    lines.push({ text: "[Silent context pointer peek — background reference only:]" });
  }

  for (const item of selected) {
    const trust = item.trust;
    const untrusted = isUntrustedPointerTrust(trust);
    const pointer = item.pointer;

    const loops =
      pointer.openLoops.length > 0 ? ` Open loops: ${pointer.openLoops.join("; ")}.` : "";
    const rawExcerpt = `[${pointer.pointerId} · ${pointer.kind} · ${pointer.state}] ${pointer.title} — ${pointer.summary}${loops}`;

    let excerpt: string;
    let fenceNonce: string | undefined;
    if (untrusted) {
      const fenced = fenceUntrustedPointerExcerpt(rawExcerpt, {
        trust: trust as "untrusted_external" | "fenced_phone_caller",
        extraSecrets: input.extraSecrets,
        maxChars: 340,
      });
      excerpt = fenced.fenced;
      fenceNonce = fenced.nonce;
    } else {
      excerpt = scrubOwnerPointerText(rawExcerpt, {
        extraSecrets: input.extraSecrets,
        maxChars: 360,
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
  const thinkingAppendText =
    keptHits.length > 0 ? packed.map((entry) => entry.text).join("\n") : undefined;

  return {
    hits: keptHits,
    ...(thinkingAppendText ? { thinkingAppendText } : {}),
    hasUntrusted: keptHasUntrusted,
    privateContext: keptHasUntrusted,
    preserveCapture: !keptHasUntrusted,
    durationMs: Number((performance.now() - startedAt).toFixed(3)),
  };
}

/** Look only for details missing from a directly matched call summary. Never fall back
 * to a time window or the session as a whole when the provider leg is unknown. */
export function recallVoiceTurns(
  database: Database,
  store: ContextPointerStore,
  sessionId: string,
  instruction: string,
  current?: { providerSessionId: string; userTurns: string[] },
) {
  const query = tokenizePointerSearchText(instruction);
  if (query.length < 3) return [];
  const pointer = store.getLatestCompletedEpisode(sessionId);
  const leg = pointer?.providerSessionId;
  if (
    !pointer ||
    pointer.trust !== "owner_memory" ||
    !leg ||
    leg.includes(":") ||
    leg === current?.providerSessionId
  )
    return [];
  const known = new Set(
    tokenizePointerSearchText(
      [pointer.title, pointer.summary, ...pointer.topics, ...pointer.openLoops].join(" "),
    ),
  );
  const topic = query.filter((token) => known.has(token));
  if (topic.length < 2 || topic.length === query.length) return [];

  const missing = query.filter((token) => !known.has(token));
  const rows = database
    .query<{ event_id: string; text: string; created_at: string }, [string]>(
      `SELECT e.event_id, json_extract(e.envelope_json, '$.payload.text') AS text, e.created_at
       FROM session_events e JOIN operator_thread_bindings b ON b.voice_session_id = e.session_id
       WHERE e.session_id = ? AND b.status = 'active' AND e.sequence > b.context_start_sequence
         AND e.event_id GLOB 'voice:*:user:*' AND e.event_type = 'UserTurnFinal'
         AND json_extract(e.envelope_json, '$.source') = 'openai'
         AND json_extract(e.envelope_json, '$.ingestionPolicy') = 'eligible'
       ORDER BY e.sequence DESC`,
    )
    .iterate(sessionId);
  const suffix: { pointerId: string; createdAt: string; text: string }[] = [];
  let through = 0;
  let chars = 0;
  let recent = current?.userTurns.length ?? 0;
  for (const row of rows) {
    if (current && row.event_id.startsWith(`voice:${current.providerSessionId}:user:`)) {
      if (row.text !== current.userTurns[--recent]) return [];
      continue;
    }
    if (!row.event_id.startsWith(`voice:${leg}:user:`)) break;
    const text = scrubPointerText(row.text);
    const words = new Set(tokenizePointerSearchText(text));
    if (!topic.some((token) => words.has(token))) break;
    if (query.filter((token) => words.has(token)).length < 2) break;
    chars += text.length;
    if (chars > DEFAULT_PEEK_MAX_CHARS) return [];
    suffix.push({ pointerId: pointer.pointerId, createdAt: row.created_at, text });
    if (missing.some((token) => words.has(token))) through = suffix.length;
  }
  return suffix.slice(0, through).toReversed();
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

const turnLines = (turns: readonly { role: string; text: string }[] = []) =>
  turns.map((turn) => `${turn.role}: ${turn.text}`);

const composeEpisode = (
  pointer: ContextPointer,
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
): PeekText =>
  composePeek(
    [
      `T3 thread pointer: ${pointer.pointerId} (thread=${pointer.refId}, state=${pointer.state})`,
      `Title: ${activity?.thread.title ?? pointer.title}`,
      `Summary: ${pointer.summary}`,
      activity &&
        `Live status: ${activity.thread.status}` +
          (activity.thread.blockedOnThreadWait ? " (blocked on thread wait)" : "") +
          (activity.thread.pendingRequestCount
            ? ` (${activity.thread.pendingRequestCount} pending request(s))`
            : ""),
      activity &&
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

const composePhoneCall = (
  pointer: ContextPointer,
  slice: PeekPhoneCallSlice | undefined,
  focus: string | undefined,
): PeekText =>
  composePeek(
    [
      `Phone call pointer: ${pointer.pointerId} (call=${pointer.refId}, state=${pointer.state})`,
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

/** Where an excerpt has to begin to show as many of the words as fit, with room on both sides. */
function findFocus(text: string, focus: string, room: number): number | undefined {
  const terms = extractFtsTerms(focus);
  const hits: { term: string; at: number; end: number }[] = [];
  if (terms.length > 0)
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
  return best && Math.max(0, Math.floor((best.from + best.to - room) / 2));
}

/** A passage of a long text, around the words in focus or from a given place, and what it leaves out. */
function cutPassage(
  text: string,
  { from, focus, maxChars }: { from?: number; focus?: string; maxChars: number },
): { excerpt: string; truncated: boolean; range: ExcerptRange } {
  const total = text.length;
  const isLowSurrogate = (at: number) => /[\uDC00-\uDFFF]/.test(text.charAt(at));
  if (from === undefined && total <= maxChars)
    return { excerpt: text, truncated: false, range: { from: 0, to: total, total } };

  // An ellipsis on each side.
  const room = maxChars - 2;
  let start = Math.min(from ?? findFocus(text, focus ?? "", room) ?? 0, total);
  if (from === undefined) start = Math.min(start, Math.max(0, total - room));
  if (isLowSurrogate(start)) start -= 1;
  let end = Math.min(total, start + room);
  if (end < total) {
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
  subagents?: Pick<BrainSubagentStore, "get" | "readTranscriptTurns" | "getScratchpad">;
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
    readOptions?: Partial<PeekReadOptions> & { providerSessionId?: string | null },
  ): {
    turns: Array<{ role: "user" | "assistant"; text: string; createdAt?: string }>;
    taskOutcomes: Array<{ status: string; title?: string; summary?: string }>;
    omitted: boolean;
  } => {
    let turns: Array<{ role: "user" | "assistant"; text: string; createdAt?: string }> = [];
    const taskOutcomes: Array<{ status: string; title?: string; summary?: string }> = [];
    const focus = readOptions?.focus?.trim() || undefined;
    // One row past the limit tells that there are more. A focus may be anywhere, so it reads all.
    const rowsFor = (limit: number) => (focus || readOptions?.whole ? -1 : limit + 1);
    const most = (limit: number) => (readOptions?.whole ? Infinity : limit);
    let omitted = false;
    const providerSessionId = readOptions?.providerSessionId?.trim() || undefined;
    let hasProviderScopedEvents = false;

    if (tableExists("session_events")) {
      // Collect every taskId tainted by ANY excluded event in this session so partial task outcomes never leak.
      const excludedTaskIds = new Set<string>();
      const taintedTaskRows = options.database
        .query<{ task_id: string | null }, [string]>(
          `SELECT DISTINCT json_extract(envelope_json, '$.taskId') AS task_id
           FROM session_events
           WHERE session_id = ?
             AND COALESCE(json_extract(envelope_json, '$.ingestionPolicy'), 'eligible') = 'exclude'
             AND json_extract(envelope_json, '$.taskId') IS NOT NULL`,
        )
        .all(sessionId);
      for (const row of taintedTaskRows) {
        if (typeof row.task_id === "string" && row.task_id) {
          excludedTaskIds.add(row.task_id);
        }
      }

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
        "COALESCE(json_extract(envelope_json, '$.ingestionPolicy'), 'eligible') != 'exclude'",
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
          { event_type: string; envelope_json: string; created_at: string },
          (string | number)[]
        >(
          `SELECT event_type, envelope_json, created_at
           FROM session_events
           WHERE ${turnClauses.join(" AND ")}
           ORDER BY sequence DESC
           LIMIT ?`,
        )
        .all(...turnParams, rowsFor(40))
        .toReversed();

      const allEligibleTurns: Array<{
        role: "user" | "assistant";
        text: string;
        createdAt?: string;
      }> = [];
      for (const row of turnRows) {
        try {
          const envelope = JSON.parse(row.envelope_json) as {
            type?: string;
            taskId?: string;
            ingestionPolicy?: string;
            payload?: Record<string, unknown>;
          };
          if (envelope.ingestionPolicy === "exclude") continue;
          if (readOptions?.shared && envelope.taskId && excludedTaskIds.has(envelope.taskId))
            continue;
          const payload = envelope.payload;
          if (!payload || typeof payload !== "object") continue;
          if (typeof payload.text === "string" && payload.text.trim()) {
            allEligibleTurns.push({
              role: row.event_type === "UserTurnFinal" ? "user" : "assistant",
              text: payload.text.trim(),
              createdAt: row.created_at,
            });
          }
        } catch {
          // Skip unparseable event payloads.
        }
      }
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
        taskClauses.push("created_at <= ?");
        taskParams.push(window.endedAt);
      }
      const taskRows = options.database
        .query<
          { event_type: string; envelope_json: string; created_at: string },
          (string | number)[]
        >(
          `SELECT event_type, envelope_json, created_at
           FROM session_events
           WHERE ${taskClauses.join(" AND ")}
           ORDER BY sequence DESC
           LIMIT ?`,
        )
        .all(...taskParams, rowsFor(40))
        .toReversed();

      for (const row of taskRows) {
        try {
          const envelope = JSON.parse(row.envelope_json) as {
            type?: string;
            taskId?: string;
            ingestionPolicy?: string;
            payload?: Record<string, unknown>;
          };
          if (envelope.ingestionPolicy === "exclude") continue;
          if (typeof envelope.taskId === "string" && excludedTaskIds.has(envelope.taskId)) continue;
          const payload = envelope.payload;
          if (!payload || typeof payload !== "object") continue;
          taskOutcomes.push({
            status:
              row.event_type === "TaskCompleted"
                ? "completed"
                : row.event_type === "TaskFailed"
                  ? "failed"
                  : row.event_type === "TaskCancelled"
                    ? "cancelled"
                    : "accepted",
            ...(typeof payload.title === "string" ? { title: payload.title } : {}),
            ...(typeof payload.summary === "string"
              ? { summary: payload.summary }
              : typeof payload.message === "string"
                ? { summary: payload.message }
                : {}),
          });
        } catch {
          // Skip unparseable event payloads.
        }
      }
    }

    if (!focus && taskOutcomes.length > most(40)) {
      taskOutcomes.splice(0, taskOutcomes.length - 40);
      omitted = true;
    }

    // 3. Brain transcript fallback: strictly read rows with non-null capture_role & capture_text;
    // NEVER reconstruct excluded/private messages from raw `payload`!
    if (turns.length === 0 && !hasProviderScopedEvents && tableExists("brain_transcript_entries")) {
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
          (string | number)[]
        >(
          `SELECT capture_role, capture_text, committed_at
           FROM brain_transcript_entries
           WHERE ${clauses.join(" AND ")}
           ORDER BY thread_generation DESC, sequence DESC
           LIMIT ?`,
        )
        .all(...params, rowsFor(30))
        .toReversed();

      const brainTurns: Array<{ role: "user" | "assistant"; text: string; createdAt?: string }> =
        [];
      for (const row of rows) {
        if (row.capture_role && row.capture_text && row.capture_text.trim()) {
          brainTurns.push({
            role: row.capture_role,
            text: row.capture_text.trim(),
            createdAt: row.committed_at,
          });
        }
      }
      turns = selectFocusedTurns(brainTurns, focus, most(30));
      omitted ||= turns.length < brainTurns.length;
    }

    return { turns, taskOutcomes, omitted };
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
      });
    },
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
    readSubagent: async (pointer, peekOptions) => {
      if (!options.subagents) return undefined;
      const record = options.subagents.get(pointer.refId);
      if (!record) return undefined;
      const isPhoneCallOnly = await classifySubagentIsPhoneCallOnly(record);
      // The transcript itself reads no more than 100 at once.
      const newest = peekOptions?.whole ? 99 : 20;
      const turns = options.subagents.readTranscriptTurns(record.agentId, newest + 1);
      // Explicitly allow reading across threadGeneration boundaries, while still pinning voiceSessionId.
      return {
        agentId: record.agentId,
        voiceSessionId: record.voiceSessionId,
        threadGeneration: record.threadGeneration,
        taskName: record.taskName,
        status: record.status,
        agentType: record.agentType,
        plugins: record.plugins,
        isPhoneCallOnly,
        summary: record.summary,
        lastError: record.lastError,
        turns: turns.slice(-newest),
        omitted: turns.length > newest,
        scratchpad: options.subagents.getScratchpad(record.agentId),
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

/**
 * Speed 2 — Deep Brain Tools (`peek_context` & `search_pointers`) exposed as an `OperatorToolBinding`.
 *
 * Enforces:
 * - Session isolation: a pointer is the session's own, or shared by another leg of its conversation.
 * - Strict `external_phone` isolation (phone calls can never peek or search owner pointers).
 * - Cross-`threadGeneration` read-only subagent peek within the same owner session.
 * - Re-warming `last_touched_at` on every `peek_context` hit.
 * - `owner_memory` peeks preserve Hindsight capture (`preserveCapture: true, privateContext: false`).
 * - `untrusted_external` and `fenced_phone_caller` peeks scrub passphrases/OTPs/secrets, wrap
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

  return {
    tools: [
      {
        name: PEEK_CONTEXT_TOOL_NAME,
        description:
          "Read bounded details from a context pointer (`ptr_...`) of this session or of an earlier " +
          "one with the owner, including past call episodes, archived sessions, live forks, prior-generation subagents, T3 threads, " +
          "fenced phone calls, or routine runs. Re-warms the pointer on hit. If the result is `truncated`, " +
          "`from: 0` reads it from the start, and `from: range.to` goes on after an excerpt.",
        inputSchema: peekContextArgsSchema,
        validateRawArguments: true,
      },
      {
        name: SEARCH_POINTERS_TOOL_NAME,
        description:
          "Search all context pointers of this session and of earlier ones with the owner (including " +
          "older faded pointers omitted from the prompt index) by keywords, topic, or pointer ID. " +
          "A match on `transcript` has the words somewhere in that session: peek with them as focus.",
        inputSchema: searchPointersArgsSchema,
        validateRawArguments: true,
      },
    ],

    async invoke(name, rawArgs): Promise<unknown> {
      if (isExternalPhone) {
        return {
          kind: "denied",
          reason: "External phone sessions cannot access owner context pointers.",
        } satisfies ContextPointerDeniedResult;
      }

      const nowMs = options.now?.() ?? Date.now();
      const extraSecrets = getSecrets();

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
        const pointer = options.store.getVisiblePointer(options.currentSessionId, pointerId);
        if (!pointer) return inaccessible;
        const read = {
          focus,
          maxChars,
          shared: pointer.parentSessionId !== options.currentSessionId,
          whole: from !== undefined,
        };

        let effectiveTrust = effectiveTrustOf(pointer);
        const resolvers = options.resolvers;
        let opened: PeekText;

        switch (pointer.kind) {
          case "episode":
          case "live_fork": {
            const slice = await resolvers?.readEpisode?.(pointer, read);
            opened = composeEpisode(pointer, slice, focus);
            break;
          }
          case "subagent": {
            const slice = await resolvers?.readSubagent?.(pointer, read);
            if (slice && slice.voiceSessionId !== pointer.parentSessionId) return inaccessible;
            if (slice) {
              let sliceIsPhoneCallOnly = slice.isPhoneCallOnly === true;
              if (!sliceIsPhoneCallOnly && slice.plugins && slice.plugins.length > 0) {
                if (
                  slice.plugins.some((pluginName) =>
                    BUILTIN_PHONE_CALL_ONLY_PLUGINS.has(pluginName),
                  )
                ) {
                  sliceIsPhoneCallOnly = true;
                } else {
                  const phoneOnlyPlugins = await resolvePluginNameSet(options.phoneCallOnlyPlugins);
                  sliceIsPhoneCallOnly =
                    !phoneOnlyPlugins.ok ||
                    slice.plugins.some((pluginName) => phoneOnlyPlugins.plugins.has(pluginName));
                }
              }
              // External phone-call sessions are already fenced above (their own phone-only
              // subagents remain accessible via `read_agent`); owner sessions can never peek
              // phone-call-only subagents.
              if (sliceIsPhoneCallOnly) {
                return {
                  kind: "denied",
                  reason: `Subagent "${slice.agentId}" is only available in phone-call sessions.`,
                } satisfies ContextPointerDeniedResult;
              }
              if (
                ((slice.plugins && slice.plugins.length > 0) || slice.agentType === "plugin") &&
                !isUntrustedPointerTrust(effectiveTrust)
              ) {
                effectiveTrust = "untrusted_external";
              }
            } else if (!isUntrustedPointerTrust(effectiveTrust)) {
              // Fail closed when subagent metadata cannot be verified: fence summary & disable capture.
              effectiveTrust = "untrusted_external";
            }
            opened = composeSubagent(pointer, slice, focus);
            break;
          }
          case "t3_thread": {
            let activity:
              | Awaited<ReturnType<T3ReadOnlyInspector["readThreadActivity"]>>
              | undefined;
            let pendingQuestionIds: string[] = [];
            const newest = read.whole ? 100 : 20;
            if (resolvers?.t3Inspector) {
              try {
                activity = await resolvers.t3Inspector.readThreadActivity(pointer.refId, newest);
              } catch {
                activity = undefined;
              }
              if (resolvers.t3Inspector.listPendingQuestions) {
                try {
                  const q = await resolvers.t3Inspector.listPendingQuestions(pointer.refId);
                  pendingQuestionIds = q.requestIds;
                } catch {
                  pendingQuestionIds = [];
                }
              }
            }
            opened = composeT3Thread(
              pointer,
              activity,
              pendingQuestionIds,
              focus,
              (activity?.items.length ?? 0) >= newest,
            );
            break;
          }
          case "archived_session": {
            const text = await resolvers?.readArchivedSession?.(pointer);
            opened = { text: text ?? pointer.summary, omitted: false };
            break;
          }
          case "phone_call": {
            const slice = await resolvers?.readPhoneCall?.(pointer, read);
            opened = composePhoneCall(pointer, slice, focus);
            break;
          }
          case "routine_run": {
            const slice = await resolvers?.readRoutineRun?.(pointer, read);
            opened = composeRoutineRun(pointer, slice, focus);
            break;
          }
        }

        // A Reset, a deletion or a revoked phone may have come while the details were read.
        if (!options.store.getVisiblePointer(options.currentSessionId, pointerId))
          return inaccessible;
        const touched = options.store.touchPointer(pointer.pointerId, nowMs) ?? pointer;

        // Secrets go first, so that no cut can leave half of one, and the length is the final one.
        const scrub = isUntrustedPointerTrust(effectiveTrust)
          ? scrubPointerText
          : scrubOwnerPointerText;
        const text = scrub(opened.text, { extraSecrets, preserveNewlines: true });
        const cut: { excerpt: string; truncated: boolean; range?: ExcerptRange } =
          pointer.kind === "archived_session" || from !== undefined
            ? cutPassage(text, { from, focus, maxChars })
            : clipExcerpt(text, maxChars);
        const shown = {
          truncated: cut.truncated || opened.omitted,
          ...(cut.range && { range: cut.range }),
        };

        if (isUntrustedPointerTrust(effectiveTrust)) {
          const safeTitle = scrubPointerText(touched.title, { extraSecrets, maxChars: 120 });
          const safeSummary = scrubPointerText(touched.summary, { extraSecrets, maxChars: 420 });
          const safeOpenLoops = touched.openLoops
            .map((loop) => scrubPointerText(loop, { extraSecrets, maxChars: 160 }))
            .filter(Boolean);
          const safeTopics = touched.topics
            .map((topic) => scrubPointerText(topic, { extraSecrets, maxChars: 48 }))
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
            data: {
              pointerId: touched.pointerId,
              pointerKind: touched.kind,
              refId: touched.refId,
              state: touched.state,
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
          state: touched.state,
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
        } satisfies PeekContextOwnerResult;
      }

      if (name === SEARCH_POINTERS_TOOL_NAME) {
        const parsed = searchPointersArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            kind: "denied",
            reason: "Invalid search_pointers arguments.",
          } satisfies ContextPointerDeniedResult;
        }

        const requestedLimit = parsed.data.limit ?? 8;
        const matches = options.store.searchPointers(options.currentSessionId, parsed.data.query, {
          kinds: parsed.data.kinds,
          includeFaded: parsed.data.includeFaded ?? true,
          limit: Math.min(40, requestedLimit * 2 + 4),
          nowMs,
          salienceConfig: options.salienceConfig,
        });

        const checked: { match: (typeof matches)[number]; trust: ContextPointerTrust }[] = [];
        for (const match of matches) {
          let trust = effectiveTrustOf(match.pointer);
          if (match.pointer.kind === "subagent") {
            const meta =
              (await options.resolvers?.inspectSubagent?.(match.pointer)) ??
              (await options.resolvers?.readSubagent?.(match.pointer, { maxChars: 0 }));
            if (meta) {
              if (meta.voiceSessionId !== match.pointer.parentSessionId) continue;
              let metaIsPhoneCallOnly = meta.isPhoneCallOnly === true;
              if (!metaIsPhoneCallOnly && meta.plugins && meta.plugins.length > 0) {
                if (
                  meta.plugins.some((pluginName) => BUILTIN_PHONE_CALL_ONLY_PLUGINS.has(pluginName))
                ) {
                  metaIsPhoneCallOnly = true;
                } else {
                  const phoneOnlyPlugins = await resolvePluginNameSet(options.phoneCallOnlyPlugins);
                  metaIsPhoneCallOnly =
                    !phoneOnlyPlugins.ok ||
                    meta.plugins.some((pluginName) => phoneOnlyPlugins.plugins.has(pluginName));
                }
              }
              if (metaIsPhoneCallOnly) continue;
              if (
                ((meta.plugins && meta.plugins.length > 0) || meta.agentType === "plugin") &&
                !isUntrustedPointerTrust(trust)
              ) {
                trust = "untrusted_external";
              }
            } else if (!isUntrustedPointerTrust(trust)) {
              // Fail closed when subagent metadata is unavailable: fence summary & disable capture.
              trust = "untrusted_external";
            }
          }
          checked.push({ match, trust });
        }

        // Nothing is awaited from here on. A Reset, a deletion, an exclusion or a revoked phone may
        // have come before, so each pointer is read again as it is now.
        let hasUntrusted = false;
        const formattedMatches: Array<Record<string, unknown>> = [];
        for (const { match: found, trust } of checked) {
          if (formattedMatches.length >= requestedLimit) break;
          const pointer = options.store.getVisiblePointer(
            options.currentSessionId,
            found.pointer.pointerId,
          );
          if (!pointer) continue;
          const match = { ...found, pointer };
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
              state: match.pointer.state,
              tier: match.tier,
              trust,
              score: match.score,
              matchedFields: match.matchedFields,
              title: scrubPointerText(match.pointer.title, { extraSecrets, maxChars: 120 }),
              summary: fencedSummary.fenced,
              fenceNonce: fencedSummary.nonce,
              openLoops: match.pointer.openLoops
                .map((loop) => scrubPointerText(loop, { extraSecrets, maxChars: 140 }))
                .filter(Boolean),
              topics: match.pointer.topics
                .map((topic) => scrubPointerText(topic, { extraSecrets, maxChars: 48 }))
                .filter(Boolean),
              lastTouchedAt: match.pointer.lastTouchedAt,
            });
            continue;
          }
          formattedMatches.push({
            pointerId: match.pointer.pointerId,
            kind: match.pointer.kind,
            refId: match.pointer.refId,
            state: match.pointer.state,
            tier: match.tier,
            trust: "owner_memory" as const,
            score: match.score,
            matchedFields: match.matchedFields,
            title: match.pointer.title,
            summary: match.pointer.summary,
            openLoops: match.pointer.openLoops,
            topics: match.pointer.topics,
            lastTouchedAt: match.pointer.lastTouchedAt,
          });
        }

        if (hasUntrusted) {
          return {
            kind: "untrusted",
            source: "context_pointer_untrusted",
            preserveCapture: false,
            privateContext: true,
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
        };
      }

      return {
        kind: "denied",
        reason: `Unknown context pointer tool "${name}".`,
      } satisfies ContextPointerDeniedResult;
    },
  };
}
