import { changeBetween, sharpness } from "./change-filter.ts";
import type { CameraFrame, LumaPlane, SceneMs } from "./contract.ts";
import type { FrameBuffer, NormalizedCropRect } from "./frame-buffer.ts";

export type { NormalizedCropRect };

/** One timestamped conversation turn or topic marker used to anchor historical visual recall. */
export interface TranscriptAnchor {
  text: string;
  /** Timestamp in the same clock as `nowMs` (scene ms or session/wall ms). */
  atMs: number;
  speaker?: string;
}

export type TemporalAnchorKind =
  | "relative_time"
  | "transcript_before"
  | "transcript_during"
  | "transcript_after"
  | "just_now"
  | "earlier_general"
  | "none";

export type HistoryAvailabilityStatus = "available" | "expired" | "partial";

export interface ParseTemporalAnchorOptions {
  /** Oldest frame timestamp still retained in the in-memory `FrameBuffer`. */
  oldestRetainedAtMs?: number;
  /** Buffer keyframe retention horizon in ms (defaults to 600,000 ms = 10 minutes). */
  retentionMs?: number;
  /** Minimum half-window width around a resolved point timestamp (defaults to 10,000 ms). */
  minWindowHalfWidthMs?: number;
  /** Maximum half-window width around a resolved point timestamp (defaults to 30,000 ms). */
  maxWindowHalfWidthMs?: number;
}

export interface TemporalAnchorResult {
  matched: boolean;
  kind: TemporalAnchorKind;
  /** Target time window `[windowStartMs, windowEndMs]` in the `nowMs` clock. */
  windowStartMs: number;
  windowEndMs: number;
  /** Primary resolved reference timestamp, when a specific point or discussion was anchored. */
  anchorAtMs?: number;
  /** Matched phrase extracted from the question. */
  matchedPhrase?: string;
  /** Matched transcript entry when `kind` is `transcript_*`. */
  matchedTranscriptAnchor?: TranscriptAnchor;
  /** Whether the resolved window is retained in RAM or predates the oldest retained frame. */
  historyStatus: HistoryAvailabilityStatus;
  /** Oldest retained frame timestamp supplied by the caller. */
  oldestRetainedAtMs?: number;
  /** Honest diagnostic explaining why a window is expired or partially expired. */
  diagnostic?: string;
}

export interface RankableFrame {
  frame: CameraFrame;
  luma?: LumaPlane;
  sharpness?: number;
  visualSignature?: Uint8Array;
}

export interface PixelCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
  label: string;
}

export interface SelectedRecallFrame {
  frame: CameraFrame;
  sharpness: number;
  /** Minimum visual distance from previously chosen frames at selection time (1 for first pick). */
  visualDistance: number;
  isCrop?: boolean;
  cropRegion?: NormalizedCropRect;
}

export interface SelectDistinctSharpFramesOptions {
  /** Maximum number of frames to return (default 8). */
  maxFrames?: number;
  /** Minimum normalized visual distance [0..1] to avoid near-duplicate frames (default 0.06). */
  minVisualDistance?: number;
  /** Optional minimum time separation between distinct picks in ms (default 0). */
  minTimeGapMs?: number;
  /** Whether to always include the latest candidate frame (default false). */
  includeLatest?: boolean;
  /** Optional target timestamp to break ties toward the anchored moment. */
  targetAtMs?: number;
  /**
   * When true, fill remaining slots with near-duplicates if fewer than `maxFrames` distinct frames
   * exist. Defaults to `false` so blurry/near-identical duplicates are suppressed.
   */
  fillWithNearDuplicates?: boolean;
}

export interface OcrDetailIntent {
  isOcrOrFineDetail: boolean;
  matchedCue?: string;
  preferFullResolution: boolean;
  suggestedCrops: readonly NormalizedCropRect[];
}

export type FrameCropper = (
  frame: CameraFrame,
  region: NormalizedCropRect,
) => CameraFrame | Uint8Array | undefined | Promise<CameraFrame | Uint8Array | undefined>;

export interface RecallFromBufferOptions {
  question: string;
  nowMs: SceneMs;
  transcriptAnchors?: readonly TranscriptAnchor[];
  maxFrames?: number;
  minVisualDistance?: number;
  /** Force high-res full-frame / region crops, or supply explicit crop rectangle(s). */
  highResCrop?: boolean | NormalizedCropRect | readonly NormalizedCropRect[];
  /** Optional platform/native cropper to materialize high-res JPEG crop tiles. */
  cropFrame?: FrameCropper;
  /** Optional latest luma plane to auto-focus OCR crops onto the highest-detail tile. */
  focusLuma?: LumaPlane;
  /** Optional upper bound on frames returned when no temporal anchor narrows the window. */
  generalLookbackIncludeLatest?: boolean;
}

export interface BufferRecallResult {
  temporalAnchor: TemporalAnchorResult;
  ocrIntent: OcrDetailIntent;
  historyStatus: HistoryAvailabilityStatus | "empty";
  oldestRetainedAtMs?: number;
  diagnostic?: string;
  /** Chronological oldest-first frames to inspect (empty when `historyStatus === "expired"`). */
  frames: readonly CameraFrame[];
  /** Ranked selection details for telemetry and debugging. */
  selected: readonly SelectedRecallFrame[];
  /** Planned or materialized high-resolution OCR crop regions. */
  cropRegions: readonly NormalizedCropRect[];
  /** Number of cropped detail tiles actually materialized via `cropFrame`. */
  materializedCropCount: number;
  /** True when full-resolution un-downscaled frames were prioritized for OCR/small text. */
  highResMode: boolean;
}

const DEFAULT_RETENTION_MS = 600_000;
const DEFAULT_MIN_HALF_WIDTH_MS = 10_000;
const DEFAULT_MAX_HALF_WIDTH_MS = 30_000;
const DEFAULT_MAX_RECALL_FRAMES = 8;
const DEFAULT_MIN_VISUAL_DISTANCE = 0.06;
const TRANSCRIPT_BEFORE_SPAN_MS = 60_000;
const TRANSCRIPT_AFTER_SPAN_MS = 60_000;
const TRANSCRIPT_DURING_PAD_MS = 15_000;
const TRANSCRIPT_CLUSTER_GAP_MS = 90_000;

const WORD_NUMBERS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  fifteen: 15,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fortyfive: 45,
  fifty: 50,
  sixty: 60,
  couple: 2,
  few: 3,
  several: 4,
  half: 0.5,
  un: 1,
  una: 1,
  uno: 1,
  dos: 2,
  tres: 3,
  cuatro: 4,
  cinco: 5,
  seis: 6,
  siete: 7,
  ocho: 8,
  nueve: 9,
  diez: 10,
  quince: 15,
  veinte: 20,
  treinta: 30,
  par: 2,
  media: 0.5,
  medio: 0.5,
};

const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "of",
  "to",
  "in",
  "on",
  "at",
  "for",
  "with",
  "about",
  "we",
  "you",
  "i",
  "me",
  "my",
  "our",
  "your",
  "it",
  "that",
  "this",
  "was",
  "were",
  "is",
  "are",
  "had",
  "have",
  "did",
  "do",
  "show",
  "showed",
  "shown",
  "held",
  "hold",
  "talk",
  "talked",
  "talking",
  "discuss",
  "discussed",
  "discussing",
  "discussion",
  "chat",
  "part",
  "bit",
  "section",
  "thing",
  "stuff",
  "moment",
  "time",
  "second",
  "seconds",
  "sec",
  "secs",
  "minute",
  "minutes",
  "min",
  "mins",
  "hour",
  "hours",
  "hr",
  "hrs",
  "ago",
  "earlier",
  "right",
  "just",
  "back",
  "then",
  "what",
  "where",
  "which",
  "el",
  "la",
  "los",
  "las",
  "un",
  "una",
  "de",
  "del",
  "al",
  "en",
  "con",
  "por",
  "para",
  "sobre",
  "lo",
  "que",
  "hablar",
  "hablamos",
  "hablando",
  "parte",
  "tema",
  "cosa",
  "justo",
  "hace",
  "segundo",
  "segundos",
  "minuto",
  "minutos",
  "hora",
  "horas",
]);

function stripDiacritics(input: string): string {
  return input.normalize("NFD").replace(/[\u0300-\u036f]/gu, "");
}

function tokenizeContent(input: string): string[] {
  const normalized = stripDiacritics(input).toLowerCase();
  const rawTokens = normalized.match(/[a-z0-9][a-z0-9._-]*/gu) ?? [];
  return rawTokens.filter((token) => token.length >= 2 && !STOPWORDS.has(token));
}

function tokenMatches(queryToken: string, candidateToken: string): boolean {
  if (queryToken === candidateToken) return true;
  const shorter = Math.min(queryToken.length, candidateToken.length);
  if (
    shorter >= 4 &&
    (queryToken.startsWith(candidateToken) || candidateToken.startsWith(queryToken))
  ) {
    return true;
  }
  return false;
}

const COMPOUND_TENS: Record<string, number> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
};

const COMPOUND_ONES: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
};

function parseNumberToken(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const normalized = stripDiacritics(raw).toLowerCase().trim();
  const compoundMatch =
    /^(twenty|thirty|forty|fifty)[\s-]+(one|two|three|four|five|six|seven|eight|nine)$/u.exec(
      normalized,
    );
  if (compoundMatch) {
    const tens = COMPOUND_TENS[compoundMatch[1]!];
    const ones = COMPOUND_ONES[compoundMatch[2]!];
    if (tens !== undefined && ones !== undefined) return tens + ones;
  }
  const cleaned = normalized.replace(/[\s-]+/gu, "");
  if (/^\d+(?:\.\d+)?$/u.test(cleaned)) {
    const parsed = Number.parseFloat(cleaned);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return WORD_NUMBERS[cleaned];
}

function unitToMs(unitRaw: string): number | undefined {
  const unit = stripDiacritics(unitRaw).toLowerCase();
  if (/^(?:s|sec|secs|second|seconds|seg|segs|segundo|segundos)$/u.test(unit)) return 1_000;
  if (/^(?:m|min|mins|minute|minutes|minuto|minutos)$/u.test(unit)) return 60_000;
  if (/^(?:h|hr|hrs|hour|hours|hora|horas)$/u.test(unit)) return 3_600_000;
  return undefined;
}

function formatRetentionMinutes(retentionMs: number): string {
  const minutes = Math.round(retentionMs / 60_000);
  return minutes === 1 ? "1-minute" : `${minutes}-minute`;
}

function formatClockSeconds(ms: number): string {
  const clamped = Math.max(0, Math.round(ms / 1_000));
  const minutes = Math.floor(clamped / 60);
  const seconds = clamped % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function evaluateHistoryStatus(
  windowStartMs: number,
  windowEndMs: number,
  oldestRetainedAtMs: number | undefined,
  retentionMs: number,
  matchedPhrase?: string,
): { historyStatus: HistoryAvailabilityStatus; diagnostic?: string } {
  if (oldestRetainedAtMs === undefined) return { historyStatus: "available" };
  const retentionLabel = formatRetentionMinutes(retentionMs);
  const label = matchedPhrase ? ` ("${matchedPhrase}")` : "";

  if (windowEndMs < oldestRetainedAtMs) {
    return {
      historyStatus: "expired",
      diagnostic: `Requested window${label} predates the ${retentionLabel} in-memory frame buffer (oldest retained frame is at ${formatClockSeconds(oldestRetainedAtMs)}).`,
    };
  }
  if (windowStartMs < oldestRetainedAtMs && windowEndMs >= oldestRetainedAtMs) {
    return {
      historyStatus: "partial",
      diagnostic: `Requested window${label} starts before the ${retentionLabel} in-memory frame buffer (oldest retained frame is at ${formatClockSeconds(oldestRetainedAtMs)}); only later frames in the window remain available.`,
    };
  }
  return { historyStatus: "available" };
}

interface ParsedRelativeTime {
  offsetMs: number;
  matchedPhrase: string;
}

function matchRelativeTimePhrase(question: string): ParsedRelativeTime | undefined {
  const normalized = stripDiacritics(question).toLowerCase();

  const halfHourMatch =
    /\b(?:half\s+an?\s+hour\s+(?:ago|back|earlier|before\s+now)|hace\s+media\s+hora)\b/u.exec(
      normalized,
    );
  if (halfHourMatch) {
    return { offsetMs: 1_800_000, matchedPhrase: halfHourMatch[0] };
  }

  const halfMinuteMatch =
    /\b(?:half\s+a\s+minute\s+(?:ago|back|earlier|before\s+now)|hace\s+medio\s+minuto)\b/u.exec(
      normalized,
    );
  if (halfMinuteMatch) {
    return { offsetMs: 30_000, matchedPhrase: halfMinuteMatch[0] };
  }

  const coupleMatch =
    /\b(?:a\s+(couple|few|pair)\s+(?:of\s+)?(seconds?|secs?|minutes?|mins?|hours?|hrs?)\s+(?:ago|back|earlier)|hace\s+un\s+(par|poco)\s+de\s+(segundos?|minutos?|horas?))\b/u.exec(
      normalized,
    );
  if (coupleMatch) {
    const qtyWord = coupleMatch[1] ?? coupleMatch[3];
    const unitWord = coupleMatch[2] ?? coupleMatch[4];
    const qty = parseNumberToken(qtyWord) ?? 2;
    const unitMs = unitWord ? unitToMs(unitWord) : undefined;
    if (unitMs) return { offsetMs: Math.round(qty * unitMs), matchedPhrase: coupleMatch[0] };
  }

  const compoundWordNumPattern =
    "(?:twenty|thirty|forty|fifty)[\\s-]+(?:one|two|three|four|five|six|seven|eight|nine)";
  const wordNumPattern = Object.keys(WORD_NUMBERS).join("|");
  const enRegex = new RegExp(
    `\\b(\\d+(?:\\.\\d+)?|${compoundWordNumPattern}|${wordNumPattern})\\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\\s+(?:ago|back|earlier|before\\s+now)\\b`,
    "u",
  );
  const enMatch = enRegex.exec(normalized);
  if (enMatch) {
    const qty = parseNumberToken(enMatch[1]);
    const unitMs = unitToMs(enMatch[2]!);
    if (qty !== undefined && unitMs !== undefined) {
      return { offsetMs: Math.round(qty * unitMs), matchedPhrase: enMatch[0] };
    }
  }

  const esRegex = new RegExp(
    `\\bhace\\s+(?:unos?\\s+|unas?\\s+)?(\\d+(?:\\.\\d+)?|${wordNumPattern})\\s*(segundos?|segs?|minutos?|mins?|horas?)\\b`,
    "u",
  );
  const esMatch = esRegex.exec(normalized);
  if (esMatch) {
    const qty = parseNumberToken(esMatch[1]);
    const unitMs = unitToMs(esMatch[2]!);
    if (qty !== undefined && unitMs !== undefined) {
      return { offsetMs: Math.round(qty * unitMs), matchedPhrase: esMatch[0] };
    }
  }

  const esUnosMatch = /\bhace\s+(?:unos|unas)\s+(segundos?|segs?|minutos?|mins?|horas?)\b/u.exec(
    normalized,
  );
  if (esUnosMatch) {
    const unitMs = unitToMs(esUnosMatch[1]!);
    if (unitMs !== undefined) {
      return { offsetMs: 3 * unitMs, matchedPhrase: esUnosMatch[0] };
    }
  }

  return undefined;
}

interface ParsedTranscriptClause {
  relation: "before" | "during" | "after";
  clause: string;
  matchedPhrase: string;
}

function extractTranscriptClauses(question: string): ParsedTranscriptClause[] {
  const normalized = stripDiacritics(question).toLowerCase();
  const clauses: ParsedTranscriptClause[] = [];

  const patterns: Array<{ relation: "before" | "during" | "after"; regex: RegExp }> = [
    {
      relation: "before",
      regex:
        /\b(?:(?:right|just)\s+before|prior\s+to|before|antes\s+de(?:l|\s+la|\s+los|\s+las|\s+el)?)\s+([^?.!,;]+)/gu,
    },
    {
      relation: "during",
      regex: /\b(?:during|while|when|around|durante|mientras|cuando)\s+([^?.!,;]+)/gu,
    },
    {
      relation: "after",
      regex:
        /\b(?:(?:right|just)\s+after|following|after|despues\s+de(?:l|\s+la|\s+los|\s+las|\s+el)?)\s+([^?.!,;]+)/gu,
    },
  ];

  for (const { relation, regex } of patterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(normalized)) !== null) {
      const clause = (match[1] ?? "").trim();
      if (!clause) continue;
      clauses.push({ relation, clause, matchedPhrase: match[0].trim() });
    }
  }
  return clauses;
}

function matchTranscriptAnchor(
  question: string,
  transcriptAnchors: readonly TranscriptAnchor[] | undefined,
):
  | {
      relation: "before" | "during" | "after";
      spanStartMs: number;
      spanEndMs: number;
      primaryAnchor: TranscriptAnchor;
      matchedPhrase: string;
    }
  | undefined {
  if (!transcriptAnchors || transcriptAnchors.length === 0) return undefined;
  const clauses = extractTranscriptClauses(question);
  if (clauses.length === 0) return undefined;

  let best:
    | {
        score: number;
        relation: "before" | "during" | "after";
        primaryAnchor: TranscriptAnchor;
        matchedAnchors: TranscriptAnchor[];
        matchedPhrase: string;
      }
    | undefined;

  for (const candidate of clauses) {
    const queryTokens = tokenizeContent(candidate.clause);
    if (queryTokens.length === 0) continue;

    const scoredAnchors: Array<{ anchor: TranscriptAnchor; score: number }> = [];
    for (const anchor of transcriptAnchors) {
      if (!Number.isFinite(anchor.atMs)) continue;
      const anchorTokens = tokenizeContent(anchor.text);
      if (anchorTokens.length === 0) continue;

      let matchedWeight = 0;
      let totalQueryWeight = 0;
      let matchedCount = 0;
      for (const qToken of queryTokens) {
        const weight = Math.min(3, Math.max(1, qToken.length / 4));
        totalQueryWeight += weight;
        if (anchorTokens.some((aToken) => tokenMatches(qToken, aToken))) {
          matchedWeight += weight;
          matchedCount += 1;
        }
      }
      if (matchedCount === 0) continue;
      const recall = matchedWeight / totalQueryWeight;
      if (recall < 0.35) continue;
      // Favor stronger topic coverage and richer multi-token matches.
      const score = recall + matchedCount * 0.15;
      scoredAnchors.push({ anchor, score });
    }

    if (scoredAnchors.length === 0) continue;
    scoredAnchors.sort((a, b) => b.score - a.score || b.anchor.atMs - a.anchor.atMs);
    const top = scoredAnchors[0]!;
    const cluster = scoredAnchors
      .filter(
        (entry) =>
          entry.score >= top.score * 0.65 &&
          Math.abs(entry.anchor.atMs - top.anchor.atMs) <= TRANSCRIPT_CLUSTER_GAP_MS,
      )
      .map((entry) => entry.anchor);

    if (!best || top.score > best.score) {
      best = {
        score: top.score,
        relation: candidate.relation,
        primaryAnchor: top.anchor,
        matchedAnchors: cluster,
        matchedPhrase: candidate.matchedPhrase,
      };
    }
  }

  if (!best) return undefined;
  let spanStartMs = best.primaryAnchor.atMs;
  let spanEndMs = best.primaryAnchor.atMs;
  let earliestAnchor = best.primaryAnchor;
  let latestAnchor = best.primaryAnchor;
  for (const anchor of best.matchedAnchors) {
    if (anchor.atMs < spanStartMs) {
      spanStartMs = anchor.atMs;
      earliestAnchor = anchor;
    }
    if (anchor.atMs > spanEndMs) {
      spanEndMs = anchor.atMs;
      latestAnchor = anchor;
    }
  }

  const primaryAnchor =
    best.relation === "before"
      ? earliestAnchor
      : best.relation === "after"
        ? latestAnchor
        : best.primaryAnchor;

  return {
    relation: best.relation,
    spanStartMs,
    spanEndMs,
    primaryAnchor,
    matchedPhrase: best.matchedPhrase,
  };
}

/**
 * Parses relative temporal cues (`"2 minutes ago"`, `"30 seconds ago"`, `"hace 2 minutos"`,
 * `"just now"`, `"earlier"`) and transcript-anchored phrases (`"before the router discussion"`,
 * `"during the Lisbon hotel part"`, `"after we talked about cloudflared"`) into a target window
 * `[windowStartMs, windowEndMs]`, explicitly flagging expired history when the window predates
 * `oldestRetainedAtMs`.
 */
export function parseTemporalAnchor(
  question: string,
  transcriptAnchors: readonly TranscriptAnchor[] | undefined,
  nowMs: number,
  options: ParseTemporalAnchorOptions = {},
): TemporalAnchorResult {
  const retentionMs =
    typeof options.retentionMs === "number" &&
    Number.isFinite(options.retentionMs) &&
    options.retentionMs > 0
      ? options.retentionMs
      : DEFAULT_RETENTION_MS;
  const oldestRetainedAtMs =
    typeof options.oldestRetainedAtMs === "number" &&
    Number.isFinite(options.oldestRetainedAtMs) &&
    options.oldestRetainedAtMs >= 0
      ? options.oldestRetainedAtMs
      : undefined;
  const minHalf =
    typeof options.minWindowHalfWidthMs === "number" &&
    Number.isFinite(options.minWindowHalfWidthMs) &&
    options.minWindowHalfWidthMs >= 0
      ? options.minWindowHalfWidthMs
      : DEFAULT_MIN_HALF_WIDTH_MS;
  const rawMaxHalf =
    typeof options.maxWindowHalfWidthMs === "number" &&
    Number.isFinite(options.maxWindowHalfWidthMs) &&
    options.maxWindowHalfWidthMs >= 0
      ? options.maxWindowHalfWidthMs
      : DEFAULT_MAX_HALF_WIDTH_MS;
  const maxHalf = Math.max(minHalf, rawMaxHalf);

  if (!Number.isFinite(nowMs) || nowMs < 0) {
    return {
      matched: false,
      kind: "none",
      windowStartMs: oldestRetainedAtMs ?? 0,
      windowEndMs: oldestRetainedAtMs ?? 0,
      historyStatus: "available",
      ...(oldestRetainedAtMs !== undefined ? { oldestRetainedAtMs } : {}),
    };
  }

  // 1. Explicit relative time phrases ("2 minutes ago", "30 seconds ago", "hace 2 minutos")
  // Checked before transcript clauses so phrases like "before 2 minutes ago" are never hijacked.
  const relative = matchRelativeTimePhrase(question);
  if (relative) {
    const anchorAtMs = nowMs - relative.offsetMs;
    const halfWidthMs = Math.min(maxHalf, Math.max(minHalf, Math.round(relative.offsetMs * 0.25)));
    const windowStartMs = anchorAtMs - halfWidthMs;
    const windowEndMs = Math.min(nowMs, anchorAtMs + halfWidthMs);
    const status = evaluateHistoryStatus(
      windowStartMs,
      windowEndMs,
      oldestRetainedAtMs,
      retentionMs,
      relative.matchedPhrase,
    );
    return {
      matched: true,
      kind: "relative_time",
      windowStartMs,
      windowEndMs,
      anchorAtMs,
      matchedPhrase: relative.matchedPhrase,
      historyStatus: status.historyStatus,
      ...(oldestRetainedAtMs !== undefined ? { oldestRetainedAtMs } : {}),
      ...(status.diagnostic ? { diagnostic: status.diagnostic } : {}),
    };
  }

  // 2. Transcript-anchored topic references ("before the router discussion", etc.)
  const transcriptMatch = matchTranscriptAnchor(question, transcriptAnchors);
  if (transcriptMatch) {
    let windowStartMs: number;
    let windowEndMs: number;
    let anchorAtMs: number;
    let kind: TemporalAnchorKind;

    if (transcriptMatch.relation === "before") {
      kind = "transcript_before";
      anchorAtMs = transcriptMatch.spanStartMs;
      windowStartMs = transcriptMatch.spanStartMs - TRANSCRIPT_BEFORE_SPAN_MS;
      windowEndMs = transcriptMatch.spanStartMs;
    } else if (transcriptMatch.relation === "after") {
      kind = "transcript_after";
      anchorAtMs = transcriptMatch.spanEndMs;
      windowStartMs = transcriptMatch.spanEndMs;
      windowEndMs = Math.min(nowMs, transcriptMatch.spanEndMs + TRANSCRIPT_AFTER_SPAN_MS);
    } else {
      kind = "transcript_during";
      anchorAtMs = Math.round((transcriptMatch.spanStartMs + transcriptMatch.spanEndMs) / 2);
      windowStartMs = transcriptMatch.spanStartMs - TRANSCRIPT_DURING_PAD_MS;
      windowEndMs = Math.min(nowMs, transcriptMatch.spanEndMs + TRANSCRIPT_DURING_PAD_MS);
    }

    const status = evaluateHistoryStatus(
      windowStartMs,
      windowEndMs,
      oldestRetainedAtMs,
      retentionMs,
      transcriptMatch.matchedPhrase,
    );

    return {
      matched: true,
      kind,
      windowStartMs,
      windowEndMs,
      anchorAtMs,
      matchedPhrase: transcriptMatch.matchedPhrase,
      matchedTranscriptAnchor: transcriptMatch.primaryAnchor,
      historyStatus: status.historyStatus,
      ...(oldestRetainedAtMs !== undefined ? { oldestRetainedAtMs } : {}),
      ...(status.diagnostic ? { diagnostic: status.diagnostic } : {}),
    };
  }

  const normalized = stripDiacritics(question).toLowerCase();

  // 3. Immediate recency ("just now", "a moment ago", "ahora mismo", "hace un momento")
  const justNowMatch =
    /\b(?:just\s+now|right\s+now|a\s+moment\s+ago|just\s+a\s+moment\s+ago|ahora\s+mismo|justo\s+ahora|hace\s+un\s+momento|recien)\b/u.exec(
      normalized,
    );
  if (justNowMatch) {
    const windowStartMs = Math.max(oldestRetainedAtMs ?? 0, nowMs - 15_000);
    return {
      matched: true,
      kind: "just_now",
      windowStartMs,
      windowEndMs: nowMs,
      anchorAtMs: nowMs,
      matchedPhrase: justNowMatch[0],
      historyStatus: "available",
      ...(oldestRetainedAtMs !== undefined ? { oldestRetainedAtMs } : {}),
    };
  }

  // 4. General earlier lookback ("earlier", "before", "a while ago", "antes")
  const earlierMatch =
    /\b(?:earlier|previously|a\s+while\s+ago|before|antes|hace\s+un\s+rato)\b/u.exec(normalized);
  if (earlierMatch) {
    return {
      matched: true,
      kind: "earlier_general",
      windowStartMs: oldestRetainedAtMs ?? 0,
      windowEndMs: nowMs,
      matchedPhrase: earlierMatch[0],
      historyStatus: "available",
      ...(oldestRetainedAtMs !== undefined ? { oldestRetainedAtMs } : {}),
    };
  }

  return {
    matched: false,
    kind: "none",
    windowStartMs: oldestRetainedAtMs ?? 0,
    windowEndMs: nowMs,
    historyStatus: "available",
    ...(oldestRetainedAtMs !== undefined ? { oldestRetainedAtMs } : {}),
  };
}

function isValidLuma(luma: LumaPlane, exactLength = false): boolean {
  const { width, height, data } = luma;
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return false;
  }
  const expected = width * height;
  if (!Number.isFinite(expected) || expected <= 0) return false;
  return exactLength ? data.length === expected : data.length >= expected;
}

/**
 * Downsamples a `LumaPlane` into a compact mean-centered `gridSize x gridSize` grayscale signature
 * (default 64 bytes) for fast, low-memory visual distinctiveness comparisons across retained frames.
 */
export function computeVisualSignature(luma: LumaPlane, gridSize = 8): Uint8Array {
  const safeGrid = Number.isFinite(gridSize) && gridSize > 0 ? gridSize : 8;
  const size = Math.max(2, Math.min(16, Math.floor(safeGrid)));
  if (!isValidLuma(luma)) {
    return new Uint8Array(size * size).fill(128);
  }
  const { width, height, data } = luma;
  const cells = new Float32Array(size * size);

  let mean = 0;
  for (let gy = 0; gy < size; gy += 1) {
    const y0 = Math.floor((gy * height) / size);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / size));
    for (let gx = 0; gx < size; gx += 1) {
      const x0 = Math.floor((gx * width) / size);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / size));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1 && y < height; y += 1) {
        const row = y * width;
        for (let x = x0; x < x1 && x < width; x += 1) {
          sum += data[row + x]!;
          count += 1;
        }
      }
      const avg = count > 0 ? sum / count : 0;
      cells[gy * size + gx] = avg;
      mean += avg;
    }
  }
  mean /= cells.length;

  const signature = new Uint8Array(cells.length);
  for (let i = 0; i < cells.length; i += 1) {
    // Shift mean to 128 so exposure/brightness drift cancels out cleanly.
    signature[i] = Math.max(0, Math.min(255, Math.round(cells[i]! - mean + 128)));
  }
  return signature;
}

/** Extracts the entropy-coded JPEG scan payload (after SOS `0xFF 0xDA`), or returns raw bytes. */
function extractJpegScanBytes(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return bytes;
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd9) break; // EOI
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // standalone
    if (offset + 1 >= bytes.length) break;
    const segmentLength = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (segmentLength < 2) break;
    if (marker === 0xda) {
      // SOS header ends at offset + segmentLength; scan payload follows until EOI.
      const scanStart = Math.min(bytes.length, offset + segmentLength);
      const scanEnd =
        bytes.length >= 2 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9
          ? bytes.length - 2
          : bytes.length;
      if (scanEnd > scanStart) return bytes.subarray(scanStart, scanEnd);
      break;
    }
    offset += segmentLength;
  }
  return bytes;
}

/**
 * Pure-JS fallback sharpness/detail score when no `LumaPlane` is attached to a `CameraFrame`.
 * Combines JPEG compressed bytes-per-pixel density with byte-level gradient & Shannon entropy:
 * sharper high-frequency text/edges produce more AC DCT coefficients and higher byte entropy than
 * flat or motion-blurred frames of the same dimensions.
 */
function scoreJpegBytesSharpness(frame: CameraFrame): number {
  if (
    !Number.isFinite(frame.width) ||
    !Number.isFinite(frame.height) ||
    frame.width <= 0 ||
    frame.height <= 0
  ) {
    return 0;
  }
  const pixels = frame.width * frame.height;
  if (!Number.isFinite(pixels) || pixels <= 0) return 0;

  const payload = extractJpegScanBytes(frame.bytes);
  if (payload.length === 0) return 0;

  const bytesPerPixel = payload.length / pixels;

  // Sample up to 4096 bytes evenly to keep scoring O(1) even on multi-megapixel frames.
  const stride = Math.max(1, Math.floor(payload.length / 4096));
  const hist = new Uint32Array(256);
  let sampleCount = 0;
  let gradientSum = 0;
  let prev = payload[0]!;
  for (let i = 0; i < payload.length; i += stride) {
    const value = payload[i]!;
    hist[value] = hist[value]! + 1;
    if (sampleCount > 0) gradientSum += Math.abs(value - prev);
    prev = value;
    sampleCount += 1;
  }

  let entropy = 0;
  for (let b = 0; b < 256; b += 1) {
    const count = hist[b]!;
    if (count === 0) continue;
    const p = count / sampleCount;
    entropy -= p * Math.log2(p);
  }
  const normalizedEntropy = entropy / 8; // [0..1]
  const meanGradient = sampleCount > 1 ? gradientSum / (sampleCount - 1) / 255 : 0; // [0..1]

  // Scale into a range comparable to Laplacian variance scores while strictly rewarding higher
  // detail density, entropy, and byte-level variation.
  return (normalizedEntropy * 0.55 + meanGradient * 0.45) * (1 + bytesPerPixel * 24) * 500;
}

function isRankableFrame(input: CameraFrame | RankableFrame): input is RankableFrame {
  return "frame" in input && input.frame !== undefined;
}

/**
 * Scores frame sharpness locally with zero model calls:
 * 1. Precomputed `sharpness` when supplied.
 * 2. Exact 4-neighbour Laplacian variance via `sharpness(luma)` when a `LumaPlane` is present.
 * 3. Lightweight pure-JS JPEG scan-density + byte-entropy/gradient proxy otherwise.
 */
export function scoreFrameSharpness(input: CameraFrame | RankableFrame): number {
  if (isRankableFrame(input)) {
    if (
      typeof input.sharpness === "number" &&
      Number.isFinite(input.sharpness) &&
      input.sharpness >= 0
    ) {
      return input.sharpness;
    }
    if (input.luma && isValidLuma(input.luma, true)) {
      const score = sharpness(input.luma);
      if (Number.isFinite(score) && score >= 0) return score;
    }
    const fallback = scoreJpegBytesSharpness(input.frame);
    return Number.isFinite(fallback) && fallback >= 0 ? fallback : 0;
  }
  const score = scoreJpegBytesSharpness(input);
  return Number.isFinite(score) && score >= 0 ? score : 0;
}

function signatureDistance(a: Uint8Array, b: Uint8Array): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return 1;
  let totalDiff = 0;
  let maxBlockDiff = 0;
  const side = Math.round(Math.sqrt(a.length));
  const use2x2 = side * side === a.length && side >= 4;

  for (let i = 0; i < a.length; i += 1) {
    totalDiff += Math.abs(a[i]! - b[i]!);
  }
  const meanDiff = totalDiff / (a.length * 255);

  if (use2x2) {
    for (let y = 0; y < side - 1; y += 2) {
      for (let x = 0; x < side - 1; x += 2) {
        const block =
          (Math.abs(a[y * side + x]! - b[y * side + x]!) +
            Math.abs(a[y * side + x + 1]! - b[y * side + x + 1]!) +
            Math.abs(a[(y + 1) * side + x]! - b[(y + 1) * side + x]!) +
            Math.abs(a[(y + 1) * side + x + 1]! - b[(y + 1) * side + x + 1]!)) /
          (4 * 255);
        if (block > maxBlockDiff) maxBlockDiff = block;
      }
    }
    return Math.min(1, meanDiff * 0.4 + maxBlockDiff * 0.6);
  }
  return Math.min(1, meanDiff);
}

function byteStreamDistance(a: Uint8Array, b: Uint8Array): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0 || b.length === 0) return 1;
  const lenRatio = Math.abs(a.length - b.length) / Math.max(a.length, b.length);
  const samples = 64;
  let diff = 0;
  for (let i = 0; i < samples; i += 1) {
    const idxA = Math.min(a.length - 1, Math.floor((i * a.length) / samples));
    const idxB = Math.min(b.length - 1, Math.floor((i * b.length) / samples));
    diff += Math.abs(a[idxA]! - b[idxB]!) / 255;
  }
  const sampleDiff = diff / samples;
  return Math.min(1, lenRatio * 0.35 + sampleDiff * 0.65);
}

/** Estimates normalized visual distance in `[0, 1]` between two candidate frames. */
export function visualDistanceBetween(a: RankableFrame, b: RankableFrame): number {
  if (
    a.luma &&
    b.luma &&
    isValidLuma(a.luma, true) &&
    isValidLuma(b.luma, true) &&
    a.luma.width === b.luma.width &&
    a.luma.height === b.luma.height
  ) {
    return changeBetween(a.luma, b.luma, 2);
  }
  if (a.visualSignature && b.visualSignature) {
    return signatureDistance(a.visualSignature, b.visualSignature);
  }
  if (a.luma && isValidLuma(a.luma) && b.visualSignature) {
    const side = Math.round(Math.sqrt(b.visualSignature.length));
    return signatureDistance(computeVisualSignature(a.luma, side), b.visualSignature);
  }
  if (a.visualSignature && b.luma && isValidLuma(b.luma)) {
    const side = Math.round(Math.sqrt(a.visualSignature.length));
    return signatureDistance(a.visualSignature, computeVisualSignature(b.luma, side));
  }
  return byteStreamDistance(a.frame.bytes, b.frame.bytes);
}

/**
 * Selects up to `maxFrames` sharp, visually distinct frames from `candidates`, returned in strict
 * chronological order (oldest-first). Suppresses near-duplicate blurry clusters so vision tokens
 * go to the clearest distinct views inside the target temporal window.
 */
export function selectDistinctSharpFrames(
  candidates: readonly RankableFrame[],
  options: SelectDistinctSharpFramesOptions = {},
): readonly SelectedRecallFrame[] {
  const maxFrames =
    typeof options.maxFrames === "number" &&
    Number.isFinite(options.maxFrames) &&
    options.maxFrames > 0
      ? Math.max(1, Math.floor(options.maxFrames))
      : DEFAULT_MAX_RECALL_FRAMES;
  if (candidates.length === 0) return [];

  const validCandidates = candidates.filter(
    (item) => Number.isFinite(item.frame.atMs) && item.frame.atMs >= 0,
  );
  if (validCandidates.length === 0) return [];

  const minVisualDistance =
    typeof options.minVisualDistance === "number" &&
    Number.isFinite(options.minVisualDistance) &&
    options.minVisualDistance >= 0
      ? options.minVisualDistance
      : DEFAULT_MIN_VISUAL_DISTANCE;
  const minTimeGapMs =
    typeof options.minTimeGapMs === "number" &&
    Number.isFinite(options.minTimeGapMs) &&
    options.minTimeGapMs >= 0
      ? options.minTimeGapMs
      : 0;
  const includeLatest = options.includeLatest === true;
  const targetAtMs =
    typeof options.targetAtMs === "number" && Number.isFinite(options.targetAtMs)
      ? options.targetAtMs
      : undefined;
  const fillWithNearDuplicates = options.fillWithNearDuplicates === true;

  const sorted = validCandidates.toSorted((a, b) => a.frame.atMs - b.frame.atMs);
  const scores = new Float64Array(sorted.length);
  let maxSharpness = 1e-6;
  for (let i = 0; i < sorted.length; i += 1) {
    const rawScore = scoreFrameSharpness(sorted[i]!);
    const safeScore = Number.isFinite(rawScore) && rawScore >= 0 ? rawScore : 0;
    scores[i] = safeScore;
    if (safeScore > maxSharpness) maxSharpness = safeScore;
  }
  const firstMs = sorted[0]!.frame.atMs;
  const lastMs = sorted[sorted.length - 1]!.frame.atMs;
  const rawSpan = lastMs - firstMs;
  const spanMs = Number.isFinite(rawSpan) && rawSpan > 0 ? rawSpan : 1;

  const chosenIndices: number[] = [];
  const chosenSet = new Set<number>();
  const chosenMeta = new Map<number, { sharpness: number; visualDistance: number }>();
  const minDistToChosen = new Float64Array(sorted.length).fill(1);

  const pickIndex = (index: number, distance: number) => {
    chosenIndices.push(index);
    chosenSet.add(index);
    chosenMeta.set(index, { sharpness: scores[index]!, visualDistance: distance });
    const picked = sorted[index]!;
    for (let i = 0; i < sorted.length; i += 1) {
      if (chosenSet.has(i)) continue;
      const dist = visualDistanceBetween(sorted[i]!, picked);
      const safeDist = Number.isFinite(dist) ? Math.max(0, Math.min(1, dist)) : 1;
      if (safeDist < minDistToChosen[i]!) minDistToChosen[i] = safeDist;
    }
  };

  if (includeLatest) {
    pickIndex(sorted.length - 1, 1);
  }

  while (chosenIndices.length < maxFrames) {
    let bestIdx = -1;
    let bestScore = Number.NEGATIVE_INFINITY;

    for (let i = 0; i < sorted.length; i += 1) {
      if (chosenSet.has(i)) continue;
      const dist = minDistToChosen[i]!;
      if (chosenIndices.length > 0 && dist < minVisualDistance) continue;

      if (minTimeGapMs > 0 && chosenIndices.length > 0) {
        const atMs = sorted[i]!.frame.atMs;
        let tooClose = false;
        for (const pickedIdx of chosenIndices) {
          if (Math.abs(sorted[pickedIdx]!.frame.atMs - atMs) < minTimeGapMs) {
            tooClose = true;
            break;
          }
        }
        if (tooClose) continue;
      }

      const normSharp = scores[i]! / maxSharpness;
      let temporalBonus = 0;
      if (targetAtMs !== undefined) {
        const distFromTarget = Math.abs(sorted[i]!.frame.atMs - targetAtMs);
        temporalBonus = Math.max(0, 1 - distFromTarget / spanMs);
      } else if (chosenIndices.length > 0) {
        let minGap = Number.POSITIVE_INFINITY;
        const atMs = sorted[i]!.frame.atMs;
        for (const pickedIdx of chosenIndices) {
          const gap = Math.abs(sorted[pickedIdx]!.frame.atMs - atMs);
          if (gap < minGap) minGap = gap;
        }
        temporalBonus = Math.min(1, minGap / spanMs);
      }

      const combined = normSharp * 0.65 + dist * 0.25 + temporalBonus * 0.1;
      if (combined > bestScore) {
        bestScore = combined;
        bestIdx = i;
      }
    }

    if (bestIdx >= 0) {
      pickIndex(bestIdx, minDistToChosen[bestIdx]!);
      continue;
    }

    if (!fillWithNearDuplicates || chosenIndices.length === 0) break;

    // Optional fallback fill when caller explicitly asks to pad up to maxFrames.
    let fallbackIdx = -1;
    let fallbackScore = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < sorted.length; i += 1) {
      if (chosenSet.has(i)) continue;
      const score = (scores[i]! / maxSharpness) * 0.7 + minDistToChosen[i]! * 0.3;
      if (score > fallbackScore) {
        fallbackScore = score;
        fallbackIdx = i;
      }
    }
    if (fallbackIdx < 0) break;
    pickIndex(fallbackIdx, minDistToChosen[fallbackIdx]!);
  }

  return chosenIndices
    .toSorted((a, b) => sorted[a]!.frame.atMs - sorted[b]!.frame.atMs)
    .map((index) => {
      const meta = chosenMeta.get(index)!;
      return {
        frame: sorted[index]!.frame,
        sharpness: meta.sharpness,
        visualDistance: meta.visualDistance,
      };
    });
}

const OCR_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  {
    label: "serial number",
    regex: /\b(?:serial\s*(?:number|no\.?|#)?|s\/n|numero\s+de\s+serie)\b/u,
  },
  { label: "label", regex: /\b(?:read\s+(?:the\s+)?label|on\s+the\s+label|etiqueta|sticker)\b/u },
  {
    label: "error text",
    regex:
      /\b(?:what\s+does\s+the\s+error\s+say|error\s+(?:message|code|text)|mensaje\s+de\s+error|codigo\s+de\s+error)\b/u,
  },
  { label: "zoom in", regex: /\b(?:zoom\s+in|closer\s+look|acerca(?:r)?\s+la\s+imagen)\b/u },
  { label: "ocr", regex: /\bocr\b/u },
  {
    label: "small text",
    regex:
      /\b(?:small\s+text|fine\s+print|tiny\s+(?:text|print|letters)|texto\s+pequeno|letra\s+pequena)\b/u,
  },
  {
    label: "read text",
    regex:
      /\b(?:read\s+(?:that|this|it|the\s+\w+)|what\s+does\s+(?:it|that|this|the\s+\w+)\s+say|que\s+(?:pone|dice)|lee(?:me)?\s+(?:eso|esto|la|el))\b/u,
  },
  {
    label: "identifier",
    regex:
      /\b(?:part\s+number|model\s+number|mac\s+address|ip\s+address|wi-?fi\s+password|passcode|barcode|qr\s+code|receipt|invoice|ingredients|license\s+plate)\b/u,
  },
];

function extractSpatialRegionHint(normalized: string): NormalizedCropRect | undefined {
  if (/\b(?:top|upper)[\s-]+left|arriba\s+a\s+la\s+izquierda\b/u.test(normalized)) {
    return { x: 0, y: 0, width: 0.6, height: 0.6, label: "top-left" };
  }
  if (/\b(?:top|upper)[\s-]+right|arriba\s+a\s+la\s+derecha\b/u.test(normalized)) {
    return { x: 0.4, y: 0, width: 0.6, height: 0.6, label: "top-right" };
  }
  if (/\b(?:bottom|lower)[\s-]+left|abajo\s+a\s+la\s+izquierda\b/u.test(normalized)) {
    return { x: 0, y: 0.4, width: 0.6, height: 0.6, label: "bottom-left" };
  }
  if (/\b(?:bottom|lower)[\s-]+right|abajo\s+a\s+la\s+derecha\b/u.test(normalized)) {
    return { x: 0.4, y: 0.4, width: 0.6, height: 0.6, label: "bottom-right" };
  }
  if (/\b(?:at\s+the\s+top|top\s+(?:half|edge|part)|upper\s+half|arriba)\b/u.test(normalized)) {
    return { x: 0, y: 0, width: 1, height: 0.6, label: "top" };
  }
  if (
    /\b(?:at\s+the\s+bottom|bottom\s+(?:half|edge|part)|lower\s+half|abajo)\b/u.test(normalized)
  ) {
    return { x: 0, y: 0.4, width: 1, height: 0.6, label: "bottom" };
  }
  if (/\b(?:on\s+the\s+left|left\s+(?:side|half)|a\s+la\s+izquierda)\b/u.test(normalized)) {
    return { x: 0, y: 0, width: 0.6, height: 1, label: "left" };
  }
  if (/\b(?:on\s+the\s+right|right\s+(?:side|half)|a\s+la\s+derecha)\b/u.test(normalized)) {
    return { x: 0.4, y: 0, width: 0.6, height: 1, label: "right" };
  }
  return undefined;
}

/**
 * Detects whether a user question asks for fine-detail reading / OCR (`"read the serial number"`,
 * `"read the label"`, `"what does the error say"`, `"zoom in"`, `"OCR"`, etc.) and suggests
 * focused crop regions.
 */
export function detectOcrDetailIntent(question: string): OcrDetailIntent {
  const normalized = stripDiacritics(question).toLowerCase();
  let matchedCue: string | undefined;
  for (const pattern of OCR_PATTERNS) {
    if (pattern.regex.test(normalized)) {
      matchedCue = pattern.label;
      break;
    }
  }
  if (!matchedCue) {
    return {
      isOcrOrFineDetail: false,
      preferFullResolution: false,
      suggestedCrops: [],
    };
  }
  const hinted = extractSpatialRegionHint(normalized);
  const center: NormalizedCropRect = {
    x: 0.15,
    y: 0.15,
    width: 0.7,
    height: 0.7,
    label: "center",
  };
  return {
    isOcrOrFineDetail: true,
    matchedCue,
    preferFullResolution: true,
    suggestedCrops: hinted ? [hinted, center] : [center],
  };
}

/**
 * Finds the highest-edge-energy tile inside a `LumaPlane` (typically where sharp text, labels,
 * or error dialogs sit) and returns a normalized crop rectangle centered on it.
 */
export function detectHighDetailCropRect(luma: LumaPlane): NormalizedCropRect {
  const { width, height, data } = luma;
  if (!isValidLuma(luma) || width < 4 || height < 4) {
    return { x: 0.15, y: 0.15, width: 0.7, height: 0.7, label: "center" };
  }

  const grid = 3;
  let bestGx = 1;
  let bestGy = 1;
  let bestEnergy = -1;

  for (let gy = 0; gy < grid; gy += 1) {
    const y0 = Math.max(1, Math.floor((gy * height) / grid));
    const y1 = Math.min(height - 1, Math.floor(((gy + 1) * height) / grid));
    for (let gx = 0; gx < grid; gx += 1) {
      const x0 = Math.max(1, Math.floor((gx * width) / grid));
      const x1 = Math.min(width - 1, Math.floor(((gx + 1) * width) / grid));
      let energy = 0;
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        const row = y * width;
        for (let x = x0; x < x1; x += 1) {
          const idx = row + x;
          const lap =
            data[idx - width]! +
            data[idx + width]! +
            data[idx - 1]! +
            data[idx + 1]! -
            4 * data[idx]!;
          energy += lap * lap;
          count += 1;
        }
      }
      const meanEnergy = count > 0 ? energy / count : 0;
      if (meanEnergy > bestEnergy) {
        bestEnergy = meanEnergy;
        bestGx = gx;
        bestGy = gy;
      }
    }
  }

  const cropWidth = 0.6;
  const cropHeight = 0.6;
  const centerX = (bestGx + 0.5) / grid;
  const centerY = (bestGy + 0.5) / grid;
  const x = Math.max(0, Math.min(1 - cropWidth, Math.round((centerX - cropWidth / 2) * 100) / 100));
  const y = Math.max(
    0,
    Math.min(1 - cropHeight, Math.round((centerY - cropHeight / 2) * 100) / 100),
  );
  return { x, y, width: cropWidth, height: cropHeight, label: "high-detail" };
}

/** Converts a normalized `[0..1]` crop rectangle into clamped pixel coordinates for a frame. */
export function toPixelCropRect(
  frame: Pick<CameraFrame, "width" | "height">,
  region: NormalizedCropRect,
): PixelCropRect {
  const safeW =
    Number.isFinite(frame.width) && frame.width > 0 ? Math.max(1, Math.round(frame.width)) : 1;
  const safeH =
    Number.isFinite(frame.height) && frame.height > 0 ? Math.max(1, Math.round(frame.height)) : 1;
  const rawX = Number.isFinite(region.x) ? region.x : 0;
  const rawY = Number.isFinite(region.y) ? region.y : 0;
  const rawW = Number.isFinite(region.width) && region.width > 0 ? region.width : 1;
  const rawH = Number.isFinite(region.height) && region.height > 0 ? region.height : 1;
  const clampedX = Math.max(0, Math.min(0.99, rawX));
  const clampedY = Math.max(0, Math.min(0.99, rawY));
  const clampedW = Math.max(0.01, Math.min(1 - clampedX, rawW));
  const clampedH = Math.max(0.01, Math.min(1 - clampedY, rawH));

  const x = Math.min(safeW - 1, Math.floor(clampedX * safeW));
  const y = Math.min(safeH - 1, Math.floor(clampedY * safeH));
  const width = Math.max(1, Math.min(safeW - x, Math.round(clampedW * safeW)));
  const height = Math.max(1, Math.min(safeH - y, Math.round(clampedH * safeH)));
  return { x, y, width, height, label: region.label };
}

function normalizeRequestedCrops(
  highResCrop: RecallFromBufferOptions["highResCrop"],
  ocrIntent: OcrDetailIntent,
  highDetailCropRect?: NormalizedCropRect,
  focusLuma?: LumaPlane,
): { highResMode: boolean; cropRegions: NormalizedCropRect[]; explicit: boolean } {
  if (highResCrop === false) return { highResMode: false, cropRegions: [], explicit: false };
  if (Array.isArray(highResCrop)) {
    return {
      highResMode: highResCrop.length > 0,
      cropRegions: [...highResCrop],
      explicit: true,
    };
  }
  if (highResCrop && typeof highResCrop === "object") {
    return {
      highResMode: true,
      cropRegions: [highResCrop as NormalizedCropRect],
      explicit: true,
    };
  }
  const highResMode = highResCrop === true || ocrIntent.isOcrOrFineDetail;
  if (!highResMode) return { highResMode: false, cropRegions: [], explicit: false };

  const regions: NormalizedCropRect[] = [...ocrIntent.suggestedCrops];
  const resolvedHighDetail =
    highDetailCropRect ?? (focusLuma ? detectHighDetailCropRect(focusLuma) : undefined);
  if (resolvedHighDetail && !regions.some((r) => r.label === resolvedHighDetail.label)) {
    regions.unshift(resolvedHighDetail);
  }
  if (regions.length === 0) {
    regions.push({ x: 0.15, y: 0.15, width: 0.7, height: 0.7, label: "center" });
  }
  return { highResMode: true, cropRegions: regions, explicit: false };
}

/**
 * Purely on-demand historical frame recall from the in-memory `FrameBuffer`:
 * 1. Resolves relative time or transcript-anchored phrases (`parseTemporalAnchor`).
 * 2. Explicitly returns `historyStatus: "expired"` with ZERO frames if the target window predates
 *    the oldest retained frame (never silently substituting unrelated recent frames).
 * 3. Ranks candidates by local sharpness + visual distinctiveness (`selectDistinctSharpFrames`).
 * 4. For fine-text / OCR questions, prioritizes full-resolution sharpest frames and optionally
 *    materializes focused region crops via `cropFrame`.
 */
export async function recallFramesFromBuffer(
  buffer: FrameBuffer,
  options: RecallFromBufferOptions,
): Promise<BufferRecallResult> {
  const oldest = buffer.oldest();
  const oldestRetainedAtMs = oldest?.atMs;
  const retentionMs = buffer.retentionMs();
  const ocrIntent = detectOcrDetailIntent(options.question);
  const temporalAnchor = parseTemporalAnchor(
    options.question,
    options.transcriptAnchors,
    options.nowMs,
    {
      oldestRetainedAtMs,
      retentionMs,
    },
  );

  const initialCrops = normalizeRequestedCrops(
    options.highResCrop,
    ocrIntent,
    undefined,
    options.focusLuma,
  );
  const highResMode = initialCrops.highResMode;
  let cropRegions = initialCrops.cropRegions;

  if (!oldest) {
    return {
      temporalAnchor,
      ocrIntent,
      historyStatus: "empty",
      diagnostic: "No frames are currently retained in the in-memory frame buffer.",
      frames: [],
      selected: [],
      cropRegions,
      materializedCropCount: 0,
      highResMode,
    };
  }

  if (temporalAnchor.historyStatus === "expired") {
    return {
      temporalAnchor,
      ocrIntent,
      historyStatus: "expired",
      oldestRetainedAtMs,
      diagnostic: temporalAnchor.diagnostic,
      frames: [],
      selected: [],
      cropRegions,
      materializedCropCount: 0,
      highResMode,
    };
  }

  const maxFrames =
    typeof options.maxFrames === "number" &&
    Number.isFinite(options.maxFrames) &&
    options.maxFrames > 0
      ? Math.max(1, Math.floor(options.maxFrames))
      : DEFAULT_MAX_RECALL_FRAMES;
  const targetedWindow =
    temporalAnchor.kind === "relative_time" ||
    temporalAnchor.kind === "transcript_before" ||
    temporalAnchor.kind === "transcript_during" ||
    temporalAnchor.kind === "transcript_after" ||
    temporalAnchor.kind === "just_now";

  const clampedStart = Math.max(0, temporalAnchor.windowStartMs);
  const clampedEnd = Math.max(clampedStart, temporalAnchor.windowEndMs);
  let rawFrames = buffer.between(clampedStart, clampedEnd);

  // If the anchor explicitly predates oldest retained and no frames exist in the partial window,
  // treat as expired rather than falling back to unrelated recent frames.
  if (rawFrames.length === 0 && targetedWindow) {
    if (
      temporalAnchor.historyStatus === "partial" ||
      (temporalAnchor.anchorAtMs !== undefined && temporalAnchor.anchorAtMs < oldestRetainedAtMs!)
    ) {
      return {
        temporalAnchor: { ...temporalAnchor, historyStatus: "expired" },
        ocrIntent,
        historyStatus: "expired",
        oldestRetainedAtMs,
        diagnostic:
          temporalAnchor.diagnostic ??
          `Requested window predates the ${formatRetentionMinutes(retentionMs)} in-memory frame buffer (oldest retained frame is at ${formatClockSeconds(oldestRetainedAtMs!)}).`,
        frames: [],
        selected: [],
        cropRegions,
        materializedCropCount: 0,
        highResMode,
      };
    }

    // No frames captured inside the narrow targeted window (e.g. gap between keyframes); expand
    // gently WITHOUT crossing directional anchors:
    // - `just_now`: never pull in 60s-old frames when the user asked about right now.
    // - `transcript_before`: expand only earlier (<= anchor/clampedEnd), never past the event.
    // - `transcript_after`: expand only later (>= anchor/clampedStart), never before the event.
    // - `relative_time` / `transcript_during`: expand symmetrically around the anchor.
    if (temporalAnchor.kind !== "just_now") {
      const safeNow =
        Number.isFinite(options.nowMs) && options.nowMs >= 0
          ? options.nowMs
          : (buffer.latest()?.atMs ?? clampedEnd);
      const anchor = temporalAnchor.anchorAtMs ?? clampedEnd;
      let expandStart: number;
      let expandEnd: number;
      if (temporalAnchor.kind === "transcript_before") {
        expandStart = Math.max(oldestRetainedAtMs!, clampedStart - 60_000);
        expandEnd = Math.min(safeNow, clampedEnd);
      } else if (temporalAnchor.kind === "transcript_after") {
        expandStart = Math.max(oldestRetainedAtMs!, clampedStart);
        expandEnd = Math.min(safeNow, clampedEnd + 60_000);
      } else {
        expandStart = Math.max(oldestRetainedAtMs!, anchor - 60_000);
        expandEnd = Math.min(safeNow, anchor + 60_000);
      }
      if (expandEnd >= expandStart) {
        rawFrames = buffer.between(expandStart, expandEnd);
      }
    }
  }

  if (rawFrames.length === 0) {
    return {
      temporalAnchor,
      ocrIntent,
      historyStatus: "empty",
      oldestRetainedAtMs,
      diagnostic: "No retained frames matched the requested time window.",
      frames: [],
      selected: [],
      cropRegions,
      materializedCropCount: 0,
      highResMode,
    };
  }

  const rankable: RankableFrame[] = [];
  let anyFrameHasHighDetail = false;
  for (const frame of rawFrames) {
    const meta = buffer.metadata(frame.id);
    const entry: RankableFrame = { frame };
    if (meta?.sharpness !== undefined) entry.sharpness = meta.sharpness;
    if (meta?.visualSignature) entry.visualSignature = meta.visualSignature;
    if (meta?.highDetailCropRect) anyFrameHasHighDetail = true;
    rankable.push(entry);
  }

  const plannedCropCount = initialCrops.explicit
    ? cropRegions.length
    : highResMode
      ? Math.max(
          cropRegions.length,
          ocrIntent.suggestedCrops.length + (anyFrameHasHighDetail || options.focusLuma ? 1 : 0),
          1,
        )
      : 0;

  const reserveCropSlots =
    highResMode && options.cropFrame && plannedCropCount > 0
      ? Math.min(2, plannedCropCount, Math.max(0, maxFrames - 1))
      : 0;

  const baseSelection = selectDistinctSharpFrames(rankable, {
    maxFrames: Math.max(1, maxFrames - reserveCropSlots),
    minVisualDistance: options.minVisualDistance,
    includeLatest: targetedWindow
      ? temporalAnchor.kind === "just_now"
      : (options.generalLookbackIncludeLatest ?? true),
    ...(temporalAnchor.anchorAtMs !== undefined ? { targetAtMs: temporalAnchor.anchorAtMs } : {}),
  });

  const selected: SelectedRecallFrame[] = [...baseSelection];
  const sharpestPick =
    baseSelection.length > 0
      ? baseSelection.reduce((best, item) => (item.sharpness > best.sharpness ? item : best))
      : undefined;

  if (highResMode && !initialCrops.explicit && sharpestPick) {
    const frameHighDetail = buffer.metadata(sharpestPick.frame.id)?.highDetailCropRect;
    cropRegions = normalizeRequestedCrops(
      options.highResCrop,
      ocrIntent,
      frameHighDetail,
      frameHighDetail ? undefined : options.focusLuma,
    ).cropRegions;
  }

  // Materialize high-resolution focused region crop(s) around the sharpest selected frame when
  // an OCR/fine-detail question is detected and a cropper is configured.
  let materializedCropCount = 0;
  if (reserveCropSlots > 0 && options.cropFrame && sharpestPick) {
    for (const region of cropRegions.slice(0, reserveCropSlots)) {
      let cropped: CameraFrame | Uint8Array | undefined;
      try {
        cropped = await options.cropFrame(sharpestPick.frame, region);
      } catch {
        continue;
      }
      if (!cropped) continue;
      const pixelRect = toPixelCropRect(sharpestPick.frame, region);
      const cropFrame: CameraFrame =
        cropped instanceof Uint8Array
          ? {
              id: `${sharpestPick.frame.id}-crop-${region.label}`,
              atMs: sharpestPick.frame.atMs,
              mime: "image/jpeg",
              bytes: cropped,
              width: pixelRect.width,
              height: pixelRect.height,
            }
          : cropped;
      selected.push({
        frame: cropFrame,
        sharpness: sharpestPick.sharpness,
        visualDistance: 1,
        isCrop: true,
        cropRegion: region,
      });
      materializedCropCount += 1;
    }
  }

  selected.sort((a, b) => a.frame.atMs - b.frame.atMs || (a.isCrop ? 1 : 0) - (b.isCrop ? 1 : 0));

  return {
    temporalAnchor,
    ocrIntent,
    historyStatus: temporalAnchor.historyStatus,
    oldestRetainedAtMs,
    ...(temporalAnchor.diagnostic ? { diagnostic: temporalAnchor.diagnostic } : {}),
    frames: selected.map((entry) => entry.frame),
    selected,
    cropRegions,
    materializedCropCount,
    highResMode,
  };
}
