import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { REDACTED_PASSPHRASE_MARKER, type VoiceLocale } from "@overseer/protocol";
import { z } from "zod";
import { formatRelativeAge } from "./call-episodes.ts";
import { REDACTED_PLACEHOLDER, scrubPersonalData } from "./personal-data-scrubber.ts";

export const CONTEXT_POINTER_KINDS = [
  "episode",
  "live_fork",
  "subagent",
  "t3_thread",
  "phone_call",
  "routine_run",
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
export const CONTEXT_POINTER_MAX_SUMMARY_CHARS = 420;
export const CONTEXT_POINTER_MAX_OPEN_LOOPS = 6;
export const CONTEXT_POINTER_MAX_OPEN_LOOP_CHARS = 160;
export const CONTEXT_POINTER_MAX_TOPICS = 8;
export const CONTEXT_POINTER_MAX_TOPIC_CHARS = 48;

export const DEFAULT_LIVE_POINTER_INDEX_BYTES = 2_400;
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
};

export type RenderedPointerIndex = {
  text: string;
  hot: ContextPointer[];
  warm: ContextPointer[];
  fadedCount: number;
  omittedByBudgetCount: number;
  byteLength: number;
  hasUntrusted: boolean;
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

function clipAtWordBoundary(value: string, maxChars: number): string {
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
  let text = value;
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
  let text = value;
  text = text.replaceAll(REDACTED_PASSPHRASE_MARKER, REDACTED_PLACEHOLDER);
  text = scrubExtraSecretsOnly(text, options.extraSecrets);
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

/** Schema v67 migration: creates the unified `context_pointers` table and indexes idempotently. */
export function migrateContextPointers(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS context_pointers (
      pointer_id TEXT PRIMARY KEY,
      parent_session_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('episode', 'live_fork', 'subagent', 't3_thread', 'phone_call', 'routine_run')),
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
      completed_at TEXT
    ) STRICT;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_context_pointers_ref
      ON context_pointers (parent_session_id, kind, ref_id);

    CREATE INDEX IF NOT EXISTS idx_context_pointers_parent_touched
      ON context_pointers (parent_session_id, last_touched_at DESC, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_context_pointers_provider_session
      ON context_pointers (provider_session_id)
      WHERE provider_session_id IS NOT NULL;
  `);
}

/** Removes all persisted context pointers anchored to a deleted parent session. Safe before migration. */
export function purgeContextPointers(database: Database, sessionId: string): number {
  const exists = database
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'context_pointers'",
    )
    .get();
  if (!exists) return 0;
  return database.query("DELETE FROM context_pointers WHERE parent_session_id = ?").run(sessionId)
    .changes;
}

function rowToContextPointer(row: ContextPointerRow): ContextPointer | undefined {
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
  });
  return parsed.success ? parsed.data : undefined;
}

function defaultTrustForKind(kind: ContextPointerKind): ContextPointerTrust {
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

  if (PINNED_STATES.has(pointer.state)) {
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

function formatHotPointerLine(
  pointer: ContextPointer,
  options: {
    locale: VoiceLocale;
    extraSecrets?: readonly string[];
  },
): string {
  const untrusted = isUntrustedPointerTrust(pointer.trust);
  const tag = untrustedTagFor(pointer.trust);
  const title = untrusted
    ? scrubPointerText(pointer.title, {
        extraSecrets: options.extraSecrets,
        maxChars: 80,
      })
    : cleanOwnerLine(pointer.title, 80, options.extraSecrets);
  const summary = untrusted
    ? scrubPointerText(pointer.summary, {
        extraSecrets: options.extraSecrets,
        maxChars: 180,
      })
    : cleanOwnerLine(pointer.summary, 180, options.extraSecrets);
  const loops = pointer.openLoops
    .slice(0, 3)
    .map((loop) =>
      untrusted
        ? scrubPointerText(loop, { extraSecrets: options.extraSecrets, maxChars: 90 })
        : cleanOwnerLine(loop, 90, options.extraSecrets),
    )
    .filter(Boolean);
  const loopLabel = options.locale === "es-ES" ? "Pendiente" : "Open loops";
  const loopSuffix = loops.length > 0 ? ` ${loopLabel}: ${loops.join("; ")}.` : "";
  const forkBadge =
    pointer.forkable && pointer.providerSessionId && !untrusted ? " (forkable)" : "";
  return `- [${pointer.pointerId} · ${pointer.kind} · ${pointer.state}] ${tag}${title} — ${summary}${loopSuffix}${forkBadge}`;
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
  const tag = untrustedTagFor(pointer.trust);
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
  return `- [${pointer.pointerId} · ${pointer.kind} · ${pointer.state} · ${age}] ${tag}${title}${tail}`;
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

/**
 * Renders a salience-ranked, UTF-8 byte-bounded Context Pointer Index for either GPT-Live
 * or Brain prompts. Faded pointers consume 0 prompt tokens while staying in SQLite.
 */
export function renderPointerIndex(
  pointers: readonly ContextPointer[],
  options: RenderPointerIndexOptions = {},
): RenderedPointerIndex {
  const surface = options.surface ?? "live";
  const nowMs = options.nowMs ?? Date.now();
  const locale: VoiceLocale = options.locale ?? "en";
  const maxBytes =
    options.maxBytes ??
    (surface === "brain" ? DEFAULT_BRAIN_POINTER_TABLE_BYTES : DEFAULT_LIVE_POINTER_INDEX_BYTES);

  const ranked = rankPointersBySalience(pointers, nowMs, options.salienceConfig);
  const hotRanked = ranked.filter((item) => item.salience.tier === "hot");
  const warmRanked = ranked.filter((item) => item.salience.tier === "warm");
  const fadedCount = ranked.length - hotRanked.length - warmRanked.length;

  const defaultHeader =
    surface === "brain"
      ? "Context Pointers (active/warm handles; call peek_context(pointerId) for details or search_pointers(query) for faded history):"
      : locale === "es-ES"
        ? "Contexto reciente y trabajo en curso (punteros activos/tibios):"
        : "Active & recent context pointers:";
  const header = options.header ?? defaultHeader;

  const candidateLines: Array<{
    text: string;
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
        candidateLines.push({
          text: formatHotPointerLine(item.pointer, {
            locale,
            extraSecrets: options.extraSecrets,
          }),
          tier: "hot",
          pointer: item.pointer,
        });
      }
    }
    if (warmRanked.length > 0) {
      candidateLines.push({ text: "Warm:", isChrome: true });
      for (const item of warmRanked) {
        candidateLines.push({
          text: formatWarmPointerLine(item.pointer, {
            nowMs,
            locale,
            extraSecrets: options.extraSecrets,
          }),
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
    if (isUntrustedPointerTrust(entry.pointer.trust)) hasUntrusted = true;
    if (entry.tier === "hot") keptHot.push(entry.pointer);
    else keptWarm.push(entry.pointer);
    snapshotEntries.set(entry.pointer.pointerId, {
      pointerId: entry.pointer.pointerId,
      kind: entry.pointer.kind,
      state: entry.pointer.state,
      trust: entry.pointer.trust,
      tier: entry.tier,
      updatedAt: entry.pointer.updatedAt,
      contentHash: contentHashOf(entry.pointer, entry.tier, entry.text),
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

export class ContextPointerStore {
  readonly #database: Database;

  constructor(database: Database, options: { ensureSchema?: boolean } = {}) {
    this.#database = database;
    if (options.ensureSchema !== false) {
      migrateContextPointers(database);
    }
  }

  upsertPointer(rawInput: UpsertContextPointerInput): ContextPointer {
    const input = upsertContextPointerInputSchema.parse(rawInput);
    const now = input.now ?? input.updatedAt ?? new Date().toISOString();
    const existing = this.getByRef(input.parentSessionId, input.kind, input.refId);
    const trust = input.trust ?? existing?.trust ?? defaultTrustForKind(input.kind);
    if (input.kind === "phone_call" && trust === "owner_memory") {
      throw new Error("phone_call pointers cannot use owner_memory trust");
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

    this.#database
      .query(`
        INSERT INTO context_pointers (
          pointer_id, parent_session_id, kind, ref_id, provider_session_id, parent_pointer_id,
          title, summary, open_loops_json, topics_json, state, forkable, trust,
          created_at, updated_at, last_touched_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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

    return this.getByRef(validated.parentSessionId, validated.kind, validated.refId) ?? validated;
  }

  getPointer(pointerId: string): ContextPointer | undefined {
    const trimmed = pointerId.trim();
    if (!trimmed) return undefined;
    const row = this.#database
      .query<ContextPointerRow, [string]>("SELECT * FROM context_pointers WHERE pointer_id = ?")
      .get(trimmed);
    return row ? rowToContextPointer(row) : undefined;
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
    return row ? rowToContextPointer(row) : undefined;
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
    return row ? rowToContextPointer(row) : undefined;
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
    return row ? rowToContextPointer(row) : undefined;
  }

  listPointers(
    parentSessionId: string,
    options: ListContextPointersOptions = {},
  ): ContextPointer[] {
    const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 100)));
    const clauses = ["parent_session_id = ?"];
    const params: (string | number)[] = [parentSessionId];

    if (options.kinds && options.kinds.length > 0) {
      clauses.push(`kind IN (${options.kinds.map(() => "?").join(", ")})`);
      params.push(...options.kinds);
    }

    if (options.states && options.states.length > 0) {
      clauses.push(`state IN (${options.states.map(() => "?").join(", ")})`);
      params.push(...options.states);
    } else if (options.includeCompleted === false) {
      clauses.push("state NOT IN ('completed', 'failed', 'cancelled')");
    }

    params.push(limit);
    const rows = this.#database
      .query<ContextPointerRow, (string | number)[]>(
        `SELECT * FROM context_pointers
         WHERE ${clauses.join(" AND ")}
         ORDER BY CASE WHEN state IN ('active', 'waiting') THEN 0 ELSE 1 END,
                  last_touched_at DESC,
                  updated_at DESC
         LIMIT ?`,
      )
      .all(...params);

    const results: ContextPointer[] = [];
    for (const row of rows) {
      const parsed = rowToContextPointer(row);
      if (parsed) results.push(parsed);
    }
    return results;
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

  #listAllPointersForSearch(
    parentSessionId: string,
    kinds?: readonly ContextPointerKind[],
  ): ContextPointer[] {
    const clauses = ["parent_session_id = ?"];
    const params: string[] = [parentSessionId];
    if (kinds && kinds.length > 0) {
      clauses.push(`kind IN (${kinds.map(() => "?").join(", ")})`);
      params.push(...kinds);
    }
    const rows = this.#database
      .query<ContextPointerRow, string[]>(
        `SELECT * FROM context_pointers
         WHERE ${clauses.join(" AND ")}
         ORDER BY last_touched_at DESC, updated_at DESC`,
      )
      .all(...params);
    const results: ContextPointer[] = [];
    for (const row of rows) {
      const parsed = rowToContextPointer(row);
      if (parsed) results.push(parsed);
    }
    return results;
  }

  /**
   * Searches ALL pointers for `parentSessionId` in SQLite (including Faded ones by default)
   * without row caps so historical context is never silently discarded.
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

    const candidates = this.#listAllPointersForSearch(parentSessionId, options.kinds);

    const foldedQuery = foldPointerSearchText(trimmedQuery);
    const tokens = tokenizePointerSearchText(trimmedQuery);
    const matches: ContextPointerSearchMatch[] = [];

    for (const pointer of candidates) {
      const salience = computePointerSalience(pointer, nowMs, options.salienceConfig);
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

      if (score <= 0) continue;

      // Subtle tie-breaking preference for warmer/hotter pointers without hiding faded matches.
      const tierTieBreak = salience.tier === "hot" ? 0.4 : salience.tier === "warm" ? 0.2 : 0;
      matches.push({
        pointer,
        score: Number((score + tierTieBreak).toFixed(3)),
        tier: salience.tier,
        matchedFields: [...matchedFields],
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
