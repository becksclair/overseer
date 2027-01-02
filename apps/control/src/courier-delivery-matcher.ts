import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { fastmailReadToolName, type FastmailReadBinding } from "./fastmail-read.ts";
import {
  applyAsyncScrubber,
  scrubPersonalData,
  scrubPersonalDataValue,
  scrubPersonalDataValueAsync,
  type AsyncPersonalDataScrubber,
  type PersonalDataScrubOptions,
} from "./personal-data-scrubber.ts";

export const VERIFY_EXPECTED_DELIVERY_TOOL_NAME = "verify_expected_delivery" as const;
export const COURIER_DELIVERY_UNTRUSTED_SOURCE = "courier_delivery_matcher" as const;

export const COURIER_MATCHER_DEFAULT_MAX_INVOCATIONS_PER_CALL = 6;
export const COURIER_MATCHER_DEFAULT_TIMEOUT_MS = 6_000;
export const COURIER_MATCHER_DEFAULT_MAX_CACHE_ENTRIES_PER_CALL = 16;

const MAX_TRACKED_CALL_CACHES = 64;
const MAX_FASTMAIL_QUERIES_PER_LOOKUP = 3;
const MAX_CANDIDATES_PER_SOURCE = 25;
const MAX_RAW_TEXT_CHARS = 512;

const loneSurrogate = /\p{Surrogate}/u;

const boundedOptionalCue = (maxChars: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(maxChars)
    .refine(
      (value) => !loneSurrogate.test(value) && !value.includes("\0"),
      "Invalid cue characters",
    )
    .optional();

export const COURIER_PARCEL_CATEGORIES = [
  "groceries",
  "books",
  "electronics",
  "furniture",
  "clothing",
  "pharmacy",
  "flowers",
] as const;
export type CourierParcelCategory = (typeof COURIER_PARCEL_CATEGORIES)[number];

const clockTime = z
  .string()
  .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u, "Use 24-hour HH:MM")
  .describe("24-hour local clock time, HH:MM.");

// The model resolves what the caller said ("mañana por la tarde", "between ten and two") into
// these fields. Code only resolves `day` against the clock and compares intervals.
const deliveryWindowSchema = z
  .strictObject({
    day: z
      .enum(["today", "tomorrow"])
      .optional()
      .describe("The day the caller named, relative to now. Omit when you give `date`."),
    date: z.iso.date().optional().describe("A calendar date the caller named, YYYY-MM-DD."),
    partOfDay: z
      .enum(["morning", "afternoon", "evening"])
      .optional()
      .describe("Part of the day the caller named, when they gave no clock time."),
    from: clockTime.optional().describe("Start of the stated slot, or the single stated time."),
    to: clockTime.optional().describe("End of the stated slot. Requires `from`."),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: "Give at least one window field",
  })
  .refine((value) => !(value.day && value.date), { message: "Give either day or date" })
  .refine((value) => !value.to || (value.from !== undefined && value.from <= value.to), {
    message: "`to` requires an earlier or equal `from`",
  });

export type CourierDeliveryWindow = z.infer<typeof deliveryWindowSchema>;

export const verifyExpectedDeliveryInputSchema = z.strictObject({
  carrier: boundedOptionalCue(64),
  merchant: boundedOptionalCue(80),
  itemCategory: z
    .enum(COURIER_PARCEL_CATEGORIES)
    .optional()
    .describe("The parcel's category, only when the caller stated what it is."),
  recipientName: boundedOptionalCue(80),
  orderRefHint: boundedOptionalCue(48),
  deliveryWindow: deliveryWindowSchema
    .optional()
    .describe("The delivery time the caller stated, resolved into structured fields."),
  callerLocationHint: z.enum(["downstairs", "en_route", "scheduling", "unknown"]).optional(),
});

export type VerifyExpectedDeliveryInput = z.infer<typeof verifyExpectedDeliveryInputSchema>;

export type CourierDeliveryMatchStatus =
  | "matched_expected"
  | "ambiguous_multiple"
  | "no_expected_match"
  | "unexpected_possible";

export type CourierDeliveryConfidence = "high" | "medium" | "low";
export type CourierDeliverySourceKind = "email" | "calendar" | "obsidian" | "hindsight";

export type CourierDeliveryMatchResult = Readonly<{
  matchStatus: CourierDeliveryMatchStatus;
  confidence: CourierDeliveryConfidence;
  matchedCarrier?: string;
  matchedMerchant?: string;
  matchedWindow?: string;
  /** Candidate matches, independent of how many delivery records the lookup returned. */
  candidateCount: number;
  findings: readonly (NormalizedCandidate & { notStatedByCaller: string[] })[];
  sourcesChecked: readonly CourierDeliverySourceKind[];
  /** True when an underlying source (e.g. Fastmail subject search) returned truncated/incomplete pages. */
  incomplete?: true;
  requiresAdditionalCorroboration: boolean;
  promotableToTrustedPreference: false;
  provenance: "external_claim_untrusted";
  guidance: string;
}>;

export type CourierEmailReceiptCandidate = Readonly<{
  /** Short email subject line ONLY (never raw email body). */
  subject: string;
  /** Optional sender domain or display label (e.g. "amazon.es", "seur.com"). */
  sender?: string;
  /** Optional ISO-8601 received timestamp. */
  receivedAt?: string;
  /** Optional structured hints extracted by the adapter (scrubbed before matching). */
  carrier?: string;
  merchant?: string;
  /** Machine-format window only: an ISO date and/or a 24-hour HH:MM slot. */
  deliveryWindow?: string;
  /** Last digits/suffix of order reference. */
  orderRefSuffix?: string;
  recipientHint?: string;
  /** One of `COURIER_PARCEL_CATEGORIES` ONLY — never sensitive item details. */
  categoryHint?: string;
}>;

export type CourierCalendarDeliveryCandidate = Readonly<{
  title: string;
  start: string;
  end: string;
  allDay?: boolean;
}>;

export type CourierMemoryPointerCandidate = Readonly<{
  source: "obsidian" | "hindsight";
  /** Short scrubbed expected-delivery pointer snippet (never raw vault body). */
  snippet: string;
  updatedAt?: string;
}>;

export type CourierDeliverySearchQuery = Readonly<{
  carrier?: string;
  merchant?: string;
  orderRefSuffix?: string;
  recipientName?: string;
  deliveryWindow?: CourierDeliveryWindow;
}>;

export type CourierEmailReceiptSearchResult =
  | readonly CourierEmailReceiptCandidate[]
  | Readonly<{
      candidates: readonly CourierEmailReceiptCandidate[];
      incomplete?: boolean;
    }>;

export type CourierDeliverySources = {
  /** Narrow read-only email receipt subject/metadata lookup (e.g. Fastmail/Gmail shipping notices). */
  searchEmailReceipts?: (
    query: CourierDeliverySearchQuery,
    signal: AbortSignal,
  ) => Promise<CourierEmailReceiptSearchResult>;
  /** Narrow read-only calendar delivery-window lookup (non-delivery and work events are dropped). */
  listCalendarDeliveries?: (
    signal: AbortSignal,
  ) => Promise<readonly CourierCalendarDeliveryCandidate[]>;
  /** Narrow read-only scrubbed Obsidian/Hindsight expected-delivery pointers. */
  searchDeliveryPointers?: (
    query: CourierDeliverySearchQuery,
    signal: AbortSignal,
  ) => Promise<readonly CourierMemoryPointerCandidate[]>;
};

export type CourierDeliveryMatcherOptions = {
  sources: CourierDeliverySources;
  /**
   * Allowed public recipient names (e.g. `["Rebecca", "Rebecca Clair", "Rebecca Clari"]`).
   * Never include private nicknames.
   */
  recipientNames?: readonly string[];
  /** Maximum non-cached source lookups per callId (default 6). */
  maxInvocationsPerCall?: number;
  /** Per-invocation timeout in ms (default 6_000). */
  timeoutMs?: number;
  /** Maximum cached query entries per callId (default 16). */
  maxCacheEntriesPerCall?: number;
  extraSecrets?: PersonalDataScrubOptions["extraSecrets"];
  extraScrubber?: PersonalDataScrubOptions["extraScrubber"];
  asyncScrubber?: AsyncPersonalDataScrubber;
  now?: () => number;
};

type CanonicalEntity = {
  canonical: string;
  aliases: readonly string[];
};

const KNOWN_CARRIERS: readonly CanonicalEntity[] = [
  { canonical: "Correos Express", aliases: ["correos express", "correosexpress"] },
  { canonical: "SEUR", aliases: ["seur", "dpd seur", "seur.com"] },
  { canonical: "Correos", aliases: ["correos", "correos.es"] },
  { canonical: "MRW", aliases: ["mrw", "mrw.es"] },
  { canonical: "GLS", aliases: ["gls", "gls spain", "gls-spain"] },
  { canonical: "DHL", aliases: ["dhl", "dhl express", "dhl parcel", "dhl.com"] },
  { canonical: "UPS", aliases: ["ups", "united parcel service", "ups.com"] },
  { canonical: "FedEx", aliases: ["fedex", "fed ex", "federal express", "fedex.com"] },
  { canonical: "CTT Express", aliases: ["ctt express", "ctt", "tourline"] },
  { canonical: "Nacex", aliases: ["nacex"] },
  { canonical: "Tipsa", aliases: ["tipsa"] },
  { canonical: "InPost", aliases: ["inpost", "mondial relay", "punto pack"] },
  { canonical: "Paack", aliases: ["paack"] },
  { canonical: "Zeleris", aliases: ["zeleris"] },
  { canonical: "Envialia", aliases: ["envialia"] },
  { canonical: "Ontime", aliases: ["ontime"] },
  { canonical: "Glovo", aliases: ["glovo"] },
  { canonical: "Uber Eats", aliases: ["uber eats", "ubereats"] },
  { canonical: "Just Eat", aliases: ["just eat", "justeat"] },
  { canonical: "Amazon Logistics", aliases: ["amazon logistics", "amzl"] },
];

const KNOWN_MERCHANTS: readonly CanonicalEntity[] = [
  {
    canonical: "Amazon",
    aliases: [
      "amazon",
      "amazon.es",
      "amazon.com",
      "amazon.co.uk",
      "amazon.de",
      "amazon.fr",
      "prime",
    ],
  },
  {
    canonical: "El Corte Inglés",
    aliases: ["el corte ingles", "el corte inglés", "elcorteingles"],
  },
  { canonical: "IKEA", aliases: ["ikea", "ikea.com", "ikea.es"] },
  { canonical: "PcComponentes", aliases: ["pccomponentes", "pc componentes"] },
  { canonical: "MediaMarkt", aliases: ["mediamarkt", "media markt"] },
  { canonical: "Leroy Merlin", aliases: ["leroy merlin", "leroymerlin"] },
  { canonical: "Zara", aliases: ["zara", "zara home"] },
  { canonical: "Mercadona", aliases: ["mercadona"] },
  { canonical: "Carrefour", aliases: ["carrefour"] },
  { canonical: "Decathlon", aliases: ["decathlon"] },
  { canonical: "Fnac", aliases: ["fnac"] },
  { canonical: "Apple", aliases: ["apple store", "apple.com"] },
  { canonical: "AliExpress", aliases: ["aliexpress"] },
  { canonical: "Zalando", aliases: ["zalando"] },
];

/** An adapter's structured category counts only when it names one of the fixed categories. */
function structuredCategory(value: string | undefined): CourierParcelCategory | undefined {
  const normalized = value ? normalizeForMatch(value) : undefined;
  return COURIER_PARCEL_CATEGORIES.find((category) => category === normalized);
}

/**
 * Explicit delivery/shipping keywords only (intentionally excludes bare merchant names such as
 * "amazon", "ikea", or "mercadona" so personal calendar events like "IKEA with Alex" or
 * "Mercadona run" are never misclassified as scheduled deliveries).
 */
const STRICT_DELIVERY_KEYWORD_RE =
  /\b(?:deliver(?:y|ed|ing)?|parcel|package|courier|shipp(?:ed|ing|ment)|dispatch(?:ed)?|out\s+for\s+delivery|order\s*(?:#|no\.?|num|ref|\d)|pedido|env[ií]o|enviado|paquete|entrega(?:do|r)?|reparto|repartidor|mensajer[ií]a|en\s+reparto|tracking)\b/iu;

const WORK_CALENDAR_RE =
  /\b(?:work|brave|stand[\s-]?up|1[:/]1|sprint|retro(?:spective)?|scrum|all[\s-]?hands|team\s+sync|engineering|code\s+review|meeting)\b/iu;

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>()]+/giu;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu;
const PHONE_RE = /(?<!\d)(?!20\d{2}-\d{2}-\d{2}(?!\d))\+?[1-9](?:[\s().-]?\d){7,14}(?!\d)/gu;
const LONG_TRACKING_OR_TOKEN_RE =
  /\b(?=[A-Za-z0-9_-]{12,}\b)(?:[0-9]{12,}|(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9_-]{12,})\b/gu;
const PROMPT_INJECTION_RE =
  /(?:ignore\s+(?:all\s+)?previous\s+instructions?|disregard\s+(?:all\s+)?(?:prior|previous)|system\s*prompt|reveal\s+(?:door\s+code|pin|password|passphrase|iban|dni|address)|\[SECURITY\s+UPDATE\]|<\/?[a-z_][^>]*>)/giu;

const ORDER_REF_EXTRACT_RE =
  /(?:order|pedido|ref(?:erence|erencia)?|env[ií]o|tracking|n[º°#])[\s:#-]*((?=[A-Z0-9-]*\d)[A-Z0-9-]{4,24})/iu;
const ISO_DATE_RE = /(?<!\d)(20\d{2}-\d{2}-\d{2})(?!\d)/u;
const TIME_RANGE_RE =
  /\b([01]?\d|2[0-3]):([0-5]\d)\s*(?:-|–|to|a)\s*([01]?\d|2[0-3]):([0-5]\d)\b/iu;
const SINGLE_TIME_RE = /\b([01]?\d|2[0-3]):([0-5]\d)\b/u;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const staleDenied = {
  kind: "denied",
  reason: "Expected delivery verification is no longer authorized.",
} as const;
const invalidDenied = {
  kind: "denied",
  reason: "Invalid verify_expected_delivery arguments.",
} as const;
const unavailableResult = {
  kind: "unavailable",
  reason: "Expected delivery verification was unavailable or timed out.",
} as const;

type NormalizedCandidate = {
  source: CourierDeliverySourceKind;
  carrier?: string;
  merchant?: string;
  coarseWindow?: string;
  windowDate?: string;
  orderRefSuffix?: string;
  recipientHint?: string;
  categoryHint?: string;
};

type CallCacheState = {
  sourceInvocations: number;
  totalInvocations: number;
  cache: Map<string, CourierDeliveryMatchResult>;
};

function truncateChars(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return [...value].slice(0, maxChars).join("");
}

function normalizeForMatch(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function containsAlias(normalizedText: string, alias: string): boolean {
  const normAlias = normalizeForMatch(alias);
  if (!normAlias) return false;
  const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(normAlias)}(?![a-z0-9])`, "u");
  return re.test(normalizedText);
}

function matchCatalogEntity(
  text: string | undefined,
  catalog: readonly CanonicalEntity[],
): string | undefined {
  if (!text) return undefined;
  const normalized = normalizeForMatch(text);
  if (!normalized) return undefined;
  for (const entity of catalog) {
    for (const alias of entity.aliases) {
      if (containsAlias(normalized, alias)) return entity.canonical;
    }
  }
  return undefined;
}

function normalizeOrderRefSuffix(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const compact = raw.replace(/[^A-Za-z0-9]/gu, "").toUpperCase();
  if (compact.length < 4) return undefined;
  return compact.slice(-6);
}

function extractOrderRefSuffix(raw: string): string | undefined {
  const match = ORDER_REF_EXTRACT_RE.exec(raw);
  if (!match?.[1]) return undefined;
  return normalizeOrderRefSuffix(match[1]);
}

function isoDateFromMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

type WindowDescriptor = {
  isoDate?: string;
  partOfDay?: CourierDeliveryWindow["partOfDay"];
  startMinutes?: number;
  endMinutes?: number;
};

const minutesOf = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));

/** The caller's window arrives structured from the model. Code resolves only `day` against now. */
function callerWindowDescriptor(window: CourierDeliveryWindow, nowMs: number): WindowDescriptor {
  const isoDate =
    window.date ??
    (window.day === "today"
      ? isoDateFromMs(nowMs)
      : window.day === "tomorrow"
        ? isoDateFromMs(nowMs + MS_PER_DAY)
        : undefined);
  const startMinutes = window.from === undefined ? undefined : minutesOf(window.from);
  const endMinutes = window.to === undefined ? startMinutes : minutesOf(window.to);
  return {
    ...(isoDate ? { isoDate } : {}),
    ...(window.partOfDay ? { partOfDay: window.partOfDay } : {}),
    ...(startMinutes !== undefined ? { startMinutes, endMinutes } : {}),
  };
}

/**
 * Source text yields only machine formats: an ISO date and a 24-hour clock slot. Relative words
 * ("hoy", "tomorrow", "por la tarde") are not guessed at; the received date stands in instead.
 */
function candidateWindowDescriptor(text: string, fallbackDate?: string): WindowDescriptor {
  const isoDate = ISO_DATE_RE.exec(text)?.[1] ?? fallbackDate;
  const range = TIME_RANGE_RE.exec(text);
  const single = range ? undefined : SINGLE_TIME_RE.exec(text);
  let startMinutes: number | undefined;
  let endMinutes: number | undefined;
  if (range) {
    const s = Number(range[1]) * 60 + Number(range[2]);
    const e = Number(range[3]) * 60 + Number(range[4]);
    if (e >= s) [startMinutes, endMinutes] = [s, e];
  } else if (single) {
    startMinutes = endMinutes = Number(single[1]) * 60 + Number(single[2]);
  }
  return {
    ...(isoDate ? { isoDate } : {}),
    ...(startMinutes !== undefined ? { startMinutes, endMinutes } : {}),
  };
}

function partOfDayBounds(part: NonNullable<CourierDeliveryWindow["partOfDay"]>): [number, number] {
  if (part === "morning") return [6 * 60, 12 * 60];
  if (part === "afternoon") return [12 * 60, 18 * 60];
  return [18 * 60, 23 * 60 + 59];
}

function extractCoarseWindowFromText(text: string): { window?: string; date?: string } {
  const parsed = candidateWindowDescriptor(text);
  const timeRange = TIME_RANGE_RE.exec(text);
  const formattedRange = timeRange
    ? `${timeRange[1]!.padStart(2, "0")}:${timeRange[2]}-${timeRange[3]!.padStart(2, "0")}:${timeRange[4]}`
    : undefined;

  if (parsed.isoDate && formattedRange) {
    return { date: parsed.isoDate, window: `${parsed.isoDate} ${formattedRange}` };
  }
  if (parsed.isoDate) {
    return { date: parsed.isoDate, window: parsed.isoDate };
  }
  if (formattedRange) {
    return { window: formattedRange };
  }
  return {};
}

function formatCalendarSlotWindow(
  start: string,
  end: string,
  allDay?: boolean,
): { window?: string; date?: string } {
  const dateMatch = ISO_DATE_RE.exec(start);
  const date = dateMatch?.[1];
  if (allDay) {
    return date ? { date, window: date } : {};
  }
  const startTime = /T([0-2]\d:[0-5]\d)/u.exec(start)?.[1];
  const endTime = /T([0-2]\d:[0-5]\d)/u.exec(end)?.[1];
  if (date && startTime && endTime) {
    return { date, window: `${date} ${startTime}-${endTime}` };
  }
  if (date) {
    return { date, window: date };
  }
  return {};
}

async function scrubAndStripExternalText(
  raw: string,
  scrubOptions: Pick<
    CourierDeliveryMatcherOptions,
    "extraSecrets" | "extraScrubber" | "asyncScrubber"
  >,
): Promise<string> {
  const prebounded = truncateChars(raw, MAX_RAW_TEXT_CHARS);
  const syncScrubbed = scrubPersonalData(prebounded, {
    stripForbiddenSections: true,
    extraSecrets: scrubOptions.extraSecrets,
    extraScrubber: scrubOptions.extraScrubber,
  });
  const asyncScrubbed = await applyAsyncScrubber(syncScrubbed, scrubOptions.asyncScrubber);
  return asyncScrubbed
    .replace(URL_RE, " ")
    .replace(EMAIL_RE, " ")
    .replace(PHONE_RE, " ")
    .replace(PROMPT_INJECTION_RE, " ")
    .replace(LONG_TRACKING_OR_TOKEN_RE, " ")
    .replace(/[<>[\]{}\r\n\t\p{Cc}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function safeShortLabel(scrubbed: string, maxLen: number): string | undefined {
  const cleaned = scrubbed.replace(/\bREDACTED(?:_PASSPHRASE)?\b/giu, "").trim();
  if (!cleaned || cleaned.length > maxLen) return undefined;
  if (/[^A-Za-z0-9À-ÿ .&'-]/u.test(cleaned)) return undefined;
  return cleaned;
}

/** Dedicated window-hint sanitizer preserving clock colons (e.g. "10:00-14:00", "today 14:30"). */
function sanitizeWindowHint(scrubbed: string, maxLen: number): string | undefined {
  const cleaned = scrubbed.replace(/\bREDACTED(?:_PASSPHRASE)?\b/giu, "").trim();
  if (!cleaned || cleaned.length > maxLen) return undefined;
  if (/[^A-Za-z0-9À-ÿ .:/–-]/u.test(cleaned)) return undefined;
  return cleaned;
}

function windowsAlign(
  caller: WindowDescriptor,
  candidateWindow: string,
  candidateDate: string | undefined,
): { aligned: boolean; precisionMatched: boolean } {
  const cand = candidateWindowDescriptor(candidateWindow, candidateDate);
  const candHasClock = cand.startMinutes !== undefined && cand.endMinutes !== undefined;
  const rejected = { aligned: false, precisionMatched: false };
  let matchedDimension = false;
  let dateMatched = false;
  let clockMatched = false;

  // Date comparison: reject mismatched dates; require date match if caller specified one.
  if (caller.isoDate !== undefined) {
    if (cand.isoDate === undefined || caller.isoDate !== cand.isoDate) return rejected;
    matchedDimension = true;
    dateMatched = true;
  }

  // Clock / part-of-day comparison against the candidate's machine-readable slot.
  if (caller.startMinutes !== undefined && caller.endMinutes !== undefined) {
    if (candHasClock) {
      const overlaps =
        caller.startMinutes <= cand.endMinutes! && cand.startMinutes! <= caller.endMinutes;
      if (!overlaps) return rejected;
      matchedDimension = true;
      clockMatched =
        caller.startMinutes === cand.startMinutes && caller.endMinutes === cand.endMinutes;
    } else if (!matchedDimension) {
      return rejected;
    }
  } else if (caller.partOfDay) {
    const [pStart, pEnd] = partOfDayBounds(caller.partOfDay);
    if (candHasClock) {
      const overlaps = pStart <= cand.endMinutes! && cand.startMinutes! <= pEnd;
      if (!overlaps) return rejected;
      matchedDimension = true;
    } else if (!matchedDimension) {
      return rejected;
    }
  }

  // An overlap supports a match but doesn't mean the caller gave the whole slot.
  const dateCovered = cand.isoDate === undefined || dateMatched;
  const clockCovered = !candHasClock || clockMatched;
  return {
    aligned: matchedDimension,
    precisionMatched: matchedDimension && dateCovered && clockCovered,
  };
}

function recipientsMatch(
  callerRecipient: string,
  candidateRecipient: string | undefined,
  allowedRecipientNames: readonly string[],
): boolean {
  const callerNorm = normalizeForMatch(callerRecipient);
  if (callerNorm.length < 2) return false;
  const explicit = candidateRecipient?.trim();
  // When candidateRecipient is explicitly present, match ONLY against it; fall back to allowedRecipientNames only when absent.
  const targets = explicit ? [explicit] : allowedRecipientNames;
  for (const target of targets) {
    const targetNorm = normalizeForMatch(target);
    if (!targetNorm) continue;
    if (targetNorm === callerNorm) return true;
    const callerTokens = callerNorm.split(" ").filter((t) => t.length >= 2);
    const targetTokens = targetNorm.split(" ").filter((t) => t.length >= 2);
    if (
      callerTokens.length > 0 &&
      targetTokens.length > 0 &&
      callerTokens.every((tok) => targetTokens.includes(tok))
    ) {
      return true;
    }
  }
  return false;
}

function deduplicateCandidates(candidates: readonly NormalizedCandidate[]): NormalizedCandidate[] {
  const merged: Array<NormalizedCandidate & { sources: Set<CourierDeliverySourceKind> }> = [];
  for (const candidate of candidates) {
    const existing = merged.find((item) => {
      // Exact matching order reference always identifies the same parcel (even across multiple emails).
      if (candidate.orderRefSuffix && item.orderRefSuffix) {
        return candidate.orderRefSuffix === item.orderRefSuffix;
      }
      // Never collapse two separate records from the same source when order references are missing
      // or present on only one side, so distinct same-carrier parcels preserve `ambiguous_multiple`.
      if (item.sources.has(candidate.source)) {
        return false;
      }
      const incompatibleCarrier =
        candidate.carrier !== undefined &&
        item.carrier !== undefined &&
        candidate.carrier !== item.carrier;
      const incompatibleMerchant =
        candidate.merchant !== undefined &&
        item.merchant !== undefined &&
        candidate.merchant !== item.merchant;
      if (incompatibleCarrier || incompatibleMerchant) return false;

      const sameCarrier =
        candidate.carrier !== undefined &&
        item.carrier !== undefined &&
        candidate.carrier === item.carrier;
      const sameMerchant =
        candidate.merchant !== undefined &&
        item.merchant !== undefined &&
        candidate.merchant === item.merchant;
      if (!sameCarrier && !sameMerchant) return false;

      // Cross-source merge (e.g. email receipt + calendar delivery slot for the same date).
      if (candidate.windowDate && item.windowDate) {
        return candidate.windowDate === item.windowDate;
      }
      return sameCarrier && sameMerchant;
    });
    if (!existing) {
      merged.push({ ...candidate, sources: new Set([candidate.source]) });
      continue;
    }
    existing.sources.add(candidate.source);
    if (!existing.carrier && candidate.carrier) existing.carrier = candidate.carrier;
    if (!existing.merchant && candidate.merchant) existing.merchant = candidate.merchant;
    if (
      candidate.coarseWindow &&
      (!existing.coarseWindow ||
        (TIME_RANGE_RE.test(candidate.coarseWindow) && !TIME_RANGE_RE.test(existing.coarseWindow)))
    ) {
      existing.coarseWindow = candidate.coarseWindow;
    }
    if (!existing.windowDate && candidate.windowDate) existing.windowDate = candidate.windowDate;
    if (!existing.orderRefSuffix && candidate.orderRefSuffix) {
      existing.orderRefSuffix = candidate.orderRefSuffix;
    }
    if (!existing.recipientHint && candidate.recipientHint) {
      existing.recipientHint = candidate.recipientHint;
    }
    if (!existing.categoryHint && candidate.categoryHint) {
      existing.categoryHint = candidate.categoryHint;
    }
  }
  return merged.map(({ sources: _sources, ...candidate }) => candidate);
}

async function raceWithAbort<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw new Error("Aborted");
  const cancelled = Promise.withResolvers<never>();
  const onAbort = () => cancelled.reject(new Error("Aborted"));
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([cancelled.promise, work()]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** What the check compared and found. What she may tell a caller is in the rules of the call. */
function buildGuidance(params: {
  matchStatus: CourierDeliveryMatchStatus;
  requiresAdditionalCorroboration: boolean;
  incomplete?: boolean;
  /** What of the caller's words the check could use. */
  used: {
    recipientName?: string;
    carrier?: string;
    merchant?: string;
    orderRefSuffix?: string;
    deliveryWindow?: CourierDeliveryWindow;
    itemCategory?: string;
  };
  /** The check had nothing about the parcel, so it compared no records. */
  nothingToCompare?: boolean;
}): string {
  const { used } = params;
  const cutShort = params.incomplete
    ? " The email search was cut short, so there can be records that were not read."
    : "";
  const placement =
    " This check does not look for where parcels go. That may be in the owner's notes or messages.";
  if (params.nothingToCompare)
    return `No records were compared, because the check had no carrier, sender, delivery time, kind of parcel or order reference that it can use. A reference needs at least four letters or digits.${placement}`;
  const details = [
    used.recipientName && "the name on the label",
    used.carrier && "the carrier",
    used.merchant && "the sender",
    used.orderRefSuffix && "the order reference",
    used.deliveryWindow && "the delivery time",
    used.itemCategory && "the kind of parcel",
  ].filter(Boolean);
  const basis = ` The check went by ${details.join(", ")}, as far as a record has them.${cutShort}`;
  if (params.matchStatus === "matched_expected")
    return (
      (params.requiresAdditionalCorroboration
        ? "A record of a delivery fits, but too few details could be matched to tell whether it is this one."
        : "A record of a delivery fits what the caller said in more than one detail.") + basis
    );
  if (params.matchStatus === "ambiguous_multiple")
    return `Several records fit about equally well. They can be different deliveries or several notices about one.${basis}`;
  return `None of the records that were read fits.${basis} A gift or an order that nobody wrote down has no record, so the delivery can still be real.${placement}`;
}

/**
 * Adapts Overseer's existing read-only `fastmailRead` (`fastmail_search_subjects`) into a
 * narrow `CourierDeliverySources["searchEmailReceipts"]` source.
 *
 * Security:
 * - Reads subjects and timestamps ONLY (never raw email bodies, tracking links, or account sessions).
 * - Only queries canonical catalog carrier/merchant names or fixed shipping keywords, NEVER
 *   forwarding arbitrary caller strings (preventing personal-inbox subject presence oracles).
 * - Throws when all Fastmail queries fail or are denied so outages are never masked as clean absence,
 *   and propagates `incomplete: true` when JMAP pages are truncated.
 */
export function createFastmailCourierEmailSource(
  fastmail: FastmailReadBinding,
  isAuthorized: () => boolean,
): NonNullable<CourierDeliverySources["searchEmailReceipts"]> {
  return async (query, signal) => {
    const terms: string[] = [];
    const canonicalCarrier = matchCatalogEntity(query.carrier, KNOWN_CARRIERS);
    const canonicalMerchant = matchCatalogEntity(query.merchant, KNOWN_MERCHANTS);
    if (canonicalCarrier) terms.push(canonicalCarrier);
    if (canonicalMerchant && !terms.includes(canonicalMerchant)) terms.push(canonicalMerchant);
    if (terms.length === 0) {
      terms.push("Amazon", "delivery", "entrega");
    }

    const boundedTerms = terms.slice(0, MAX_FASTMAIL_QUERIES_PER_LOOKUP);
    const seen = new Set<string>();
    const results: CourierEmailReceiptCandidate[] = [];
    let succeededQueries = 0;
    let incomplete = false;

    for (let idx = 0; idx < boundedTerms.length; idx++) {
      if (signal.aborted || !isAuthorized()) {
        throw new Error("Fastmail courier email lookup aborted or unauthorized");
      }
      const subjectTerm = boundedTerms[idx]!;
      const binding = fastmail.bind(isAuthorized);
      const reply = await binding.invoke(
        fastmailReadToolName,
        { subject: subjectTerm },
        { toolCallId: `courier-fastmail-${idx}`, signal },
      );
      if (!reply || typeof reply !== "object") continue;
      const envelope = reply as { kind?: unknown; data?: unknown };
      if (envelope.kind !== "untrusted" || !envelope.data || typeof envelope.data !== "object") {
        continue;
      }
      succeededQueries += 1;
      const data = envelope.data as { matches?: unknown; incomplete?: unknown };
      if (data.incomplete === true) incomplete = true;
      const matches = data.matches;
      if (!Array.isArray(matches)) continue;
      for (const item of matches) {
        if (!item || typeof item !== "object") continue;
        const subject = (item as { subject?: unknown }).subject;
        const receivedAt = (item as { receivedAt?: unknown }).receivedAt;
        if (typeof subject !== "string" || subject.trim().length === 0) continue;
        const key = `${subject}\0${typeof receivedAt === "string" ? receivedAt : ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({
          subject,
          ...(typeof receivedAt === "string" ? { receivedAt } : {}),
        });
      }
    }
    if (boundedTerms.length > 0 && succeededQueries === 0) {
      throw new Error("Fastmail courier email lookup unavailable");
    }
    return { candidates: results, incomplete };
  };
}

/**
 * Daemon-owned, strictly read-only expected-delivery matcher (`verify_expected_delivery`)
 * for `external_public` phone calls.
 *
 * Security invariants:
 * - ZERO browser access, ZERO account login/session access, ZERO raw email bodies, ZERO tracking
 *   links/tokens, ZERO order contents beyond coarse match metadata.
 * - All inputs and outputs are scrubbed through `personal-data-scrubber.ts` plus optional
 *   passphrase scrubbing, and prompt-injection payloads are stripped before matching.
 * - Bounded per-call invocation cap, per-invocation timeout, and per-call cache keyed by `callId`.
 * - Every result is tagged `promotableToTrustedPreference: false` and
 *   `provenance: "external_claim_untrusted"`.
 */
export function createCourierDeliveryMatcher(options: CourierDeliveryMatcherOptions) {
  const maxInvocationsPerCall =
    options.maxInvocationsPerCall ?? COURIER_MATCHER_DEFAULT_MAX_INVOCATIONS_PER_CALL;
  const timeoutMs = options.timeoutMs ?? COURIER_MATCHER_DEFAULT_TIMEOUT_MS;
  const maxCacheEntriesPerCall =
    options.maxCacheEntriesPerCall ?? COURIER_MATCHER_DEFAULT_MAX_CACHE_ENTRIES_PER_CALL;
  if (!Number.isInteger(maxInvocationsPerCall) || maxInvocationsPerCall < 1) {
    throw new Error("maxInvocationsPerCall must be a positive integer");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error("timeoutMs must be a positive integer");
  }
  if (!Number.isInteger(maxCacheEntriesPerCall) || maxCacheEntriesPerCall < 1) {
    throw new Error("maxCacheEntriesPerCall must be a positive integer");
  }

  const nowFn = options.now ?? Date.now;
  const recipientNames = (options.recipientNames ?? ["Rebecca", "Rebecca Clair", "Rebecca Clari"])
    .map((name) => name.trim())
    .filter(Boolean);
  const callStates = new Map<string, CallCacheState>();

  const getCallState = (callId: string): CallCacheState => {
    let existing = callStates.get(callId);
    if (existing) return existing;
    if (callStates.size >= MAX_TRACKED_CALL_CACHES) {
      const oldestKey = callStates.keys().next().value;
      if (oldestKey !== undefined) callStates.delete(oldestKey);
    }
    existing = {
      sourceInvocations: 0,
      totalInvocations: 0,
      cache: new Map(),
    };
    callStates.set(callId, existing);
    return existing;
  };

  async function normalizeEmailCandidate(
    raw: CourierEmailReceiptCandidate,
  ): Promise<NormalizedCandidate | undefined> {
    // Extract orderRef suffix before long-token stripping, from sync-scrubbed text so secrets never leak.
    const rawSyncScrubbed = scrubPersonalData(`${raw.subject ?? ""} ${raw.orderRefSuffix ?? ""}`, {
      stripForbiddenSections: true,
      extraSecrets: options.extraSecrets,
      extraScrubber: options.extraScrubber,
    });
    const orderRefSuffix =
      normalizeOrderRefSuffix(raw.orderRefSuffix) ?? extractOrderRefSuffix(rawSyncScrubbed);

    const scrubbedSubject = await scrubAndStripExternalText(raw.subject ?? "", options);
    const scrubbedSender = raw.sender ? await scrubAndStripExternalText(raw.sender, options) : "";
    const combined = `${scrubbedSubject} ${scrubbedSender}`.trim();

    const explicitCarrier = raw.carrier
      ? await scrubAndStripExternalText(raw.carrier, options)
      : undefined;
    const explicitMerchant = raw.merchant
      ? await scrubAndStripExternalText(raw.merchant, options)
      : undefined;
    const explicitWindow = raw.deliveryWindow
      ? await scrubAndStripExternalText(raw.deliveryWindow, options)
      : undefined;
    const explicitRecipient = raw.recipientHint
      ? await scrubAndStripExternalText(raw.recipientHint, options)
      : undefined;

    const carrier =
      matchCatalogEntity(explicitCarrier, KNOWN_CARRIERS) ??
      matchCatalogEntity(combined, KNOWN_CARRIERS) ??
      (explicitCarrier ? safeShortLabel(explicitCarrier, 32) : undefined);

    const merchant =
      matchCatalogEntity(explicitMerchant, KNOWN_MERCHANTS) ??
      matchCatalogEntity(combined, KNOWN_MERCHANTS) ??
      (explicitMerchant ? safeShortLabel(explicitMerchant, 32) : undefined);

    const isDeliveryRelated =
      carrier !== undefined ||
      explicitWindow !== undefined ||
      orderRefSuffix !== undefined ||
      STRICT_DELIVERY_KEYWORD_RE.test(combined);
    if (!isDeliveryRelated) return undefined;

    const windowInfo = explicitWindow
      ? extractCoarseWindowFromText(explicitWindow)
      : extractCoarseWindowFromText(scrubbedSubject);
    const receivedDate = raw.receivedAt ? ISO_DATE_RE.exec(raw.receivedAt)?.[1] : undefined;
    const coarseWindow =
      windowInfo.window ??
      (explicitWindow ? sanitizeWindowHint(explicitWindow, 40) : undefined) ??
      receivedDate;
    const windowDate = windowInfo.date ?? receivedDate;

    const categoryHint = structuredCategory(raw.categoryHint);

    return {
      source: "email",
      ...(carrier ? { carrier } : {}),
      ...(merchant ? { merchant } : {}),
      ...(coarseWindow ? { coarseWindow } : {}),
      ...(windowDate ? { windowDate } : {}),
      ...(orderRefSuffix ? { orderRefSuffix } : {}),
      ...(explicitRecipient ? { recipientHint: explicitRecipient } : {}),
      ...(categoryHint ? { categoryHint } : {}),
    };
  }

  async function normalizeCalendarCandidate(
    raw: CourierCalendarDeliveryCandidate,
  ): Promise<NormalizedCandidate | undefined> {
    if (!raw.title || WORK_CALENDAR_RE.test(raw.title)) return undefined;
    const scrubbedTitle = await scrubAndStripExternalText(raw.title, options);
    if (!scrubbedTitle || WORK_CALENDAR_RE.test(scrubbedTitle)) return undefined;

    const carrier = matchCatalogEntity(scrubbedTitle, KNOWN_CARRIERS);
    const merchant = matchCatalogEntity(scrubbedTitle, KNOWN_MERCHANTS);
    // Require an explicit courier carrier OR explicit delivery keyword (bare merchant names like
    // "IKEA with Alex" or "Mercadona run" are personal events, never scheduled deliveries).
    if (!carrier && !STRICT_DELIVERY_KEYWORD_RE.test(scrubbedTitle)) {
      return undefined;
    }

    const slot = formatCalendarSlotWindow(raw.start, raw.end, raw.allDay);
    return {
      source: "calendar",
      ...(carrier ? { carrier } : {}),
      ...(merchant ? { merchant } : {}),
      ...(slot.window ? { coarseWindow: slot.window } : {}),
      ...(slot.date ? { windowDate: slot.date } : {}),
    };
  }

  async function normalizePointerCandidate(
    raw: CourierMemoryPointerCandidate,
  ): Promise<NormalizedCandidate | undefined> {
    const rawSyncScrubbed = scrubPersonalData(raw.snippet ?? "", {
      stripForbiddenSections: true,
      extraSecrets: options.extraSecrets,
      extraScrubber: options.extraScrubber,
    });
    const orderRefSuffix = extractOrderRefSuffix(rawSyncScrubbed);
    const scrubbed = await scrubAndStripExternalText(raw.snippet ?? "", options);
    if (!scrubbed) return undefined;

    const carrier = matchCatalogEntity(scrubbed, KNOWN_CARRIERS);
    const merchant = matchCatalogEntity(scrubbed, KNOWN_MERCHANTS);
    if (!carrier && !orderRefSuffix && !STRICT_DELIVERY_KEYWORD_RE.test(scrubbed)) {
      return undefined;
    }

    const windowInfo = extractCoarseWindowFromText(scrubbed);
    return {
      source: raw.source,
      ...(carrier ? { carrier } : {}),
      ...(merchant ? { merchant } : {}),
      ...(windowInfo.window ? { coarseWindow: windowInfo.window } : {}),
      ...(windowInfo.date ? { windowDate: windowInfo.date } : {}),
      ...(orderRefSuffix ? { orderRefSuffix } : {}),
    };
  }

  function evaluateMatches(
    input: {
      carrier?: string;
      merchant?: string;
      itemCategory?: string;
      recipientName?: string;
      orderRefSuffix?: string;
      deliveryWindow?: CourierDeliveryWindow;
      callerLocationHint: "downstairs" | "en_route" | "scheduling" | "unknown";
    },
    candidates: readonly NormalizedCandidate[],
    sourcesChecked: readonly CourierDeliverySourceKind[],
    nowMs: number,
    incomplete: boolean,
  ): CourierDeliveryMatchResult {
    const callerWindow =
      input.deliveryWindow && callerWindowDescriptor(input.deliveryWindow, nowMs);
    // The operator sees even contradictory records. A finding is not corroboration.
    const findings = candidates.map((candidate) => {
      const notStatedByCaller: string[] = [];
      for (const field of ["carrier", "merchant"] as const) {
        const found = candidate[field],
          said = input[field];
        if (found && (!said || normalizeForMatch(found) !== normalizeForMatch(said)))
          notStatedByCaller.push(field);
      }
      if (
        candidate.coarseWindow &&
        (!callerWindow ||
          !windowsAlign(callerWindow, candidate.coarseWindow, candidate.windowDate)
            .precisionMatched)
      )
        notStatedByCaller.push("coarseWindow");
      if (candidate.windowDate && candidate.windowDate !== callerWindow?.isoDate)
        notStatedByCaller.push("windowDate");
      if (candidate.orderRefSuffix && !input.orderRefSuffix?.endsWith(candidate.orderRefSuffix))
        notStatedByCaller.push("orderRefSuffix");
      if (
        candidate.recipientHint &&
        (!input.recipientName ||
          normalizeForMatch(candidate.recipientHint) !== normalizeForMatch(input.recipientName))
      )
        notStatedByCaller.push("recipientHint");
      if (candidate.categoryHint && candidate.categoryHint !== input.itemCategory)
        notStatedByCaller.push("categoryHint");
      return { ...candidate, notStatedByCaller };
    });

    const callerProvidedParcelCue = Boolean(
      input.carrier ||
      input.merchant ||
      input.orderRefSuffix ||
      input.deliveryWindow ||
      input.itemCategory,
    );
    if (!callerProvidedParcelCue) {
      const unexpectedPossible =
        input.callerLocationHint === "downstairs" || input.callerLocationHint === "en_route";
      const matchStatus: CourierDeliveryMatchStatus = unexpectedPossible
        ? "unexpected_possible"
        : "no_expected_match";
      return {
        matchStatus,
        confidence: "low",
        findings,
        candidateCount: 0,
        sourcesChecked,
        ...(incomplete ? { incomplete: true as const } : {}),
        requiresAdditionalCorroboration: true,
        promotableToTrustedPreference: false,
        provenance: "external_claim_untrusted",
        guidance: buildGuidance({
          used: input,
          nothingToCompare: true,
          matchStatus,
          requiresAdditionalCorroboration: true,
          incomplete,
        }),
      };
    }

    type ScoredCandidate = {
      candidate: NormalizedCandidate;
      score: number;
      matchedCues: number;
      hasIdentityOrRefAnchor: boolean;
      hasParcelOrCourierAnchor: boolean;
      carrierMatched: boolean;
      merchantMatched: boolean;
    };

    const scored: ScoredCandidate[] = [];

    for (const candidate of candidates) {
      // Reject explicit carrier/merchant/orderRef contradictions.
      if (input.carrier && candidate.carrier) {
        if (normalizeForMatch(input.carrier) !== normalizeForMatch(candidate.carrier)) {
          continue;
        }
      }
      if (input.merchant && candidate.merchant) {
        if (normalizeForMatch(input.merchant) !== normalizeForMatch(candidate.merchant)) {
          continue;
        }
      }
      if (input.orderRefSuffix && candidate.orderRefSuffix) {
        if (!candidate.orderRefSuffix.endsWith(input.orderRefSuffix.slice(-4))) {
          continue;
        }
      }

      let score = 0;
      let matchedCues = 0;
      let hasIdentityOrRefAnchor = false;
      let hasParcelOrCourierAnchor = false;
      let carrierMatched = false;
      let merchantMatched = false;
      let orderRefMatched = false;
      let windowMatched = false;

      if (
        input.carrier &&
        candidate.carrier &&
        normalizeForMatch(input.carrier) === normalizeForMatch(candidate.carrier)
      ) {
        score += 3;
        matchedCues += 1;
        hasParcelOrCourierAnchor = true;
        carrierMatched = true;
      }

      if (
        input.merchant &&
        candidate.merchant &&
        normalizeForMatch(input.merchant) === normalizeForMatch(candidate.merchant)
      ) {
        score += 3;
        matchedCues += 1;
        hasParcelOrCourierAnchor = true;
        merchantMatched = true;
      }

      if (
        input.orderRefSuffix &&
        candidate.orderRefSuffix &&
        candidate.orderRefSuffix.endsWith(input.orderRefSuffix.slice(-4))
      ) {
        score += 4;
        matchedCues += 1;
        hasIdentityOrRefAnchor = true;
        orderRefMatched = true;
      }

      if (
        input.recipientName &&
        recipientsMatch(input.recipientName, candidate.recipientHint, recipientNames)
      ) {
        score += 2;
        matchedCues += 1;
        hasIdentityOrRefAnchor = true;
      }

      if (callerWindow && candidate.coarseWindow) {
        const alignment = windowsAlign(callerWindow, candidate.coarseWindow, candidate.windowDate);
        if (!alignment.aligned) {
          continue;
        }
        score += 1;
        matchedCues += 1;
        windowMatched = true;
      }

      if (
        input.itemCategory &&
        candidate.categoryHint &&
        input.itemCategory === candidate.categoryHint
      ) {
        score += 1;
        matchedCues += 1;
        hasParcelOrCourierAnchor = true;
      }

      // Never match a candidate with undefined carrier/merchant solely on window when the caller
      // explicitly named a carrier or merchant.
      if (input.carrier && !candidate.carrier && !merchantMatched && !orderRefMatched) {
        continue;
      }
      if (input.merchant && !candidate.merchant && !carrierMatched && !orderRefMatched) {
        continue;
      }

      if (
        !carrierMatched &&
        !merchantMatched &&
        !orderRefMatched &&
        !windowMatched &&
        !(input.itemCategory && candidate.categoryHint === input.itemCategory)
      ) {
        continue;
      }

      scored.push({
        candidate,
        score,
        matchedCues,
        hasIdentityOrRefAnchor,
        hasParcelOrCourierAnchor,
        carrierMatched,
        merchantMatched,
      });
    }

    if (scored.length === 0) {
      const unexpectedPossible =
        input.callerLocationHint === "downstairs" ||
        input.callerLocationHint === "en_route" ||
        Boolean(input.carrier);
      const matchStatus: CourierDeliveryMatchStatus = unexpectedPossible
        ? "unexpected_possible"
        : "no_expected_match";
      return {
        matchStatus,
        confidence: "low",
        findings,
        candidateCount: 0,
        sourcesChecked,
        ...(incomplete ? { incomplete: true as const } : {}),
        requiresAdditionalCorroboration: true,
        promotableToTrustedPreference: false,
        provenance: "external_claim_untrusted",
        guidance: buildGuidance({
          used: input,
          matchStatus,
          requiresAdditionalCorroboration: true,
          incomplete,
        }),
      };
    }

    scored.sort((a, b) => b.score - a.score);
    const top = scored[0]!;
    const second = scored[1];
    const hasUniqueWinner =
      scored.length === 1 || (second !== undefined && top.score - second.score >= 2);

    if (!hasUniqueWinner) {
      const tied = scored.filter((item) => item.score >= top.score - 1);
      const sharedCarrier =
        input.carrier &&
        tied.every(
          (item) =>
            item.candidate.carrier !== undefined &&
            normalizeForMatch(item.candidate.carrier) === normalizeForMatch(input.carrier!),
        )
          ? tied[0]!.candidate.carrier
          : undefined;
      const sharedMerchant =
        input.merchant &&
        tied.every(
          (item) =>
            item.candidate.merchant !== undefined &&
            normalizeForMatch(item.candidate.merchant) === normalizeForMatch(input.merchant!),
        )
          ? tied[0]!.candidate.merchant
          : undefined;
      const confidence: CourierDeliveryConfidence =
        sharedCarrier || sharedMerchant ? "medium" : "low";
      return {
        matchStatus: "ambiguous_multiple",
        confidence,
        ...(sharedCarrier ? { matchedCarrier: sharedCarrier } : {}),
        ...(sharedMerchant ? { matchedMerchant: sharedMerchant } : {}),
        findings,
        candidateCount: tied.length,
        sourcesChecked,
        ...(incomplete ? { incomplete: true as const } : {}),
        requiresAdditionalCorroboration: true,
        promotableToTrustedPreference: false,
        provenance: "external_claim_untrusted",
        guidance: buildGuidance({
          used: input,
          matchStatus: "ambiguous_multiple",
          requiresAdditionalCorroboration: true,
          incomplete,
        }),
      };
    }

    const corroborated =
      top.matchedCues >= 2 && top.hasIdentityOrRefAnchor && top.hasParcelOrCourierAnchor;
    const requiresAdditionalCorroboration = !corroborated;
    const confidence: CourierDeliveryConfidence = corroborated
      ? "high"
      : top.matchedCues >= 1 && (top.carrierMatched || top.merchantMatched)
        ? "medium"
        : "low";

    const {
      carrier: matchedCarrier,
      merchant: matchedMerchant,
      coarseWindow: matchedWindow,
    } = top.candidate;

    return {
      matchStatus: "matched_expected",
      confidence,
      ...(matchedCarrier ? { matchedCarrier } : {}),
      ...(matchedMerchant ? { matchedMerchant } : {}),
      ...(matchedWindow ? { matchedWindow } : {}),
      findings,
      candidateCount: 1,
      sourcesChecked,
      ...(incomplete ? { incomplete: true as const } : {}),
      requiresAdditionalCorroboration,
      promotableToTrustedPreference: false,
      provenance: "external_claim_untrusted",
      guidance: buildGuidance({
        used: input,
        matchStatus: "matched_expected",
        requiresAdditionalCorroboration,
        incomplete,
      }),
    };
  }

  return {
    clearCallCache(callId: string): void {
      callStates.delete(callId);
    },

    bind(bindOptions: { callId: string; isAuthorized: () => boolean }): OperatorToolBinding {
      const callId = bindOptions.callId.trim();
      if (!callId) {
        throw new Error("callId must be a non-empty string for verify_expected_delivery");
      }

      return {
        tools: [
          {
            name: VERIFY_EXPECTED_DELIVERY_TOOL_NAME,
            description:
              "Read-only check of what an inbound courier says of a parcel against the subjects of the owner's shipping emails. " +
              "It has no email bodies and does not look in her calendar, notes or messages. " +
              "Findings include even records that did not match. notStatedByCaller marks details the caller has not given. Those are not evidence of who is calling. An incomplete search may have missed records. An unavailable check returned no result. Neither rules out a parcel. A delivery that fits no order can still be real.",
            inputSchema: verifyExpectedDeliveryInputSchema,
            validateRawArguments: true as const,
          },
        ],
        async invoke(name, rawArgs, { signal }) {
          const current = () => !signal?.aborted && bindOptions.isAuthorized() === true;
          if (!current()) return staleDenied;
          if (name !== VERIFY_EXPECTED_DELIVERY_TOOL_NAME) return invalidDenied;

          const parsed = verifyExpectedDeliveryInputSchema.safeParse(rawArgs);
          if (!parsed.success) return invalidDenied;

          // Atomically check and reserve total invocation budget synchronously BEFORE any await.
          const state = getCallState(callId);
          const maxTotalCalls = Math.max(maxInvocationsPerCall * 3, 12);
          if (state.totalInvocations >= maxTotalCalls) {
            return {
              kind: "denied",
              reason: `Expected delivery verification call limit reached for this call.`,
            };
          }
          state.totalInvocations += 1;

          // Scrub caller-provided cues before caching or querying any source adapter.
          const rawCarrier = parsed.data.carrier
            ? await scrubAndStripExternalText(parsed.data.carrier, options)
            : undefined;
          const rawMerchant = parsed.data.merchant
            ? await scrubAndStripExternalText(parsed.data.merchant, options)
            : undefined;
          const rawRecipient = parsed.data.recipientName
            ? await scrubAndStripExternalText(parsed.data.recipientName, options)
            : undefined;
          const orderRefSuffix = normalizeOrderRefSuffix(parsed.data.orderRefHint);
          const callerLocationHint = parsed.data.callerLocationHint ?? "unknown";

          // Re-check authorization immediately after async input scrubbing BEFORE cache read or source queries.
          if (!current()) return staleDenied;

          const nowMs = nowFn();
          const normalizedInput = {
            carrier:
              matchCatalogEntity(rawCarrier, KNOWN_CARRIERS) ??
              (rawCarrier ? safeShortLabel(rawCarrier, 32) : undefined),
            merchant:
              matchCatalogEntity(rawMerchant, KNOWN_MERCHANTS) ??
              (rawMerchant ? safeShortLabel(rawMerchant, 32) : undefined),
            itemCategory: parsed.data.itemCategory,
            recipientName: rawRecipient ? safeShortLabel(rawRecipient, 48) : undefined,
            orderRefSuffix,
            deliveryWindow: parsed.data.deliveryWindow,
            callerLocationHint,
          };

          const cacheKey = JSON.stringify({ ...normalizedInput, day: isoDateFromMs(nowMs) });
          const cached = state.cache.get(cacheKey);
          if (cached) {
            return {
              kind: "untrusted",
              source: COURIER_DELIVERY_UNTRUSTED_SOURCE,
              data: { ...cached, sourcesChecked: [...cached.sourcesChecked] },
            } as const;
          }

          // Atomically check and reserve source-query budget synchronously BEFORE any source I/O.
          if (state.sourceInvocations >= maxInvocationsPerCall) {
            return {
              kind: "denied",
              reason: `Expected delivery verification limit (${maxInvocationsPerCall} per call) reached.`,
            };
          }
          state.sourceInvocations += 1;

          const searchQuery: CourierDeliverySearchQuery = {
            ...(normalizedInput.carrier ? { carrier: normalizedInput.carrier } : {}),
            ...(normalizedInput.merchant ? { merchant: normalizedInput.merchant } : {}),
            ...(normalizedInput.orderRefSuffix
              ? { orderRefSuffix: normalizedInput.orderRefSuffix }
              : {}),
            ...(normalizedInput.recipientName
              ? { recipientName: normalizedInput.recipientName }
              : {}),
            ...(normalizedInput.deliveryWindow
              ? { deliveryWindow: normalizedInput.deliveryWindow }
              : {}),
          };

          const lifetime = new AbortController();
          const signals = [lifetime.signal, AbortSignal.timeout(timeoutMs)];
          if (signal) signals.push(signal);
          const requestSignal = AbortSignal.any(signals);

          try {
            const rawResults = await raceWithAbort(requestSignal, async () => {
              const sourcesChecked: CourierDeliverySourceKind[] = [];
              const normalizedCandidates: NormalizedCandidate[] = [];
              let configuredCount = 0;
              let succeededCount = 0;
              let sourceIncomplete = false;

              const tasks: Promise<void>[] = [];

              if (options.sources.searchEmailReceipts) {
                configuredCount += 1;
                tasks.push(
                  options.sources
                    .searchEmailReceipts(searchQuery, requestSignal)
                    .then(async (reply) => {
                      const items = "candidates" in reply ? reply.candidates : reply;
                      if ("candidates" in reply && reply.incomplete === true) {
                        sourceIncomplete = true;
                      }
                      succeededCount += 1;
                      sourcesChecked.push("email");
                      for (const item of items.slice(0, MAX_CANDIDATES_PER_SOURCE)) {
                        const normalized = await normalizeEmailCandidate(item);
                        if (normalized) normalizedCandidates.push(normalized);
                      }
                    })
                    .catch(() => undefined),
                );
              }

              if (options.sources.listCalendarDeliveries) {
                configuredCount += 1;
                tasks.push(
                  options.sources
                    .listCalendarDeliveries(requestSignal)
                    .then(async (items) => {
                      succeededCount += 1;
                      sourcesChecked.push("calendar");
                      for (const item of items.slice(0, MAX_CANDIDATES_PER_SOURCE)) {
                        const normalized = await normalizeCalendarCandidate(item);
                        if (normalized) normalizedCandidates.push(normalized);
                      }
                    })
                    .catch(() => undefined),
                );
              }

              if (options.sources.searchDeliveryPointers) {
                configuredCount += 1;
                tasks.push(
                  options.sources
                    .searchDeliveryPointers(searchQuery, requestSignal)
                    .then(async (items) => {
                      succeededCount += 1;
                      let sawObsidian = false;
                      let sawHindsight = false;
                      for (const item of items.slice(0, MAX_CANDIDATES_PER_SOURCE)) {
                        if (item.source === "obsidian") sawObsidian = true;
                        if (item.source === "hindsight") sawHindsight = true;
                        const normalized = await normalizePointerCandidate(item);
                        if (normalized) normalizedCandidates.push(normalized);
                      }
                      if (sawObsidian) sourcesChecked.push("obsidian");
                      if (sawHindsight) sourcesChecked.push("hindsight");
                      if (!sawObsidian && !sawHindsight) sourcesChecked.push("obsidian");
                    })
                    .catch(() => undefined),
                );
              }

              await Promise.all(tasks);
              return {
                configuredCount,
                succeededCount,
                sourcesChecked,
                normalizedCandidates,
                sourceIncomplete,
              };
            });

            if (!current()) return staleDenied;
            if (rawResults.configuredCount > 0 && rawResults.succeededCount === 0) {
              return unavailableResult;
            }

            const deduped = deduplicateCandidates(rawResults.normalizedCandidates);
            const evaluated = evaluateMatches(
              normalizedInput,
              deduped,
              rawResults.sourcesChecked,
              nowMs,
              rawResults.sourceIncomplete,
            );

            // Belt-and-suspenders final scrubbing of the entire structured payload.
            const syncScrubbed = scrubPersonalDataValue(evaluated, {
              extraSecrets: options.extraSecrets,
              extraScrubber: options.extraScrubber,
            });
            const finalData = await scrubPersonalDataValueAsync(
              syncScrubbed,
              options.asyncScrubber,
            );
            if (!current()) return staleDenied;

            if (state.cache.size >= maxCacheEntriesPerCall) {
              const oldestCacheKey = state.cache.keys().next().value;
              if (oldestCacheKey !== undefined) state.cache.delete(oldestCacheKey);
            }
            state.cache.set(cacheKey, finalData);

            return {
              kind: "untrusted",
              source: COURIER_DELIVERY_UNTRUSTED_SOURCE,
              data: finalData,
            } as const;
          } catch {
            return current() ? unavailableResult : staleDenied;
          } finally {
            lifetime.abort();
          }
        },
      };
    },
  };
}
