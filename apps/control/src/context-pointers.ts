import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import type { OperatorLane } from "@overseer/operator-contract";
import {
  REDACTED_PASSPHRASE_MARKER,
  areNamed,
  sourcesSchema,
  type Sources,
  type VoiceLocale,
} from "@overseer/protocol";
import { z } from "zod";
import { currentThread } from "./operator-lanes.ts";
import { CALL_EPISODE_MAX_SUMMARY_CHARS, formatRelativeAge } from "./call-episodes.ts";
import { endedSince, recappedCall, type EndedWork } from "./ended-work.ts";
import { recordLegReads } from "./leg-reads.ts";
import { withoutPasswords } from "./looked-up-passwords.ts";
import {
  hasLegs,
  isPrivatePointer,
  isSharedPointer,
  readableConversation,
  tableExists,
} from "./main-conversation.ts";
import { REDACTED_PLACEHOLDER, scrubPersonalData } from "./personal-data-scrubber.ts";
import { asOutside, hasSourceLabels, labelPointer, parseSources } from "./source-labels.ts";

export const CONTEXT_POINTER_KINDS = [
  "episode",
  "live_fork",
  "subagent",
  "t3_thread",
  "phone_call",
  "routine_run",
  /** A session from before the main conversation. Only the other legs of it see this one. */
  "archived_session",
  /** Lasting work with a goal. Its leg is a session of its own. */
  "objective",
] as const;

export const contextPointerKindSchema = z.enum(CONTEXT_POINTER_KINDS);
export type ContextPointerKind = z.infer<typeof contextPointerKindSchema>;

export const CONTEXT_POINTER_STATES = [
  "active",
  "waiting",
  "parked",
  "completed",
  "failed",
  "cancelled",
] as const;

export const contextPointerStateSchema = z.enum(CONTEXT_POINTER_STATES);
export type ContextPointerState = z.infer<typeof contextPointerStateSchema>;

export const CONTEXT_POINTER_TRUSTS = [
  "owner_memory",
  "untrusted_external",
  "fenced_phone_caller",
] as const;

export const contextPointerTrustSchema = z.enum(CONTEXT_POINTER_TRUSTS);
export type ContextPointerTrust = z.infer<typeof contextPointerTrustSchema>;

export const CONTEXT_POINTER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export const CONTEXT_POINTER_MAX_TITLE_CHARS = 120;
/** A call summary is stored whole, with the advice at its end. */
export const CONTEXT_POINTER_MAX_SUMMARY_CHARS = CALL_EPISODE_MAX_SUMMARY_CHARS;
/** What her instructions show of it. The rest is cut. */
export const CONTEXT_POINTER_SHOWN_SUMMARY_CHARS = 180;
export const CONTEXT_POINTER_MAX_OPEN_LOOPS = 6;
export const CONTEXT_POINTER_MAX_OPEN_LOOP_CHARS = 160;
export const CONTEXT_POINTER_MAX_TOPICS = 8;
export const CONTEXT_POINTER_MAX_TOPIC_CHARS = 48;

export const DEFAULT_LIVE_POINTER_INDEX_BYTES = 2_400;
/** On top of that, for the words of other sessions. A handle is never left out for them. */
export const LIVE_POINTER_TITLE_BYTES = 2_400;
export const DEFAULT_BRAIN_POINTER_TABLE_BYTES = 3_600;
export const DEFAULT_POINTER_DELTA_BYTES = 1_400;

export const HOT_TOUCH_WINDOW_MS = 2 * 60 * 60 * 1_000;
export const HOT_COMPLETED_WINDOW_MS = 4 * 60 * 60 * 1_000;
export const WARM_COMPLETED_MAX_AGE_MS = 48 * 60 * 60 * 1_000;
export const WARM_PARKED_HALF_LIFE_MS = 72 * 60 * 60 * 1_000;
export const WARM_PARKED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
export const WARM_FAILED_MAX_AGE_MS = 24 * 60 * 60 * 1_000;
export const WARM_CANCELLED_MAX_AGE_MS = 6 * 60 * 60 * 1_000;

const TERMINAL_STATES: ReadonlySet<ContextPointerState> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

const PINNED_STATES: ReadonlySet<ContextPointerState> = new Set(["active", "waiting"]);

const OTP_OR_CODE_PHRASE_RE =
  /(\b(?:(?:otp|one[- ]time(?: pass)?|verification|security|2fa|two[- ]factor|pin|passcode)\s+(?:code|number)|otp|passcode|pin|2fa|two[- ]factor|c[oó]digo(?:\s+(?:de\s+(?:verificaci[oó]n|seguridad)|pin))?)\b\s*(?:(?:is|es)\s*[:=#-]?|[:=#-])?\s*)(?:\d(?:[\s-]?\d){3,7}\b|(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{4,24}\b)/giu;

const PASSPHRASE_OR_SECRET_PHRASE_RE =
  /(\b(?:passphrase|password|contrase[nñ]a|clave(?:\s+de\s+seguridad)?)\b\s*(?:(?:is|es)\s*[:=#-]?|[:=#-])[ \t]*)(?:"[^"\r\n]{1,80}"|'[^'\r\n]{1,80}'|[^\r\n.,;!?<>()[\]{}]+?(?=(?:\s+(?:and|plus|with|for|but|or|y|con|para|pero)\b|[.,;!?<>()[\]{}\r\n]|$)))/giu;

const TOKEN_SECRET_RE =
  /\b(?:Bearer\s+[A-Za-z0-9._~+/-]+=*|(?:sk-|ek_|ghp_|gho_|xox[baprs]-)[A-Za-z0-9_-]{8,})/gi;

const FENCE_TAG_RE =
  /<\/?(?:untrusted_data_[0-9a-f]{8,64}|untrusted_pointer_[0-9a-f]{8,64})[^>]*>/gi;

/** Leaves out keys, tokens and looked-up passwords, and nothing else. The layout stays. */
export const withoutTokens = (text: string) =>
  withoutPasswords(text)
    .replaceAll(REDACTED_PASSPHRASE_MARKER, REDACTED_PLACEHOLDER)
    .replaceAll(TOKEN_SECRET_RE, REDACTED_PLACEHOLDER);

/** The owner's own words, or a text about them, for a judge. */
export const withoutCredentials = (text: string) =>
  scrubOwnerPointerText(text, { preserveNewlines: true });

const SEARCH_STOP_WORDS = new Set([
  "am",
  "an",
  "as",
  "at",
  "be",
  "by",
  "do",
  "go",
  "he",
  "if",
  "in",
  "is",
  "it",
  "me",
  "my",
  "no",
  "of",
  "ok",
  "on",
  "or",
  "so",
  "to",
  "up",
  "us",
  "we",
  "al",
  "de",
  "el",
  "en",
  "es",
  "la",
  "le",
  "lo",
  "mi",
  "ni",
  "se",
  "si",
  "su",
  "te",
  "tu",
  "un",
  "ya",
  "about",
  "after",
  "again",
  "also",
  "and",
  "any",
  "are",
  "back",
  "been",
  "before",
  "but",
  "can",
  "could",
  "did",
  "does",
  "doing",
  "for",
  "from",
  "get",
  "got",
  "had",
  "has",
  "have",
  "her",
  "here",
  "him",
  "his",
  "how",
  "into",
  "its",
  "just",
  "know",
  "like",
  "make",
  "maybe",
  "more",
  "need",
  "not",
  "now",
  "okay",
  "one",
  "our",
  "out",
  "really",
  "right",
  "said",
  "see",
  "should",
  "some",
  "still",
  "sure",
  "talk",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "they",
  "thing",
  "things",
  "think",
  "this",
  "time",
  "today",
  "too",
  "want",
  "was",
  "way",
  "well",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "will",
  "with",
  "would",
  "yeah",
  "you",
  "your",
  "ahora",
  "algo",
  "antes",
  "aqui",
  "ayer",
  "bueno",
  "claro",
  "como",
  "con",
  "cosa",
  "cosas",
  "creo",
  "cuando",
  "del",
  "despues",
  "donde",
  "entonces",
  "entre",
  "esta",
  "estaba",
  "estamos",
  "este",
  "esto",
  "estoy",
  "hacer",
  "hoy",
  "igual",
  "las",
  "los",
  "luego",
  "manana",
  "mira",
  "mucho",
  "muy",
  "nada",
  "noche",
  "para",
  "pero",
  "poco",
  "por",
  "porque",
  "puede",
  "puedo",
  "pues",
  "que",
  "quien",
  "quiero",
  "sabes",
  "sobre",
  "solo",
  "tambien",
  "tarde",
  "tema",
  "tengo",
  "tiene",
  "tienes",
  "todo",
  "todos",
  "una",
  "uno",
  "vale",
  "vamos",
]);

export const contextPointerSchema = z
  .object({
    pointerId: z.string().regex(CONTEXT_POINTER_ID_PATTERN),
    parentSessionId: z.string().trim().min(1).max(256),
    kind: contextPointerKindSchema,
    refId: z.string().trim().min(1).max(256),
    providerSessionId: z.string().trim().min(1).max(256).nullable(),
    parentPointerId: z.string().regex(CONTEXT_POINTER_ID_PATTERN).nullable(),
    title: z.string().trim().min(1).max(CONTEXT_POINTER_MAX_TITLE_CHARS),
    summary: z.string().trim().min(1).max(CONTEXT_POINTER_MAX_SUMMARY_CHARS),
    openLoops: z
      .array(z.string().trim().min(1).max(CONTEXT_POINTER_MAX_OPEN_LOOP_CHARS))
      .max(CONTEXT_POINTER_MAX_OPEN_LOOPS),
    topics: z
      .array(z.string().trim().min(1).max(CONTEXT_POINTER_MAX_TOPIC_CHARS))
      .max(CONTEXT_POINTER_MAX_TOPICS),
    state: contextPointerStateSchema,
    forkable: z.boolean(),
    trust: contextPointerTrustSchema,
    createdAt: z.string().trim().min(1).max(64),
    updatedAt: z.string().trim().min(1).max(64),
    lastTouchedAt: z.string().trim().min(1).max(64),
    completedAt: z.string().trim().min(1).max(64).nullable(),
    /** The outside sources behind it. None at all on one from before labels. */
    sources: sourcesSchema.optional(),
    /** On a call stored as failed: what it or an earlier one for the same errand left standing. */
    standing: z.enum(["made", "possible"]).optional(),
  })
  .strict();

export type ContextPointer = z.infer<typeof contextPointerSchema>;

export const upsertContextPointerInputSchema = z
  .object({
    pointerId: z.string().regex(CONTEXT_POINTER_ID_PATTERN).optional(),
    parentSessionId: z.string().trim().min(1).max(256),
    kind: contextPointerKindSchema,
    refId: z.string().trim().min(1).max(256),
    providerSessionId: z.string().trim().min(1).max(256).nullable().optional(),
    parentPointerId: z.string().regex(CONTEXT_POINTER_ID_PATTERN).nullable().optional(),
    title: z
      .string()
      .trim()
      .min(1)
      .max(CONTEXT_POINTER_MAX_TITLE_CHARS * 4),
    summary: z
      .string()
      .trim()
      .min(1)
      .max(CONTEXT_POINTER_MAX_SUMMARY_CHARS * 4),
    openLoops: z
      .array(z.string().max(CONTEXT_POINTER_MAX_OPEN_LOOP_CHARS * 2))
      .max(24)
      .optional(),
    topics: z
      .array(z.string().max(CONTEXT_POINTER_MAX_TOPIC_CHARS * 2))
      .max(24)
      .optional(),
    state: contextPointerStateSchema,
    forkable: z.boolean().optional(),
    trust: contextPointerTrustSchema.optional(),
    createdAt: z.string().trim().min(1).max(64).optional(),
    updatedAt: z.string().trim().min(1).max(64).optional(),
    lastTouchedAt: z.string().trim().min(1).max(64).optional(),
    completedAt: z.string().trim().min(1).max(64).nullable().optional(),
    now: z.string().trim().min(1).max(64).optional(),
    extraSecrets: z.array(z.string()).max(16).optional(),
  })
  .strict()
  .refine((value) => !(value.kind === "phone_call" && value.trust === "owner_memory"), {
    message: "phone_call pointers cannot use owner_memory trust",
    path: ["trust"],
  });

export type UpsertContextPointerInput = z.infer<typeof upsertContextPointerInputSchema>;

export type PointerSalienceTier = "hot" | "warm" | "faded";

export type PointerSalienceConfig = {
  hotTouchWindowMs?: number;
  hotCompletedWindowMs?: number;
  warmCompletedMaxAgeMs?: number;
  warmParkedHalfLifeMs?: number;
  warmParkedMaxAgeMs?: number;
  warmFailedMaxAgeMs?: number;
  warmCancelledMaxAgeMs?: number;
  /** Who looks. Untouched open work of another leg fades for them instead of staying pinned. */
  viewerSessionId?: string;
};

export type PointerSalience = {
  tier: PointerSalienceTier;
  score: number;
  ageMs: number;
  reasons: string[];
};

export type RankedContextPointer = {
  pointer: ContextPointer;
  salience: PointerSalience;
};

export type ContextPointerSearchMatch = {
  pointer: ContextPointer;
  score: number;
  tier: PointerSalienceTier;
  matchedFields: string[];
};

export type ListContextPointersOptions = {
  kinds?: readonly ContextPointerKind[];
  states?: readonly ContextPointerState[];
  includeCompleted?: boolean;
  limit?: number;
};

export type SearchContextPointersOptions = {
  kinds?: readonly ContextPointerKind[];
  includeFaded?: boolean;
  limit?: number;
  nowMs?: number;
  salienceConfig?: PointerSalienceConfig;
  /** Optional recent conversation turns used to resolve indirect queries (e.g. "that thing from yesterday"). */
  recentTurns?: readonly string[];
  /** Optional active pointer IDs used to boost parent/child and sibling relationships. */
  activePointerIds?: readonly string[];
  /** Optional active ref IDs (threads, episodes, tasks) used to boost shared-reference pointers. */
  activeRefIds?: readonly string[];
};

export type RetrieveSearchCandidatesOptions = {
  query: string;
  kinds?: readonly ContextPointerKind[];
  recentTurns?: readonly string[];
  activePointerIds?: readonly string[];
  activeRefIds?: readonly string[];
  ftsLimit?: number;
  /**
   * On a call. Of what the other legs share, only the newest matches are weighed, and a piece of an
   * ID is not looked for, so that years of sessions cost the same as a few weeks. The rest is left
   * to a deliberate search.
   */
  quick?: boolean;
};

export type RetrievedSearchCandidates = {
  candidates: ContextPointer[];
  anchorPointers: ContextPointer[];
  ftsRanks: Map<string, number>;
};

export type PointerRelationshipContext = {
  recentTurnTokens: string[];
  activePointerIdSet: Set<string>;
  activeParentIdSet: Set<string>;
  activeRefIdSet: Set<string>;
  activeAnchorTokens: Set<string>;
};

export type PointerIndexSnapshotEntry = {
  pointerId: string;
  kind: ContextPointerKind;
  state: ContextPointerState;
  trust: ContextPointerTrust;
  tier: Exclude<PointerSalienceTier, "faded">;
  updatedAt: string;
  contentHash: string;
  line: string;
};

export type PointerIndexSnapshot = {
  generatedAtMs: number;
  entries: Map<string, PointerIndexSnapshotEntry>;
};

export type RenderPointerIndexOptions = {
  surface?: "live" | "brain";
  maxBytes?: number;
  nowMs?: number;
  locale?: VoiceLocale;
  header?: string;
  includeSearchHint?: boolean;
  salienceConfig?: PointerSalienceConfig;
  extraSecrets?: readonly string[];
  /** Whose index this is. What other legs lend it shows as a bare handle unless it is trusted. */
  viewerSessionId?: string;
  /** A sentence on what ended of the work of a call since. Empty if nothing did. */
  endedSince?: (pointer: ContextPointer) => string;
};

export type RenderedPointerIndex = {
  text: string;
  hot: ContextPointer[];
  warm: ContextPointer[];
  fadedCount: number;
  omittedByBudgetCount: number;
  byteLength: number;
  hasUntrusted: boolean;
  /** Those of other sessions that it tells the title of. */
  titled: ReadonlySet<string>;
  snapshot: PointerIndexSnapshot;
};

export type PointerIndexDeltaOptions = {
  maxBytes?: number;
  header?: string;
  surface?: "live" | "brain";
};

export type PointerIndexDelta = {
  hasDelta: boolean;
  text: string;
  addedIds: string[];
  updatedIds: string[];
  demotedIds: string[];
  truncated: boolean;
  byteLength: number;
};

type ContextPointerRow = {
  pointer_id: string;
  parent_session_id: string;
  kind: string;
  ref_id: string;
  provider_session_id: string | null;
  parent_pointer_id: string | null;
  title: string;
  summary: string;
  open_loops_json: string;
  topics_json: string;
  state: string;
  forkable: number;
  trust: string;
  created_at: string;
  updated_at: string;
  last_touched_at: string;
  completed_at: string | null;
  /** Not there on a ledger whose move to the main conversation failed. */
  sources?: string | null;
};

export function isUntrustedPointerTrust(trust: ContextPointerTrust): boolean {
  return trust === "fenced_phone_caller" || trust === "untrusted_external";
}

export function foldPointerSearchText(value: string): string {
  return value
    .normalize("NFD")
    .replaceAll(/\p{Diacritic}/gu, "")
    .toLowerCase();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function containsWordBoundaryToken(foldedText: string, token: string): boolean {
  const escaped = escapeRegExp(token);
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, "i").test(foldedText);
}

export function tokenizePointerSearchText(value: string): string[] {
  const folded = foldPointerSearchText(value);
  const raw = folded.split(/[^a-z0-9_-]+/iu);
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const part of raw) {
    const token = part.replace(/^[-_]+|[-_]+$/g, "");
    if (token.length < 2) continue;
    if (SEARCH_STOP_WORDS.has(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}

const POINTER_ID_MENTION_RE = /\bptr_[A-Za-z0-9_-]{4,124}\b/gi;

function extractPointerIdMentions(texts: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(POINTER_ID_MENTION_RE)) {
      const normalized = match[0].toLowerCase();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

/** The words a search looks for. An indexed word matches if it begins with one of them. */
export function extractFtsTerms(
  text: string,
  options: { keepStopWordsIfEmpty?: boolean; maxTerms?: number } = {},
): string[] {
  const maxTerms = options.maxTerms ?? 24;
  const folded = foldPointerSearchText(text);
  const parts = folded.split(/[^a-z0-9]+/u).filter((part) => part.length >= 2);
  const filtered: string[] = [];
  const all: string[] = [];
  const seenFiltered = new Set<string>();
  const seenAll = new Set<string>();
  for (const part of parts) {
    if (!seenAll.has(part)) {
      seenAll.add(part);
      all.push(part);
    }
    if (SEARCH_STOP_WORDS.has(part)) continue;
    if (seenFiltered.has(part)) continue;
    seenFiltered.add(part);
    filtered.push(part);
    if (filtered.length >= maxTerms) break;
  }
  if (filtered.length > 0) return filtered;
  return options.keepStopWordsIfEmpty ? all.slice(0, Math.min(12, maxTerms)) : [];
}

/**
 * Builds an injection-safe SQLite FTS5 `MATCH` expression from arbitrary user text or tokens.
 * Every term is stripped to ASCII alphanumerics and double-quoted so punctuation, quotes,
 * wildcards, and FTS5 boolean operators (`AND`, `OR`, `NOT`, `NEAR`) never raise syntax errors.
 */
export function buildFtsMatchQuery(tokens: readonly string[]): string | undefined {
  const clauses: string[] = [];
  const seen = new Set<string>();
  for (const raw of tokens) {
    const sanitized = foldPointerSearchText(raw)
      .replaceAll(/[^a-z0-9]+/gu, " ")
      .trim();
    if (!sanitized) continue;
    for (const word of sanitized.split(/\s+/)) {
      if (word.length < 2 || seen.has(word)) continue;
      seen.add(word);
      const escaped = word.replaceAll('"', '""');
      // Prefix wildcard for >=3-char terms so stems match; exact token for 2-char acronyms (t3, PR, CI).
      clauses.push(word.length >= 3 ? `"${escaped}"*` : `"${escaped}"`);
      if (clauses.length >= 24) break;
    }
    if (clauses.length >= 24) break;
  }
  return clauses.length > 0 ? clauses.join(" OR ") : undefined;
}

/** Builds normalized relationship & recent-turn anchor sets shared by search and fast peek. */
export function buildPointerRelationshipContext(options: {
  recentTurns?: readonly string[];
  activePointerIds?: readonly string[];
  activeRefIds?: readonly string[];
  anchorPointers?: readonly ContextPointer[];
}): PointerRelationshipContext {
  const recentText = (options.recentTurns ?? []).slice(-6).join(" ");
  const recentTurnTokens = tokenizePointerSearchText(recentText).slice(0, 24);

  const activePointerIdSet = new Set<string>();
  for (const id of options.activePointerIds ?? []) {
    const trimmed = id.trim();
    if (trimmed) activePointerIdSet.add(trimmed);
  }

  const activeParentIdSet = new Set<string>();
  const activeRefIdSet = new Set<string>();
  const activeAnchorTokens = new Set<string>();

  for (const refId of options.activeRefIds ?? []) {
    const trimmed = refId.trim().toLowerCase();
    if (!trimmed) continue;
    activeRefIdSet.add(trimmed);
    for (const tok of tokenizePointerSearchText(trimmed)) {
      if (tok.length >= 3) activeAnchorTokens.add(tok);
    }
  }

  for (const anchor of options.anchorPointers ?? []) {
    if (anchor.parentPointerId) {
      activeParentIdSet.add(anchor.parentPointerId);
    }
    const refLower = anchor.refId.toLowerCase();
    activeRefIdSet.add(refLower);
    for (const tok of tokenizePointerSearchText(anchor.refId)) {
      if (tok.length >= 3) activeAnchorTokens.add(tok);
    }
    for (const topic of anchor.topics) {
      for (const tok of tokenizePointerSearchText(topic)) {
        if (tok.length >= 3) activeAnchorTokens.add(tok);
      }
    }
  }

  return {
    recentTurnTokens,
    activePointerIdSet,
    activeParentIdSet,
    activeRefIdSet,
    activeAnchorTokens,
  };
}

/** Scores how strongly a pointer matches keywords echoed in recent conversation turns. */
export function scoreRecentTurnsAgainstPointer(
  pointer: ContextPointer,
  recentTurnTokens: readonly string[],
  directTokens: ReadonlySet<string> = new Set(),
): { boost: number; matched: boolean } {
  if (recentTurnTokens.length === 0) return { boost: 0, matched: false };

  const titleFolded = foldPointerSearchText(pointer.title);
  const summaryFolded = foldPointerSearchText(pointer.summary);
  const topicsFolded = pointer.topics.map(foldPointerSearchText);
  const loopsFolded = pointer.openLoops.map(foldPointerSearchText);

  let boost = 0;
  let tokenHits = 0;
  for (const token of recentTurnTokens) {
    if (directTokens.has(token)) continue;
    let hit = false;
    const matchesField = (field: string): boolean =>
      token.length >= 3 ? field.includes(token) : containsWordBoundaryToken(field, token);
    if (matchesField(titleFolded)) {
      boost += 2.2;
      hit = true;
    }
    if (
      topicsFolded.some(
        (t) =>
          t === token ||
          (token.length >= 4 ? t.includes(token) : containsWordBoundaryToken(t, token)),
      )
    ) {
      boost += 2.0;
      hit = true;
    }
    if (loopsFolded.some(matchesField)) {
      boost += 1.5;
      hit = true;
    }
    if (token.length >= 4 && summaryFolded.includes(token)) {
      boost += 0.9;
      hit = true;
    }
    if (hit) tokenHits += 1;
  }

  if (tokenHits >= 2) {
    boost += 1.0;
  }

  return { boost: Number(Math.min(12, boost).toFixed(3)), matched: tokenHits > 0 };
}

/**
 * Computes lightweight relationship and pending-open-loop boosts for a candidate pointer
 * without invoking an LLM. Only applies pending `openLoops` boost when the pointer already
 * has a positive query, recent-turn, or relationship signal.
 */
export function scorePointerRelationshipBoost(
  pointer: ContextPointer,
  baseScore: number,
  context: PointerRelationshipContext,
  matchedCandidateScores: ReadonlyMap<string, number>,
): { boost: number; matchedRelationship: boolean; boostedOpenLoops: boolean } {
  let boost = 0;
  let matchedRelationship = false;

  if (pointer.parentPointerId && context.activePointerIdSet.has(pointer.parentPointerId)) {
    boost += 4.5;
    matchedRelationship = true;
  } else if (context.activeParentIdSet.has(pointer.pointerId)) {
    boost += 3.5;
    matchedRelationship = true;
  } else if (
    pointer.parentPointerId &&
    (matchedCandidateScores.get(pointer.parentPointerId) ?? 0) > 0
  ) {
    boost += 3.0;
    matchedRelationship = true;
  }

  if (
    context.activeRefIdSet.has(pointer.refId.toLowerCase()) &&
    !context.activePointerIdSet.has(pointer.pointerId)
  ) {
    boost += 3.0;
    matchedRelationship = true;
  }

  if (context.activeAnchorTokens.size > 0 && !context.activePointerIdSet.has(pointer.pointerId)) {
    const pointerTokens = new Set<string>();
    for (const tok of tokenizePointerSearchText(pointer.refId)) {
      if (tok.length >= 3) pointerTokens.add(tok);
    }
    for (const topic of pointer.topics) {
      for (const tok of tokenizePointerSearchText(topic)) {
        if (tok.length >= 3) pointerTokens.add(tok);
      }
    }
    let shared = 0;
    for (const tok of pointerTokens) {
      if (context.activeAnchorTokens.has(tok)) {
        shared += 1;
        if (shared >= 2) break;
      }
    }
    if (shared > 0) {
      boost += shared * 1.0;
      matchedRelationship = true;
    }
  }

  let boostedOpenLoops = false;
  if (baseScore + boost > 0 && pointer.openLoops.length > 0 && pointer.state !== "cancelled") {
    boost +=
      pointer.state === "active" || pointer.state === "waiting" || pointer.state === "parked"
        ? 1.5
        : 0.75;
    boostedOpenLoops = true;
  }

  return {
    boost: Number(boost.toFixed(3)),
    matchedRelationship,
    boostedOpenLoops,
  };
}

/** Slices a JS string without splitting a UTF-16 surrogate pair across the boundary. */
export function sliceUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function clipAtWordBoundary(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const slice = sliceUtf16Safe(value, Math.max(1, maxChars - 1)).trimEnd();
  const wordEnd = slice.lastIndexOf(" ");
  return `${wordEnd > maxChars / 2 ? slice.slice(0, wordEnd) : slice}…`;
}

function scrubExtraSecretsOnly(text: string, extraSecrets?: readonly string[]): string {
  if (!extraSecrets || extraSecrets.length === 0) return text;
  let result = text;
  for (const secret of extraSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length < 3) continue;
    const re = new RegExp(escapeRegExp(trimmed), "gi");
    result = result.replaceAll(re, REDACTED_PLACEHOLDER);
  }
  return result;
}

/**
 * Normalizes and redacts untrusted pointer text (passphrases, OTPs, bearer/API tokens, personal
 * banking data, and fence-breaking delimiters) before storing or rendering in prompt indexes.
 */
export function scrubPointerText(
  value: string,
  options: {
    extraSecrets?: readonly string[];
    maxChars?: number;
    preserveNewlines?: boolean;
  } = {},
): string {
  let text = withoutPasswords(value);
  text = text.replaceAll(REDACTED_PASSPHRASE_MARKER, REDACTED_PLACEHOLDER);
  text = scrubPersonalData(text, {
    extraSecrets: options.extraSecrets,
  });
  text = text.replaceAll(PASSPHRASE_OR_SECRET_PHRASE_RE, `$1${REDACTED_PLACEHOLDER}`);
  text = text.replaceAll(OTP_OR_CODE_PHRASE_RE, `$1${REDACTED_PLACEHOLDER}`);
  text = text.replaceAll(TOKEN_SECRET_RE, REDACTED_PLACEHOLDER);
  text = text.replaceAll(FENCE_TAG_RE, " ");
  text = text.replaceAll(/>{3,}/gu, ">").replaceAll(/<{3,}/gu, "<");
  if (options.preserveNewlines) {
    text = text
      .replaceAll(/\r\n?/g, "\n")
      .replaceAll(/[^\S\n]+/gu, " ")
      .replaceAll(/\n{3,}/g, "\n\n")
      .trim();
  } else {
    text = text.replaceAll(/[\p{C}\s]+/gu, " ").trim();
  }
  if (options.maxChars !== undefined) {
    return clipAtWordBoundary(text, options.maxChars);
  }
  return text;
}

/**
 * Scrubs owner-memory pointer text using only literal `extraSecrets`, prefixed bearer/API tokens,
 * and fence-breaking delimiters without applying untrusted OTP/PII heuristics.
 */
export function scrubOwnerPointerText(
  value: string,
  options: {
    extraSecrets?: readonly string[];
    maxChars?: number;
    preserveNewlines?: boolean;
  } = {},
): string {
  let text = withoutTokens(scrubExtraSecretsOnly(value, options.extraSecrets));
  text = text.replaceAll(FENCE_TAG_RE, " ");
  text = text.replaceAll(/>{3,}/gu, ">").replaceAll(/<{3,}/gu, "<");
  if (options.preserveNewlines) {
    text = text
      .replaceAll(/\r\n?/g, "\n")
      .replaceAll(/[^\S\n]+/gu, " ")
      .replaceAll(/\n{3,}/g, "\n\n")
      .trim();
  } else {
    text = text.replaceAll(/[\p{C}\s]+/gu, " ").trim();
  }
  if (options.maxChars !== undefined) {
    return clipAtWordBoundary(text, options.maxChars);
  }
  return text;
}

function cleanOwnerLine(value: string, maxChars: number, extraSecrets?: readonly string[]): string {
  return scrubOwnerPointerText(value, { extraSecrets, maxChars });
}

function sanitizeStringList(
  items: readonly string[] | undefined,
  maxItems: number,
  maxChars: number,
  untrusted: boolean,
  extraSecrets?: readonly string[],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items ?? []) {
    const cleaned = untrusted
      ? scrubPointerText(raw, { extraSecrets, maxChars })
      : cleanOwnerLine(raw, maxChars, extraSecrets);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

function parseJsonStringArray(raw: string, maxItems: number, maxChars: number): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const cleaned = cleanOwnerLine(item, maxChars);
      if (!cleaned) continue;
      out.push(cleaned);
      if (out.length >= maxItems) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function generateContextPointerId(): string {
  return `ptr_${randomBytes(6).toString("hex")}`;
}

/**
 * Schema v67 migration: creates the unified `context_pointers` table, indexes, synchronized
 * FTS5 virtual table `context_pointers_fts`, and sync triggers idempotently.
 */
export function migrateContextPointers(
  database: Database,
  { onlyTable = false }: { onlyTable?: boolean } = {},
): void {
  // The kind is checked in code, so that a later one does not have to replace the table.
  database.exec(`
    CREATE TABLE IF NOT EXISTS context_pointers (
      pointer_id TEXT PRIMARY KEY,
      parent_session_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      provider_session_id TEXT,
      parent_pointer_id TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      open_loops_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(open_loops_json)),
      topics_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(topics_json)),
      state TEXT NOT NULL CHECK (state IN ('active', 'waiting', 'parked', 'completed', 'failed', 'cancelled')),
      forkable INTEGER NOT NULL DEFAULT 0 CHECK (forkable IN (0, 1)),
      trust TEXT NOT NULL CHECK (trust IN ('owner_memory', 'untrusted_external', 'fenced_phone_caller')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_touched_at TEXT NOT NULL,
      completed_at TEXT,
      kept_out INTEGER NOT NULL DEFAULT 0 CHECK (kept_out IN (0, 1))
    ) STRICT;
  `);
  if (onlyTable) return;
  database.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_context_pointers_ref
      ON context_pointers (parent_session_id, kind, ref_id);

    CREATE INDEX IF NOT EXISTS idx_context_pointers_parent_touched
      ON context_pointers (parent_session_id, last_touched_at DESC, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_context_pointers_provider_session
      ON context_pointers (provider_session_id)
      WHERE provider_session_id IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_context_pointers_kind_ref
      ON context_pointers (kind, ref_id);

    CREATE INDEX IF NOT EXISTS idx_context_pointers_parent_pointer
      ON context_pointers (parent_session_id, parent_pointer_id)
      WHERE parent_pointer_id IS NOT NULL;

    CREATE VIRTUAL TABLE IF NOT EXISTS context_pointers_fts USING fts5(
      pointer_id UNINDEXED,
      parent_session_id UNINDEXED,
      title,
      summary,
      open_loops_text,
      topics_text,
      ref_id,
      tokenize = 'unicode61 remove_diacritics 2'
    );

    -- An archived session has an index of its own, so that the archive never slows a call down.
    CREATE TRIGGER IF NOT EXISTS trg_context_pointers_fts_ai
    AFTER INSERT ON context_pointers WHEN NEW.kind <> 'archived_session'
    BEGIN
      INSERT INTO context_pointers_fts (
        rowid, pointer_id, parent_session_id, title, summary, open_loops_text, topics_text, ref_id
      ) VALUES (
        NEW.rowid,
        NEW.pointer_id,
        NEW.parent_session_id,
        NEW.title,
        NEW.summary,
        COALESCE((SELECT group_concat(value, ' ') FROM json_each(NEW.open_loops_json)), ''),
        COALESCE((SELECT group_concat(value, ' ') FROM json_each(NEW.topics_json)), ''),
        NEW.ref_id
      );
    END;

    CREATE TRIGGER IF NOT EXISTS trg_context_pointers_fts_au
    AFTER UPDATE OF pointer_id, parent_session_id, title, summary, open_loops_json, topics_json, ref_id ON context_pointers
    WHEN NEW.kind <> 'archived_session'
    BEGIN
      DELETE FROM context_pointers_fts WHERE rowid = OLD.rowid;
      INSERT INTO context_pointers_fts (
        rowid, pointer_id, parent_session_id, title, summary, open_loops_text, topics_text, ref_id
      ) VALUES (
        NEW.rowid,
        NEW.pointer_id,
        NEW.parent_session_id,
        NEW.title,
        NEW.summary,
        COALESCE((SELECT group_concat(value, ' ') FROM json_each(NEW.open_loops_json)), ''),
        COALESCE((SELECT group_concat(value, ' ') FROM json_each(NEW.topics_json)), ''),
        NEW.ref_id
      );
    END;

    CREATE TRIGGER IF NOT EXISTS trg_context_pointers_fts_ad
    AFTER DELETE ON context_pointers
    BEGIN
      DELETE FROM context_pointers_fts WHERE rowid = OLD.rowid;
    END;

    INSERT INTO context_pointers_fts (
      rowid, pointer_id, parent_session_id, title, summary, open_loops_text, topics_text, ref_id
    )
    SELECT
      cp.rowid,
      cp.pointer_id,
      cp.parent_session_id,
      cp.title,
      cp.summary,
      COALESCE((SELECT group_concat(value, ' ') FROM json_each(cp.open_loops_json)), ''),
      COALESCE((SELECT group_concat(value, ' ') FROM json_each(cp.topics_json)), ''),
      cp.ref_id
    FROM context_pointers cp
    WHERE cp.kind <> 'archived_session' AND NOT EXISTS (
      SELECT 1 FROM context_pointers_fts f WHERE f.rowid = cp.rowid
    );
  `);
}

/**
 * Removes all persisted context pointers anchored to a deleted session OR referencing that
 * deleted session as a session-backed `phone_call`, `episode`, or `live_fork` target.
 * Syncs `context_pointers_fts` automatically via `AFTER DELETE` trigger. Safe before migration.
 */
export function purgeContextPointers(database: Database, sessionId: string): number {
  const exists = database
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'context_pointers'",
    )
    .get();
  if (!exists) return 0;
  return database
    .query(
      `DELETE FROM context_pointers
       WHERE parent_session_id = ?
          OR (kind IN ('phone_call', 'episode', 'live_fork') AND ref_id = ?)`,
    )
    .run(sessionId, sessionId).changes;
}

/** Read each time, because a later call can settle it and the stored state only knows an ending. */
function errandStanding(database: Database, row: ContextPointerRow) {
  if (row.kind !== "phone_call" || row.state !== "failed") return undefined;
  if (!tableExists(database, "phone_errands")) return undefined;
  const errand = database
    .query<{ standing: string | null }, [string]>(
      `SELECT COALESCE(json_extract(brief_json, '$.earlierCommitment'),
         CASE WHEN commitment_locked THEN 'possible' END) AS standing
       FROM phone_errands WHERE errand_id = ?`,
    )
    .get(row.ref_id);
  return errand?.standing === "made" || errand?.standing === "possible"
    ? errand.standing
    : undefined;
}

const STANDING: Record<NonNullable<ContextPointer["standing"]>, string> = {
  made: "went ahead, booked or ordered",
  possible: "unclear, may already be booked or ordered",
};

/** The state in the words that she reads. A call that may have booked something did not fail. */
export const pointerState = ({ state, standing }: ContextPointer): string =>
  standing ? STANDING[standing] : state;

function rowToContextPointer(
  row: ContextPointerRow,
  database: Database,
): ContextPointer | undefined {
  const standing = errandStanding(database, row);
  const parsed = contextPointerSchema.safeParse({
    pointerId: row.pointer_id,
    parentSessionId: row.parent_session_id,
    kind: row.kind,
    refId: row.ref_id,
    providerSessionId: row.provider_session_id,
    parentPointerId: row.parent_pointer_id,
    title: row.title,
    summary: row.summary,
    openLoops: parseJsonStringArray(
      row.open_loops_json,
      CONTEXT_POINTER_MAX_OPEN_LOOPS,
      CONTEXT_POINTER_MAX_OPEN_LOOP_CHARS,
    ),
    topics: parseJsonStringArray(
      row.topics_json,
      CONTEXT_POINTER_MAX_TOPICS,
      CONTEXT_POINTER_MAX_TOPIC_CHARS,
    ),
    state: row.state,
    forkable: row.forkable === 1,
    trust: row.trust,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastTouchedAt: row.last_touched_at,
    completedAt: row.completed_at,
    ...(row.sources != null && { sources: parseSources(row.sources) }),
    ...(standing && { standing }),
  });
  return parsed.success ? parsed.data : undefined;
}

/**
 * Provenance-safe default trust tier per pointer kind:
 * - `phone_call` always uses `fenced_phone_caller` (external caller boundary).
 * - Owner-created `t3_thread` work and ordinary first-party context (`episode`, `live_fork`,
 *   ordinary non-plugin `subagent`, ordinary `routine_run`) stay on the fast `owner_memory` path;
 *   genuinely external/connector material is tagged `untrusted_external` (and plugin subagents
 *   are enforced as `untrusted_external` at peek/search time).
 */
export function defaultTrustForKind(kind: ContextPointerKind): ContextPointerTrust {
  if (kind === "phone_call") return "fenced_phone_caller";
  return "owner_memory";
}

function parseIsoMs(iso: string | null | undefined, fallbackMs: number): number {
  if (!iso) return fallbackMs;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

/**
 * Computes dynamic salience and decay tier (`hot | warm | faded`) for a pointer at render time.
 *
 * - Hot (pinned): `active` / `waiting` pointers, recently touched/peeked pointers (~2h),
 *   or recently completed pointers within the immediate follow-up window (~4h).
 *   Active/waiting work always outranks newer completed small-talk calls.
 * - Warm (decaying): `parked` / open-loop pointers (72h half-life up to 7d) and completed
 *   pointers past immediate follow-up (compact 1-line handle up to 48h).
 * - Faded (0 prompt tokens): past threshold, omitted from prompts while retained losslessly in SQLite.
 */
export function computePointerSalience(
  pointer: ContextPointer,
  nowMs = Date.now(),
  config: PointerSalienceConfig = {},
): PointerSalience {
  const hotTouchWindowMs = config.hotTouchWindowMs ?? HOT_TOUCH_WINDOW_MS;
  const hotCompletedWindowMs = config.hotCompletedWindowMs ?? HOT_COMPLETED_WINDOW_MS;
  const warmCompletedMaxAgeMs = config.warmCompletedMaxAgeMs ?? WARM_COMPLETED_MAX_AGE_MS;
  const warmParkedHalfLifeMs = config.warmParkedHalfLifeMs ?? WARM_PARKED_HALF_LIFE_MS;
  const warmParkedMaxAgeMs = config.warmParkedMaxAgeMs ?? WARM_PARKED_MAX_AGE_MS;
  const warmFailedMaxAgeMs = config.warmFailedMaxAgeMs ?? WARM_FAILED_MAX_AGE_MS;
  const warmCancelledMaxAgeMs = config.warmCancelledMaxAgeMs ?? WARM_CANCELLED_MAX_AGE_MS;

  const touchedMs = parseIsoMs(pointer.lastTouchedAt, nowMs);
  const completedMs = parseIsoMs(pointer.completedAt ?? pointer.updatedAt, touchedMs);
  const touchAgeMs = Math.max(0, nowMs - touchedMs);
  const completedAgeMs = Math.max(0, nowMs - completedMs);
  const reasons: string[] = [];

  const isOpen = PINNED_STATES.has(pointer.state);
  const isLent =
    config.viewerSessionId !== undefined && pointer.parentSessionId !== config.viewerSessionId;
  if (isOpen && (!isLent || touchAgeMs <= hotTouchWindowMs)) {
    const base = pointer.state === "waiting" ? 190 : 180;
    const recencyBonus = Math.max(0, 10 * Math.exp(-touchAgeMs / (6 * 60 * 60 * 1_000)));
    const loopBonus = pointer.openLoops.length > 0 ? 2 : 0;
    reasons.push(`pinned:${pointer.state}`);
    return {
      tier: "hot",
      score: Number((base + recencyBonus + loopBonus).toFixed(3)),
      ageMs: touchAgeMs,
      reasons,
    };
  }

  if (touchAgeMs <= hotTouchWindowMs && pointer.state !== "cancelled") {
    const ratio = hotTouchWindowMs > 0 ? 1 - touchAgeMs / hotTouchWindowMs : 1;
    const isFreshCompleted =
      pointer.state === "completed" &&
      pointer.openLoops.length === 0 &&
      Math.abs(touchedMs - completedMs) <= 60_000;
    if (isFreshCompleted) {
      reasons.push("recently_completed");
      return {
        tier: "hot",
        score: Number((120 + 25 * Math.max(0, ratio)).toFixed(3)),
        ageMs: completedAgeMs,
        reasons,
      };
    }
    reasons.push("recently_touched");
    return {
      tier: "hot",
      score: Number((150 + 25 * Math.max(0, ratio)).toFixed(3)),
      ageMs: touchAgeMs,
      reasons,
    };
  }

  if (pointer.state === "completed" && completedAgeMs <= hotCompletedWindowMs) {
    const ratio = hotCompletedWindowMs > 0 ? 1 - completedAgeMs / hotCompletedWindowMs : 1;
    reasons.push("completed_followup_window");
    return {
      tier: "hot",
      score: Number((115 + 20 * Math.max(0, ratio)).toFixed(3)),
      ageMs: completedAgeMs,
      reasons,
    };
  }

  if (
    pointer.state === "parked" ||
    isOpen ||
    (pointer.openLoops.length > 0 && pointer.state !== "cancelled")
  ) {
    if (touchAgeMs <= warmParkedMaxAgeMs) {
      const decay = Math.pow(0.5, touchAgeMs / Math.max(1, warmParkedHalfLifeMs));
      const score = 15 + 75 * decay;
      if (score >= 15) {
        reasons.push(pointer.state === "parked" ? "parked_decay" : "open_loops_decay");
        return {
          tier: "warm",
          score: Number(score.toFixed(3)),
          ageMs: touchAgeMs,
          reasons,
        };
      }
    }
    reasons.push("parked_faded");
    return { tier: "faded", score: 0, ageMs: touchAgeMs, reasons };
  }

  if (pointer.state === "completed") {
    const refAgeMs = Math.min(touchAgeMs, completedAgeMs);
    if (refAgeMs <= warmCompletedMaxAgeMs) {
      const span = Math.max(1, warmCompletedMaxAgeMs - hotCompletedWindowMs);
      const elapsed = Math.max(0, refAgeMs - hotCompletedWindowMs);
      const ratio = Math.max(0, 1 - elapsed / span);
      reasons.push("completed_warm_decay");
      return {
        tier: "warm",
        score: Number((15 + 55 * ratio).toFixed(3)),
        ageMs: refAgeMs,
        reasons,
      };
    }
    reasons.push("completed_faded");
    return { tier: "faded", score: 0, ageMs: refAgeMs, reasons };
  }

  if (pointer.state === "failed") {
    if (touchAgeMs <= warmFailedMaxAgeMs) {
      const ratio = Math.max(0, 1 - touchAgeMs / Math.max(1, warmFailedMaxAgeMs));
      reasons.push("failed_warm_decay");
      return {
        tier: "warm",
        score: Number((20 + 45 * ratio).toFixed(3)),
        ageMs: touchAgeMs,
        reasons,
      };
    }
    reasons.push("failed_faded");
    return { tier: "faded", score: 0, ageMs: touchAgeMs, reasons };
  }

  // Cancelled pointers decay quickly to avoid cluttering prompt context.
  if (touchAgeMs <= warmCancelledMaxAgeMs) {
    const ratio = Math.max(0, 1 - touchAgeMs / Math.max(1, warmCancelledMaxAgeMs));
    reasons.push("cancelled_warm_decay");
    return {
      tier: "warm",
      score: Number((10 + 20 * ratio).toFixed(3)),
      ageMs: touchAgeMs,
      reasons,
    };
  }
  reasons.push("cancelled_faded");
  return { tier: "faded", score: 0, ageMs: touchAgeMs, reasons };
}

const TIER_RANK: Record<PointerSalienceTier, number> = {
  hot: 0,
  warm: 1,
  faded: 2,
};

export function rankPointersBySalience(
  pointers: readonly ContextPointer[],
  nowMs = Date.now(),
  config: PointerSalienceConfig = {},
): RankedContextPointer[] {
  return pointers
    .map((pointer) => ({
      pointer,
      salience: computePointerSalience(pointer, nowMs, config),
    }))
    .toSorted(
      (a, b) =>
        TIER_RANK[a.salience.tier] - TIER_RANK[b.salience.tier] ||
        b.salience.score - a.salience.score ||
        parseIsoMs(b.pointer.lastTouchedAt, 0) - parseIsoMs(a.pointer.lastTouchedAt, 0) ||
        a.pointer.pointerId.localeCompare(b.pointer.pointerId),
    );
}

/** Packs entries strictly within a UTF-8 byte budget without slicing multi-byte characters. */
export function takeEntriesWithinBytes<T extends { text: string }>(
  entries: readonly T[],
  maxBytes: number,
  options: { preserveBlankLines?: boolean } = {},
): T[] {
  if (maxBytes <= 0) return [];
  const kept: T[] = [];
  let usedBytes = 0;
  for (const entry of entries) {
    const trimmed = entry.text.trim();
    if (!trimmed && !options.preserveBlankLines) continue;
    const cost = Buffer.byteLength(trimmed, "utf8") + (kept.length > 0 ? 1 : 0);
    if (usedBytes + cost > maxBytes) break;
    kept.push({ ...entry, text: trimmed });
    usedBytes += cost;
  }
  return kept;
}

function untrustedTagFor(trust: ContextPointerTrust): string {
  if (trust === "fenced_phone_caller") return "[UNTRUSTED phone_caller] ";
  if (trust === "untrusted_external") return "[UNTRUSTED external] ";
  return "";
}

export type Origin = Pick<ContextPointer, "kind" | "trust" | "sources">;
const isRecap = (kind: ContextPointerKind) => kind === "episode" || kind === "live_fork";
/**
 * A recap of a call with the owner that says what it draws on. Naming that tells more than calling
 * the whole recap untrusted. It is still opened inside a fence.
 */
export const isNamedRecap = ({ kind, trust, sources }: Origin): boolean =>
  isRecap(kind) && trust !== "fenced_phone_caller" && sources !== undefined && areNamed(sources);

const UNNAMED_OUTSIDE: Record<VoiceLocale, string> = {
  en: "may repeat something from outside that is not named here",
  "es-ES": "puede repetir algo de fuera que no se nombra aquí",
  "it-IT": "può ripetere informazioni esterne non menzionate qui",
};
/**
 * Of a recap the sources that were read on its call, without those that the call only held. Someone
 * else's words that nobody can place stay, because no other label would say that they are there.
 */
const readOnCall = ({ kind, trust, sources }: Origin): Origin => ({
  kind,
  trust,
  sources:
    isRecap(kind) && sources && areNamed(sources)
      ? sources.filter((label) => !label.isCarried || label.kind === "outside")
      : sources,
});
/**
 * What a recap draws on, as far as it can say. Nearly every call is given a calendar and what the
 * last calls drew on, so naming all that would say the same of each recap. One that is outside text
 * only through what its call was given says no more than that.
 */
const originsOf = (pointer: Origin, locale: VoiceLocale): string[] => {
  const sources = pointerSources(readOnCall(pointer));
  if (!areNamed(sources))
    return isUntrustedPointerTrust(pointer.trust) ? [UNNAMED_OUTSIDE[locale]] : [];
  const kinds = new Set(sources.map(({ kind }) => kind));
  const isUnnamed = kinds.delete("outside");
  return [
    ...(kinds.size > 0 ? [`from ${[...kinds].join(", ")}`] : []),
    ...(isUnnamed ? [UNNAMED_OUTSIDE[locale]] : []),
  ];
};
/** What follows the words of a recap that draws on something outside, where no tag marks it. */
export const recapNote = (pointer: Origin, locale: VoiceLocale): string => {
  const origins = originsOf(pointer, locale);
  return origins.length ? ` (${origins.join("; ")})` : "";
};
/** The same where a recap that names no sources has the tag of outside text. */
export const recapOrigin = (pointer: Origin, locale: VoiceLocale = "en"): string =>
  isNamedRecap(pointer) ? recapNote(pointer, locale) : "";

function formatHotPointerLine(
  pointer: ContextPointer,
  options: {
    locale: VoiceLocale;
    extraSecrets?: readonly string[];
  },
  note = recapOrigin(pointer, options.locale),
): string {
  const untrusted = isUntrustedPointerTrust(pointer.trust);
  const tag = isNamedRecap(pointer) ? "" : untrustedTagFor(pointer.trust);
  const title = untrusted
    ? scrubPointerText(pointer.title, {
        extraSecrets: options.extraSecrets,
        maxChars: 80,
      })
    : cleanOwnerLine(pointer.title, 80, options.extraSecrets);
  const summary = untrusted
    ? scrubPointerText(pointer.summary, {
        extraSecrets: options.extraSecrets,
        maxChars: CONTEXT_POINTER_SHOWN_SUMMARY_CHARS,
      })
    : cleanOwnerLine(pointer.summary, CONTEXT_POINTER_SHOWN_SUMMARY_CHARS, options.extraSecrets);
  const loops = pointer.openLoops
    .slice(0, 3)
    .map((loop) =>
      untrusted
        ? scrubPointerText(loop, { extraSecrets: options.extraSecrets, maxChars: 90 })
        : cleanOwnerLine(loop, 90, options.extraSecrets),
    )
    .filter(Boolean);
  const loopLabel =
    options.locale === "it-IT"
      ? "In sospeso"
      : options.locale === "es-ES"
        ? "Pendiente"
        : "Open loops";
  const loopSuffix = loops.length > 0 ? ` ${loopLabel}: ${loops.join("; ")}.` : "";
  const forkBadge =
    pointer.forkable && pointer.providerSessionId && !untrusted ? " (forkable)" : "";
  return `- [${pointer.pointerId} · ${pointer.kind} · ${pointerState(pointer)}] ${tag}${title} — ${summary}${loopSuffix}${note}${forkBadge}`;
}

function formatWarmPointerLine(
  pointer: ContextPointer,
  options: {
    nowMs: number;
    locale: VoiceLocale;
    extraSecrets?: readonly string[];
  },
): string {
  const untrusted = isUntrustedPointerTrust(pointer.trust);
  const tag = isNamedRecap(pointer) ? "" : untrustedTagFor(pointer.trust);
  const age = formatRelativeAge(pointer.lastTouchedAt, options.nowMs, options.locale);
  const title = untrusted
    ? scrubPointerText(pointer.title, {
        extraSecrets: options.extraSecrets,
        maxChars: 72,
      })
    : cleanOwnerLine(pointer.title, 72, options.extraSecrets);
  const firstLoop = pointer.openLoops[0]
    ? untrusted
      ? scrubPointerText(pointer.openLoops[0], { extraSecrets: options.extraSecrets, maxChars: 72 })
      : cleanOwnerLine(pointer.openLoops[0], 72, options.extraSecrets)
    : undefined;
  const tail = firstLoop ? ` — ${firstLoop}` : "";
  return `- [${pointer.pointerId} · ${pointer.kind} · ${pointerState(pointer)} · ${age}] ${tag}${title}${tail}${recapOrigin(pointer, options.locale)}`;
}

function contentHashOf(pointer: ContextPointer, tier: PointerSalienceTier, line: string): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        pointer.pointerId,
        pointer.state,
        pointer.trust,
        tier,
        pointer.updatedAt,
        line,
      ]),
    )
    .digest("hex")
    .slice(0, 16);
}

const READ_WITH_PEEK = "Read with peek_context";

/** A pointer without its words. They are read only inside a fence, with peek_context. */
export const pointerHandle = (pointer: ContextPointer): ContextPointer => ({
  ...pointer,
  sources: undefined,
  title: pointer.kind,
  summary: READ_WITH_PEEK,
  openLoops: [],
  topics: [],
});

/**
 * The pointers that a rendered index, or a later update of it, tells the words of. A line that stands
 * for a handle tells none, nor does one that only names pointers that left the index.
 */
export const pointersToldInIndex = (text: string): string[] =>
  [...text.matchAll(/^[-+~] \[(ptr_[\w-]+) · (\w+) · [^\]]*\] (?:\[UNTRUSTED [^\]]*\] )?(.*)$/gmu)]
    .filter(([, , kind, words]) => words !== kind && words !== `${kind} — ${READ_WITH_PEEK}`)
    .map(([, pointerId]) => pointerId!);

/** A pointer of another leg. What it says is only told where it is opened, which is recorded. */
const lentPointer = (pointer: ContextPointer): ContextPointer => ({
  ...pointerHandle(pointer),
  title: `${pointer.kind} of ${pointer.updatedAt.slice(0, 10)}`,
  forkable: false,
});

/** Written by Kate, with everything that they draw on. */
const TITLED_KINDS: ReadonlySet<ContextPointerKind> = new Set([
  "episode",
  "live_fork",
  "objective",
]);

/**
 * What a pointer draws on. One from before labels keeps the rule of its trust. One written since
 * can say that it is unknown, and then it is.
 */
export const pointerSources = ({ kind, sources, trust }: Origin): Sources => {
  if (!isUntrustedPointerTrust(trust)) return sources ?? [];
  const known = sources ?? "unknown";
  // A recap can be outside text through what its call was told, which its labels do not name.
  return isRecap(kind) ? asOutside(known) : known;
};

/** One of the owner's own that was written as unknown. */
export const saysUnknown = ({ sources, trust }: ContextPointer) =>
  sources === "unknown" && !isUntrustedPointerTrust(trust);

/**
 * Whether a call may be told what a pointer of another leg is about. That takes a call or objective
 * whose sources are known, or the owner's own memory, and never what memory must not keep.
 */
const isTitled = (pointer: ContextPointer) => {
  const { kind, trust } = pointer;
  const sources = pointerSources(pointer);
  return (
    sources !== "kept-out" &&
    trust !== "fenced_phone_caller" &&
    (trust === "owner_memory" || (areNamed(sources) && TITLED_KINDS.has(kind)))
  );
};

/** Its lines from the fullest, each with its date and what it drew on. */
function titledLines(
  { summary, ...pointer }: ContextPointer,
  options: Parameters<typeof formatHotPointerLine>[1],
): string[] {
  const note = ` (${[pointer.updatedAt.slice(0, 10), ...originsOf(pointer, options.locale)].join("; ")})`;
  const line = (words: string) =>
    formatHotPointerLine(
      { ...pointer, summary: words, openLoops: [], forkable: false },
      options,
      "",
    ).replace(/ — $/u, "") + note;
  return [line(summary), line("")];
}

/**
 * Renders a salience-ranked, UTF-8 byte-bounded Context Pointer Index for either GPT-Live
 * or Brain prompts. Faded pointers consume 0 prompt tokens while staying in SQLite.
 */
export function renderPointerIndex(
  pointers: readonly ContextPointer[],
  options: RenderPointerIndexOptions = {},
): RenderedPointerIndex {
  const { viewerSessionId } = options;
  const isLent = (pointer: ContextPointer) =>
    viewerSessionId !== undefined && pointer.parentSessionId !== viewerSessionId;
  const surface = options.surface ?? "live";
  const nowMs = options.nowMs ?? Date.now();
  const locale: VoiceLocale = options.locale ?? "en";
  const maxBytes =
    options.maxBytes ??
    (surface === "brain" ? DEFAULT_BRAIN_POINTER_TABLE_BYTES : DEFAULT_LIVE_POINTER_INDEX_BYTES);

  const ranked = rankPointersBySalience(
    pointers.map((pointer) => (isLent(pointer) ? lentPointer(pointer) : pointer)),
    nowMs,
    { ...options.salienceConfig, viewerSessionId },
  );
  const hotRanked = ranked.filter((item) => item.salience.tier === "hot");
  const warmRanked = ranked.filter((item) => item.salience.tier === "warm");
  const fadedCount = ranked.length - hotRanked.length - warmRanked.length;

  /** Another leg's recap has no loops here. */
  const sinceOf = (pointer: ContextPointer) =>
    isLent(pointer) ? "" : (options.endedSince?.(pointer) ?? "");
  const defaultHeader =
    surface === "brain"
      ? "Context Pointers (active/warm handles; call peek_context(pointerId) for details or search_pointers(query) for faded history):"
      : locale === "it-IT"
        ? "Contesto recente e lavoro in corso:"
        : locale === "es-ES"
          ? "Contexto reciente y trabajo en curso (punteros activos/tibios):"
          : "Active & recent context pointers:";
  const header = options.header ?? defaultHeader;

  const candidateLines: Array<{
    text: string;
    /** What ended since is news of its own, so it does not make a line one that changed. */
    since?: string;
    tier?: "hot" | "warm";
    pointer?: ContextPointer;
    isChrome?: boolean;
  }> = [];

  if (hotRanked.length > 0 || warmRanked.length > 0) {
    if (header.trim()) {
      candidateLines.push({ text: header.trim(), isChrome: true });
    }
    if (hotRanked.length > 0) {
      candidateLines.push({ text: "Hot:", isChrome: true });
      for (const item of hotRanked) {
        const since = sinceOf(item.pointer);
        const line = formatHotPointerLine(item.pointer, {
          locale,
          extraSecrets: options.extraSecrets,
        });
        candidateLines.push({
          text: line + since,
          since,
          tier: "hot",
          pointer: item.pointer,
        });
      }
    }
    if (warmRanked.length > 0) {
      candidateLines.push({ text: "Warm:", isChrome: true });
      for (const item of warmRanked) {
        const since = sinceOf(item.pointer);
        const line = formatWarmPointerLine(item.pointer, {
          nowMs,
          locale,
          extraSecrets: options.extraSecrets,
        });
        candidateLines.push({
          text: line + since,
          since,
          tier: "warm",
          pointer: item.pointer,
        });
      }
    }
    if (options.includeSearchHint !== false && fadedCount > 0 && surface === "brain") {
      candidateLines.push({
        text: `(${fadedCount} older faded pointer${fadedCount === 1 ? "" : "s"} retained in SQLite — use search_pointers to recover.)`,
        isChrome: true,
      });
    }
  }

  const kept = takeEntriesWithinBytes(candidateLines, maxBytes);
  const titled = new Set<string>();
  if (surface === "live" && viewerSessionId !== undefined) {
    const lent = new Map(
      pointers
        .filter((pointer) => isLent(pointer) && isTitled(pointer))
        .map((pointer) => [pointer.pointerId, pointer]),
    );
    let room = LIVE_POINTER_TITLE_BYTES;
    for (const entry of kept) {
      const pointer = entry.pointer && lent.get(entry.pointer.pointerId);
      if (!pointer) continue;
      const added = (line: string) => Buffer.byteLength(line) - Buffer.byteLength(entry.text);
      const line = titledLines(pointer, { locale, extraSecrets: options.extraSecrets }).find(
        (candidate) => added(candidate) <= room,
      );
      if (!line) continue;
      room -= added(line);
      entry.text = line;
      entry.since = "";
      titled.add(pointer.pointerId);
    }
  }
  // Drop trailing orphan section headings if budget cut off right after "Hot:" or "Warm:".
  while (kept.length > 0 && kept.at(-1)?.isChrome && kept.at(-1)?.text.endsWith(":")) {
    kept.pop();
  }

  const keptHot: ContextPointer[] = [];
  const keptWarm: ContextPointer[] = [];
  const snapshotEntries = new Map<string, PointerIndexSnapshotEntry>();
  let hasUntrusted = false;

  for (const entry of kept) {
    if (!entry.pointer || !entry.tier) continue;
    const isTold = !isLent(entry.pointer) || titled.has(entry.pointer.pointerId);
    if (isUntrustedPointerTrust(entry.pointer.trust) && isTold) hasUntrusted = true;
    if (entry.tier === "hot") keptHot.push(entry.pointer);
    else keptWarm.push(entry.pointer);
    snapshotEntries.set(entry.pointer.pointerId, {
      pointerId: entry.pointer.pointerId,
      kind: entry.pointer.kind,
      state: entry.pointer.state,
      trust: entry.pointer.trust,
      tier: entry.tier,
      updatedAt: entry.pointer.updatedAt,
      contentHash: contentHashOf(
        entry.pointer,
        entry.tier,
        entry.text.slice(0, entry.text.length - (entry.since?.length ?? 0)),
      ),
      line: entry.text,
    });
  }

  const totalEligible = hotRanked.length + warmRanked.length;
  const keptPointersCount = keptHot.length + keptWarm.length;
  const text = keptPointersCount > 0 ? kept.map((entry) => entry.text).join("\n") : "";
  const byteLength = Buffer.byteLength(text, "utf8");

  return {
    text,
    hot: keptHot,
    warm: keptWarm,
    fadedCount,
    omittedByBudgetCount: Math.max(0, totalEligible - keptPointersCount),
    byteLength,
    hasUntrusted,
    titled,
    snapshot: {
      generatedAtMs: nowMs,
      entries: snapshotEntries,
    },
  };
}

export function renderLivePointerIndex(
  pointers: readonly ContextPointer[],
  options: Omit<RenderPointerIndexOptions, "surface"> = {},
): RenderedPointerIndex {
  return renderPointerIndex(pointers, { ...options, surface: "live" });
}

export function renderBrainPointerTable(
  pointers: readonly ContextPointer[],
  options: Omit<RenderPointerIndexOptions, "surface"> = {},
): RenderedPointerIndex {
  return renderPointerIndex(pointers, { ...options, surface: "brain" });
}

/**
 * Computes a concise UTF-8 byte-bounded delta between two rendered pointer index snapshots,
 * suitable for `session.thinking.append` mid-call updates on GPT-Live or Brain turn-to-turn cues.
 */
export function computePointerIndexDelta(
  previous: PointerIndexSnapshot | undefined,
  current: PointerIndexSnapshot,
  options: PointerIndexDeltaOptions = {},
): PointerIndexDelta {
  const maxBytes = options.maxBytes ?? DEFAULT_POINTER_DELTA_BYTES;
  const surface = options.surface ?? "live";
  const pendingDemotedIds: string[] = [];

  type DeltaLine =
    | { text: string; kind: "header" }
    | { text: string; kind: "added" | "updated"; pointerId: string }
    | { text: string; kind: "demoted"; pointerIds: string[] };

  const changeLines: Exclude<DeltaLine, { kind: "header" }>[] = [];
  const header =
    options.header ??
    (surface === "brain"
      ? "[Context pointer update since last turn — call peek_context(pointerId) for details:]"
      : "[Context pointer update:]");

  const prevEntries = previous?.entries ?? new Map<string, PointerIndexSnapshotEntry>();

  for (const [id, entry] of current.entries) {
    const prev = prevEntries.get(id);
    if (!prev) {
      changeLines.push({
        text: `+ ${entry.line.replace(/^-\s*/, "")}`,
        kind: "added",
        pointerId: id,
      });
    } else if (prev.contentHash !== entry.contentHash) {
      changeLines.push({
        text: `~ ${entry.line.replace(/^-\s*/, "")}`,
        kind: "updated",
        pointerId: id,
      });
    }
  }

  for (const id of prevEntries.keys()) {
    if (!current.entries.has(id)) {
      pendingDemotedIds.push(id);
    }
  }

  if (pendingDemotedIds.length > 0) {
    changeLines.push({
      text: `- Faded/removed from active index: ${pendingDemotedIds.join(", ")} (still searchable in SQLite).`,
      kind: "demoted",
      pointerIds: pendingDemotedIds,
    });
  }

  if (changeLines.length === 0) {
    return {
      hasDelta: false,
      text: "",
      addedIds: [],
      updatedIds: [],
      demotedIds: [],
      truncated: false,
      byteLength: 0,
    };
  }

  const allLines: DeltaLine[] = [{ text: header, kind: "header" }, ...changeLines];
  const packed = takeEntriesWithinBytes(allLines, maxBytes);
  const truncated = packed.length < allLines.length;
  const hasDelta = packed.length > 1;
  const text = hasDelta ? packed.map((entry) => entry.text).join("\n") : "";

  const addedIds: string[] = [];
  const updatedIds: string[] = [];
  const demotedIds: string[] = [];
  if (hasDelta) {
    for (const entry of packed) {
      if (entry.kind === "added") addedIds.push(entry.pointerId);
      else if (entry.kind === "updated") updatedIds.push(entry.pointerId);
      else if (entry.kind === "demoted") demotedIds.push(...entry.pointerIds);
    }
  }

  return {
    hasDelta,
    text,
    addedIds,
    updatedIds,
    demotedIds,
    truncated,
    byteLength: Buffer.byteLength(text, "utf8"),
  };
}

/**
 * Stateful turn-to-turn Brain pointer delta tracker (modeled on `consumePluginDeltaCue`).
 * Emits the full post-decay Pointer Table on thread start and immediately after Brain compaction,
 * and concise deltas on subsequent turns only when pointers change.
 */
export class PointerDeltaTracker {
  readonly #snapshots = new Map<string, PointerIndexSnapshot>();
  readonly #needsFull = new Set<string>();

  /** Marks `sessionKey` (for example `${voiceSessionId}/${threadGeneration}`) as freshly compacted. */
  markCompacted(sessionKey: string): void {
    this.#needsFull.add(sessionKey);
  }

  /** Clears tracked state for `sessionKey` (for example on session reset/delete). */
  reset(sessionKey: string): void {
    this.#snapshots.delete(sessionKey);
    this.#needsFull.delete(sessionKey);
  }

  consumePointerDeltaCue(
    sessionKey: string,
    pointers: readonly ContextPointer[],
    options: Omit<RenderPointerIndexOptions, "surface"> & { deltaMaxBytes?: number } = {},
  ): string | undefined {
    const rendered = renderBrainPointerTable(pointers, options);
    const previous = this.#snapshots.get(sessionKey);
    const forceFull = previous === undefined || this.#needsFull.has(sessionKey);

    if (forceFull) {
      this.#snapshots.set(sessionKey, rendered.snapshot);
      this.#needsFull.delete(sessionKey);
      return rendered.text || undefined;
    }

    const delta = computePointerIndexDelta(previous, rendered.snapshot, {
      surface: "brain",
      maxBytes: options.deltaMaxBytes ?? DEFAULT_POINTER_DELTA_BYTES,
    });

    if (!delta.truncated) {
      this.#snapshots.set(sessionKey, rendered.snapshot);
    } else if (delta.hasDelta) {
      const nextEntries = new Map(previous.entries);
      for (const id of delta.addedIds) {
        const entry = rendered.snapshot.entries.get(id);
        if (entry) nextEntries.set(id, entry);
      }
      for (const id of delta.updatedIds) {
        const entry = rendered.snapshot.entries.get(id);
        if (entry) nextEntries.set(id, entry);
      }
      for (const id of delta.demotedIds) {
        nextEntries.delete(id);
      }
      this.#snapshots.set(sessionKey, {
        generatedAtMs: rendered.snapshot.generatedAtMs,
        entries: nextEntries,
      });
    } else {
      // Budget was too tight to fit even one delta line; re-emit full table next turn.
      this.#needsFull.add(sessionKey);
    }

    return delta.hasDelta ? delta.text : undefined;
  }
}

/** Pointers a session may see: how to reach them from `cp`, which, and the values for both. */
type PointerScope = { join: string; where: string; params: string[] };

const NEWEST_FIRST = "cp.last_touched_at DESC, cp.updated_at DESC";
const OPEN_FIRST = `CASE WHEN cp.state IN ('active', 'waiting') THEN 0 ELSE 1 END, ${NEWEST_FIRST}`;
const FTS_RANK = "bm25(context_pointers_fts, 0.0, 0.0, 4.0, 1.5, 2.5, 3.5, 2.0)";
/** How many matches in the other legs a call weighs, and how many of them it looks at closely. */
const QUICK_NEWEST_MATCHES = 1_000;
const QUICK_BEST_MATCHES = 40;
const marks = (values: readonly unknown[]) => values.map(() => "?").join(", ");

export class ContextPointerStore {
  readonly #database: Database;

  /** A verified caller can read the owner's shared context without making the line a leg. */
  readonly #readConversation?: () => string | undefined;

  constructor(
    database: Database,
    options: { ensureSchema?: boolean; readConversation?: () => string | undefined } = {},
  ) {
    this.#database = database;
    this.#readConversation = options.readConversation;
    if (options.ensureSchema !== false) {
      migrateContextPointers(database);
    }
  }

  /** What ended of the work of a call since, if the pointer has the recap of one. */
  endedSince(pointer: ContextPointer, locale?: VoiceLocale): EndedWork[] {
    const call = recappedCall(pointer);
    const ended = call ? endedSince(this.#database, call, locale) : [];
    return isUntrustedPointerTrust(pointer.trust)
      ? ended.map((work) => Object.assign(work, { title: scrubPointerText(work.title) }))
      : ended;
  }

  /**
   * The session's own pointers, then those the other legs of its conversation share. Asked anew for
   * every read, because a Reset, a deletion or a revoked phone takes effect at once. The two are
   * read one after the other, so that a long history never crowds out the session's own pointers.
   *
   * With `isUnasked`, the others lend only what is the owner's own memory and recaps that say what
   * they draw on. Anything else would make a call private, or end what memory keeps of it, which
   * nobody asked for when the daemon looks by itself.
   */
  #scopes(sessionId: string, { isUnasked = false } = {}): PointerScope[] {
    // What the owner cleared is closed to their own session too. And a recap that was written
    // before what it holds was found to be kept out is given to nobody, which its labels also say
    // of the recaps that were stored before that rule.
    const recapped = hasSourceLabels(this.#database)
      ? `AND NOT (cp.kind IN ('episode', 'live_fork') AND cp.sources IS '"kept-out"')`
      : "";
    // As `isNamedRecap`.
    const named = hasSourceLabels(this.#database)
      ? ` OR (cp.kind IN ('episode', 'live_fork') AND cp.trust = 'untrusted_external'
          AND cp.sources LIKE '[%')`
      : "";
    const own = {
      join: "",
      where: `cp.parent_session_id = ? AND cp.kind <> 'archived_session' ${recapped}${
        hasLegs(this.#database)
          ? ` AND cp.created_at > COALESCE(
              (SELECT cleared_at FROM conversation_legs WHERE session_id = cp.parent_session_id), '')`
          : ""
      }`,
      params: [sessionId],
    };
    const conversationId = this.#readConversation
      ? this.#readConversation()
      : readableConversation(this.#database, sessionId);
    if (!conversationId) return [own];
    // The join order is fixed: the newest pointers are found first, then checked against their leg.
    const shared = {
      join: "CROSS JOIN conversation_legs leg ON leg.session_id = cp.parent_session_id",
      where: `leg.conversation_id = ? AND cp.parent_session_id <> ? AND ${isSharedPointer("cp", "leg")}
        ${recapped} ${isUnasked ? `AND (cp.trust = 'owner_memory'${named})` : ""}`,
      params: [conversationId, sessionId],
    };
    return [own, shared];
  }

  #select(
    scope: PointerScope,
    { from = "context_pointers cp", where = [] as string[], params = [] as string[] },
    order?: { by: string; params?: (string | number)[]; limit: number },
  ): ContextPointer[] {
    const rows = this.#database
      .query<ContextPointerRow, (string | number)[]>(
        `SELECT cp.* FROM ${from} ${scope.join}
         WHERE ${[...where, scope.where].join(" AND ")}
         ${order ? `ORDER BY ${order.by} LIMIT ?` : ""}`,
      )
      .all(...params, ...scope.params, ...(order ? [...(order.params ?? []), order.limit] : []));
    return this.#parseRows(rows);
  }

  /** The pointer, if this session may see it now. */
  getVisiblePointer(sessionId: string, pointerId: string): ContextPointer | undefined {
    for (const scope of this.#scopes(sessionId)) {
      const [pointer] = this.#select(scope, {
        where: ["cp.pointer_id = ?"],
        params: [pointerId.trim()],
      });
      if (pointer) return pointer;
    }
    return undefined;
  }

  /** The Brain thread that this session has now in one of its lanes. */
  threadOf(sessionId: string, lane: OperatorLane = "work"): string | undefined {
    if (!tableExists(this.#database, "operator_thread_bindings")) return undefined;
    return currentThread(this.#database, { sessionId, lane });
  }

  /** Notes what a thread of this session is about to be told, so that it can be taken back. */
  recordRead(
    sessionId: string,
    threadId: string | undefined,
    read: readonly ContextPointer[],
  ): void {
    if (!threadId || read.length === 0 || !tableExists(this.#database, "leg_reads")) return;
    recordLegReads(this.#database, { sessionId, threadId }, read);
  }

  /**
   * The IDs of those that this session may still be told as they were read. Ask before saying what
   * waited to be said. An archive is written again without a task that was kept out later.
   */
  tellableIds(sessionId: string, read: readonly ContextPointer[]): Set<string> {
    const ids = read.map(({ pointerId }) => pointerId);
    const seen = this.#scopes(sessionId).flatMap((scope) =>
      this.#select(scope, { where: [`cp.pointer_id IN (${marks(ids)})`], params: ids }),
    );
    const now = new Map(seen.map((pointer) => [pointer.pointerId, pointer]));
    const isSame = (was: ContextPointer) => {
      const is = now.get(was.pointerId);
      if (is?.kind !== "archived_session") return is !== undefined;
      return is.title === was.title && is.summary === was.summary;
    };
    return new Set(read.filter(isSame).map(({ pointerId }) => pointerId));
  }

  upsertPointer(rawInput: UpsertContextPointerInput): ContextPointer {
    const input = upsertContextPointerInputSchema.parse(rawInput);
    const now = input.now ?? input.updatedAt ?? new Date().toISOString();
    const existing = this.getByRef(input.parentSessionId, input.kind, input.refId);
    let trust: ContextPointerTrust;
    if (input.kind === "phone_call") {
      if (input.trust === "owner_memory") {
        throw new Error("phone_call pointers cannot use owner_memory trust");
      }
      trust = "fenced_phone_caller";
    } else if (existing) {
      if (input.trust === undefined) {
        trust = existing.trust;
      } else if (isUntrustedPointerTrust(existing.trust) && input.trust === "owner_memory") {
        // Never silently promote an existing untrusted/fenced pointer back to owner_memory.
        trust = existing.trust;
      } else if (existing.trust === "fenced_phone_caller" && input.trust === "untrusted_external") {
        trust = existing.trust;
      } else {
        trust = input.trust;
      }
    } else {
      trust = input.trust ?? defaultTrustForKind(input.kind);
    }
    const untrusted = isUntrustedPointerTrust(trust);

    const title = untrusted
      ? scrubPointerText(input.title, {
          extraSecrets: input.extraSecrets,
          maxChars: CONTEXT_POINTER_MAX_TITLE_CHARS,
        })
      : cleanOwnerLine(input.title, CONTEXT_POINTER_MAX_TITLE_CHARS, input.extraSecrets);
    const summary = untrusted
      ? scrubPointerText(input.summary, {
          extraSecrets: input.extraSecrets,
          maxChars: CONTEXT_POINTER_MAX_SUMMARY_CHARS,
        })
      : cleanOwnerLine(input.summary, CONTEXT_POINTER_MAX_SUMMARY_CHARS, input.extraSecrets);

    if (!title) throw new Error("Context pointer title must not be empty after sanitization");
    if (!summary) throw new Error("Context pointer summary must not be empty after sanitization");

    const openLoops = sanitizeStringList(
      input.openLoops ?? existing?.openLoops ?? [],
      CONTEXT_POINTER_MAX_OPEN_LOOPS,
      CONTEXT_POINTER_MAX_OPEN_LOOP_CHARS,
      untrusted,
      input.extraSecrets,
    );
    const topics = sanitizeStringList(
      input.topics ?? existing?.topics ?? [],
      CONTEXT_POINTER_MAX_TOPICS,
      CONTEXT_POINTER_MAX_TOPIC_CHARS,
      untrusted,
      input.extraSecrets,
    );

    const pointerId = existing?.pointerId ?? input.pointerId ?? generateContextPointerId();
    const providerSessionId =
      input.providerSessionId !== undefined
        ? input.providerSessionId
        : (existing?.providerSessionId ?? null);
    const parentPointerId =
      input.parentPointerId !== undefined
        ? input.parentPointerId
        : (existing?.parentPointerId ?? null);
    const forkable = input.forkable ?? existing?.forkable ?? false;
    const createdAt = existing?.createdAt ?? input.createdAt ?? now;
    const updatedAt = input.updatedAt ?? now;
    const lastTouchedAt = input.lastTouchedAt ?? now;
    const completedAt =
      input.completedAt !== undefined
        ? input.completedAt
        : TERMINAL_STATES.has(input.state)
          ? (existing?.completedAt ?? updatedAt)
          : null;

    const validated = contextPointerSchema.parse({
      pointerId,
      parentSessionId: input.parentSessionId,
      kind: input.kind,
      refId: input.refId,
      providerSessionId,
      parentPointerId,
      title,
      summary,
      openLoops,
      topics,
      state: input.state,
      forkable,
      trust,
      createdAt,
      updatedAt,
      lastTouchedAt,
      completedAt,
    });

    // Written at once with the pointer, so that private work is never there without it.
    const keepsOut = tableExists(this.#database, "work_sources");
    this.#database
      .query(`
        INSERT INTO context_pointers (
          pointer_id, parent_session_id, kind, ref_id, provider_session_id, parent_pointer_id,
          title, summary, open_loops_json, topics_json, state, forkable, trust,
          created_at, updated_at, last_touched_at, completed_at${keepsOut ? ", kept_out" : ""}
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17
          ${keepsOut ? `, ${isPrivatePointer(this.#database, "?2", "?3", "?4")}` : ""})
        ON CONFLICT(parent_session_id, kind, ref_id) DO UPDATE SET
          provider_session_id = excluded.provider_session_id,
          parent_pointer_id = excluded.parent_pointer_id,
          title = excluded.title,
          summary = excluded.summary,
          open_loops_json = excluded.open_loops_json,
          topics_json = excluded.topics_json,
          state = excluded.state,
          forkable = excluded.forkable,
          trust = excluded.trust,
          updated_at = excluded.updated_at,
          last_touched_at = excluded.last_touched_at,
          completed_at = excluded.completed_at
          ${keepsOut ? ", kept_out = excluded.kept_out" : ""}
      `)
      .run(
        validated.pointerId,
        validated.parentSessionId,
        validated.kind,
        validated.refId,
        validated.providerSessionId,
        validated.parentPointerId,
        validated.title,
        validated.summary,
        JSON.stringify(validated.openLoops),
        JSON.stringify(validated.topics),
        validated.state,
        validated.forkable ? 1 : 0,
        validated.trust,
        validated.createdAt,
        validated.updatedAt,
        validated.lastTouchedAt,
        validated.completedAt,
      );

    labelPointer(
      this.#database,
      validated.parentSessionId,
      validated.kind === "live_fork" ? "episode" : validated.kind,
      validated.refId,
    );
    return this.getByRef(validated.parentSessionId, validated.kind, validated.refId) ?? validated;
  }

  getPointer(pointerId: string): ContextPointer | undefined {
    const trimmed = pointerId.trim();
    if (!trimmed) return undefined;
    const row = this.#database
      .query<ContextPointerRow, [string]>("SELECT * FROM context_pointers WHERE pointer_id = ?")
      .get(trimmed);
    return row ? rowToContextPointer(row, this.#database) : undefined;
  }

  getByRef(
    parentSessionId: string,
    kind: ContextPointerKind,
    refId: string,
  ): ContextPointer | undefined {
    const row = this.#database
      .query<ContextPointerRow, [string, string, string]>(
        `SELECT * FROM context_pointers
         WHERE parent_session_id = ? AND kind = ? AND ref_id = ?`,
      )
      .get(parentSessionId, kind, refId);
    return row ? rowToContextPointer(row, this.#database) : undefined;
  }

  getByProviderSessionId(providerSessionId: string): ContextPointer | undefined {
    const trimmed = providerSessionId.trim();
    if (!trimmed) return undefined;
    const row = this.#database
      .query<ContextPointerRow, [string]>(
        `SELECT * FROM context_pointers
         WHERE provider_session_id = ?
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(trimmed);
    return row ? rowToContextPointer(row, this.#database) : undefined;
  }

  getLatestCompletedEpisode(parentSessionId: string): ContextPointer | undefined {
    const [own] = this.#scopes(parentSessionId);
    return this.#select(
      own!,
      { where: ["cp.kind IN ('episode', 'live_fork')", "cp.state = 'completed'"] },
      { by: "cp.completed_at DESC, cp.created_at DESC", limit: 1 },
    )[0];
  }

  getLatestForkableEpisode(parentSessionId: string): ContextPointer | undefined {
    const row = this.#database
      .query<ContextPointerRow, [string]>(
        `SELECT * FROM context_pointers
         WHERE parent_session_id = ?
           AND forkable = 1
           AND provider_session_id IS NOT NULL
           AND kind IN ('episode', 'live_fork')
           AND state = 'completed'
           AND completed_at IS NOT NULL
           AND trust = 'owner_memory'
         ORDER BY completed_at DESC, updated_at DESC
         LIMIT 1`,
      )
      .get(parentSessionId);
    return row ? rowToContextPointer(row, this.#database) : undefined;
  }

  /** The session's own pointers up to the limit, and as many that the other legs share. */
  listPointers(
    parentSessionId: string,
    options: ListContextPointersOptions = {},
  ): ContextPointer[] {
    const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 100)));
    const where: string[] = [];
    const params: string[] = [];
    if (options.kinds && options.kinds.length > 0) {
      where.push(`cp.kind IN (${marks(options.kinds)})`);
      params.push(...options.kinds);
    }
    if (options.states && options.states.length > 0) {
      where.push(`cp.state IN (${marks(options.states)})`);
      params.push(...options.states);
    } else if (options.includeCompleted === false) {
      where.push("cp.state NOT IN ('completed', 'failed', 'cancelled')");
    }

    const [own, shared] = this.#scopes(parentSessionId);
    const pointers = this.#select(own!, { where, params }, { by: OPEN_FIRST, limit });
    // Open work of another leg fades once nobody touches it, so its time decides here too.
    if (shared)
      pointers.push(...this.#select(shared, { where, params }, { by: NEWEST_FIRST, limit }));
    return pointers;
  }

  touchPointer(pointerId: string, nowMs = Date.now()): ContextPointer | undefined {
    const trimmed = pointerId.trim();
    if (!trimmed) return undefined;
    const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    const nowIso = new Date(safeNowMs).toISOString();
    const result = this.#database
      .query(
        `UPDATE context_pointers
         SET last_touched_at = ?
         WHERE pointer_id = ?`,
      )
      .run(nowIso, trimmed);
    if (result.changes === 0) return undefined;
    return this.getPointer(trimmed);
  }

  deletePointer(pointerId: string): boolean {
    const trimmed = pointerId.trim();
    if (!trimmed) return false;
    return (
      this.#database.query("DELETE FROM context_pointers WHERE pointer_id = ?").run(trimmed)
        .changes > 0
    );
  }

  purgeSession(parentSessionId: string): number {
    return purgeContextPointers(this.#database, parentSessionId);
  }

  #hasFtsTable(): boolean {
    return Boolean(
      this.#database
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'context_pointers_fts'",
        )
        .get(),
    );
  }

  #parseRows(rows: readonly ContextPointerRow[]): ContextPointer[] {
    const results: ContextPointer[] = [];
    for (const row of rows) {
      const parsed = rowToContextPointer(row, this.#database);
      if (parsed) results.push(parsed);
    }
    return results;
  }

  #queryFtsCandidates(
    scope: PointerScope,
    matchExpr: string,
    kinds: readonly ContextPointerKind[] | undefined,
    limit: number,
    { quick = false } = {},
  ): ContextPointer[] {
    if (!this.#hasFtsTable()) return [];
    const inKinds = kinds ? [`cp.kind IN (${marks(kinds)})`] : [];
    const matches = "context_pointers_fts MATCH ?";
    try {
      // Few rows are the session's own and they lie close together, so only that stretch is matched.
      // Scoring counts the words in every row there is. A quick look does without if all of them fit.
      if (!scope.join) {
        const isCut = `(SELECT COUNT(*) FROM context_pointers cp WHERE ${scope.where}) > ?`;
        const edge = (which: "MIN" | "MAX") =>
          `(SELECT ${which}(cp.rowid) FROM context_pointers cp WHERE ${scope.where})`;
        return this.#select(
          scope,
          {
            from: "context_pointers_fts f CROSS JOIN context_pointers cp ON cp.rowid = f.rowid",
            where: [matches, `f.rowid BETWEEN ${edge("MIN")} AND ${edge("MAX")}`, ...inKinds],
            params: [matchExpr, ...scope.params, ...scope.params, ...(kinds ?? [])],
          },
          {
            by: `${quick ? `CASE WHEN ${isCut} THEN ${FTS_RANK} END` : FTS_RANK}, cp.last_touched_at DESC`,
            params: quick ? [...scope.params, limit] : [],
            limit,
          },
        );
      }
      // The best are known by number before any is read whole. Newer pointers have higher numbers.
      const rows = this.#database
        .query<ContextPointerRow, (string | number)[]>(`
          WITH hit AS MATERIALIZED (
            SELECT rowid AS id, ${FTS_RANK} AS score FROM context_pointers_fts
            WHERE ${matches} ORDER BY rowid DESC LIMIT ?
          ), best AS MATERIALIZED (
            SELECT cp.rowid AS id, hit.score, cp.last_touched_at AS touched
            FROM hit CROSS JOIN context_pointers cp ON cp.rowid = hit.id ${scope.join}
            WHERE ${[...inKinds, scope.where].join(" AND ")}
            ORDER BY hit.score, touched DESC LIMIT ?
          )
          SELECT cp.* FROM best CROSS JOIN context_pointers cp ON cp.rowid = best.id
          ORDER BY best.score, best.touched DESC
        `)
        .all(
          matchExpr,
          quick ? QUICK_NEWEST_MATCHES : -1,
          ...(kinds ?? []),
          ...scope.params,
          quick ? Math.min(limit, QUICK_BEST_MATCHES) : limit,
        );
      return this.#parseRows(rows);
    } catch {
      return [];
    }
  }

  /** Archived sessions with these words anywhere in them. Better matches come first. */
  #searchArchives(sessionId: string, matchExpr: string, limit: number) {
    const shared = this.#scopes(sessionId)[1];
    if (!shared || !tableExists(this.#database, "archived_transcripts")) return [];
    return this.#select(
      shared,
      {
        from: `archived_transcripts t CROSS JOIN context_pointers cp
          ON cp.parent_session_id = t.session_id AND cp.kind = 'archived_session'`,
        where: ["archived_transcripts MATCH ?"],
        params: [matchExpr],
      },
      { by: "bm25(archived_transcripts)", limit },
    );
  }

  /**
   * Retrieves candidate pointers across every row that `parentSessionId` may see using SQLite FTS5
   * indexed lookup combined with exact `pointer_id`/`ref_id`, relationship (`parent_pointer_id`),
   * and pinned `active`/`waiting` queries — eliminating 150/500 row preselection cliffs.
   */
  retrieveSearchCandidates(
    parentSessionId: string,
    options: RetrieveSearchCandidatesOptions,
  ): RetrievedSearchCandidates {
    const candidateMap = new Map<string, ContextPointer>();
    const anchorMap = new Map<string, ContextPointer>();
    const ftsRanks = new Map<string, number>();
    const kinds = options.kinds && options.kinds.length > 0 ? options.kinds : undefined;
    const ftsLimit = Math.max(20, Math.min(250, Math.floor(options.ftsLimit ?? 120)));

    const addCandidate = (pointer: ContextPointer): void => {
      if (kinds && !kinds.includes(pointer.kind)) return;
      if (!candidateMap.has(pointer.pointerId)) {
        candidateMap.set(pointer.pointerId, pointer);
      }
    };

    const trimmedQuery = options.query.trim();
    const foldedQuery = foldPointerSearchText(trimmedQuery);
    const recentTurns = (options.recentTurns ?? []).slice(-6);
    const mentionedIds = extractPointerIdMentions([trimmedQuery, ...recentTurns]);

    const exactIds = new Set<string>(mentionedIds);
    const exactRefs = new Set<string>();
    if (foldedQuery) {
      exactIds.add(foldedQuery);
      exactRefs.add(foldedQuery);
    }
    for (const id of options.activePointerIds ?? []) {
      const t = id.trim().toLowerCase();
      if (t) exactIds.add(t);
    }
    for (const refId of options.activeRefIds ?? []) {
      const t = refId.trim().toLowerCase();
      if (t) exactRefs.add(t);
    }

    const scopes = this.#scopes(parentSessionId, { isUnasked: options.quick });
    const findMatches = (expression: string, ofKind: typeof kinds, limit: number) =>
      scopes.map((scope) =>
        this.#queryFtsCandidates(scope, expression, ofKind, limit, { quick: options.quick }),
      );
    const addAll = (
      query: { where?: string[]; params?: string[] },
      order?: { by: string; limit: number },
      inScopes = scopes,
    ): ContextPointer[] => {
      const found = inScopes.flatMap((scope) => this.#select(scope, query, order));
      for (const pointer of found) addCandidate(pointer);
      return found;
    };
    const ofKinds = kinds
      ? { where: [`cp.kind IN (${marks(kinds)})`], params: [...kinds] }
      : { where: [], params: [] };

    // 1. Exact pointer_id / ref_id lookups (also populate anchorPointers for relationship ranking).
    if (exactIds.size > 0 || exactRefs.size > 0) {
      const activeIdSetLower = new Set(
        (options.activePointerIds ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean),
      );
      const activeRefSetLower = new Set(
        (options.activeRefIds ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean),
      );
      const exact = [
        ...(exactIds.size > 0 ? [`LOWER(cp.pointer_id) IN (${marks([...exactIds])})`] : []),
        ...(exactRefs.size > 0 ? [`LOWER(cp.ref_id) IN (${marks([...exactRefs])})`] : []),
      ];
      for (const pointer of addAll({
        where: [`(${exact.join(" OR ")})`],
        params: [...exactIds, ...exactRefs],
      }))
        if (
          activeIdSetLower.has(pointer.pointerId.toLowerCase()) ||
          activeRefSetLower.has(pointer.refId.toLowerCase())
        ) {
          anchorMap.set(pointer.pointerId, pointer);
        }
    }

    // 2. Direct FTS5 query on the user query/utterance across 100% of rows (with a full scan when
    //    `ensureSchema: false` is used on a DB without `context_pointers_fts`).
    const ftsAvailable = this.#hasFtsTable();
    const queryTerms = extractFtsTerms(trimmedQuery);
    const queryFtsExpr = buildFtsMatchQuery(queryTerms);
    const ftsMatchedParentIds: string[] = [];
    if (!ftsAvailable) {
      addAll(ofKinds, { by: OPEN_FIRST, limit: -1 });
    } else if (queryFtsExpr) {
      for (const found of findMatches(queryFtsExpr, kinds, ftsLimit))
        for (const [idx, pointer] of found.entries()) {
          addCandidate(pointer);
          if (!ftsRanks.has(pointer.pointerId)) {
            ftsRanks.set(pointer.pointerId, idx);
          }
          if (ftsMatchedParentIds.length < 24) {
            ftsMatchedParentIds.push(pointer.pointerId);
          }
        }
    }

    // 3. FTS5 query on recentTurns anchor keywords (resolves indirect queries like "that thing from yesterday").
    if (ftsAvailable && recentTurns.length > 0) {
      const recentTerms = extractFtsTerms(recentTurns.join(" "));
      const recentFtsExpr = buildFtsMatchQuery(recentTerms);
      if (recentFtsExpr) {
        for (const pointer of findMatches(
          recentFtsExpr,
          undefined,
          Math.min(80, ftsLimit),
        ).flat()) {
          addCandidate(pointer);
          if (ftsMatchedParentIds.length < 40) {
            ftsMatchedParentIds.push(pointer.pointerId);
          }
        }
      }
    }

    // 4. Relationship lookups: children/parents of active pointers and top FTS anchors.
    const parentLookupIds = new Set<string>(ftsMatchedParentIds);
    const targetParentIds = new Set<string>();
    for (const id of options.activePointerIds ?? []) {
      const trimmed = id.trim();
      if (trimmed) parentLookupIds.add(trimmed);
    }
    for (const anchor of anchorMap.values()) {
      parentLookupIds.add(anchor.pointerId);
      if (anchor.parentPointerId) targetParentIds.add(anchor.parentPointerId);
    }
    if (parentLookupIds.size > 0) {
      const ids = [...parentLookupIds].slice(0, 48);
      addAll(
        { where: [`cp.parent_pointer_id IN (${marks(ids)})`], params: ids },
        { by: "cp.last_touched_at DESC", limit: 60 },
      );
    }
    if (targetParentIds.size > 0) {
      const ids = [...targetParentIds].slice(0, 24);
      addAll({ where: [`cp.pointer_id IN (${marks(ids)})`], params: ids });
    }

    // 5. Partial ID/refId fallback when query had a >=4-char substring that FTS5 didn't prefix-match.
    if (foldedQuery.length >= 4 && !foldedQuery.includes(" ")) {
      const escapedLike = foldedQuery.replaceAll(/[\\%_]/g, "\\$&");
      const likePattern = `%${escapedLike}%`;
      addAll(
        {
          where: [
            "(LOWER(cp.pointer_id) LIKE ? ESCAPE '\\' OR LOWER(cp.ref_id) LIKE ? ESCAPE '\\')",
            ...ofKinds.where,
          ],
          params: [likePattern, likePattern, ...ofKinds.params],
        },
        { by: "cp.last_touched_at DESC", limit: 25 },
        options.quick ? scopes.slice(0, 1) : scopes,
      );
    }

    // 6. Always include pinned active/waiting pointers so live work is never missed.
    addAll(
      { where: ["cp.state IN ('active', 'waiting')", ...ofKinds.where], params: ofKinds.params },
      { by: NEWEST_FIRST, limit: 60 },
    );

    return {
      candidates: [...candidateMap.values()],
      anchorPointers: [...anchorMap.values()],
      ftsRanks,
    };
  }

  /**
   * Searches ALL pointers that `parentSessionId` may see in SQLite via FTS5 indexed retrieval
   * (including Faded ones by default) with lightweight relationship and recent-turn boosting,
   * eliminating 150/500 row cliffs while preserving historical recall.
   */
  searchPointers(
    parentSessionId: string,
    query: string,
    options: SearchContextPointersOptions = {},
  ): ContextPointerSearchMatch[] {
    const trimmedQuery = query.trim();
    if (!trimmedQuery) return [];
    const includeFaded = options.includeFaded ?? true;
    const limit = Math.max(1, Math.min(25, Math.floor(options.limit ?? 8)));
    const nowMs = options.nowMs ?? Date.now();

    const { candidates, anchorPointers, ftsRanks } = this.retrieveSearchCandidates(
      parentSessionId,
      {
        query: trimmedQuery,
        kinds: options.kinds,
        recentTurns: options.recentTurns,
        activePointerIds: options.activePointerIds,
        activeRefIds: options.activeRefIds,
      },
    );
    const salienceConfig = { ...options.salienceConfig, viewerSessionId: parentSessionId };

    // The words may be anywhere in an archived session. One with all of them beats a weak match
    // elsewhere. One with only some of them comes last.
    const inArchives = new Map<string, number>();
    const words = extractFtsTerms(trimmedQuery).map((term) => buildFtsMatchQuery([term])!);
    if (words.length > 0 && (options.kinds?.includes("archived_session") ?? true))
      for (const [expression, points] of [
        [words.join(" AND "), 4],
        [words.join(" OR "), 0.5],
      ] as const)
        for (const [index, pointer] of this.#searchArchives(
          parentSessionId,
          expression,
          limit,
        ).entries()) {
          if (inArchives.has(pointer.pointerId)) continue;
          inArchives.set(pointer.pointerId, points - index * 0.01);
          if (!candidates.some((found) => found.pointerId === pointer.pointerId))
            candidates.push(pointer);
        }

    const foldedQuery = foldPointerSearchText(trimmedQuery);
    const tokens = tokenizePointerSearchText(trimmedQuery);
    const directTokenSet = new Set(tokens);
    const relContext = buildPointerRelationshipContext({
      recentTurns: options.recentTurns,
      activePointerIds: options.activePointerIds,
      activeRefIds: options.activeRefIds,
      anchorPointers,
    });

    // Pass 1: direct query + recentTurns scoring so parent-child links can propagate in Pass 2.
    const pass1: Array<{
      pointer: ContextPointer;
      salience: PointerSalience;
      baseScore: number;
      matchedFields: Set<string>;
    }> = [];
    const matchedCandidateScores = new Map<string, number>();

    for (const pointer of candidates) {
      const salience = computePointerSalience(pointer, nowMs, salienceConfig);
      if (!includeFaded && salience.tier === "faded") continue;

      let score = 0;
      const matchedFields = new Set<string>();

      const idLower = pointer.pointerId.toLowerCase();
      const refLower = pointer.refId.toLowerCase();
      if (idLower === foldedQuery || refLower === foldedQuery) {
        score += 15;
        matchedFields.add("id");
      } else if (
        foldedQuery.length >= 4 &&
        (idLower.includes(foldedQuery) || refLower.includes(foldedQuery))
      ) {
        score += 8;
        matchedFields.add("id");
      }

      const titleFolded = foldPointerSearchText(pointer.title);
      const summaryFolded = foldPointerSearchText(pointer.summary);
      const topicsFolded = pointer.topics.map(foldPointerSearchText);
      const loopsFolded = pointer.openLoops.map(foldPointerSearchText);

      if (foldedQuery.length >= 4) {
        if (titleFolded.includes(foldedQuery)) {
          score += 6;
          matchedFields.add("title");
        }
        if (topicsFolded.some((t) => t === foldedQuery || t.includes(foldedQuery))) {
          score += 5;
          matchedFields.add("topics");
        }
        if (loopsFolded.some((l) => l.includes(foldedQuery))) {
          score += 4;
          matchedFields.add("openLoops");
        }
        if (summaryFolded.includes(foldedQuery)) {
          score += 3;
          matchedFields.add("summary");
        }
      } else if (foldedQuery.length === 2 || foldedQuery.length === 3) {
        if (topicsFolded.some((t) => t === foldedQuery)) {
          score += 5;
          matchedFields.add("topics");
        }
      }

      for (const token of tokens) {
        const matchesField = (field: string): boolean =>
          token.length >= 3 ? field.includes(token) : containsWordBoundaryToken(field, token);
        if (matchesField(titleFolded)) {
          score += 3;
          matchedFields.add("title");
        }
        if (
          topicsFolded.some(
            (t) =>
              t === token ||
              (token.length >= 4 ? t.includes(token) : containsWordBoundaryToken(t, token)),
          )
        ) {
          score += 3.5;
          matchedFields.add("topics");
        }
        if (loopsFolded.some(matchesField)) {
          score += 2.5;
          matchedFields.add("openLoops");
        }
        if (matchesField(summaryFolded)) {
          score += 1.5;
          matchedFields.add("summary");
        }
      }

      const recent = scoreRecentTurnsAgainstPointer(
        pointer,
        relContext.recentTurnTokens,
        directTokenSet,
      );
      if (recent.matched) {
        score += recent.boost;
        matchedFields.add("recentTurns");
      }
      const inArchive = inArchives.get(pointer.pointerId);
      if (inArchive !== undefined) {
        score += inArchive;
        matchedFields.add("transcript");
      }

      if (score > 0) {
        matchedCandidateScores.set(pointer.pointerId, score);
      }
      pass1.push({ pointer, salience, baseScore: score, matchedFields });
    }

    // Pass 2: relationship & pending open-loop boosts.
    const matches: ContextPointerSearchMatch[] = [];
    for (const item of pass1) {
      const rel = scorePointerRelationshipBoost(
        item.pointer,
        item.baseScore,
        relContext,
        matchedCandidateScores,
      );
      if (rel.matchedRelationship) item.matchedFields.add("relationship");
      if (rel.boostedOpenLoops) item.matchedFields.add("openLoops");

      const total = item.baseScore + rel.boost;
      if (total <= 0) continue;

      // Subtle tie-breaking preference for warmer/hotter pointers and FTS5 bm25 rank without hiding faded matches.
      const tierTieBreak =
        item.salience.tier === "hot" ? 0.4 : item.salience.tier === "warm" ? 0.2 : 0;
      const ftsRank = ftsRanks.get(item.pointer.pointerId);
      const ftsTieBreak = ftsRank !== undefined ? Math.max(0, 0.25 - ftsRank * 0.005) : 0;
      matches.push({
        pointer: item.pointer,
        score: Number((total + tierTieBreak + ftsTieBreak).toFixed(3)),
        tier: item.salience.tier,
        matchedFields: [...item.matchedFields],
      });
    }

    return matches
      .toSorted(
        (a, b) =>
          b.score - a.score ||
          parseIsoMs(b.pointer.lastTouchedAt, 0) - parseIsoMs(a.pointer.lastTouchedAt, 0) ||
          a.pointer.pointerId.localeCompare(b.pointer.pointerId),
      )
      .slice(0, limit);
  }
}
