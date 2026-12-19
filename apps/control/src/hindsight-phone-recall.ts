import { REDACTED_PASSPHRASE_MARKER } from "@overseer/protocol";
import {
  computeFreshness,
  createProvenanceRecord,
  formatObsidianCanonicalPointer,
  normalizeObservedAt,
  type BusinessNoteContext,
  type ProvenancedFact,
  type ProvenanceClass,
  type ProvenanceFactCategory,
  type ProvenanceRecord,
  type ProvenanceSourceKind,
} from "./obsidian-business.ts";
import {
  applyAsyncScrubber,
  REDACTED_PLACEHOLDER,
  scrubPersonalData,
  type AsyncPersonalDataScrubber,
  type PersonalDataScrubOptions,
} from "./personal-data-scrubber.ts";
import { normalizeE164PhoneNumber } from "./phone-trust-gate.ts";

// ============================================================================
// Constants & Scrub Helpers
// ============================================================================

const MAX_RETAIN_SUMMARY_CHARS = 500;
const MAX_RECALL_SNIPPET_CHARS = 800;
const LONE_SURROGATE_RE = /\p{Surrogate}/u;

const SENSITIVE_HINT_RE =
  /\b(?:iban|cvv|cvc|pin|dni|nie|passport|pasaporte|vaultwarden|password|passphrase|contrase[nñ]a|master\s+key|recovery\s+code|api\s*key)\b/iu;

const OBSIDIAN_POINTER_RE = /\bobsidian:\/\/([^\r\n\]|<>"`]+?\.md)(?=$|[\s\]|<>"`,;)])/iu;
const META_SOURCE_KIND_RE = /\bsource_kind\s*=\s*([a-z0-9_]+)/i;
const META_OBSERVED_AT_RE = /\bobserved_at\s*=\s*([0-9T:.\-Z+]+)/i;
const META_CLAIM_TYPE_RE = /\bclaim_type\s*=\s*([a-z0-9_]+)/i;
const META_VENUE_RE = /\bvenue\s*=\s*([^|\n\]]+)/i;
const META_PHONE_RE = /\bphone\s*=\s*(\+[1-9][\d\s().-]{6,18})/i;
const META_USUAL_RE = /\busual_order\s*=\s*([^|\n\]]+)/i;
const META_HOURS_RE = /\bopening_hours\s*=\s*([^|\n\]]+)/i;
const META_ADDRESS_RE = /\baddress\s*=\s*([^|\n\]]+)/i;

function collapseWhitespace(value: string): string {
  return value
    .replace(/[\r\n\t\p{Cc}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateChars(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return [...value].slice(0, maxChars).join("");
}

function normalizeLookupKey(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();
}

export type HindsightPhoneScrubOptions = {
  extraSecrets?: PersonalDataScrubOptions["extraSecrets"];
  extraScrubber?: PersonalDataScrubOptions["extraScrubber"];
  asyncScrubber?: AsyncPersonalDataScrubber;
};

async function scrubStrict(raw: string, options: HindsightPhoneScrubOptions): Promise<string> {
  const sync = scrubPersonalData(raw, {
    stripForbiddenSections: true,
    extraSecrets: options.extraSecrets,
    extraScrubber: options.extraScrubber,
  });
  return applyAsyncScrubber(sync, options.asyncScrubber);
}

/** Validates an Obsidian relative path for canonical pointer attachment (fail-closed on traversal). */
export function validateCanonicalObsidianPath(rawPath: string | undefined): string | undefined {
  if (!rawPath) return undefined;
  const trimmed = rawPath
    .trim()
    .replace(/^obsidian:\/\//i, "")
    .replace(/^\/+/, "");
  if (
    !trimmed ||
    !trimmed.endsWith(".md") ||
    /^[a-z]:/i.test(trimmed) ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    /[\r\n\p{Cc}|[\]<>"]/u.test(trimmed) ||
    LONE_SURROGATE_RE.test(trimmed)
  ) {
    return undefined;
  }
  const parts = trimmed.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.startsWith("."))) {
    return undefined;
  }
  return parts.join("/");
}

/** Safely extracts a validated `obsidian://...` canonical pointer from recalled text. */
export function extractCanonicalObsidianPointer(
  text: string,
): { pointer: string; relativePath: string } | undefined {
  const match = OBSIDIAN_POINTER_RE.exec(text);
  if (!match?.[1]) return undefined;
  const relativePath = validateCanonicalObsidianPath(match[1]);
  if (!relativePath) return undefined;
  return {
    pointer: formatObsidianCanonicalPointer(relativePath),
    relativePath,
  };
}

// ============================================================================
// Public Backend & Data Contracts
// ============================================================================

export type HindsightRecallHitRaw = {
  id?: string;
  text: string;
  context?: string;
  eventTime?: string;
  observedAt?: string;
  sourceRole?: "user" | "assistant";
  sourceAuthor?: string;
};

export type HindsightRecallBackend = {
  recall: (
    query: string,
    signal?: AbortSignal,
    venueName?: string,
  ) => Promise<readonly HindsightRecallHitRaw[]>;
};

export type HindsightRetainBackend = {
  retain: (input: {
    requestKey: string;
    content: string;
    context: string;
    occurredAt: string;
  }) => Promise<boolean>;
};

export type PhoneMemorySourceKind =
  | "owner_instruction"
  | "independent_verification"
  | "external_claim"
  | "call_outcome"
  | "inference";

export type PhoneMemoryClaimType = "standing_preference" | "venue_fact" | "call_note" | "pointer";

export type RetainPhoneErrandMemoryInput = {
  requestKey: string;
  summary: string;
  venueName?: string;
  phoneNumber?: string;
  usualOrder?: string;
  canonicalObsidianPath?: string;
  sourceKind: PhoneMemorySourceKind;
  claimType?: PhoneMemoryClaimType;
  observedAt?: string;
};

export type RetainPhoneErrandMemoryResult =
  | Readonly<{
      retained: true;
      requestKey: string;
      content: string;
      observedAt: string;
      sourceKind: PhoneMemorySourceKind;
      canonicalPointer?: string;
    }>
  | Readonly<{
      retained: false;
      rejectedReason:
        | "external_claim_cannot_promote_to_standing_preference"
        | "inference_cannot_promote_to_standing_preference"
        | "invalid_canonical_obsidian_path"
        | "empty_after_scrub"
        | "tainted_with_sensitive_data"
        | "backend_rejected";
    }>;

export type HindsightPhoneRecallItem = Readonly<{
  summary: string;
  provenance: ProvenanceRecord;
  canonicalPointer?: string;
  canonicalObsidianPath?: string;
  venueName?: string;
  phoneNumber?: string;
  usualOrder?: string;
  openingHours?: string;
  address?: string;
  rawSourceKind?: string;
  claimType?: PhoneMemoryClaimType;
  /** Hindsight recall NEVER independently authorizes standing preferences or actions. */
  canAuthorizePreference: false;
}>;

export type HindsightObsidianConflictField =
  | "phone_number"
  | "usual_order"
  | "opening_hours"
  | "address"
  | "standing_instruction";

export type HindsightObsidianConflict = Readonly<{
  field: HindsightObsidianConflictField;
  winner: "obsidian_canonical";
  obsidianFact: ProvenancedFact<string>;
  hindsightFact: ProvenancedFact<string>;
  reason: string;
}>;

export type HindsightReconciliationResult = Readonly<{
  canonicalContext: BusinessNoteContext;
  nonConflictingPointers: readonly HindsightPhoneRecallItem[];
  conflicts: readonly HindsightObsidianConflict[];
  rejectedUnbackedPreferences: readonly HindsightPhoneRecallItem[];
}>;

// ============================================================================
// Retain Gate (Scrubbed + Canonical Pointer + Rejects External Preference Promotion)
// ============================================================================

/**
 * Retains a strictly scrubbed phone-errand memory or pointer into Hindsight.
 *
 * Security invariants:
 * - Hindsight is strictly scrubbed recall & pointers, NEVER a competing authority to Obsidian.
 * - Raw external caller claims (`sourceKind: "external_claim"`) and derived inferences are
 *   STRICTLY REJECTED from promotion as `standing_preference`.
 * - Any text containing redacted secrets, passphrase markers, or sensitive credential hints
 *   fails closed and is NOT retained.
 */
export async function retainPhoneErrandMemory(
  backend: HindsightRetainBackend,
  input: RetainPhoneErrandMemoryInput,
  options: HindsightPhoneScrubOptions & { now?: () => Date } = {},
): Promise<RetainPhoneErrandMemoryResult> {
  const claimType: PhoneMemoryClaimType = input.claimType ?? "call_note";

  if (input.sourceKind === "external_claim" && claimType === "standing_preference") {
    return {
      retained: false,
      rejectedReason: "external_claim_cannot_promote_to_standing_preference",
    };
  }
  if (input.sourceKind === "inference" && claimType === "standing_preference") {
    return {
      retained: false,
      rejectedReason: "inference_cannot_promote_to_standing_preference",
    };
  }

  let canonicalPointer: string | undefined;
  if (input.canonicalObsidianPath !== undefined) {
    const validated = validateCanonicalObsidianPath(input.canonicalObsidianPath);
    if (!validated) {
      return { retained: false, rejectedReason: "invalid_canonical_obsidian_path" };
    }
    canonicalPointer = formatObsidianCanonicalPointer(validated);
  }

  const now = (options.now ?? (() => new Date()))();
  const observedAt = normalizeObservedAt(input.observedAt, now);

  const checkClean = async (raw: string | undefined, maxChars: number) => {
    if (raw === undefined) return { ok: true as const, value: undefined };
    const collapsed = collapseWhitespace(raw);
    if (!collapsed) return { ok: true as const, value: undefined };
    const scrubbed = collapseWhitespace(await scrubStrict(collapsed, options));
    if (!scrubbed) return { ok: true as const, value: undefined };
    if (
      scrubbed.includes(REDACTED_PLACEHOLDER) ||
      scrubbed.includes(REDACTED_PASSPHRASE_MARKER) ||
      SENSITIVE_HINT_RE.test(scrubbed)
    ) {
      return { ok: false as const, tainted: true as const };
    }
    return { ok: true as const, value: truncateChars(scrubbed, maxChars) };
  };

  const cleanSummary = await checkClean(input.summary, MAX_RETAIN_SUMMARY_CHARS);
  if (!cleanSummary.ok) {
    return { retained: false, rejectedReason: "tainted_with_sensitive_data" };
  }
  if (!cleanSummary.value) {
    return { retained: false, rejectedReason: "empty_after_scrub" };
  }

  const cleanVenue = await checkClean(input.venueName, 160);
  if (!cleanVenue.ok) {
    return { retained: false, rejectedReason: "tainted_with_sensitive_data" };
  }

  const cleanUsual = await checkClean(input.usualOrder, 260);
  if (!cleanUsual.ok) {
    return { retained: false, rejectedReason: "tainted_with_sensitive_data" };
  }

  const normalizedPhone = input.phoneNumber
    ? normalizeE164PhoneNumber(input.phoneNumber)
    : undefined;

  const metaParts: string[] = [
    `source_kind=${input.sourceKind}`,
    `claim_type=${claimType}`,
    `observed_at=${observedAt}`,
  ];
  if (canonicalPointer) metaParts.push(`pointer=${canonicalPointer}`);
  if (cleanVenue.value) metaParts.push(`venue=${cleanVenue.value.replace(/[|\]]/g, " ")}`);
  if (normalizedPhone) metaParts.push(`phone=${normalizedPhone}`);
  if (cleanUsual.value && input.sourceKind !== "external_claim") {
    metaParts.push(`usual_order=${cleanUsual.value.replace(/[|\]]/g, " ")}`);
  }

  const content = `[${metaParts.join(" | ")}] ${cleanSummary.value}`;
  const context =
    input.sourceKind === "external_claim"
      ? "Overseer phone recall (unverified external claim; not canonical)"
      : canonicalPointer
        ? `Overseer phone recall pointer (${canonicalPointer})`
        : "Overseer phone recall (derived pointer; verify against Obsidian)";

  const ok = await backend.retain({
    requestKey: input.requestKey,
    content,
    context,
    occurredAt: now.toISOString(),
  });
  if (!ok) {
    return { retained: false, rejectedReason: "backend_rejected" };
  }

  return {
    retained: true,
    requestKey: input.requestKey,
    content,
    observedAt,
    sourceKind: input.sourceKind,
    ...(canonicalPointer ? { canonicalPointer } : {}),
  };
}

// ============================================================================
// Recall & Provenance Tagging
// ============================================================================

function parseRecallCategory(input: {
  phoneNumber?: string;
  usualOrder?: string;
  openingHours?: string;
  address?: string;
  claimType?: PhoneMemoryClaimType;
}): ProvenanceFactCategory {
  if (input.claimType === "standing_preference") return "standing_instruction";
  if (input.usualOrder) return "usual_order";
  if (input.phoneNumber) return "phone_number";
  if (input.openingHours) return "opening_hours";
  if (input.address) return "address";
  return "general";
}

function classifyRecalledProvenance(input: {
  rawSourceKind?: string;
  context?: string;
  hasExplicitOwnerPointer: boolean;
}): { provenanceClass: ProvenanceClass; sourceKind: ProvenanceSourceKind; verifiedBy: string } {
  const lowerKind = input.rawSourceKind?.toLowerCase();
  const lowerContext = input.context?.toLowerCase() ?? "";

  const isExternalClaim =
    lowerKind === "external_claim" ||
    lowerKind === "external_call_claim" ||
    lowerContext.includes("unverified external claim");

  if (isExternalClaim) {
    return {
      provenanceClass: "external_claim",
      sourceKind: "external_call_claim",
      verifiedBy: "hindsight_unverified_external_claim",
    };
  }

  if (input.hasExplicitOwnerPointer) {
    return {
      provenanceClass: "inference",
      sourceKind: "hindsight_pointer",
      verifiedBy: "hindsight_obsidian_pointer",
    };
  }

  return {
    provenanceClass: "inference",
    sourceKind: "hindsight_recall",
    verifiedBy: "hindsight_recall",
  };
}

/**
 * Recalls scrubbed Hindsight memories for an upcoming phone call, returning explicit
 * `ProvenanceRecord` metadata (`inference` or `external_claim`, or `hindsight_pointer` when
 * backed by a canonical Obsidian pointer) with deterministic freshness.
 */
export async function recallPhoneContext(
  backend: HindsightRecallBackend,
  query: string,
  options: HindsightPhoneScrubOptions & {
    signal?: AbortSignal;
    now?: () => Date;
    venueName?: string;
    maxResults?: number;
  } = {},
): Promise<readonly HindsightPhoneRecallItem[]> {
  const scrubbedQuery = collapseWhitespace(await scrubStrict(query, options));
  if (!scrubbedQuery) return [];
  if (options.signal?.aborted) return [];

  const now = (options.now ?? (() => new Date()))();
  const maxResults = options.maxResults ?? 8;
  const rawHits = await backend.recall(scrubbedQuery, options.signal, options.venueName);
  const items: HindsightPhoneRecallItem[] = [];

  for (const [idx, hit] of rawHits.slice(0, maxResults).entries()) {
    if (options.signal?.aborted) break;
    const scrubbedText = truncateChars(
      collapseWhitespace(await scrubStrict(hit.text ?? "", options)),
      MAX_RECALL_SNIPPET_CHARS,
    );
    if (!scrubbedText) continue;

    const scrubbedContext = hit.context
      ? collapseWhitespace(await scrubStrict(hit.context, options))
      : undefined;

    const combinedForMeta = [scrubbedText, scrubbedContext].filter(Boolean).join(" ");
    const pointerInfo = extractCanonicalObsidianPointer(combinedForMeta);
    const rawSourceKind = META_SOURCE_KIND_RE.exec(combinedForMeta)?.[1]?.trim();
    const metaObservedAt = META_OBSERVED_AT_RE.exec(combinedForMeta)?.[1]?.trim();
    const rawClaimType = META_CLAIM_TYPE_RE.exec(combinedForMeta)?.[1]?.trim();
    const claimType: PhoneMemoryClaimType | undefined =
      rawClaimType === "standing_preference" ||
      rawClaimType === "venue_fact" ||
      rawClaimType === "call_note" ||
      rawClaimType === "pointer"
        ? rawClaimType
        : undefined;

    const venueName = META_VENUE_RE.exec(combinedForMeta)?.[1]?.trim() || undefined;
    const rawPhone = META_PHONE_RE.exec(combinedForMeta)?.[1]?.trim();
    const phoneNumber = rawPhone ? normalizeE164PhoneNumber(rawPhone) : undefined;
    const usualOrder = META_USUAL_RE.exec(combinedForMeta)?.[1]?.trim() || undefined;
    const openingHours = META_HOURS_RE.exec(combinedForMeta)?.[1]?.trim() || undefined;
    const address = META_ADDRESS_RE.exec(combinedForMeta)?.[1]?.trim() || undefined;

    const observedAt = metaObservedAt || hit.observedAt?.trim() || hit.eventTime?.trim();
    const category = parseRecallCategory({
      phoneNumber,
      usualOrder,
      openingHours,
      address,
      claimType,
    });
    const classification = classifyRecalledProvenance({
      rawSourceKind,
      context: scrubbedContext,
      hasExplicitOwnerPointer: Boolean(pointerInfo),
    });

    const summary = scrubbedText.replace(/^\[[^\]]*\]\s*/, "").trim() || scrubbedText;
    const provenance = createProvenanceRecord(
      {
        provenanceClass: classification.provenanceClass,
        sourceKind: classification.sourceKind,
        sourceId: hit.id ? `hindsight:${hit.id}` : `hindsight:hit-${idx + 1}`,
        sourcePathOrUrl: pointerInfo?.pointer ?? "hindsight://recall",
        observedAt,
        category,
        verifiedBy: classification.verifiedBy,
        ...(pointerInfo ? { canonicalPointer: pointerInfo.pointer } : {}),
      },
      now,
    );

    items.push({
      summary,
      provenance,
      ...(pointerInfo
        ? {
            canonicalPointer: pointerInfo.pointer,
            canonicalObsidianPath: pointerInfo.relativePath,
          }
        : {}),
      ...(venueName ? { venueName } : {}),
      ...(phoneNumber ? { phoneNumber } : {}),
      ...(usualOrder ? { usualOrder } : {}),
      ...(openingHours ? { openingHours } : {}),
      ...(address ? { address } : {}),
      ...(rawSourceKind ? { rawSourceKind } : {}),
      ...(claimType ? { claimType } : {}),
      canAuthorizePreference: false,
    });
  }

  return items;
}

// ============================================================================
// Deterministic Obsidian-Always-Wins Conflict Reconciliation
// ============================================================================

/**
 * Reconciles Hindsight recall items against a canonical Obsidian `BusinessNoteContext`.
 *
 * Invariant: Canonical Obsidian business notes ALWAYS win any conflict against Hindsight recall
 * deterministically — regardless of Hindsight freshness or timestamp!
 */
export function reconcileHindsightWithObsidian(
  obsidianContext: BusinessNoteContext,
  hindsightItems: readonly HindsightPhoneRecallItem[],
  now: Date = new Date(),
): HindsightReconciliationResult {
  const conflicts: HindsightObsidianConflict[] = [];
  const nonConflictingPointers: HindsightPhoneRecallItem[] = [];
  const rejectedUnbackedPreferences: HindsightPhoneRecallItem[] = [];

  for (const item of hindsightItems) {
    let hadConflict = false;
    let rejectedUnbacked = false;

    const recordConflict = (
      field: HindsightObsidianConflictField,
      obsidianFact: ProvenancedFact<string>,
      hindsightValue: string,
      reason: string,
    ) => {
      hadConflict = true;
      conflicts.push({
        field,
        winner: "obsidian_canonical",
        obsidianFact,
        hindsightFact: {
          value: hindsightValue,
          provenance: {
            ...item.provenance,
            category: field,
            freshness: computeFreshness(item.provenance.observedAt, field, now),
          },
        },
        reason,
      });
    };

    if (
      item.phoneNumber &&
      obsidianContext.phoneNumber &&
      normalizeE164PhoneNumber(item.phoneNumber) !==
        normalizeE164PhoneNumber(obsidianContext.phoneNumber.value)
    ) {
      recordConflict(
        "phone_number",
        obsidianContext.phoneNumber,
        item.phoneNumber,
        "Canonical Obsidian business phone overrides conflicting Hindsight recall.",
      );
    }

    if (
      item.usualOrder &&
      obsidianContext.usualOrder &&
      normalizeLookupKey(item.usualOrder) !== normalizeLookupKey(obsidianContext.usualOrder.value)
    ) {
      recordConflict(
        "usual_order",
        obsidianContext.usualOrder,
        item.usualOrder,
        "Canonical Obsidian usual order overrides conflicting Hindsight recall.",
      );
    }

    if (
      item.openingHours &&
      obsidianContext.openingHours &&
      normalizeLookupKey(item.openingHours) !==
        normalizeLookupKey(obsidianContext.openingHours.value)
    ) {
      recordConflict(
        "opening_hours",
        obsidianContext.openingHours,
        item.openingHours,
        "Canonical Obsidian opening hours override conflicting Hindsight recall.",
      );
    }

    if (
      item.address &&
      obsidianContext.address &&
      normalizeLookupKey(item.address) !== normalizeLookupKey(obsidianContext.address.value)
    ) {
      recordConflict(
        "address",
        obsidianContext.address,
        item.address,
        "Canonical Obsidian address overrides conflicting Hindsight recall.",
      );
    }

    if (item.claimType === "standing_preference") {
      const backedByObsidian = obsidianContext.standingInstructions.some(
        (rule) => normalizeLookupKey(rule.value) === normalizeLookupKey(item.summary),
      );
      if (!backedByObsidian) {
        rejectedUnbacked = true;
        rejectedUnbackedPreferences.push(item);
        if (obsidianContext.standingInstructions[0]) {
          recordConflict(
            "standing_instruction",
            obsidianContext.standingInstructions[0],
            item.summary,
            "Hindsight recall cannot assert standing preferences not backed by canonical Obsidian notes.",
          );
        }
      }
    }

    if (!hadConflict && !rejectedUnbacked) {
      nonConflictingPointers.push(item);
    }
  }

  return {
    canonicalContext: obsidianContext,
    nonConflictingPointers,
    conflicts,
    rejectedUnbackedPreferences,
  };
}
