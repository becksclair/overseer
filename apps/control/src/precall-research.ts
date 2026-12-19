import {
  recallPhoneContext,
  reconcileHindsightWithObsidian,
  type HindsightPhoneRecallItem,
  type HindsightRecallBackend,
} from "./hindsight-phone-recall.ts";
import {
  canAuthorizeStandingPreference,
  canVerifyVenueFact,
  computeFreshness,
  createProvenanceRecord,
  formatIsoDateOnly,
  inferPreferenceScopes,
  isUntrustedOrDerivedProvenance,
  normalizeObservedAt,
  parseObservedAtMs,
  PROVENANCE_CATEGORY_TTL_DAYS,
  PROVENANCE_CLASSES,
  PROVENANCE_FACT_CATEGORIES,
  PROVENANCE_FRESHNESS_STATES,
  type BusinessNoteContext,
  type CategoryTtlSpec,
  type ObsidianBusinessStore,
  type PreferenceScope,
  type ProvenancedFact,
  type ProvenanceClass,
  type ProvenanceFactCategory,
  type ProvenanceFreshness,
  type ProvenanceRecord,
  type ProvenanceSourceKind,
} from "./obsidian-business.ts";
import {
  applyAsyncScrubber,
  scrubPersonalData,
  type AsyncPersonalDataScrubber,
  type PersonalDataScrubOptions,
} from "./personal-data-scrubber.ts";
import { isEnrolledOwnerNumber, normalizeE164PhoneNumber } from "./phone-trust-gate.ts";

// Re-export the Provenance & Trust Separation Model cleanly from `precall-research.ts`.
export {
  canAuthorizeStandingPreference,
  canVerifyVenueFact,
  computeFreshness,
  createProvenanceRecord,
  formatIsoDateOnly,
  isUntrustedOrDerivedProvenance,
  normalizeObservedAt,
  parseObservedAtMs,
  PROVENANCE_CATEGORY_TTL_DAYS,
  PROVENANCE_CLASSES,
  PROVENANCE_FACT_CATEGORIES,
  PROVENANCE_FRESHNESS_STATES,
  type CategoryTtlSpec,
  type ProvenancedFact,
  type ProvenanceClass,
  type ProvenanceFactCategory,
  type ProvenanceFreshness,
  type ProvenanceRecord,
  type ProvenanceSourceKind,
};

// ============================================================================
// Strict Deterministic Source Priority Model
// ============================================================================

export const PRECALL_SOURCE_PRIORITY = [
  "explicit_owner_input",
  "obsidian_owner_instruction",
  "obsidian_verified_note",
  "hindsight_pointer",
  "places_independent_verification",
  "multi_domain_web_verification",
  "email_external_claim",
  "whatsapp_external_claim",
  "single_web_external_claim",
] as const;

export type PreCallPriorityTier = (typeof PRECALL_SOURCE_PRIORITY)[number];

const SOURCE_KIND_PRIORITY_RANK: Readonly<Record<ProvenanceSourceKind, number>> = {
  explicit_owner_input: 0,
  obsidian_owner_instruction: 1,
  obsidian_verified_note: 2,
  hindsight_pointer: 3,
  places_independent_verification: 4,
  multi_domain_web_verification: 5,
  email_external_claim: 6,
  whatsapp_external_claim: 7,
  single_web_external_claim: 8,
  obsidian_external_claim: 9,
  external_call_claim: 10,
  hindsight_recall: 11,
  obsidian_history_note: 12,
  synthesizer_inference: 13,
};

export function priorityRankForSourceKind(sourceKind: ProvenanceSourceKind): number {
  return SOURCE_KIND_PRIORITY_RANK[sourceKind];
}

export function compareProvenancedFactsDeterministically(
  a: ProvenancedFact<string>,
  b: ProvenancedFact<string>,
): number {
  const rankDiff =
    priorityRankForSourceKind(a.provenance.sourceKind) -
    priorityRankForSourceKind(b.provenance.sourceKind);
  if (rankDiff !== 0) return rankDiff;

  const aMs = parseObservedAtMs(a.provenance.observedAt) ?? Number.NEGATIVE_INFINITY;
  const bMs = parseObservedAtMs(b.provenance.observedAt) ?? Number.NEGATIVE_INFINITY;
  if (aMs !== bMs) return bMs - aMs;

  const sourceDiff = a.provenance.sourceId.localeCompare(b.provenance.sourceId);
  if (sourceDiff !== 0) return sourceDiff;

  return a.value.localeCompare(b.value);
}

// ============================================================================
// Constants & Helpers
// ============================================================================

export const DEFAULT_PRECALL_PER_SOURCE_TIMEOUT_MS = 4_500;
export const DEFAULT_PRECALL_TOTAL_TIMEOUT_MS = 8_000;
export const DEFAULT_PRECALL_HINDSIGHT_VENUE_TIMEOUT_MS = 2_000;

const MAX_SNIPPET_CHARS = 600;
const MAX_HITS_PER_SOURCE = 12;

const USUAL_REQUEST_RE =
  /\b(?:the\s+usual|my\s+usual|usual\s+order|same\s+as\s+(?:last\s+time|always|before)|lo\s+de\s+siempre|lo\s+habitual|mi\s+pedido\s+(?:de\s+siempre|habitual)|como\s+siempre)\b/iu;

const PREMIUM_RATE_PREFIXES = [
  "+34803",
  "+34806",
  "+34807",
  "+34905",
  "+34907",
  "+34118",
  "+4490",
  "+4491",
  "+4498",
  "+44871",
  "+44872",
  "+44873",
  "+44844",
  "+44845",
  "+1900",
  "+1976",
] as const;

const VENUE_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "call",
  "place",
  "order",
  "usual",
  "my",
  "our",
  "your",
  "from",
  "about",
  "para",
  "con",
  "por",
  "del",
  "las",
  "los",
  "una",
  "uno",
  "llama",
  "llamar",
  "pedir",
  "siempre",
]);

const TWO_PART_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.es",
  "nom.es",
  "org.es",
  "gob.es",
  "com.au",
  "net.au",
  "org.au",
  "co.nz",
  "co.jp",
  "com.br",
  "com.mx",
  "com.ar",
  "com.co",
  "co.za",
  "co.in",
]);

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

function normalizeComparisonText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();
}

function tokenizeVenue(text: string): string[] {
  return text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length >= 3 && !VENUE_STOPWORDS.has(token));
}

function isPremiumRatePhone(phone: string): boolean {
  return PREMIUM_RATE_PREFIXES.some((prefix) => phone.startsWith(prefix));
}

function isDialableVenuePhone(
  rawPhone: string | undefined,
  ownerPhoneNumbers: readonly string[],
): string | undefined {
  const normalized = normalizeE164PhoneNumber(rawPhone);
  if (!normalized) return undefined;
  if (isEnrolledOwnerNumber(normalized, ownerPhoneNumbers)) return undefined;
  if (isPremiumRatePhone(normalized)) return undefined;
  return normalized;
}

export function extractIndependentRegistrableDomain(
  rawUrl: string | undefined,
): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    const host = parsed.hostname.toLowerCase().replace(/\.+$/u, "");
    if (!host || !host.includes(".")) return undefined;
    if (/^[\d.:]+$/u.test(host) || host.startsWith("[")) return undefined;
    const labels = host.split(".").filter(Boolean);
    if (labels.length < 2) return undefined;
    const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
    if (labels.length >= 3 && TWO_PART_PUBLIC_SUFFIXES.has(lastTwo)) {
      return `${labels[labels.length - 3]}.${lastTwo}`;
    }
    return lastTwo;
  } catch {
    return undefined;
  }
}

function hitMatchesVenueTokens(hitText: string, venueAnchor: string | undefined): boolean {
  if (!venueAnchor) return false;
  const anchorTokens = [...new Set(tokenizeVenue(venueAnchor))];
  if (anchorTokens.length === 0) return false;
  const hitTokens = new Set(tokenizeVenue(hitText));
  let matched = 0;
  for (const token of anchorTokens) {
    if (hitTokens.has(token)) matched += 1;
  }
  const minRequired = anchorTokens.length >= 2 ? 2 : 1;
  return matched >= minRequired;
}

// ============================================================================
// Public Request, Source & Result Contracts
// ============================================================================

export type PreCallExternalSourceId = "hindsight" | "places" | "public_web" | "email" | "whatsapp";

export type PreCallLookupQuery = Readonly<{
  goal: string;
  venueName?: string;
  phoneNumber?: string;
  contextNotes?: string;
  preferredTime?: string;
  referencesTheUsual: boolean;
}>;

export type PreCallRawHit = {
  id?: string;
  title?: string;
  url?: string;
  snippet: string;
  venueName?: string;
  phoneNumber?: string;
  orderDetails?: string;
  openingHours?: string;
  address?: string;
  observedAt?: string;
  verifiedBy?: string;
};

export type PreCallSourceFn = (
  query: PreCallLookupQuery,
  signal: AbortSignal,
) => Promise<readonly PreCallRawHit[]>;

export type PreCallResearchSources = {
  hindsight?: HindsightRecallBackend;
  places?: PreCallSourceFn;
  public_web?: PreCallSourceFn;
  email?: PreCallSourceFn;
  whatsapp?: PreCallSourceFn;
};

export type ResearchConflictField =
  | "phone_number"
  | "usual_order"
  | "opening_hours"
  | "address"
  | "standing_instruction";

export type ResearchConflictResolution =
  | "trust_canonical_owner"
  | "verify_stale_canonical"
  | "escalate_to_owner";

export type ResearchConflict = Readonly<{
  field: ResearchConflictField;
  winner: ProvenancedFact<string>;
  challenger: ProvenancedFact<string>;
  resolution: ResearchConflictResolution;
  reason: string;
}>;

export type StaleFactWarning = Readonly<{
  field: ResearchConflictField;
  fact: ProvenancedFact<string>;
}>;

export type ScopedUnprivilegedSynthesizerInput = Readonly<{
  goal: string;
  venueName?: string;
  conflicts: readonly ResearchConflict[];
  untrustedSnippets: readonly Readonly<{
    sourceId: string;
    sourceKind: ProvenanceSourceKind;
    provenanceClass: "external_claim" | "inference";
    observedAt: string;
    snippet: string;
  }>[];
}>;

export type ScopedUnprivilegedSynthesizerResult = Readonly<{
  summary?: string;
  suggestedOrderCandidate?: string;
  notes?: readonly string[];
}>;

export type ScopedUnprivilegedSynthesizer = (
  input: ScopedUnprivilegedSynthesizerInput,
  signal: AbortSignal,
) => Promise<ScopedUnprivilegedSynthesizerResult | undefined>;

export type PreCallResearchInput = {
  goal: string;
  venueName?: string;
  phoneNumber?: string;
  contextNotes?: string;
  confirmedOrderDetails?: string;
  preferredTime?: string;
  category?: PreferenceScope | string;
  /** Force Stage 1 live lookup even if canonical Obsidian note is fresh and complete. */
  forceFreshLookup?: boolean;
};

export type PreCallResearchOptions = {
  obsidianStore?: ObsidianBusinessStore;
  sources?: PreCallResearchSources;
  ownerPhoneNumbers?: readonly string[];
  perSourceTimeoutMs?: number;
  totalTimeoutMs?: number;
  hindsightVenueTimeoutMs?: number;
  /**
   * When true (default), cancels strictly lower-priority/unneeded straggler sources as soon as
   * sufficient fresh trusted evidence has arrived.
   */
  earlyCancelStragglers?: boolean;
  /** Optional unprivileged synthesizer invoked ONLY for multi-source conflict or long untrusted snippet synthesis. */
  scopedUnprivilegedSynthesizer?: ScopedUnprivilegedSynthesizer;
  extraSecrets?: PersonalDataScrubOptions["extraSecrets"];
  extraScrubber?: PersonalDataScrubOptions["extraScrubber"];
  asyncScrubber?: AsyncPersonalDataScrubber;
  now?: () => Date;
  signal?: AbortSignal;
};

export type PreCallResearchResult = Readonly<{
  stageReached: 0 | 1;
  shortCircuited: boolean;
  elapsedMs: number;
  referencesTheUsual: boolean;
  venueName?: ProvenancedFact<string>;
  /** Verified/trusted dialable phone number ONLY (`owner_instruction` or `independent_verification`). */
  phoneNumber?: ProvenancedFact<string>;
  /** Unverified phone candidates (`external_claim` / `inference`) requiring owner confirmation. */
  unverifiedPhoneCandidates: readonly ProvenancedFact<string>[];
  /** Authoritative usual order (`owner_instruction` ONLY). */
  usualOrder?: ProvenancedFact<string>;
  /** Unverified order candidates (email/WhatsApp receipts, web snippets) that NEVER auto-trust. */
  unverifiedOrderCandidates: readonly ProvenancedFact<string>[];
  openingHours?: ProvenancedFact<string>;
  address?: ProvenancedFact<string>;
  standingInstructions: readonly ProvenancedFact<string>[];
  externalClaims: readonly ProvenancedFact<string>[];
  inferences: readonly ProvenancedFact<string>[];
  conflicts: readonly ResearchConflict[];
  staleWarnings: readonly StaleFactWarning[];
  obsidianBusinessPath?: string;
  loadedPreferencePaths: readonly string[];
  sourcesConsulted: readonly string[];
  sourcesSkipped: readonly string[];
  sourcesAborted: readonly string[];
  sourcesFailed: readonly Readonly<{ sourceId: string; reason: string }>[];
  /** All extracted facts merged in strict deterministic priority order regardless of resolution order. */
  allFacts: readonly ProvenancedFact<string>[];
  synthesizerInvoked: boolean;
}>;

// ============================================================================
// Internal Collector & Abort Utilities
// ============================================================================

type ScrubOpts = Pick<PreCallResearchOptions, "extraSecrets" | "extraScrubber" | "asyncScrubber">;

async function scrubStrict(raw: string, opts: ScrubOpts): Promise<string> {
  const sync = scrubPersonalData(raw, {
    stripForbiddenSections: true,
    extraSecrets: opts.extraSecrets,
    extraScrubber: opts.extraScrubber,
  });
  return applyAsyncScrubber(sync, opts.asyncScrubber);
}

class SourceAbortError extends Error {
  constructor(message = "Pre-call research source aborted") {
    super(message);
    this.name = "AbortError";
  }
}

function runWithAbortRace<T>(
  work: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new SourceAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new SourceAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    work(signal).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function linkParentSignal(parent: AbortSignal | undefined, child: AbortController): () => void {
  if (!parent) return () => {};
  if (parent.aborted) {
    child.abort(parent.reason);
    return () => {};
  }
  const onAbort = () => child.abort(parent.reason);
  parent.addEventListener("abort", onAbort, { once: true });
  return () => parent.removeEventListener("abort", onAbort);
}

type FieldBuckets = {
  venueNames: ProvenancedFact<string>[];
  phones: ProvenancedFact<string>[];
  usualOrders: ProvenancedFact<string>[];
  openingHours: ProvenancedFact<string>[];
  addresses: ProvenancedFact<string>[];
  standingInstructions: ProvenancedFact<string>[];
  externalClaims: ProvenancedFact<string>[];
  inferences: ProvenancedFact<string>[];
  untrustedSnippets: {
    sourceId: string;
    sourceKind: ProvenanceSourceKind;
    provenanceClass: "external_claim" | "inference";
    observedAt: string;
    snippet: string;
  }[];
};

function createEmptyBuckets(): FieldBuckets {
  return {
    venueNames: [],
    phones: [],
    usualOrders: [],
    openingHours: [],
    addresses: [],
    standingInstructions: [],
    externalClaims: [],
    inferences: [],
    untrustedSnippets: [],
  };
}

function ingestObsidianBusinessContext(
  ctx: BusinessNoteContext,
  buckets: FieldBuckets,
  ownerPhoneNumbers: readonly string[],
  now: Date,
): void {
  buckets.venueNames.push({
    value: ctx.businessName,
    provenance: createProvenanceRecord(
      {
        provenanceClass: "independent_verification",
        sourceKind: "obsidian_verified_note",
        sourceId: `obsidian:${ctx.path}#title`,
        sourcePathOrUrl: ctx.path,
        observedAt: ctx.phoneNumber?.provenance.observedAt ?? formatIsoDateOnly(now),
        category: "general",
        verifiedBy: "obsidian_canonical_note",
        canonicalPointer: ctx.canonicalPointer,
      },
      now,
    ),
  });

  if (ctx.phoneNumber) {
    const safePhone = isDialableVenuePhone(ctx.phoneNumber.value, ownerPhoneNumbers);
    if (safePhone) {
      buckets.phones.push({ value: safePhone, provenance: ctx.phoneNumber.provenance });
    }
  }
  if (ctx.usualOrder) {
    buckets.usualOrders.push(ctx.usualOrder);
  }
  if (ctx.openingHours) {
    buckets.openingHours.push(ctx.openingHours);
  }
  if (ctx.address) {
    buckets.addresses.push(ctx.address);
  }

  for (const rule of ctx.standingInstructions) {
    buckets.standingInstructions.push(rule);
  }
  for (const pref of ctx.preferences) {
    for (const rule of pref.rules) {
      buckets.standingInstructions.push(rule);
    }
  }
  for (const claim of ctx.externalClaims) {
    buckets.externalClaims.push(claim);
    buckets.untrustedSnippets.push({
      sourceId: claim.provenance.sourceId,
      sourceKind: claim.provenance.sourceKind,
      provenanceClass: "external_claim",
      observedAt: claim.provenance.observedAt,
      snippet: claim.value,
    });
  }
}

function ingestHindsightItems(
  items: readonly HindsightPhoneRecallItem[],
  buckets: FieldBuckets,
  ownerPhoneNumbers: readonly string[],
  now: Date,
): void {
  for (const item of items) {
    const base = item.provenance;
    const isExternal = base.provenanceClass === "external_claim";
    const factEntry: ProvenancedFact<string> = { value: item.summary, provenance: base };
    if (isExternal) {
      buckets.externalClaims.push(factEntry);
    } else {
      buckets.inferences.push(factEntry);
    }
    buckets.untrustedSnippets.push({
      sourceId: base.sourceId,
      sourceKind: base.sourceKind,
      provenanceClass: isExternal ? "external_claim" : "inference",
      observedAt: base.observedAt,
      snippet: item.summary,
    });

    if (item.venueName) {
      buckets.venueNames.push({ value: item.venueName, provenance: base });
    }
    if (item.phoneNumber) {
      const safePhone = isDialableVenuePhone(item.phoneNumber, ownerPhoneNumbers);
      if (safePhone) {
        buckets.phones.push({
          value: safePhone,
          provenance: {
            ...base,
            category: "phone_number",
            freshness: computeFreshness(base.observedAt, "phone_number", now),
          },
        });
      }
    }
    if (item.usualOrder) {
      buckets.usualOrders.push({
        value: item.usualOrder,
        provenance: {
          ...base,
          category: "usual_order",
          freshness: computeFreshness(base.observedAt, "usual_order", now),
        },
      });
    }
    if (item.openingHours) {
      buckets.openingHours.push({
        value: item.openingHours,
        provenance: {
          ...base,
          category: "opening_hours",
          freshness: computeFreshness(base.observedAt, "opening_hours", now),
        },
      });
    }
    if (item.address) {
      buckets.addresses.push({
        value: item.address,
        provenance: {
          ...base,
          category: "address",
          freshness: computeFreshness(base.observedAt, "address", now),
        },
      });
    }
  }
}

function resolveFieldWithConflicts(
  field: ResearchConflictField,
  candidates: readonly ProvenancedFact<string>[],
  options: {
    requireVerifier: (fact: ProvenancedFact<string>) => boolean;
    normalizeValue: (value: string) => string;
  },
): {
  winner?: ProvenancedFact<string>;
  unverified: ProvenancedFact<string>[];
  conflicts: ResearchConflict[];
} {
  const sorted = candidates.toSorted(compareProvenancedFactsDeterministically);
  const trusted: ProvenancedFact<string>[] = [];
  const unverified: ProvenancedFact<string>[] = [];

  for (const candidate of sorted) {
    if (options.requireVerifier(candidate)) {
      trusted.push(candidate);
    } else {
      unverified.push(candidate);
    }
  }

  const winner = trusted[0];
  const conflicts: ResearchConflict[] = [];

  if (winner) {
    const winnerKey = options.normalizeValue(winner.value);
    const seenChallengers = new Set<string>();

    for (const candidate of sorted) {
      if (candidate === winner) continue;
      const candidateKey = options.normalizeValue(candidate.value);
      if (!candidateKey || candidateKey === winnerKey) continue;
      const dedupeKey = `${candidate.provenance.sourceKind}|${candidateKey}`;
      if (seenChallengers.has(dedupeKey)) continue;
      seenChallengers.add(dedupeKey);

      const winnerIsOwner = winner.provenance.provenanceClass === "owner_instruction";
      const winnerIsStale = winner.provenance.freshness === "stale";
      const challengerIsVerified = canVerifyVenueFact(candidate.provenance);
      const challengerIsFresh = candidate.provenance.freshness === "fresh";

      let resolution: ResearchConflictResolution;
      let reason: string;

      if (winnerIsStale && challengerIsVerified && challengerIsFresh) {
        resolution = "verify_stale_canonical";
        reason = `Canonical ${field} (${winner.provenance.sourceKind}) is stale (${winner.provenance.observedAt}) and conflicts with fresh ${candidate.provenance.sourceKind}.`;
      } else if (winnerIsOwner && !challengerIsVerified) {
        resolution = "trust_canonical_owner";
        reason = `Owner instruction (${winner.provenance.sourceKind}) overrides unverified ${candidate.provenance.sourceKind}.`;
      } else if (challengerIsVerified && canVerifyVenueFact(winner.provenance)) {
        resolution = "escalate_to_owner";
        reason = `Two trusted sources disagree on ${field}: ${winner.provenance.sourceKind} vs ${candidate.provenance.sourceKind}.`;
      } else {
        resolution = "trust_canonical_owner";
        reason = `Higher-priority ${winner.provenance.sourceKind} overrides ${candidate.provenance.sourceKind}.`;
      }

      conflicts.push({
        field,
        winner,
        challenger: candidate,
        resolution,
        reason,
      });
    }
  }

  return { winner, unverified, conflicts };
}

function dedupeFactsDeterministically(
  facts: readonly ProvenancedFact<string>[],
  normalizeValue: (v: string) => string = normalizeComparisonText,
): ProvenancedFact<string>[] {
  const sorted = facts.toSorted(compareProvenancedFactsDeterministically);
  const seen = new Set<string>();
  const out: ProvenancedFact<string>[] = [];
  for (const fact of sorted) {
    const key = `${fact.provenance.sourceKind}|${normalizeValue(fact.value)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(fact);
  }
  return out;
}

// ============================================================================
// Multi-Domain Public Web Promotion
// ============================================================================

async function ingestPublicWebHits(
  rawHits: readonly PreCallRawHit[],
  venueAnchor: string | undefined,
  buckets: FieldBuckets,
  ownerPhoneNumbers: readonly string[],
  scrubOpts: ScrubOpts,
  now: Date,
): Promise<void> {
  type DomainFactRecord = {
    domain: string;
    url: string;
    value: string;
    observedAt: string;
    sourceId: string;
  };

  const phoneDomains = new Map<string, Map<string, DomainFactRecord>>();
  const hoursDomains = new Map<string, Map<string, DomainFactRecord>>();
  const addressDomains = new Map<string, Map<string, DomainFactRecord>>();

  const recordDomainFact = (
    map: Map<string, Map<string, DomainFactRecord>>,
    normKey: string,
    rec: DomainFactRecord,
  ) => {
    let byDomain = map.get(normKey);
    if (!byDomain) {
      byDomain = new Map();
      map.set(normKey, byDomain);
    }
    if (!byDomain.has(rec.domain)) {
      byDomain.set(rec.domain, rec);
    }
  };

  for (const [idx, raw] of rawHits.slice(0, MAX_HITS_PER_SOURCE).entries()) {
    const domain = extractIndependentRegistrableDomain(raw.url);
    const snippet = truncateChars(
      collapseWhitespace(await scrubStrict(raw.snippet ?? "", scrubOpts)),
      MAX_SNIPPET_CHARS,
    );
    const title = raw.title
      ? truncateChars(collapseWhitespace(await scrubStrict(raw.title, scrubOpts)), 200)
      : undefined;
    const venueName = raw.venueName
      ? truncateChars(collapseWhitespace(await scrubStrict(raw.venueName, scrubOpts)), 200)
      : undefined;
    const openingHours = raw.openingHours
      ? truncateChars(collapseWhitespace(await scrubStrict(raw.openingHours, scrubOpts)), 240)
      : undefined;
    const address = raw.address
      ? truncateChars(collapseWhitespace(await scrubStrict(raw.address, scrubOpts)), 240)
      : undefined;
    const orderDetails = raw.orderDetails
      ? truncateChars(collapseWhitespace(await scrubStrict(raw.orderDetails, scrubOpts)), 300)
      : undefined;

    const combinedText = [title, venueName, snippet, address].filter(Boolean).join(" ");
    if (venueAnchor && !hitMatchesVenueTokens(combinedText, venueAnchor)) {
      continue;
    }

    const observedAt = raw.observedAt?.trim() || formatIsoDateOnly(now);
    const sourceId = raw.id ? `public_web:${raw.id}` : `public_web:hit-${idx + 1}`;
    const sourceUrl = raw.url?.trim() || "public_web://unknown";

    if (snippet) {
      const claimProv = createProvenanceRecord(
        {
          provenanceClass: "external_claim",
          sourceKind: "single_web_external_claim",
          sourceId,
          sourcePathOrUrl: sourceUrl,
          observedAt,
          category: "general",
          verifiedBy: domain ? `single_web_domain(${domain})` : "single_web_snippet",
        },
        now,
      );
      buckets.externalClaims.push({ value: snippet, provenance: claimProv });
      buckets.untrustedSnippets.push({
        sourceId,
        sourceKind: "single_web_external_claim",
        provenanceClass: "external_claim",
        observedAt: claimProv.observedAt,
        snippet,
      });
    }

    if (orderDetails) {
      buckets.usualOrders.push({
        value: orderDetails,
        provenance: createProvenanceRecord(
          {
            provenanceClass: "external_claim",
            sourceKind: "single_web_external_claim",
            sourceId: `${sourceId}:order`,
            sourcePathOrUrl: sourceUrl,
            observedAt,
            category: "usual_order",
            verifiedBy: domain ? `single_web_domain(${domain})` : "single_web_snippet",
          },
          now,
        ),
      });
    }

    const safePhone = isDialableVenuePhone(raw.phoneNumber, ownerPhoneNumbers);
    if (safePhone && domain) {
      recordDomainFact(phoneDomains, safePhone, {
        domain,
        url: sourceUrl,
        value: safePhone,
        observedAt,
        sourceId,
      });
    } else if (safePhone) {
      buckets.phones.push({
        value: safePhone,
        provenance: createProvenanceRecord(
          {
            provenanceClass: "external_claim",
            sourceKind: "single_web_external_claim",
            sourceId: `${sourceId}:phone`,
            sourcePathOrUrl: sourceUrl,
            observedAt,
            category: "phone_number",
            verifiedBy: "single_web_snippet",
          },
          now,
        ),
      });
    }

    if (openingHours && domain) {
      recordDomainFact(hoursDomains, normalizeComparisonText(openingHours), {
        domain,
        url: sourceUrl,
        value: openingHours,
        observedAt,
        sourceId,
      });
    }
    if (address && domain) {
      recordDomainFact(addressDomains, normalizeComparisonText(address), {
        domain,
        url: sourceUrl,
        value: address,
        observedAt,
        sourceId,
      });
    }
  }

  const emitGroupedDomainFacts = (
    map: Map<string, Map<string, DomainFactRecord>>,
    category: ProvenanceFactCategory,
    target: ProvenancedFact<string>[],
  ) => {
    for (const byDomain of map.values()) {
      const records = [...byDomain.values()].toSorted((a, b) => a.domain.localeCompare(b.domain));
      if (records.length === 0) continue;
      const representative = records[0]!;
      const latestObserved = records
        .map((r) => r.observedAt)
        .toSorted((a, b) => (parseObservedAtMs(b) ?? 0) - (parseObservedAtMs(a) ?? 0))[0]!;

      if (records.length >= 2) {
        const domainList = records.map((r) => r.domain).join(",");
        target.push({
          value: representative.value,
          provenance: createProvenanceRecord(
            {
              provenanceClass: "independent_verification",
              sourceKind: "multi_domain_web_verification",
              sourceId: `public_web:multi:${domainList}`,
              sourcePathOrUrl: records.map((r) => r.url).join(" , "),
              observedAt: latestObserved,
              category,
              verifiedBy: `multi_domain_web(${domainList})`,
            },
            now,
          ),
        });
      } else {
        target.push({
          value: representative.value,
          provenance: createProvenanceRecord(
            {
              provenanceClass: "external_claim",
              sourceKind: "single_web_external_claim",
              sourceId: representative.sourceId,
              sourcePathOrUrl: representative.url,
              observedAt: representative.observedAt,
              category,
              verifiedBy: `single_web_domain(${representative.domain})`,
            },
            now,
          ),
        });
      }
    }
  };

  emitGroupedDomainFacts(phoneDomains, "phone_number", buckets.phones);
  emitGroupedDomainFacts(hoursDomains, "opening_hours", buckets.openingHours);
  emitGroupedDomainFacts(addressDomains, "address", buckets.addresses);
}

// ============================================================================
// Main Fast Parallel Pre-Call Research Orchestrator
// ============================================================================

/**
 * Two-stage fast parallel pre-call research orchestrator:
 *
 * - **Stage 0 (Fast Path, <50ms)**: checks explicit owner input + canonical Obsidian `_Directory.md`
 *   (or legacy `_Index.md`) + single business note + matching scoped preferences FIRST. Short-circuits
 *   immediately when trusted fresh venue + phone (+ usual order if requested) are already satisfied.
 * - **Stage 1 (Concurrent Independent Lookups)**: resolves venue name fast (with tight 2s
 *   Hindsight budget if needed), then runs all independent sources concurrently via
 *   `Promise.allSettled` with per-source `AbortController` timeouts (4.5s) and a bounded total
 *   deadline (8s), cancelling unneeded stragglers cleanly and merging in strict deterministic
 *   priority order regardless of promise completion order.
 */
export async function runFastPreCallResearch(
  input: PreCallResearchInput,
  options: PreCallResearchOptions = {},
): Promise<PreCallResearchResult> {
  const startedAtMs = performance.now();
  const nowFn = options.now ?? (() => new Date());
  const now = nowFn();
  const todayIso = formatIsoDateOnly(now);

  const ownerPhoneNumbers = options.ownerPhoneNumbers ?? [];
  const totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_PRECALL_TOTAL_TIMEOUT_MS;
  const perSourceTimeoutMs = options.perSourceTimeoutMs ?? DEFAULT_PRECALL_PER_SOURCE_TIMEOUT_MS;
  const hindsightVenueTimeoutMs =
    options.hindsightVenueTimeoutMs ?? DEFAULT_PRECALL_HINDSIGHT_VENUE_TIMEOUT_MS;
  const earlyCancelStragglers = options.earlyCancelStragglers ?? true;
  const scrubOpts: ScrubOpts = {
    extraSecrets: options.extraSecrets,
    extraScrubber: options.extraScrubber,
    asyncScrubber: options.asyncScrubber,
  };

  const buckets = createEmptyBuckets();
  const sourcesConsulted: string[] = [];
  const sourcesSkipped: string[] = [];
  const sourcesAborted: string[] = [];
  const sourcesFailed: { sourceId: string; reason: string }[] = [];

  // --------------------------------------------------------------------------
  // Stage 0: Scrub Owner Input + Canonical Obsidian Index/Note/Scoped Prefs
  // --------------------------------------------------------------------------

  const scrubbedGoal = collapseWhitespace(await scrubStrict(input.goal, scrubOpts));
  const scrubbedVenueName = input.venueName
    ? collapseWhitespace(await scrubStrict(input.venueName, scrubOpts))
    : undefined;
  const scrubbedContextNotes = input.contextNotes
    ? collapseWhitespace(await scrubStrict(input.contextNotes, scrubOpts))
    : undefined;
  const scrubbedConfirmedOrder = input.confirmedOrderDetails
    ? collapseWhitespace(await scrubStrict(input.confirmedOrderDetails, scrubOpts))
    : undefined;
  const scrubbedPreferredTime = input.preferredTime
    ? collapseWhitespace(await scrubStrict(input.preferredTime, scrubOpts))
    : undefined;

  const referencesTheUsual = USUAL_REQUEST_RE.test(
    [scrubbedGoal, scrubbedContextNotes].filter(Boolean).join(" "),
  );

  if (scrubbedVenueName) {
    buckets.venueNames.push({
      value: scrubbedVenueName,
      provenance: createProvenanceRecord(
        {
          provenanceClass: "owner_instruction",
          sourceKind: "explicit_owner_input",
          sourceId: "owner:input:venue",
          sourcePathOrUrl: "owner_chat://current_request",
          observedAt: todayIso,
          category: "general",
          verifiedBy: "owner",
        },
        now,
      ),
    });
  }

  const explicitPhone = isDialableVenuePhone(input.phoneNumber, ownerPhoneNumbers);
  if (explicitPhone) {
    buckets.phones.push({
      value: explicitPhone,
      provenance: createProvenanceRecord(
        {
          provenanceClass: "owner_instruction",
          sourceKind: "explicit_owner_input",
          sourceId: "owner:input:phone",
          sourcePathOrUrl: "owner_chat://current_request",
          observedAt: todayIso,
          category: "phone_number",
          verifiedBy: "owner",
        },
        now,
      ),
    });
  }

  if (scrubbedConfirmedOrder) {
    buckets.usualOrders.push({
      value: scrubbedConfirmedOrder,
      provenance: createProvenanceRecord(
        {
          provenanceClass: "owner_instruction",
          sourceKind: "explicit_owner_input",
          sourceId: "owner:input:order",
          sourcePathOrUrl: "owner_chat://current_request",
          observedAt: todayIso,
          category: "usual_order",
          verifiedBy: "owner",
        },
        now,
      ),
    });
  }

  let obsidianBusinessContext: BusinessNoteContext | undefined;
  let loadedPreferencePaths: string[] = [];

  if (options.obsidianStore) {
    sourcesConsulted.push("obsidian");
    const lookup = await options.obsidianStore.lookupBusinessByNameOrPhone({
      ...(scrubbedVenueName ? { name: scrubbedVenueName } : {}),
      ...(explicitPhone ? { phoneNumber: explicitPhone } : {}),
      query: scrubbedVenueName || scrubbedGoal,
    });
    if (lookup) {
      const ctx = await options.obsidianStore.readBusinessContext(lookup.entry.path);
      if (ctx) {
        obsidianBusinessContext = ctx;
        loadedPreferencePaths = [...ctx.loadedPreferencePaths];
        ingestObsidianBusinessContext(ctx, buckets, ownerPhoneNumbers, now);
      }
    } else {
      const scopes = inferPreferenceScopes({
        category: input.category,
        venueName: scrubbedVenueName,
        goal: scrubbedGoal,
        includeStandingInstructions: true,
      });
      const prefs = await options.obsidianStore.readScopedPreferences(scopes);
      loadedPreferencePaths = prefs.map((p) => p.path);
      for (const pref of prefs) {
        for (const rule of pref.rules) {
          buckets.standingInstructions.push(rule);
        }
      }
    }
  }

  const hasTrustedFreshVenueAndPhone = () => {
    const bestVenue = buckets.venueNames.toSorted(compareProvenancedFactsDeterministically)[0];
    const bestPhone = buckets.phones
      .toSorted(compareProvenancedFactsDeterministically)
      .find((p) => canVerifyVenueFact(p.provenance) && p.provenance.freshness !== "stale");
    if (!bestVenue || !bestPhone) return false;
    if (!referencesTheUsual) return true;
    const bestUsual = buckets.usualOrders
      .toSorted(compareProvenancedFactsDeterministically)
      .find(
        (o) => canAuthorizeStandingPreference(o.provenance) && o.provenance.freshness !== "stale",
      );
    return Boolean(bestUsual);
  };

  const configuredExternalIds = (
    ["hindsight", "places", "public_web", "email", "whatsapp"] as const
  ).filter((id) => Boolean(options.sources?.[id]));

  const finalize = (
    stageReached: 0 | 1,
    shortCircuited: boolean,
    hindsightItems: readonly HindsightPhoneRecallItem[],
    synthesizerInvoked: boolean,
  ): PreCallResearchResult => {
    const phoneRes = resolveFieldWithConflicts("phone_number", buckets.phones, {
      requireVerifier: (f) => canVerifyVenueFact(f.provenance),
      normalizeValue: (v) => normalizeE164PhoneNumber(v) ?? v,
    });

    const usualRes = resolveFieldWithConflicts("usual_order", buckets.usualOrders, {
      requireVerifier: (f) => canAuthorizeStandingPreference(f.provenance),
      normalizeValue: normalizeComparisonText,
    });

    const hoursRes = resolveFieldWithConflicts("opening_hours", buckets.openingHours, {
      requireVerifier: (f) => canVerifyVenueFact(f.provenance),
      normalizeValue: normalizeComparisonText,
    });

    const addressRes = resolveFieldWithConflicts("address", buckets.addresses, {
      requireVerifier: (f) => canVerifyVenueFact(f.provenance),
      normalizeValue: normalizeComparisonText,
    });

    const venueSorted = buckets.venueNames.toSorted(compareProvenancedFactsDeterministically);
    const conflicts: ResearchConflict[] = [
      ...phoneRes.conflicts,
      ...usualRes.conflicts,
      ...hoursRes.conflicts,
      ...addressRes.conflicts,
    ];

    if (obsidianBusinessContext && hindsightItems.length > 0) {
      const recon = reconcileHindsightWithObsidian(obsidianBusinessContext, hindsightItems, now);
      for (const hConflict of recon.conflicts) {
        const alreadyRecorded = conflicts.some(
          (c) =>
            c.field === hConflict.field &&
            normalizeComparisonText(c.challenger.value) ===
              normalizeComparisonText(hConflict.hindsightFact.value),
        );
        if (!alreadyRecorded) {
          conflicts.push({
            field: hConflict.field,
            winner: hConflict.obsidianFact,
            challenger: hConflict.hindsightFact,
            resolution: "trust_canonical_owner",
            reason: hConflict.reason,
          });
        }
      }
    }

    const staleWarnings: StaleFactWarning[] = [];
    if (phoneRes.winner?.provenance.freshness === "stale") {
      staleWarnings.push({ field: "phone_number", fact: phoneRes.winner });
    }
    if (usualRes.winner?.provenance.freshness === "stale") {
      staleWarnings.push({ field: "usual_order", fact: usualRes.winner });
    }
    if (hoursRes.winner?.provenance.freshness === "stale") {
      staleWarnings.push({ field: "opening_hours", fact: hoursRes.winner });
    }
    if (addressRes.winner?.provenance.freshness === "stale") {
      staleWarnings.push({ field: "address", fact: addressRes.winner });
    }

    const allFacts = [
      ...buckets.venueNames,
      ...buckets.phones,
      ...buckets.usualOrders,
      ...buckets.openingHours,
      ...buckets.addresses,
      ...buckets.standingInstructions,
      ...buckets.externalClaims,
      ...buckets.inferences,
    ].toSorted(compareProvenancedFactsDeterministically);

    return {
      stageReached,
      shortCircuited,
      elapsedMs: Math.max(0, performance.now() - startedAtMs),
      referencesTheUsual,
      ...(venueSorted[0] ? { venueName: venueSorted[0] } : {}),
      ...(phoneRes.winner ? { phoneNumber: phoneRes.winner } : {}),
      unverifiedPhoneCandidates: dedupeFactsDeterministically(
        phoneRes.unverified,
        (v) => normalizeE164PhoneNumber(v) ?? v,
      ),
      ...(usualRes.winner ? { usualOrder: usualRes.winner } : {}),
      unverifiedOrderCandidates: dedupeFactsDeterministically(usualRes.unverified),
      ...(hoursRes.winner ? { openingHours: hoursRes.winner } : {}),
      ...(addressRes.winner ? { address: addressRes.winner } : {}),
      standingInstructions: dedupeFactsDeterministically(buckets.standingInstructions),
      externalClaims: dedupeFactsDeterministically(buckets.externalClaims),
      inferences: dedupeFactsDeterministically(buckets.inferences),
      conflicts,
      staleWarnings,
      ...(obsidianBusinessContext ? { obsidianBusinessPath: obsidianBusinessContext.path } : {}),
      loadedPreferencePaths,
      sourcesConsulted,
      sourcesSkipped,
      sourcesAborted,
      sourcesFailed,
      allFacts,
      synthesizerInvoked,
    };
  };

  // Stage 0 Short-Circuit: known fresh canonical venue & phone (+ usual if needed) skips all slow lookups!
  if (!input.forceFreshLookup && hasTrustedFreshVenueAndPhone()) {
    sourcesSkipped.push(...configuredExternalIds);
    return finalize(0, true, [], false);
  }

  // --------------------------------------------------------------------------
  // Stage 1: Fast Venue Resolution + Concurrent Independent Lookups
  // --------------------------------------------------------------------------

  const totalController = new AbortController();
  const unlinkParent = linkParentSignal(options.signal, totalController);
  const totalDeadlineMs = startedAtMs + totalTimeoutMs;
  const totalTimer = setTimeout(() => {
    totalController.abort(new SourceAbortError("Pre-call research total deadline exceeded"));
  }, totalTimeoutMs);

  const remainingMs = () => Math.max(0, Math.floor(totalDeadlineMs - performance.now()));
  const collectedHindsightItems: HindsightPhoneRecallItem[] = [];
  let hindsightAlreadyRan = false;

  const currentVenueAnchor = () =>
    buckets.venueNames.toSorted(compareProvenancedFactsDeterministically)[0]?.value;

  const runHindsightStage = async (budgetMs: number): Promise<void> => {
    const backend = options.sources?.hindsight;
    if (!backend || hindsightAlreadyRan || totalController.signal.aborted || budgetMs <= 0) return;
    hindsightAlreadyRan = true;
    sourcesConsulted.push("hindsight");

    const hsController = new AbortController();
    const unlinkTotal = linkParentSignal(totalController.signal, hsController);
    const hsTimer = setTimeout(() => {
      hsController.abort(new SourceAbortError("Hindsight lookup timed out"));
    }, budgetMs);

    try {
      const hsQuery = [currentVenueAnchor(), scrubbedGoal].filter(Boolean).join(" — ");
      const items = await runWithAbortRace(
        (sig) =>
          recallPhoneContext(backend, hsQuery, {
            ...scrubOpts,
            signal: sig,
            now: nowFn,
          }),
        hsController.signal,
      );
      collectedHindsightItems.push(...items);
      ingestHindsightItems(items, buckets, ownerPhoneNumbers, now);

      // Follow canonical Obsidian pointer from Hindsight if we didn't already load the business note!
      if (!obsidianBusinessContext && options.obsidianStore) {
        const pointerPath = items.find((i) => i.canonicalObsidianPath)?.canonicalObsidianPath;
        if (pointerPath) {
          const ctx = await options.obsidianStore.readBusinessContext(pointerPath);
          if (ctx) {
            obsidianBusinessContext = ctx;
            loadedPreferencePaths = [
              ...new Set([...loadedPreferencePaths, ...ctx.loadedPreferencePaths]),
            ];
            ingestObsidianBusinessContext(ctx, buckets, ownerPhoneNumbers, now);
          }
        }
      }
    } catch (error) {
      if (hsController.signal.aborted || (error as { name?: string })?.name === "AbortError") {
        sourcesAborted.push("hindsight");
      } else {
        sourcesFailed.push({
          sourceId: "hindsight",
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      clearTimeout(hsTimer);
      unlinkTotal();
    }
  };

  try {
    // Stage 1a: Only run Hindsight ahead of Stage 1b when we lack concrete venue tokens (so
    // email/WhatsApp/Places/Web can get concrete venue tokens or follow a canonical Obsidian
    // pointer). When venue tokens are already known, Hindsight runs CONCURRENTLY in Stage 1b!
    const initialAnchor = currentVenueAnchor() ?? scrubbedGoal;
    const hasInitialVenueTokens =
      Boolean(currentVenueAnchor()) || tokenizeVenue(initialAnchor).length > 0;
    if (options.sources?.hindsight && !hasInitialVenueTokens && !totalController.signal.aborted) {
      await runHindsightStage(Math.min(hindsightVenueTimeoutMs, remainingMs()));

      if (!input.forceFreshLookup && hasTrustedFreshVenueAndPhone()) {
        for (const id of ["places", "public_web", "email", "whatsapp"] as const) {
          if (options.sources?.[id]) sourcesSkipped.push(id);
        }
        return finalize(1, true, collectedHindsightItems, false);
      }
    }

    // Stage 1b: Launch ALL remaining independent sources CONCURRENTLY!
    const resolvedVenueName = currentVenueAnchor();
    const venueAnchorForMatching = resolvedVenueName ?? scrubbedGoal;
    const hasVenueMatchTokens = tokenizeVenue(venueAnchorForMatching).length > 0;

    const query: PreCallLookupQuery = {
      goal: scrubbedGoal || input.goal,
      ...(resolvedVenueName ? { venueName: resolvedVenueName } : {}),
      ...(explicitPhone ? { phoneNumber: explicitPhone } : {}),
      ...(scrubbedContextNotes ? { contextNotes: scrubbedContextNotes } : {}),
      ...(scrubbedPreferredTime ? { preferredTime: scrubbedPreferredTime } : {}),
      referencesTheUsual,
    };

    type LaunchTask = {
      id: PreCallExternalSourceId;
      maxPossiblePhoneRank: number;
      run: (signal: AbortSignal) => Promise<void>;
    };

    const tasks: LaunchTask[] = [];
    const activeControllers = new Map<
      PreCallExternalSourceId,
      { controller: AbortController; maxPossiblePhoneRank: number }
    >();

    if (options.sources?.hindsight && !hindsightAlreadyRan) {
      tasks.push({
        id: "hindsight",
        maxPossiblePhoneRank: priorityRankForSourceKind("hindsight_pointer"),
        run: async (sig) => {
          hindsightAlreadyRan = true;
          const hsQuery = [resolvedVenueName, scrubbedGoal].filter(Boolean).join(" — ");
          const items = await recallPhoneContext(options.sources!.hindsight!, hsQuery, {
            ...scrubOpts,
            signal: sig,
            now: nowFn,
          });
          collectedHindsightItems.push(...items);
          ingestHindsightItems(items, buckets, ownerPhoneNumbers, now);

          if (!obsidianBusinessContext && options.obsidianStore && !sig.aborted) {
            const pointerPath = items.find((i) => i.canonicalObsidianPath)?.canonicalObsidianPath;
            if (pointerPath) {
              const ctx = await options.obsidianStore.readBusinessContext(pointerPath);
              if (ctx) {
                obsidianBusinessContext = ctx;
                loadedPreferencePaths = [
                  ...new Set([...loadedPreferencePaths, ...ctx.loadedPreferencePaths]),
                ];
                ingestObsidianBusinessContext(ctx, buckets, ownerPhoneNumbers, now);
              }
            }
          }
        },
      });
    }

    if (options.sources?.places) {
      const placesFn = options.sources.places;
      tasks.push({
        id: "places",
        maxPossiblePhoneRank: priorityRankForSourceKind("places_independent_verification"),
        run: async (sig) => {
          const hits = await placesFn(query, sig);
          for (const [idx, raw] of hits.slice(0, MAX_HITS_PER_SOURCE).entries()) {
            const observedAt = raw.observedAt?.trim() || todayIso;
            const sourceId = raw.id ? `places:${raw.id}` : `places:hit-${idx + 1}`;
            const sourceUrl = raw.url?.trim() || "google_places://lookup";
            const verifiedBy = raw.verifiedBy?.trim() || "google_places";

            const venue = raw.venueName
              ? collapseWhitespace(await scrubStrict(raw.venueName, scrubOpts))
              : undefined;
            const hours = raw.openingHours
              ? collapseWhitespace(await scrubStrict(raw.openingHours, scrubOpts))
              : undefined;
            const addr = raw.address
              ? collapseWhitespace(await scrubStrict(raw.address, scrubOpts))
              : undefined;
            const safePhone = isDialableVenuePhone(raw.phoneNumber, ownerPhoneNumbers);

            if (venue) {
              buckets.venueNames.push({
                value: venue,
                provenance: createProvenanceRecord(
                  {
                    provenanceClass: "independent_verification",
                    sourceKind: "places_independent_verification",
                    sourceId: `${sourceId}:venue`,
                    sourcePathOrUrl: sourceUrl,
                    observedAt,
                    category: "general",
                    verifiedBy,
                  },
                  now,
                ),
              });
            }
            if (safePhone) {
              buckets.phones.push({
                value: safePhone,
                provenance: createProvenanceRecord(
                  {
                    provenanceClass: "independent_verification",
                    sourceKind: "places_independent_verification",
                    sourceId: `${sourceId}:phone`,
                    sourcePathOrUrl: sourceUrl,
                    observedAt,
                    category: "phone_number",
                    verifiedBy,
                  },
                  now,
                ),
              });
            }
            if (hours) {
              buckets.openingHours.push({
                value: hours,
                provenance: createProvenanceRecord(
                  {
                    provenanceClass: "independent_verification",
                    sourceKind: "places_independent_verification",
                    sourceId: `${sourceId}:hours`,
                    sourcePathOrUrl: sourceUrl,
                    observedAt,
                    category: "opening_hours",
                    verifiedBy,
                  },
                  now,
                ),
              });
            }
            if (addr) {
              buckets.addresses.push({
                value: addr,
                provenance: createProvenanceRecord(
                  {
                    provenanceClass: "independent_verification",
                    sourceKind: "places_independent_verification",
                    sourceId: `${sourceId}:address`,
                    sourcePathOrUrl: sourceUrl,
                    observedAt,
                    category: "address",
                    verifiedBy,
                  },
                  now,
                ),
              });
            }
          }
        },
      });
    }

    if (options.sources?.public_web) {
      const webFn = options.sources.public_web;
      tasks.push({
        id: "public_web",
        maxPossiblePhoneRank: priorityRankForSourceKind("multi_domain_web_verification"),
        run: async (sig) => {
          const hits = await webFn(query, sig);
          await ingestPublicWebHits(
            hits,
            resolvedVenueName,
            buckets,
            ownerPhoneNumbers,
            scrubOpts,
            now,
          );
        },
      });
    }

    const addUntrustedMessagingTask = (id: "email" | "whatsapp") => {
      const fn = options.sources?.[id];
      if (!fn) return;
      if (!hasVenueMatchTokens) {
        // Fail closed: never read untrusted email/WhatsApp without concrete venue match tokens.
        sourcesSkipped.push(id);
        return;
      }
      const sourceKind: ProvenanceSourceKind =
        id === "email" ? "email_external_claim" : "whatsapp_external_claim";
      tasks.push({
        id,
        maxPossiblePhoneRank: priorityRankForSourceKind(sourceKind),
        run: async (sig) => {
          const hits = await fn(query, sig);
          for (const [idx, raw] of hits.slice(0, MAX_HITS_PER_SOURCE).entries()) {
            const snippet = truncateChars(
              collapseWhitespace(await scrubStrict(raw.snippet ?? "", scrubOpts)),
              MAX_SNIPPET_CHARS,
            );
            const title = raw.title
              ? truncateChars(collapseWhitespace(await scrubStrict(raw.title, scrubOpts)), 200)
              : undefined;
            const venue = raw.venueName
              ? truncateChars(collapseWhitespace(await scrubStrict(raw.venueName, scrubOpts)), 200)
              : undefined;
            const order = raw.orderDetails
              ? truncateChars(
                  collapseWhitespace(await scrubStrict(raw.orderDetails, scrubOpts)),
                  MAX_SNIPPET_CHARS,
                )
              : undefined;

            const matchHaystack = [title, venue, snippet, order].filter(Boolean).join(" ");
            if (!hitMatchesVenueTokens(matchHaystack, venueAnchorForMatching)) {
              continue;
            }

            const observedAt = raw.observedAt?.trim() || todayIso;
            const sourceId = raw.id ? `${id}:${raw.id}` : `${id}:hit-${idx + 1}`;
            const sourceUrl = raw.url?.trim() || `${id}://message/${idx + 1}`;
            const verifiedBy = raw.verifiedBy?.trim() || `${id}_receipt`;

            if (snippet) {
              const prov = createProvenanceRecord(
                {
                  provenanceClass: "external_claim",
                  sourceKind,
                  sourceId,
                  sourcePathOrUrl: sourceUrl,
                  observedAt,
                  category: "general",
                  verifiedBy,
                },
                now,
              );
              buckets.externalClaims.push({ value: snippet, provenance: prov });
              buckets.untrustedSnippets.push({
                sourceId,
                sourceKind,
                provenanceClass: "external_claim",
                observedAt: prov.observedAt,
                snippet,
              });
            }

            const safePhone = isDialableVenuePhone(raw.phoneNumber, ownerPhoneNumbers);
            if (safePhone) {
              buckets.phones.push({
                value: safePhone,
                provenance: createProvenanceRecord(
                  {
                    provenanceClass: "external_claim",
                    sourceKind,
                    sourceId: `${sourceId}:phone`,
                    sourcePathOrUrl: sourceUrl,
                    observedAt,
                    category: "phone_number",
                    verifiedBy,
                  },
                  now,
                ),
              });
            }

            if (order) {
              buckets.usualOrders.push({
                value: order,
                provenance: createProvenanceRecord(
                  {
                    provenanceClass: "external_claim",
                    sourceKind,
                    sourceId: `${sourceId}:order`,
                    sourcePathOrUrl: sourceUrl,
                    observedAt,
                    category: "usual_order",
                    verifiedBy,
                  },
                  now,
                ),
              });
            }
          }
        },
      });
    };

    addUntrustedMessagingTask("email");
    addUntrustedMessagingTask("whatsapp");

    const maybeCancelLowerPriorityStragglers = () => {
      if (!earlyCancelStragglers || !hasTrustedFreshVenueAndPhone()) return;
      const bestTrustedPhone = buckets.phones
        .toSorted(compareProvenancedFactsDeterministically)
        .find((p) => canVerifyVenueFact(p.provenance) && p.provenance.freshness !== "stale");
      if (!bestTrustedPhone) return;
      const bestRank = priorityRankForSourceKind(bestTrustedPhone.provenance.sourceKind);

      for (const [pendingId, entry] of activeControllers.entries()) {
        // Cancel strictly lower-priority stragglers that cannot beat the already-trusted phone or
        // satisfy any remaining required field.
        if (entry.maxPossiblePhoneRank > bestRank && !entry.controller.signal.aborted) {
          entry.controller.abort(
            new SourceAbortError(`Cancelled lower-priority straggler ${pendingId}`),
          );
        }
      }
    };

    const promises = tasks.map((task) => {
      if (totalController.signal.aborted || remainingMs() <= 0) {
        sourcesAborted.push(task.id);
        return Promise.resolve();
      }
      sourcesConsulted.push(task.id);
      const sourceController = new AbortController();
      activeControllers.set(task.id, {
        controller: sourceController,
        maxPossiblePhoneRank: task.maxPossiblePhoneRank,
      });
      const unlinkTotal = linkParentSignal(totalController.signal, sourceController);
      const sourceBudget = Math.min(perSourceTimeoutMs, remainingMs());
      const sourceTimer = setTimeout(() => {
        sourceController.abort(new SourceAbortError(`Source ${task.id} timed out`));
      }, sourceBudget);

      return runWithAbortRace((sig) => task.run(sig), sourceController.signal)
        .then(() => {
          activeControllers.delete(task.id);
          maybeCancelLowerPriorityStragglers();
        })
        .catch((error) => {
          activeControllers.delete(task.id);
          if (
            sourceController.signal.aborted ||
            (error as { name?: string })?.name === "AbortError"
          ) {
            sourcesAborted.push(task.id);
          } else {
            sourcesFailed.push({
              sourceId: task.id,
              reason: error instanceof Error ? error.message : String(error),
            });
          }
        })
        .finally(() => {
          clearTimeout(sourceTimer);
          unlinkTotal();
        });
    });

    await Promise.allSettled(promises);

    // Optional scoped unprivileged synthesizer ONLY when multi-source conflict or long untrusted
    // snippet synthesis is genuinely warranted, passing strictly scrubbed untrusted snippets only!
    let synthesizerInvoked = false;
    if (
      options.scopedUnprivilegedSynthesizer &&
      !totalController.signal.aborted &&
      remainingMs() > 0
    ) {
      const prelim = finalize(1, false, collectedHindsightItems, false);
      const hasLongUntrusted = buckets.untrustedSnippets.some((s) => s.snippet.length >= 240);
      const needsSynthesis =
        prelim.conflicts.length > 0 || buckets.untrustedSnippets.length >= 2 || hasLongUntrusted;

      if (needsSynthesis && buckets.untrustedSnippets.length > 0) {
        synthesizerInvoked = true;
        const synthController = new AbortController();
        const unlinkTotal = linkParentSignal(totalController.signal, synthController);
        const synthTimer = setTimeout(
          () => {
            synthController.abort(new SourceAbortError("Synthesizer timed out"));
          },
          Math.min(perSourceTimeoutMs, remainingMs()),
        );

        try {
          const synthResult = await runWithAbortRace(
            (sig) =>
              options.scopedUnprivilegedSynthesizer!(
                {
                  goal: scrubbedGoal,
                  ...(prelim.venueName ? { venueName: prelim.venueName.value } : {}),
                  conflicts: prelim.conflicts,
                  untrustedSnippets: buckets.untrustedSnippets.map((s) => ({ ...s })),
                },
                sig,
              ),
            synthController.signal,
          );
          if (synthResult?.summary) {
            const cleanSummary = truncateChars(
              collapseWhitespace(await scrubStrict(synthResult.summary, scrubOpts)),
              MAX_SNIPPET_CHARS,
            );
            if (cleanSummary) {
              buckets.inferences.push({
                value: cleanSummary,
                provenance: createProvenanceRecord(
                  {
                    provenanceClass: "inference",
                    sourceKind: "synthesizer_inference",
                    sourceId: "synthesizer:summary",
                    sourcePathOrUrl: "synthesizer://unprivileged",
                    observedAt: todayIso,
                    category: "general",
                    verifiedBy: "scoped_unprivileged_synthesizer",
                  },
                  now,
                ),
              });
            }
          }
          if (synthResult?.suggestedOrderCandidate) {
            const cleanCandidate = truncateChars(
              collapseWhitespace(await scrubStrict(synthResult.suggestedOrderCandidate, scrubOpts)),
              300,
            );
            if (cleanCandidate) {
              buckets.usualOrders.push({
                value: cleanCandidate,
                provenance: createProvenanceRecord(
                  {
                    provenanceClass: "inference",
                    sourceKind: "synthesizer_inference",
                    sourceId: "synthesizer:order_candidate",
                    sourcePathOrUrl: "synthesizer://unprivileged",
                    observedAt: todayIso,
                    category: "usual_order",
                    verifiedBy: "scoped_unprivileged_synthesizer",
                  },
                  now,
                ),
              });
            }
          }
        } catch (error) {
          if (
            synthController.signal.aborted ||
            (error as { name?: string })?.name === "AbortError"
          ) {
            sourcesAborted.push("synthesizer");
          } else {
            sourcesFailed.push({
              sourceId: "synthesizer",
              reason: error instanceof Error ? error.message : String(error),
            });
          }
        } finally {
          clearTimeout(synthTimer);
          unlinkTotal();
        }
      }
    }

    return finalize(1, false, collectedHindsightItems, synthesizerInvoked);
  } finally {
    clearTimeout(totalTimer);
    unlinkParent();
  }
}
