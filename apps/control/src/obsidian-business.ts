import { randomUUID } from "node:crypto";
import { mkdir, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { ContainedDirectory } from "./contained-directory.ts";
import {
  applyAsyncScrubber,
  findClosedFenceLineIndices,
  isPlainSetextHeadingCandidate,
  normalizeMarkdownHeadingTitle,
  scrubPersonalDataDetailed,
  SETEXT_UNDERLINE_RE,
  type AsyncPersonalDataScrubber,
  type PersonalDataScrubOptions,
} from "./personal-data-scrubber.ts";
import { normalizeE164PhoneNumber } from "./phone-trust-gate.ts";

// ============================================================================
// Provenance & Trust Separation Model (shared across Obsidian, Hindsight & Pre-Call Research)
// ============================================================================

export const PROVENANCE_CLASSES = [
  "owner_instruction",
  "independent_verification",
  "external_claim",
  "inference",
] as const;

export type ProvenanceClass = (typeof PROVENANCE_CLASSES)[number];

export const PROVENANCE_FRESHNESS_STATES = ["fresh", "aging", "stale"] as const;
export type ProvenanceFreshness = (typeof PROVENANCE_FRESHNESS_STATES)[number];

export const PROVENANCE_FACT_CATEGORIES = [
  "standing_instruction",
  "phone_number",
  "opening_hours",
  "address",
  "usual_order",
  "price_or_quote",
  "availability",
  "history_note",
  "general",
] as const;

export type ProvenanceFactCategory = (typeof PROVENANCE_FACT_CATEGORIES)[number];

export type ProvenanceSourceKind =
  | "explicit_owner_input"
  | "obsidian_owner_instruction"
  | "obsidian_verified_note"
  | "obsidian_external_claim"
  | "obsidian_history_note"
  | "hindsight_pointer"
  | "hindsight_recall"
  | "places_independent_verification"
  | "multi_domain_web_verification"
  | "email_external_claim"
  | "whatsapp_external_claim"
  | "single_web_external_claim"
  | "external_call_claim"
  | "synthesizer_inference";

export type ProvenanceRecord = Readonly<{
  provenanceClass: ProvenanceClass;
  sourceKind: ProvenanceSourceKind;
  sourceId: string;
  sourcePathOrUrl: string;
  observedAt: string;
  freshness: ProvenanceFreshness;
  category: ProvenanceFactCategory;
  verifiedBy: string;
  canonicalPointer?: string;
}>;

export type ProvenancedFact<T = string> = Readonly<{
  value: T;
  provenance: ProvenanceRecord;
}>;

export type CategoryTtlSpec = Readonly<{
  freshDays: number;
  agingDays: number;
}>;

export const PROVENANCE_CATEGORY_TTL_DAYS: Readonly<
  Record<ProvenanceFactCategory, CategoryTtlSpec>
> = {
  standing_instruction: { freshDays: 365, agingDays: 730 },
  phone_number: { freshDays: 180, agingDays: 365 },
  opening_hours: { freshDays: 30, agingDays: 90 },
  address: { freshDays: 365, agingDays: 730 },
  usual_order: { freshDays: 90, agingDays: 180 },
  price_or_quote: { freshDays: 14, agingDays: 45 },
  availability: { freshDays: 1, agingDays: 3 },
  history_note: { freshDays: 90, agingDays: 365 },
  general: { freshDays: 60, agingDays: 180 },
};

const MS_PER_DAY = 86_400_000;
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Formats a Date as YYYY-MM-DD (UTC) for compact Obsidian metadata tags. */
export function formatIsoDateOnly(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Parses an ISO date (`YYYY-MM-DD`) or ISO timestamp deterministically into UTC ms. */
export function parseObservedAtMs(observedAt: string | undefined): number | undefined {
  if (!observedAt) return undefined;
  const trimmed = observedAt.trim();
  if (!trimmed) return undefined;
  if (ISO_DATE_ONLY_RE.test(trimmed)) {
    const parsed = Date.parse(`${trimmed}T00:00:00.000Z`);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Normalizes an ISO date/timestamp input; falls back to `fallbackNow` formatted as `YYYY-MM-DD`. */
export function normalizeObservedAt(
  value: string | Date | undefined,
  fallbackNow: Date = new Date(),
): string {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return formatIsoDateOnly(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (ISO_DATE_ONLY_RE.test(trimmed) && parseObservedAtMs(trimmed) !== undefined) {
      return trimmed;
    }
    const parsed = parseObservedAtMs(trimmed);
    if (parsed !== undefined) {
      return new Date(parsed).toISOString();
    }
  }
  return formatIsoDateOnly(fallbackNow);
}

/**
 * Computes deterministic freshness (`"fresh" | "aging" | "stale"`) from `observedAt` and
 * category TTL. Missing or unparseable timestamps fail closed as `"stale"`.
 */
export function computeFreshness(
  observedAt: string | undefined,
  category: ProvenanceFactCategory = "general",
  now: Date = new Date(),
): ProvenanceFreshness {
  const observedMs = parseObservedAtMs(observedAt);
  if (observedMs === undefined) return "stale";
  const ageDays = Math.max(0, (now.getTime() - observedMs) / MS_PER_DAY);
  const ttl = PROVENANCE_CATEGORY_TTL_DAYS[category];
  if (ageDays <= ttl.freshDays) return "fresh";
  if (ageDays <= ttl.agingDays) return "aging";
  return "stale";
}

export function createProvenanceRecord(
  input: {
    provenanceClass: ProvenanceClass;
    sourceKind: ProvenanceSourceKind;
    sourceId: string;
    sourcePathOrUrl: string;
    observedAt?: string;
    category?: ProvenanceFactCategory;
    verifiedBy: string;
    canonicalPointer?: string;
  },
  now: Date = new Date(),
): ProvenanceRecord {
  const category = input.category ?? "general";
  const observedAt = input.observedAt?.trim() ?? "";
  const freshness = computeFreshness(observedAt, category, now);
  return {
    provenanceClass: input.provenanceClass,
    sourceKind: input.sourceKind,
    sourceId: input.sourceId,
    sourcePathOrUrl: input.sourcePathOrUrl,
    observedAt: observedAt || "unknown",
    freshness,
    category,
    verifiedBy: input.verifiedBy,
    ...(input.canonicalPointer ? { canonicalPointer: input.canonicalPointer } : {}),
  };
}

/** Only `owner_instruction` can authorize budgets, substitutions, alternate venues, and usual orders. */
export function canAuthorizeStandingPreference(
  provenance: Pick<ProvenanceRecord, "provenanceClass">,
): boolean {
  return provenance.provenanceClass === "owner_instruction";
}

/** Only `owner_instruction` and `independent_verification` confirm factual venue details. */
export function canVerifyVenueFact(provenance: Pick<ProvenanceRecord, "provenanceClass">): boolean {
  return (
    provenance.provenanceClass === "owner_instruction" ||
    provenance.provenanceClass === "independent_verification"
  );
}

/** Returns true when a provenance record is untrusted (`external_claim`) or derived (`inference`). */
export function isUntrustedOrDerivedProvenance(
  provenance: Pick<ProvenanceRecord, "provenanceClass">,
): boolean {
  return (
    provenance.provenanceClass === "external_claim" || provenance.provenanceClass === "inference"
  );
}

// ============================================================================
// Vault Structural Defaults & Constants
// ============================================================================

export const DEFAULT_BUSINESSES_DIR = "30 Areas/Personal/Businesses";
export const DEFAULT_BUSINESS_DIRECTORY_FILENAME = "_Directory.md";
export const LEGACY_BUSINESS_INDEX_FILENAME = "_Index.md";
/** Default business directory filename (`_Directory.md`; `_Index.md` is also tolerated on read). */
export const DEFAULT_BUSINESS_INDEX_FILENAME = DEFAULT_BUSINESS_DIRECTORY_FILENAME;
export const DEFAULT_PREFERENCES_DIR = "30 Areas/Personal/Preferences";
export const DEFAULT_AGENT_INFO_NOTE_PATH = "30 Areas/Personal/Agents - Personal Reference.md";
export const DEFAULT_ASSISTANT_KNOWLEDGE_INDEX_PATH =
  "30 Areas/Personal/Agents - Assistant Knowledge Index.md";
export const AGENT_INFO_NOTES_SECTION = "Notes for Agents";
export const DEFAULT_STANDING_INSTRUCTIONS_SCOPE = "Standing Instructions" as const;

export const PREFERENCE_SCOPES = [
  "Food, Dining & Delivery",
  "Repairs & Services",
  "Appointments & Clinics",
  "Couriers & Deliveries",
  "Standing Instructions",
] as const;

export type PreferenceScope = (typeof PREFERENCE_SCOPES)[number];

export const BUSINESS_NOTE_SECTIONS = {
  standingInstructions: "Owner Standing Instructions",
  verifiedDetails: "Verified Details",
  externalClaims: "External Claims (Unverified)",
  notesAndHistory: "Notes & History",
} as const;

export const OBSIDIAN_WRITE_AUTHORITY = "owner_or_trusted_daemon" as const;
export type ObsidianWriteAuthority = typeof OBSIDIAN_WRITE_AUTHORITY;

export const obsidianLookupBusinessToolName = "obsidian_lookup_business" as const;
export const obsidianReadBusinessContextToolName = "obsidian_read_business_context" as const;

const MAX_NOTE_BYTES = 128 * 1024;
const MAX_INDEX_BYTES = 256 * 1024;
const MAX_FALLBACK_SCAN_FILES = 64;
const BUSINESS_LOCK_FILENAME = ".overseer-business.lock";
const AGENT_INFO_LOCK_FILENAME = ".overseer-agent-info.lock";
const KNOWLEDGE_INDEX_LOCK_FILENAME = ".overseer-knowledge-index.lock";
const LOCK_STALE_MS = 30_000;
const LOCK_ACQUIRE_ATTEMPTS = 20;
const LOCK_RETRY_DELAY_MS = 25;
const MAX_CONCURRENT_MODIFY_RETRIES = 3;

const ATX_HEADING_RE = /^ {0,3}(#{1,6})[ \t\u00A0]+(.+)$/;
const LONE_SURROGATE_RE = /\p{Surrogate}/u;

const PROVENANCE_TAG_RE =
  /\[observed:\s*([^|\]]+?)\s*\|\s*provenance:\s*([^|\]]+?)\s*\|\s*verified_by:\s*([^\]]+?)\s*\]\s*$/i;

const LABELED_FIELD_RE = /^\s*[-*]\s+\*\*([^*]+)\*\*\s*:\s*(.+)$/;
const BULLET_LINE_RE = /^\s*[-*]\s+(.+)$/;

// ============================================================================
// Public Types
// ============================================================================

export type ObsidianBusinessStoreOptions = {
  businessesDir?: string;
  indexFilename?: string;
  preferencesDir?: string;
  agentInfoNotePath?: string;
  assistantKnowledgeIndexPath?: string;
  now?: () => Date;
  extraSecrets?: PersonalDataScrubOptions["extraSecrets"];
  extraScrubber?: PersonalDataScrubOptions["extraScrubber"];
  asyncScrubber?: AsyncPersonalDataScrubber;
};

export type BusinessIndexEntry = Readonly<{
  businessName: string;
  path: string;
  phoneNumber?: string;
  aliases: readonly string[];
  category?: PreferenceScope | string;
  updatedAt?: string;
}>;

export type BusinessLookupQuery = {
  onAmbiguous?: () => void;
  name?: string;
  phoneNumber?: string;
  query?: string;
};

export type BusinessLookupResult = Readonly<{
  entry: BusinessIndexEntry;
  matchedBy: "phone" | "name" | "alias" | "tokens";
  resolvedVia: "index" | "scan";
}>;

export type ScopedPreferenceContext = Readonly<{
  scope: PreferenceScope;
  path: string;
  rules: readonly ProvenancedFact<string>[];
  rawScrubbedText: string;
}>;

export type BusinessNoteContext = Readonly<{
  businessName: string;
  path: string;
  canonicalPointer: string;
  aliases: readonly string[];
  category?: string;
  languageHint?: "es-ES" | "en";
  phoneNumber?: ProvenancedFact<string>;
  address?: ProvenancedFact<string>;
  openingHours?: ProvenancedFact<string>;
  usualOrder?: ProvenancedFact<string>;
  extraVerifiedDetails: Readonly<Record<string, ProvenancedFact<string>>>;
  standingInstructions: readonly ProvenancedFact<string>[];
  externalClaims: readonly ProvenancedFact<string>[];
  notesAndHistory: readonly string[];
  preferences: readonly ScopedPreferenceContext[];
  loadedPreferencePaths: readonly string[];
}>;

export type ReadBusinessContextOptions = {
  includePreferencesScopes?: readonly PreferenceScope[];
  includeStandingInstructionsScope?: boolean;
  fallbackCategory?: string;
  fallbackGoal?: string;
};

export type BusinessDetailUpdate = {
  value: string;
  observedAt?: string;
  provenanceClass?: "owner_instruction" | "independent_verification";
  verifiedBy?: string;
};

export type UpsertBusinessNoteInput = {
  writeAuthority: ObsidianWriteAuthority;
  businessName: string;
  /** Optional explicit relative path inside `businessesDir`. */
  path?: string;
  aliases?: readonly string[];
  category?: PreferenceScope | string;
  languageHint?: "es-ES" | "en";
  standingInstructions?: readonly {
    text: string;
    observedAt?: string;
    verifiedBy?: string;
  }[];
  verifiedDetails?: {
    phoneNumber?: BusinessDetailUpdate;
    address?: BusinessDetailUpdate;
    openingHours?: BusinessDetailUpdate;
    usualOrder?: BusinessDetailUpdate;
    extra?: Readonly<Record<string, BusinessDetailUpdate>>;
  };
  externalClaims?: readonly {
    text: string;
    observedAt?: string;
    verifiedBy?: string;
  }[];
  historyEntries?: readonly string[];
};

export type UpsertBusinessNoteResult = Readonly<{
  path: string;
  indexPath: string;
  canonicalPointer: string;
  created: boolean;
}>;

export type EnsureAgentInfoPointerInput = {
  writeAuthority: ObsidianWriteAuthority;
};

export type EnsureAgentInfoPointerResult = Readonly<{
  path: string;
  changed: boolean;
  pointerLines: readonly string[];
}>;

export type EnsureAssistantKnowledgeIndexInput = {
  writeAuthority: ObsidianWriteAuthority;
};

export type EnsureAssistantKnowledgeIndexResult = Readonly<{
  path: string;
  created: boolean;
  changed: boolean;
  linkedPaths: readonly string[];
}>;

// ============================================================================
// Pure Formatting, Path, Normalization & Markdown Helpers
// ============================================================================

export function formatObsidianCanonicalPointer(relativePath: string): string {
  const normalized = relativePath.replace(/^\/+/, "").trim();
  return `obsidian://${normalized}`;
}

function normalizeRelativeVaultPath(raw: string): string {
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
  if (
    !trimmed ||
    /^[a-z]:/i.test(trimmed) ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    LONE_SURROGATE_RE.test(trimmed)
  ) {
    throw new Error(`Invalid vault relative path: ${raw}`);
  }
  const parts = trimmed.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.startsWith("."))) {
    throw new Error(`Unsafe vault relative path segment: ${raw}`);
  }
  return parts.join("/");
}

function splitDirAndFile(relativePath: string): { dir: string; file: string } {
  const normalized = normalizeRelativeVaultPath(relativePath);
  const slash = normalized.lastIndexOf("/");
  if (slash === -1) return { dir: "", file: normalized };
  return { dir: normalized.slice(0, slash), file: normalized.slice(slash + 1) };
}

function sanitizeBusinessFilename(businessName: string): string {
  const cleaned = businessName
    .replace(/[\r\n\t\p{Cc}]+/gu, " ")
    .replace(/[/\\:*?"<>|[\]]/g, " ")
    .replace(/^\.+/, "")
    .replace(/\s+/g, " ")
    .trim();
  const bounded = [...cleaned].slice(0, 120).join("").trim();
  if (!bounded) {
    throw new Error("Business name cannot be empty after filename sanitization.");
  }
  return `${bounded}.md`;
}

function normalizeLookupText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();
}

const LOOKUP_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "call",
  "order",
  "para",
  "con",
  "del",
  "las",
  "los",
  "una",
  "uno",
]);

function tokenizeLookup(value: string): string[] {
  return normalizeLookupText(value)
    .split(/\s+/)
    .filter((token) => token.length >= 3 && !LOOKUP_STOPWORDS.has(token));
}

function stripClosingHashesLinear(value: string): string {
  let end = value.length;
  while (end > 0) {
    const ch = value[end - 1]!;
    if (ch === " " || ch === "\t" || ch === "\u00A0") end--;
    else break;
  }
  let hashStart = end;
  while (hashStart > 0 && value[hashStart - 1] === "#") hashStart--;
  if (hashStart < end && hashStart > 0) {
    const before = value[hashStart - 1]!;
    if (before === " " || before === "\t" || before === "\u00A0") {
      end = hashStart - 1;
      while (end > 0) {
        const ch = value[end - 1]!;
        if (ch === " " || ch === "\t" || ch === "\u00A0") end--;
        else break;
      }
    }
  }
  return value.slice(0, end).trim();
}

function escapeTableCell(value: string): string {
  return value
    .replace(/[\r\n\t\p{Cc}]+/gu, " ")
    .replace(/\|/g, "/")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeInlineLine(raw: string): string {
  return raw
    .replace(/[\r\n\u2028\u2029\p{Cc}]+/gu, " ")
    .replace(/<!--|-->/g, " ")
    .replace(/`{3,}|~{3,}/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function assertWriteAuthority(authority: unknown): asserts authority is ObsidianWriteAuthority {
  if (authority !== OBSIDIAN_WRITE_AUTHORITY) {
    throw new Error(
      `Forbidden Obsidian business write: writeAuthority must be "${OBSIDIAN_WRITE_AUTHORITY}".`,
    );
  }
}

function formatProvenanceSuffix(input: {
  observedAt: string;
  provenanceClass: ProvenanceClass;
  verifiedBy: string;
}): string {
  const safeObserved = sanitizeInlineLine(input.observedAt).replace(/[\]|]/g, "");
  const safeVerified = sanitizeInlineLine(input.verifiedBy).replace(/[\]|]/g, "");
  return `[observed: ${safeObserved} | provenance: ${input.provenanceClass} | verified_by: ${safeVerified}]`;
}

function parseProvenanceSuffix(raw: string): {
  text: string;
  observedAt?: string;
  provenanceClass?: ProvenanceClass;
  verifiedBy?: string;
} {
  const match = PROVENANCE_TAG_RE.exec(raw);
  if (!match) return { text: raw.trim() };
  const text = raw.slice(0, match.index).trim();
  const observedAt = match[1]?.trim();
  const rawClass = match[2]?.trim();
  const provenanceClass = PROVENANCE_CLASSES.includes(rawClass as ProvenanceClass)
    ? (rawClass as ProvenanceClass)
    : undefined;
  const verifiedBy = match[3]?.trim();
  return { text, observedAt, provenanceClass, verifiedBy };
}

type SectionSpan = {
  level: number;
  title: string;
  normalizedTitle: string;
  headerStart: number;
  headerEnd: number;
  endExclusive: number;
};

/** Returns the first line index after a leading YAML frontmatter block (`--- ... ---`), or `0`. */
function findFrontmatterEndLine(lines: readonly string[]): number {
  if (lines.length < 2 || lines[0]!.trim() !== "---") return 0;
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (trimmed === "---" || trimmed === "...") {
      return i + 1;
    }
  }
  return 0;
}

function scanMarkdownSections(lines: readonly string[]): SectionSpan[] {
  const closedFences = findClosedFenceLineIndices(lines);
  const startIndex = findFrontmatterEndLine(lines);
  const headers: { level: number; title: string; start: number; end: number }[] = [];

  for (let i = startIndex; i < lines.length; i++) {
    if (closedFences.has(i)) continue;
    const line = lines[i]!;
    const nextLine = i + 1 < lines.length && !closedFences.has(i + 1) ? lines[i + 1] : undefined;
    const setext =
      nextLine !== undefined && isPlainSetextHeadingCandidate(line)
        ? SETEXT_UNDERLINE_RE.exec(nextLine)
        : null;
    if (setext) {
      headers.push({
        level: setext[1]![0] === "=" ? 1 : 2,
        title: line.trim(),
        start: i,
        end: i + 1,
      });
      i++;
      continue;
    }

    const atx = ATX_HEADING_RE.exec(line);
    if (atx) {
      headers.push({
        level: atx[1]!.length,
        title: stripClosingHashesLinear(atx[2]!),
        start: i,
        end: i,
      });
    }
  }

  return headers.map((header, idx) => {
    let endExclusive = lines.length;
    for (let j = idx + 1; j < headers.length; j++) {
      if (headers[j]!.level <= header.level) {
        endExclusive = headers[j]!.start;
        break;
      }
    }
    return {
      level: header.level,
      title: header.title,
      normalizedTitle: normalizeMarkdownHeadingTitle(header.title),
      headerStart: header.start,
      headerEnd: header.end,
      endExclusive,
    };
  });
}

function findSection(
  sections: readonly SectionSpan[],
  candidateTitles: readonly string[],
  level = 2,
): SectionSpan | undefined {
  const normalizedTargets = new Set(candidateTitles.map((t) => normalizeMarkdownHeadingTitle(t)));
  return sections.find((s) => s.level === level && normalizedTargets.has(s.normalizedTitle));
}

function inferPreferenceScopeFromText(text: string): PreferenceScope | undefined {
  const lower = text.toLowerCase();
  if (
    /\b(?:kebab|kebap|pizza|sushi|burger|restaurant|restaurante|dining|dinner|lunch|food|delivery|comida|cena|almuerzo|panader|bakery|caf[eé]|takeaway|domicilio|glovo|uber\s*eats|just\s*eat)\b/i.test(
      lower,
    )
  ) {
    return "Food, Dining & Delivery";
  }
  if (
    /\b(?:taller|repair|reparaci|mechanic|mec[aá]nic|plumber|fontaner|electric|service|servicio|garage|itv|cerrajer)\b/i.test(
      lower,
    )
  ) {
    return "Repairs & Services";
  }
  if (
    /\b(?:clinic|cl[ií]nica|doctor|m[eé]dic|dentist|dentista|hospital|vet|veterinar|appointment|cita|salon|peluquer|barber|physio|fisio)\b/i.test(
      lower,
    )
  ) {
    return "Appointments & Clinics";
  }
  if (
    /\b(?:courier|mensajer|paquete|parcel|package|correos|seur|mrw|dhl|ups|fedex|gls|env[ií]o|entrega)\b/i.test(
      lower,
    )
  ) {
    return "Couriers & Deliveries";
  }
  return undefined;
}

export function inferPreferenceScopes(input: {
  category?: string;
  venueName?: string;
  goal?: string;
  includeStandingInstructions?: boolean;
}): PreferenceScope[] {
  const scopes = new Set<PreferenceScope>();
  if (input.category) {
    const exact = PREFERENCE_SCOPES.find(
      (scope) => normalizeLookupText(scope) === normalizeLookupText(input.category!),
    );
    if (exact) {
      scopes.add(exact);
    } else {
      const inferred = inferPreferenceScopeFromText(input.category);
      if (inferred) scopes.add(inferred);
    }
  }
  if (scopes.size === 0) {
    const combined = [input.venueName, input.goal].filter(Boolean).join(" ");
    const inferred = inferPreferenceScopeFromText(combined);
    if (inferred) scopes.add(inferred);
  }
  if (input.includeStandingInstructions !== false) {
    scopes.add(DEFAULT_STANDING_INSTRUCTIONS_SCOPE);
  }
  return [...scopes];
}

// ============================================================================
// Index Parsing & Non-Destructive Index Updating
// ============================================================================

function parseWikilinkTarget(
  cell: string,
  businessesDir: string,
  disallowedFilenames: readonly string[] = [
    DEFAULT_BUSINESS_DIRECTORY_FILENAME,
    LEGACY_BUSINESS_INDEX_FILENAME,
  ],
): string | undefined {
  const trimmed = cell.trim();
  const wiki = /^\[\[([^\]|]+)(?:\|[^\]]+)?\]\]$/.exec(trimmed);
  const raw = wiki ? wiki[1]!.trim() : trimmed;
  if (!raw) return undefined;
  const withExt = raw.endsWith(".md") ? raw : `${raw}.md`;

  let resolved: string;
  try {
    if (withExt.includes("/")) {
      resolved = normalizeRelativeVaultPath(withExt);
    } else {
      resolved = normalizeRelativeVaultPath(`${businessesDir}/${withExt}`);
    }
  } catch {
    return undefined;
  }

  // Strictly contain all business index links inside `businessesDir/` and exclude index files.
  const normalizedBusinessesDir = normalizeRelativeVaultPath(businessesDir);
  if (!resolved.startsWith(`${normalizedBusinessesDir}/`)) return undefined;
  const relUnderDir = resolved.slice(normalizedBusinessesDir.length + 1);
  if (disallowedFilenames.some((name) => relUnderDir === name)) return undefined;
  return resolved;
}

export function parseBusinessIndexMarkdown(
  markdown: string,
  businessesDir: string = DEFAULT_BUSINESSES_DIR,
  disallowedFilenames: readonly string[] = [
    DEFAULT_BUSINESS_DIRECTORY_FILENAME,
    LEGACY_BUSINESS_INDEX_FILENAME,
  ],
): BusinessIndexEntry[] {
  const lines = markdown.replace(/^\uFEFF/, "").split(/\r?\n/);
  const closedFences = findClosedFenceLineIndices(lines);
  const entries: BusinessIndexEntry[] = [];
  let inTable = false;

  for (let i = 0; i < lines.length; i++) {
    if (closedFences.has(i)) continue;
    const trimmed = lines[i]!.trim();
    if (!trimmed.startsWith("|")) {
      if (inTable) inTable = false;
      continue;
    }
    const cells = trimmed
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((cell) => cell.trim());
    if (cells.length < 2) continue;

    // Header row
    if (cells[0]!.toLowerCase() === "business" && cells[1]!.toLowerCase() === "file") {
      inTable = true;
      continue;
    }
    // Separator row (`| --- | --- | ...`)
    if (cells.every((cell) => /^:?-{2,}:?$/.test(cell))) {
      continue;
    }
    if (!inTable) continue;

    const businessName = cells[0]!;
    const fileCell = cells[1]!;
    const rawPhone = cells[2] ?? "";
    const rawAliases = cells[3] ?? "";
    const rawCategory = cells[4] ?? "";
    const rawUpdated = cells[5] ?? "";
    const path = parseWikilinkTarget(fileCell, businessesDir, disallowedFilenames);
    if (!businessName || !path) continue;

    const normalizedPhone = rawPhone ? normalizeE164PhoneNumber(rawPhone) : undefined;
    const aliases = rawAliases
      ? rawAliases
          .split(",")
          .map((a) => a.trim())
          .filter(Boolean)
      : [];

    entries.push({
      businessName,
      path,
      ...(normalizedPhone ? { phoneNumber: normalizedPhone } : {}),
      aliases,
      ...(rawCategory ? { category: rawCategory } : {}),
      ...(rawUpdated ? { updatedAt: rawUpdated } : {}),
    });
  }

  return entries;
}

function formatIndexRow(
  entry: BusinessIndexEntry,
  businessesDir: string = DEFAULT_BUSINESSES_DIR,
): string {
  const normalizedBusinessesDir = normalizeRelativeVaultPath(businessesDir);
  const relUnderDir = entry.path.startsWith(`${normalizedBusinessesDir}/`)
    ? entry.path.slice(normalizedBusinessesDir.length + 1)
    : splitDirAndFile(entry.path).file;
  const fileLink = relUnderDir.includes("/")
    ? `[[${escapeTableCell(entry.path.replace(/\.md$/i, ""))}]]`
    : `[[${escapeTableCell(relUnderDir.replace(/\.md$/i, ""))}]]`;
  const cols = [
    escapeTableCell(entry.businessName),
    fileLink,
    escapeTableCell(entry.phoneNumber ?? ""),
    escapeTableCell(entry.aliases.join(", ")),
    escapeTableCell(entry.category ?? ""),
    escapeTableCell(entry.updatedAt ?? ""),
  ];
  return `| ${cols.join(" | ")} |`;
}

export function upsertBusinessIndexMarkdown(
  existing: string,
  entry: BusinessIndexEntry,
  businessesDir: string = DEFAULT_BUSINESSES_DIR,
): string {
  const hasBom = existing.startsWith("\uFEFF");
  const bom = hasBom ? "\uFEFF" : "";
  const content = hasBom ? existing.slice(1) : existing;
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const newRow = formatIndexRow(entry, businessesDir);

  if (!content.trim()) {
    return (
      `${bom}# Business Directory${eol}${eol}` +
      `| Business | File | Phone | Aliases | Category | Updated |${eol}` +
      `| --- | --- | --- | --- | --- | --- |${eol}` +
      `${newRow}${eol}`
    );
  }

  const rawBody = content.endsWith("\r\n")
    ? content.slice(0, -2)
    : content.endsWith("\n")
      ? content.slice(0, -1)
      : content;
  const lines = rawBody.split(/\r?\n/);
  const closedFences = findClosedFenceLineIndices(lines);

  let tableHeaderIdx = -1;
  let tableEndIdx = -1;
  let existingRowIdx = -1;
  const targetNameKey = normalizeLookupText(entry.businessName);

  for (let i = 0; i < lines.length; i++) {
    if (closedFences.has(i)) continue;
    const trimmed = lines[i]!.trim();
    if (!trimmed.startsWith("|")) {
      if (tableHeaderIdx !== -1 && tableEndIdx === -1) {
        tableEndIdx = i;
      }
      continue;
    }
    const cells = trimmed
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((cell) => cell.trim());

    if (
      tableHeaderIdx === -1 &&
      cells.length >= 2 &&
      cells[0]!.toLowerCase() === "business" &&
      cells[1]!.toLowerCase() === "file"
    ) {
      tableHeaderIdx = i;
      continue;
    }
    if (tableHeaderIdx !== -1 && tableEndIdx === -1) {
      if (cells.every((cell) => /^:?-{2,}:?$/.test(cell))) continue;
      const rowPath = cells[1] ? parseWikilinkTarget(cells[1], businessesDir) : undefined;
      const rowNameKey = normalizeLookupText(cells[0] ?? "");
      if (rowPath === entry.path || (rowNameKey && rowNameKey === targetNameKey)) {
        existingRowIdx = i;
      }
    }
  }

  if (tableHeaderIdx === -1) {
    const separator =
      content.endsWith("\n\n") || content.endsWith("\r\n\r\n")
        ? ""
        : content.endsWith("\n")
          ? eol
          : `${eol}${eol}`;
    return (
      `${existing}${separator}` +
      `| Business | File | Phone | Aliases | Category | Updated |${eol}` +
      `| --- | --- | --- | --- | --- | --- |${eol}` +
      `${newRow}${eol}`
    );
  }

  if (existingRowIdx !== -1) {
    lines[existingRowIdx] = newRow;
    return `${bom}${lines.join(eol)}${eol}`;
  }

  const insertAt = tableEndIdx === -1 ? lines.length : tableEndIdx;
  const nextLines = [...lines.slice(0, insertAt), newRow, ...lines.slice(insertAt)];
  return `${bom}${nextLines.join(eol)}${eol}`;
}

// ============================================================================
// Pure Non-Destructive Business Note & Agent Pointer Merge Helpers
// ============================================================================

function findInsertPointInSection(lines: readonly string[], section: SectionSpan): number {
  let insertAt = section.endExclusive;
  while (insertAt > section.headerEnd + 1 && lines[insertAt - 1]!.trim() === "") {
    insertAt--;
  }
  return insertAt;
}

function appendUniqueBulletsToSection(
  lines: string[],
  sectionTitle: string,
  sectionAliases: readonly string[],
  newBullets: readonly string[],
): void {
  if (newBullets.length === 0) return;
  const sections = scanMarkdownSections(lines);
  const existing = findSection(sections, [sectionTitle, ...sectionAliases], 2);

  if (!existing) {
    if (lines.length > 0 && lines[lines.length - 1]!.trim() !== "") {
      lines.push("");
    }
    lines.push(`## ${sectionTitle}`, ...newBullets);
    return;
  }

  const closedFences = findClosedFenceLineIndices(lines);
  const existingNormalized = new Set<string>();
  for (let i = existing.headerEnd + 1; i < existing.endExclusive; i++) {
    if (closedFences.has(i)) continue;
    const bulletMatch = BULLET_LINE_RE.exec(lines[i]!);
    if (!bulletMatch) continue;
    const stripped = parseProvenanceSuffix(bulletMatch[1]!).text;
    existingNormalized.add(normalizeLookupText(stripped));
  }

  const toInsert = newBullets.filter((bullet) => {
    const bulletMatch = BULLET_LINE_RE.exec(bullet);
    const body = bulletMatch ? parseProvenanceSuffix(bulletMatch[1]!).text : bullet;
    const key = normalizeLookupText(body);
    if (!key || existingNormalized.has(key)) return false;
    existingNormalized.add(key);
    return true;
  });

  if (toInsert.length === 0) return;
  const insertAt = findInsertPointInSection(lines, existing);
  lines.splice(insertAt, 0, ...toInsert);
}

function upsertLabeledFieldsInSection(
  lines: string[],
  sectionTitle: string,
  fields: readonly { label: string; line: string }[],
): void {
  if (fields.length === 0) return;
  const sections = scanMarkdownSections(lines);
  const existing = findSection(sections, [sectionTitle], 2);

  if (!existing) {
    if (lines.length > 0 && lines[lines.length - 1]!.trim() !== "") {
      lines.push("");
    }
    lines.push(`## ${sectionTitle}`, ...fields.map((f) => f.line));
    return;
  }

  const closedFences = findClosedFenceLineIndices(lines);
  const toAppend: string[] = [];
  const duplicateIndicesToRemove = new Set<number>();

  for (const field of fields) {
    const targetLabel = normalizeLookupText(field.label);
    let replacedFirst = false;
    for (let i = existing.headerEnd + 1; i < existing.endExclusive; i++) {
      if (closedFences.has(i)) continue;
      const match = LABELED_FIELD_RE.exec(lines[i]!);
      if (match && normalizeLookupText(match[1]!) === targetLabel) {
        if (!replacedFirst) {
          lines[i] = field.line;
          replacedFirst = true;
        } else {
          duplicateIndicesToRemove.add(i);
        }
      }
    }
    if (!replacedFirst) {
      toAppend.push(field.line);
    }
  }

  if (duplicateIndicesToRemove.size > 0) {
    const descending = [...duplicateIndicesToRemove].toSorted((a, b) => b - a);
    for (const idx of descending) {
      lines.splice(idx, 1);
    }
  }

  if (toAppend.length > 0) {
    const refreshed = findSection(scanMarkdownSections(lines), [sectionTitle], 2)!;
    const insertAt = findInsertPointInSection(lines, refreshed);
    lines.splice(insertAt, 0, ...toAppend);
  }
}

function upsertHeaderMetadataFields(
  lines: string[],
  fields: readonly { label: string; line: string }[],
): void {
  if (fields.length === 0) return;
  const bodyStart = findFrontmatterEndLine(lines);
  const sections = scanMarkdownSections(lines);
  const h1 = sections.find((s) => s.level === 1);
  const rangeStart = h1 ? h1.headerEnd + 1 : bodyStart;
  const firstH2 = sections.find((s) => s.level === 2 && s.headerStart >= rangeStart);
  const rangeEnd = firstH2 ? firstH2.headerStart : lines.length;
  const closedFences = findClosedFenceLineIndices(lines);

  const toInsert: string[] = [];
  const duplicateIndicesToRemove = new Set<number>();

  for (const field of fields) {
    const targetLabel = normalizeLookupText(field.label);
    let replacedFirst = false;
    for (let i = rangeStart; i < rangeEnd; i++) {
      if (closedFences.has(i)) continue;
      const match = LABELED_FIELD_RE.exec(lines[i]!);
      if (match && normalizeLookupText(match[1]!) === targetLabel) {
        if (!replacedFirst) {
          lines[i] = field.line;
          replacedFirst = true;
        } else {
          duplicateIndicesToRemove.add(i);
        }
      }
    }
    if (!replacedFirst) {
      toInsert.push(field.line);
    }
  }

  if (duplicateIndicesToRemove.size > 0) {
    const descending = [...duplicateIndicesToRemove].toSorted((a, b) => b - a);
    for (const idx of descending) {
      lines.splice(idx, 1);
    }
  }

  if (toInsert.length > 0) {
    const refreshedSections = scanMarkdownSections(lines);
    const refreshedH1 = refreshedSections.find((s) => s.level === 1);
    const refreshedStart = refreshedH1 ? refreshedH1.headerEnd + 1 : bodyStart;
    const refreshedFirstH2 = refreshedSections.find(
      (s) => s.level === 2 && s.headerStart >= refreshedStart,
    );
    let insertAt = refreshedFirstH2 ? refreshedFirstH2.headerStart : lines.length;
    while (insertAt > refreshedStart && lines[insertAt - 1]!.trim() === "") {
      insertAt--;
    }
    if (refreshedH1 && insertAt === refreshedH1.headerEnd + 1 && lines[insertAt]?.trim() !== "") {
      lines.splice(insertAt, 0, "", ...toInsert);
    } else {
      lines.splice(insertAt, 0, ...toInsert);
    }
  }
}

export function mergeBusinessNoteMarkdown(
  existing: string,
  update: {
    businessName: string;
    aliases?: readonly string[];
    category?: string;
    languageHint?: "es-ES" | "en";
    standingInstructionLines?: readonly string[];
    verifiedDetailFields?: readonly { label: string; line: string }[];
    externalClaimLines?: readonly string[];
    historyLines?: readonly string[];
  },
): string {
  const hasBom = existing.startsWith("\uFEFF");
  const bom = hasBom ? "\uFEFF" : "";
  const content = hasBom ? existing.slice(1) : existing;
  const eol = content.includes("\r\n") ? "\r\n" : "\n";

  const lines = content.trim()
    ? (content.endsWith("\r\n")
        ? content.slice(0, -2)
        : content.endsWith("\n")
          ? content.slice(0, -1)
          : content
      ).split(/\r?\n/)
    : [`# ${update.businessName}`];

  const headerFields: { label: string; line: string }[] = [];
  if (update.aliases && update.aliases.length > 0) {
    headerFields.push({ label: "Aliases", line: `- **Aliases**: ${update.aliases.join(", ")}` });
  }
  if (update.category) {
    headerFields.push({ label: "Category", line: `- **Category**: ${update.category}` });
  }
  if (update.languageHint) {
    headerFields.push({ label: "Language", line: `- **Language**: ${update.languageHint}` });
  }
  upsertHeaderMetadataFields(lines, headerFields);

  if (update.standingInstructionLines && update.standingInstructionLines.length > 0) {
    appendUniqueBulletsToSection(
      lines,
      BUSINESS_NOTE_SECTIONS.standingInstructions,
      ["Standing Instructions"],
      update.standingInstructionLines,
    );
  }

  if (update.verifiedDetailFields && update.verifiedDetailFields.length > 0) {
    upsertLabeledFieldsInSection(
      lines,
      BUSINESS_NOTE_SECTIONS.verifiedDetails,
      update.verifiedDetailFields,
    );
  }

  if (update.externalClaimLines && update.externalClaimLines.length > 0) {
    appendUniqueBulletsToSection(
      lines,
      BUSINESS_NOTE_SECTIONS.externalClaims,
      ["External Claims"],
      update.externalClaimLines,
    );
  }

  if (update.historyLines && update.historyLines.length > 0) {
    appendUniqueBulletsToSection(
      lines,
      BUSINESS_NOTE_SECTIONS.notesAndHistory,
      ["History", "Notes"],
      update.historyLines,
    );
  }

  return `${bom}${lines.join(eol)}${eol}`;
}

export function buildAgentInfoPointerLines(
  assistantKnowledgeIndexPath: string = DEFAULT_ASSISTANT_KNOWLEDGE_INDEX_PATH,
): readonly [string] {
  const normalized = normalizeRelativeVaultPath(assistantKnowledgeIndexPath);
  const indexBase = normalized.replace(/\.md$/i, "");
  const displayTitle = splitDirAndFile(normalized).file.replace(/\.md$/i, "");
  return [`- Assistant knowledge index: [[${indexBase}|${displayTitle}]]`] as const;
}

/**
 * Idempotently inserts a tiny 1–2 line pointer under `## Notes for Agents` in
 * `Agents - Personal Reference.md` pointing ONLY to `Agents - Assistant Knowledge Index.md`,
 * without modifying any other section (including forbidden sections).
 */
export function ensureAgentInfoPointerInMarkdown(
  existing: string,
  pointerLines: readonly string[],
  expectedLinkTargetBase?: string,
): { text: string; changed: boolean } {
  const hasBom = existing.startsWith("\uFEFF");
  const bom = hasBom ? "\uFEFF" : "";
  const content = hasBom ? existing.slice(1) : existing;
  const eol = content.includes("\r\n") ? "\r\n" : "\n";

  if (!content.trim()) {
    return {
      text: `${bom}## ${AGENT_INFO_NOTES_SECTION}${eol}${pointerLines.join(eol)}${eol}`,
      changed: true,
    };
  }

  const hasTrailingNewline = content.endsWith("\n");
  const rawBody = hasTrailingNewline
    ? content.slice(0, content.endsWith("\r\n") ? -2 : -1)
    : content;
  const lines = rawBody.split(/\r?\n/);
  const sections = scanMarkdownSections(lines);
  const notesSection = findSection(sections, [AGENT_INFO_NOTES_SECTION], 2);

  if (!notesSection) {
    const separator =
      content.endsWith("\n\n") || content.endsWith("\r\n\r\n")
        ? ""
        : hasTrailingNewline
          ? eol
          : `${eol}${eol}`;
    return {
      text: `${existing}${separator}## ${AGENT_INFO_NOTES_SECTION}${eol}${pointerLines.join(eol)}${eol}`,
      changed: true,
    };
  }

  const sectionBody = lines.slice(notesSection.headerEnd + 1, notesSection.endExclusive);
  const normalizedLinkTarget = expectedLinkTargetBase?.toLowerCase();
  const alreadyLinked =
    normalizedLinkTarget !== undefined &&
    sectionBody.some((line) => line.toLowerCase().includes(normalizedLinkTarget));
  if (alreadyLinked) {
    return { text: existing, changed: false };
  }

  const missingLines = pointerLines.filter(
    (pointer) => !sectionBody.some((existingLine) => existingLine.trim() === pointer.trim()),
  );
  if (missingLines.length === 0) {
    return { text: existing, changed: false };
  }

  const insertAt = findInsertPointInSection(lines, notesSection);
  const nextLines = [...lines.slice(0, insertAt), ...missingLines, ...lines.slice(insertAt)];
  return {
    text: `${bom}${nextLines.join(eol)}${hasTrailingNewline ? eol : ""}`,
    changed: true,
  };
}

export type AssistantKnowledgeIndexConfig = {
  preferencesDir: string;
  businessesDir: string;
  indexFilename: string;
};

/**
 * Idempotently builds or updates the compact `Agents - Assistant Knowledge Index.md` note,
 * linking Standing Instructions, scoped preference notes, and the Business Directory while
 * strictly preserving all manual user prose, comments, and custom sections.
 */
export function ensureAssistantKnowledgeIndexInMarkdown(
  existing: string,
  config: AssistantKnowledgeIndexConfig,
): { text: string; changed: boolean; linkedPaths: readonly string[] } {
  const hasBom = existing.startsWith("\uFEFF");
  const bom = hasBom ? "\uFEFF" : "";
  const content = hasBom ? existing.slice(1) : existing;
  const eol = content.includes("\r\n") ? "\r\n" : "\n";

  const standingPath = `${config.preferencesDir}/${DEFAULT_STANDING_INSTRUCTIONS_SCOPE}.md`;
  const preferenceSpecs: { label: string; path: string }[] = [
    { label: DEFAULT_STANDING_INSTRUCTIONS_SCOPE, path: standingPath },
    ...PREFERENCE_SCOPES.filter((scope) => scope !== DEFAULT_STANDING_INSTRUCTIONS_SCOPE).map(
      (scope) => ({
        label: scope,
        path: `${config.preferencesDir}/${scope}.md`,
      }),
    ),
  ];
  const directoryPath = `${config.businessesDir}/${config.indexFilename}`;
  const directoryBase = directoryPath.replace(/\.md$/i, "");

  const linkedPaths = [...preferenceSpecs.map((spec) => spec.path), directoryPath];
  const prefEntries = preferenceSpecs.map((spec) => {
    const base = spec.path.replace(/\.md$/i, "");
    return {
      matchTokens: [base.toLowerCase(), spec.path.toLowerCase()],
      line: `- ${spec.label}: [[${base}|${spec.label}]]`,
    };
  });
  const dirEntry = {
    matchTokens: [directoryBase.toLowerCase(), directoryPath.toLowerCase()],
    line: `- Business Directory: [[${directoryBase}|Businesses/${config.indexFilename}]]`,
  };

  if (!content.trim()) {
    const freshLines = [
      "# Agents - Assistant Knowledge Index",
      "",
      "Compact index for standing instructions, scoped preferences, and the business directory.",
      "",
      "## Standing Instructions & Preferences",
      ...prefEntries.map((entry) => entry.line),
      "",
      "## Business Directory",
      dirEntry.line,
    ];
    return { text: `${bom}${freshLines.join(eol)}${eol}`, changed: true, linkedPaths };
  }

  const hasTrailingNewline = content.endsWith("\n");
  const rawBody = hasTrailingNewline
    ? content.slice(0, content.endsWith("\r\n") ? -2 : -1)
    : content;
  const lines = rawBody.split(/\r?\n/);
  const closedFences = findClosedFenceLineIndices(lines);
  const nonFencedLower = lines
    .filter((_, idx) => !closedFences.has(idx))
    .join("\n")
    .toLowerCase();

  let changed = false;
  const appendMissingLinksToSection = (
    sectionTitle: string,
    sectionAliases: readonly string[],
    entries: readonly { matchTokens: readonly string[]; line: string }[],
  ) => {
    const missing = entries
      .filter((entry) => !entry.matchTokens.some((token) => nonFencedLower.includes(token)))
      .map((entry) => entry.line);
    if (missing.length === 0) return;

    changed = true;
    const sections = scanMarkdownSections(lines);
    const existingSection = findSection(sections, [sectionTitle, ...sectionAliases], 2);
    if (!existingSection) {
      if (lines.length > 0 && lines[lines.length - 1]!.trim() !== "") {
        lines.push("");
      }
      lines.push(`## ${sectionTitle}`, ...missing);
      return;
    }
    const insertAt = findInsertPointInSection(lines, existingSection);
    lines.splice(insertAt, 0, ...missing);
  };

  appendMissingLinksToSection(
    "Standing Instructions & Preferences",
    ["Preferences", "Standing Instructions"],
    prefEntries,
  );
  appendMissingLinksToSection("Business Directory", ["Businesses"], [dirEntry]);

  if (!changed) {
    return { text: existing, changed: false, linkedPaths };
  }
  return {
    text: `${bom}${lines.join(eol)}${hasTrailingNewline ? eol : ""}`,
    changed: true,
    linkedPaths,
  };
}

// ============================================================================
// Parsing Structured Business Notes & Scoped Preferences
// ============================================================================

export function parseBusinessNoteMarkdown(
  scrubbedMarkdown: string,
  path: string,
  options: {
    fileMtimeIsoDate?: string;
    now?: Date;
  } = {},
): Omit<BusinessNoteContext, "preferences" | "loadedPreferencePaths"> {
  const now = options.now ?? new Date();
  const canonicalPointer = formatObsidianCanonicalPointer(path);
  const lines = scrubbedMarkdown.replace(/^\uFEFF/, "").split(/\r?\n/);
  const bodyStart = findFrontmatterEndLine(lines);
  const closedFences = findClosedFenceLineIndices(lines);
  const sections = scanMarkdownSections(lines);

  const h1 = sections.find((s) => s.level === 1);
  const defaultName = splitDirAndFile(path).file.replace(/\.md$/i, "");
  const businessName = h1?.title.trim() || defaultName;

  const headerStart = h1 ? h1.headerEnd + 1 : bodyStart;
  const firstH2 = sections.find((s) => s.level === 2 && s.headerStart >= headerStart);
  const headerEnd = firstH2 ? firstH2.headerStart : lines.length;

  /**
   * Builds provenance for a parsed note line. Lines WITHOUT an explicit `[observed: YYYY-MM-DD]`
   * tag MUST NOT inherit the file's latest mtime as `"fresh"` (otherwise an unrelated note edit
   * would silently refresh old untagged facts); untagged lines are capped at `"aging"`.
   */
  const buildNoteLineProvenance = (params: {
    provenanceClass: ProvenanceClass;
    sourceKind: ProvenanceSourceKind;
    sourceId: string;
    observedAt?: string;
    category: ProvenanceFactCategory;
    verifiedBy: string;
  }): ProvenanceRecord => {
    if (params.observedAt) {
      return createProvenanceRecord(
        {
          ...params,
          sourcePathOrUrl: path,
          canonicalPointer,
        },
        now,
      );
    }
    return {
      provenanceClass: params.provenanceClass,
      sourceKind: params.sourceKind,
      sourceId: params.sourceId,
      sourcePathOrUrl: path,
      observedAt: "untagged",
      freshness: "aging",
      category: params.category,
      verifiedBy: params.verifiedBy,
      canonicalPointer,
    };
  };

  let aliases: string[] = [];
  let category: string | undefined;
  let languageHint: "es-ES" | "en" | undefined;

  for (let i = headerStart; i < headerEnd; i++) {
    if (closedFences.has(i)) continue;
    const match = LABELED_FIELD_RE.exec(lines[i]!);
    if (!match) continue;
    const key = normalizeLookupText(match[1]!);
    const val = match[2]!.trim();
    if (key === "aliases") {
      aliases = val
        .split(",")
        .map((a) => a.trim())
        .filter(Boolean);
    } else if (key === "category") {
      category = val || undefined;
    } else if (key === "language") {
      if (val === "es-ES" || val === "en") languageHint = val;
    }
  }

  const standingInstructions: ProvenancedFact<string>[] = [];
  const standingSection = findSection(
    sections,
    [BUSINESS_NOTE_SECTIONS.standingInstructions, "Standing Instructions"],
    2,
  );
  if (standingSection) {
    for (let i = standingSection.headerEnd + 1; i < standingSection.endExclusive; i++) {
      if (closedFences.has(i)) continue;
      const bullet = BULLET_LINE_RE.exec(lines[i]!);
      if (!bullet) continue;
      const parsed = parseProvenanceSuffix(bullet[1]!);
      if (!parsed.text) continue;
      standingInstructions.push({
        value: parsed.text,
        provenance: buildNoteLineProvenance({
          provenanceClass: "owner_instruction",
          sourceKind: "obsidian_owner_instruction",
          sourceId: `obsidian:${path}#standing`,
          observedAt: parsed.observedAt,
          category: "standing_instruction",
          verifiedBy: parsed.verifiedBy || "owner",
        }),
      });
    }
  }

  let phoneNumber: ProvenancedFact<string> | undefined;
  let address: ProvenancedFact<string> | undefined;
  let openingHours: ProvenancedFact<string> | undefined;
  let usualOrder: ProvenancedFact<string> | undefined;
  const extraVerifiedDetails: Record<string, ProvenancedFact<string>> = {};

  const verifiedSection = findSection(sections, [BUSINESS_NOTE_SECTIONS.verifiedDetails], 2);
  if (verifiedSection) {
    for (let i = verifiedSection.headerEnd + 1; i < verifiedSection.endExclusive; i++) {
      if (closedFences.has(i)) continue;
      const match = LABELED_FIELD_RE.exec(lines[i]!);
      if (!match) continue;
      const rawLabel = match[1]!.trim();
      const key = normalizeLookupText(rawLabel);
      const parsed = parseProvenanceSuffix(match[2]!);
      if (!parsed.text) continue;

      const defaultClass: ProvenanceClass =
        key === "usual order" ? "owner_instruction" : "independent_verification";
      const provenanceClass: ProvenanceClass =
        parsed.provenanceClass === "external_claim" || parsed.provenanceClass === "inference"
          ? parsed.provenanceClass
          : (parsed.provenanceClass ?? defaultClass);

      const sourceKind: ProvenanceSourceKind =
        provenanceClass === "owner_instruction"
          ? "obsidian_owner_instruction"
          : provenanceClass === "independent_verification"
            ? "obsidian_verified_note"
            : provenanceClass === "external_claim"
              ? "obsidian_external_claim"
              : "obsidian_history_note";

      const categoryForField: ProvenanceFactCategory =
        key === "phone"
          ? "phone_number"
          : key === "address"
            ? "address"
            : key === "opening hours"
              ? "opening_hours"
              : key === "usual order"
                ? "usual_order"
                : "general";

      const value =
        key === "phone" ? (normalizeE164PhoneNumber(parsed.text) ?? parsed.text) : parsed.text;
      const fact: ProvenancedFact<string> = {
        value,
        provenance: buildNoteLineProvenance({
          provenanceClass,
          sourceKind,
          sourceId: `obsidian:${path}#verified:${key}`,
          observedAt: parsed.observedAt,
          category: categoryForField,
          verifiedBy:
            parsed.verifiedBy || (provenanceClass === "owner_instruction" ? "owner" : "owner_note"),
        }),
      };

      if (key === "phone") phoneNumber = fact;
      else if (key === "address") address = fact;
      else if (key === "opening hours") openingHours = fact;
      else if (key === "usual order") usualOrder = fact;
      else extraVerifiedDetails[rawLabel] = fact;
    }
  }

  const externalClaims: ProvenancedFact<string>[] = [];
  const externalSection = findSection(
    sections,
    [BUSINESS_NOTE_SECTIONS.externalClaims, "External Claims"],
    2,
  );
  if (externalSection) {
    for (let i = externalSection.headerEnd + 1; i < externalSection.endExclusive; i++) {
      if (closedFences.has(i)) continue;
      const bullet = BULLET_LINE_RE.exec(lines[i]!);
      if (!bullet) continue;
      const parsed = parseProvenanceSuffix(bullet[1]!);
      if (!parsed.text) continue;
      // Fail closed: lines under External Claims can NEVER promote above `external_claim`.
      externalClaims.push({
        value: parsed.text,
        provenance: buildNoteLineProvenance({
          provenanceClass: "external_claim",
          sourceKind: "obsidian_external_claim",
          sourceId: `obsidian:${path}#external`,
          observedAt: parsed.observedAt,
          category: "general",
          verifiedBy: parsed.verifiedBy || "unverified_external",
        }),
      });
    }
  }

  const notesAndHistory: string[] = [];
  const notesSection = findSection(
    sections,
    [BUSINESS_NOTE_SECTIONS.notesAndHistory, "History", "Notes"],
    2,
  );
  if (notesSection) {
    for (let i = notesSection.headerEnd + 1; i < notesSection.endExclusive; i++) {
      const line = lines[i]!.trim();
      if (line) notesAndHistory.push(line);
    }
  }

  return {
    businessName,
    path,
    canonicalPointer,
    aliases,
    ...(category ? { category } : {}),
    ...(languageHint ? { languageHint } : {}),
    ...(phoneNumber ? { phoneNumber } : {}),
    ...(address ? { address } : {}),
    ...(openingHours ? { openingHours } : {}),
    ...(usualOrder ? { usualOrder } : {}),
    extraVerifiedDetails,
    standingInstructions,
    externalClaims,
    notesAndHistory,
  };
}

function parsePreferenceNoteMarkdown(
  scrubbedMarkdown: string,
  scope: PreferenceScope,
  path: string,
  options: { fileMtimeIsoDate?: string; now?: Date } = {},
): ScopedPreferenceContext {
  const now = options.now ?? new Date();
  const lines = scrubbedMarkdown.replace(/^\uFEFF/, "").split(/\r?\n/);
  const bodyStart = findFrontmatterEndLine(lines);
  const closedFences = findClosedFenceLineIndices(lines);
  const rules: ProvenancedFact<string>[] = [];
  const canonicalPointer = formatObsidianCanonicalPointer(path);

  for (let i = bodyStart; i < lines.length; i++) {
    if (closedFences.has(i)) continue;
    const bullet = BULLET_LINE_RE.exec(lines[i]!);
    if (!bullet) continue;
    const parsed = parseProvenanceSuffix(bullet[1]!);
    if (!parsed.text) continue;
    const provenance: ProvenanceRecord = parsed.observedAt
      ? createProvenanceRecord(
          {
            provenanceClass: "owner_instruction",
            sourceKind: "obsidian_owner_instruction",
            sourceId: `obsidian:${path}`,
            sourcePathOrUrl: path,
            observedAt: parsed.observedAt,
            category: "standing_instruction",
            verifiedBy: parsed.verifiedBy || "owner",
            canonicalPointer,
          },
          now,
        )
      : {
          provenanceClass: "owner_instruction",
          sourceKind: "obsidian_owner_instruction",
          sourceId: `obsidian:${path}`,
          sourcePathOrUrl: path,
          observedAt: "untagged",
          freshness: "aging",
          category: "standing_instruction",
          verifiedBy: parsed.verifiedBy || "owner",
          canonicalPointer,
        };
    rules.push({
      value: parsed.text,
      provenance,
    });
  }

  return {
    scope,
    path,
    rules,
    rawScrubbedText: scrubbedMarkdown,
  };
}

// ============================================================================
// Contained Cross-Process Lock Helper
// ============================================================================

async function acquireContainedLock(
  dir: ContainedDirectory,
  lockFilename: string,
  isCurrent: () => boolean,
): Promise<boolean> {
  for (let attempt = 0; attempt < LOCK_ACQUIRE_ATTEMPTS; attempt++) {
    if (!isCurrent()) return false;
    try {
      const handle = await dir.createExclusiveFile(lockFilename, 0o600);
      await handle.close();
      return true;
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (code !== "EEXIST") return false;
      try {
        const info = dir.statRegularFile(lockFilename);
        const ageMs = Date.now() - Number(info.mtimeNs / 1_000_000n);
        if (ageMs > LOCK_STALE_MS) {
          dir.unlinkFile(lockFilename);
          continue;
        }
      } catch {
        // Lock disappeared or non-regular; retry or fail on next attempt.
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_DELAY_MS));
    }
  }
  return false;
}

// ============================================================================
// ObsidianBusinessStore Implementation
// ============================================================================

const readOnlyLookupInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(200).optional(),
  phoneNumber: z.string().trim().min(1).max(40).optional(),
  query: z.string().trim().min(1).max(200).optional(),
});

const readOnlyContextInputSchema = z.strictObject({
  businessPath: z.string().trim().min(1).max(512),
});

export class ObsidianBusinessStore {
  #directory: ContainedDirectory | undefined;
  #writeLock: Promise<void> = Promise.resolve();

  readonly businessesDir: string;
  readonly indexFilename: string;
  readonly indexPath: string;
  readonly legacyIndexPath: string;
  readonly preferencesDir: string;
  readonly agentInfoNotePath: string;
  readonly assistantKnowledgeIndexPath: string;

  constructor(
    private readonly configuredRoot: string,
    private readonly root: string,
    directory: ContainedDirectory,
    private readonly onUnavailable: () => void,
    private readonly options: ObsidianBusinessStoreOptions = {},
  ) {
    this.#directory = directory;
    this.businessesDir = normalizeRelativeVaultPath(
      options.businessesDir ?? DEFAULT_BUSINESSES_DIR,
    );
    this.indexFilename = options.indexFilename ?? DEFAULT_BUSINESS_DIRECTORY_FILENAME;
    if (
      !this.indexFilename ||
      this.indexFilename.includes("/") ||
      this.indexFilename.includes("\\") ||
      this.indexFilename.startsWith(".") ||
      !this.indexFilename.endsWith(".md")
    ) {
      throw new Error(`Invalid index filename: ${this.indexFilename}`);
    }
    this.indexPath = `${this.businessesDir}/${this.indexFilename}`;
    this.legacyIndexPath = `${this.businessesDir}/${LEGACY_BUSINESS_INDEX_FILENAME}`;
    this.preferencesDir = normalizeRelativeVaultPath(
      options.preferencesDir ?? DEFAULT_PREFERENCES_DIR,
    );
    this.agentInfoNotePath = normalizeRelativeVaultPath(
      options.agentInfoNotePath ?? DEFAULT_AGENT_INFO_NOTE_PATH,
    );
    this.assistantKnowledgeIndexPath = normalizeRelativeVaultPath(
      options.assistantKnowledgeIndexPath ?? DEFAULT_ASSISTANT_KNOWLEDGE_INDEX_PATH,
    );
  }

  #now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }

  async #scrubText(raw: string, stripForbiddenSections = true): Promise<string> {
    const sync = scrubPersonalDataDetailed(raw, {
      stripForbiddenSections,
      extraSecrets: this.options.extraSecrets,
      extraScrubber: this.options.extraScrubber,
    }).text;
    return applyAsyncScrubber(sync, this.options.asyncScrubber);
  }

  async #rootIsCurrent(): Promise<boolean> {
    const pinned = this.#directory;
    if (!pinned) return false;
    try {
      const currentPath = await realpath(this.configuredRoot);
      if (this.#directory !== pinned) return false;
      if (currentPath === this.root) {
        using current = new ContainedDirectory(currentPath);
        const { dev, ino } = current.identity();
        const original = pinned.identity();
        if (dev === original.dev && ino === original.ino) return true;
      }
    } catch {
      // Disable capability until restart if the root disappears or changes.
    }
    if (this.#directory === pinned) {
      this[Symbol.dispose]();
      this.onUnavailable();
    }
    return false;
  }

  [Symbol.dispose](): void {
    const directory = this.#directory;
    this.#directory = undefined;
    directory?.[Symbol.dispose]();
  }

  /** Opens an existing descendant directory safely (never follows symlinks). */
  #tryOpenDirectory(relativeDir: string): ContainedDirectory | undefined {
    if (!this.#directory) return undefined;
    if (!relativeDir) return undefined;
    try {
      return this.#directory.openDirectory(relativeDir);
    } catch {
      return undefined;
    }
  }

  /**
   * Opens or creates a descendant directory segment-by-segment strictly under the pinned root,
   * verifying every segment via `ContainedDirectory.openDirectory` (`O_DIRECTORY | O_NOFOLLOW`).
   * Returns `{ dir, owned: false }` for `relativeDir === ""` so the pinned root is never disposed.
   */
  async #ensureDirectory(
    relativeDir: string,
  ): Promise<{ dir: ContainedDirectory; owned: boolean } | undefined> {
    if (!(await this.#rootIsCurrent()) || !this.#directory) return undefined;
    if (relativeDir === "") {
      return { dir: this.#directory, owned: false };
    }
    const normalized = normalizeRelativeVaultPath(relativeDir);
    const segments = normalized.split("/");

    let currentPrefix = "";
    let currentAbs = this.root;
    let currentHandle: ContainedDirectory | undefined;

    try {
      for (const seg of segments) {
        currentPrefix = currentPrefix ? `${currentPrefix}/${seg}` : seg;
        currentAbs = join(currentAbs, seg);
        try {
          const next = currentHandle
            ? currentHandle.openDirectory(seg)
            : this.#directory.openDirectory(seg);
          currentHandle?.[Symbol.dispose]();
          currentHandle = next;
        } catch (error) {
          const code = (error as { code?: unknown })?.code;
          if (code !== "ENOENT") {
            // Symlink (ELOOP), non-directory (ENOTDIR), or permission error -> fail closed.
            currentHandle?.[Symbol.dispose]();
            return undefined;
          }
          if (!(await this.#rootIsCurrent())) {
            currentHandle?.[Symbol.dispose]();
            return undefined;
          }
          try {
            await mkdir(currentAbs, { mode: 0o700 });
          } catch (mkdirErr) {
            if ((mkdirErr as { code?: unknown })?.code !== "EEXIST") {
              currentHandle?.[Symbol.dispose]();
              return undefined;
            }
          }
          const next = currentHandle
            ? currentHandle.openDirectory(seg)
            : this.#directory.openDirectory(seg);
          currentHandle?.[Symbol.dispose]();
          currentHandle = next;
        }
      }
      return currentHandle ? { dir: currentHandle, owned: true } : undefined;
    } catch {
      currentHandle?.[Symbol.dispose]();
      return undefined;
    }
  }

  /** Reads one regular, unlinked file strictly through the pinned root with consistent stat checks. */
  async #readContainedFile(
    relativePath: string,
    maxBytes: number,
  ): Promise<{ text: string; mtimeIsoDate: string } | undefined> {
    if (!(await this.#rootIsCurrent()) || !this.#directory) return undefined;
    let normalized: string;
    try {
      normalized = normalizeRelativeVaultPath(relativePath);
    } catch {
      return undefined;
    }
    try {
      await using file = await this.#directory.openFile(normalized);
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(maxBytes)) {
        return undefined;
      }
      const byteLen = Number(before.size);
      const bytes = Buffer.alloc(byteLen);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) return undefined;
        offset += bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (
        after.nlink !== 1n ||
        after.size !== before.size ||
        after.mtimeNs !== before.mtimeNs ||
        after.ctimeNs !== before.ctimeNs
      ) {
        return undefined;
      }
      if (!(await this.#rootIsCurrent())) return undefined;
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
      const mtimeDate = new Date(Number(before.mtimeNs / 1_000_000n));
      return { text, mtimeIsoDate: formatIsoDateOnly(mtimeDate) };
    } catch {
      return undefined;
    }
  }

  /**
   * Atomically updates one file inside a pinned descendant directory using:
   * - in-process write mutex
   * - contained cross-process exclusive lockfile
   * - exclusive temp file + write + datasync + inode verification
   * - optimistic concurrency check + atomic replace/publish with retry
   */
  async #atomicModifyContainedFile(
    relativeDir: string,
    filename: string,
    lockFilename: string,
    maxBytes: number,
    transform: (existingText: string) => Promise<{ nextText: string; changed: boolean }>,
  ): Promise<{ ok: true; created: boolean; changed: boolean } | { ok: false }> {
    const previous = this.#writeLock;
    const release = Promise.withResolvers<void>();
    this.#writeLock = previous.then(() => release.promise);
    await previous;

    try {
      if (!(await this.#rootIsCurrent()) || !this.#directory) return { ok: false };
      const ensured = await this.#ensureDirectory(relativeDir);
      if (!ensured) return { ok: false };
      const { dir: targetDir, owned } = ensured;

      try {
        const locked = await acquireContainedLock(
          targetDir,
          lockFilename,
          () => this.#directory !== undefined,
        );
        if (!locked) return { ok: false };

        try {
          for (let attempt = 0; attempt < MAX_CONCURRENT_MODIFY_RETRIES; attempt++) {
            const outcome = await this.#modifyOnce(targetDir, filename, maxBytes, transform);
            if (outcome.status === "ok") {
              return { ok: true, created: outcome.created, changed: outcome.changed };
            }
            if (outcome.status === "fail") return { ok: false };
          }
          return { ok: false };
        } finally {
          try {
            targetDir.unlinkFile(lockFilename);
          } catch {
            // Best-effort lock cleanup.
          }
        }
      } finally {
        if (owned) {
          targetDir[Symbol.dispose]();
        }
      }
    } catch {
      return { ok: false };
    } finally {
      release.resolve();
    }
  }

  async #modifyOnce(
    targetDir: ContainedDirectory,
    filename: string,
    maxBytes: number,
    transform: (existingText: string) => Promise<{ nextText: string; changed: boolean }>,
  ): Promise<{ status: "ok"; created: boolean; changed: boolean } | { status: "retry" | "fail" }> {
    let existingText = "";
    let existingStat:
      | { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint; mode: bigint }
      | undefined;

    try {
      await using file = await targetDir.openFile(filename);
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(maxBytes)) {
        return { status: "fail" };
      }
      const bytes = Buffer.alloc(Number(before.size));
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) return { status: "fail" };
        offset += bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (after.nlink !== 1n) return { status: "fail" };
      if (
        after.size !== before.size ||
        after.mtimeNs !== before.mtimeNs ||
        after.ctimeNs !== before.ctimeNs
      ) {
        return { status: "retry" };
      }
      existingText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
      existingStat = {
        dev: before.dev,
        ino: before.ino,
        size: before.size,
        mtimeNs: before.mtimeNs,
        ctimeNs: before.ctimeNs,
        mode: before.mode,
      };
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (code !== "ENOENT") return { status: "fail" };
    }

    const { nextText, changed } = await transform(existingText);
    if (!changed && existingStat) {
      return { status: "ok", created: false, changed: false };
    }

    const nextBytes = Buffer.from(nextText, "utf-8");
    if (nextBytes.byteLength > maxBytes) return { status: "fail" };

    const tempName = `.overseer-stage-${randomUUID()}.tmp`;
    const fileMode = existingStat ? Number(existingStat.mode & 0o777n) : 0o600;
    let tempCreated = false;
    let committed = false;

    try {
      const tmpHandle = await targetDir.createExclusiveFile(tempName, fileMode);
      tempCreated = true;
      let tmpStat: { dev: bigint; ino: bigint };
      try {
        await tmpHandle.writeFile(nextBytes);
        await tmpHandle.datasync();
        const stat = await tmpHandle.stat({ bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n) return { status: "fail" };
        tmpStat = { dev: stat.dev, ino: stat.ino };
      } finally {
        await tmpHandle.close();
      }

      const pinnedTmp = targetDir.statRegularFile(tempName);
      if (pinnedTmp.dev !== tmpStat.dev || pinnedTmp.ino !== tmpStat.ino) {
        return { status: "fail" };
      }
      if (!(await this.#rootIsCurrent())) return { status: "fail" };

      if (existingStat) {
        const currentTarget = targetDir.statRegularFile(filename);
        if (currentTarget.nlink !== 1n) return { status: "fail" };
        if (
          currentTarget.dev !== existingStat.dev ||
          currentTarget.ino !== existingStat.ino ||
          currentTarget.size !== existingStat.size ||
          currentTarget.mtimeNs !== existingStat.mtimeNs ||
          currentTarget.ctimeNs !== existingStat.ctimeNs
        ) {
          return { status: "retry" };
        }
        targetDir.replaceFile(tempName, filename);
      } else {
        try {
          targetDir.publish(tempName, filename);
        } catch (error) {
          if ((error as { code?: unknown })?.code === "EEXIST") return { status: "retry" };
          throw error;
        }
      }
      committed = true;
      return { status: "ok", created: !existingStat, changed: true };
    } finally {
      if (tempCreated && !committed) {
        try {
          targetDir.unlinkFile(tempName);
        } catch {
          // Best-effort cleanup of staging file.
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // Read & Index Lookup API
  // --------------------------------------------------------------------------

  async #readIndexFile(relativePath: string): Promise<readonly BusinessIndexEntry[]> {
    const raw = await this.#readContainedFile(relativePath, MAX_INDEX_BYTES);
    if (!raw) return [];
    const scrubbed = await this.#scrubText(raw.text, true);
    return parseBusinessIndexMarkdown(scrubbed, this.businessesDir, [
      this.indexFilename,
      DEFAULT_BUSINESS_DIRECTORY_FILENAME,
      LEGACY_BUSINESS_INDEX_FILENAME,
    ]);
  }

  async readIndex(): Promise<readonly BusinessIndexEntry[]> {
    const primary = await this.#readIndexFile(this.indexPath);
    if (this.indexPath === this.legacyIndexPath) {
      return primary;
    }
    const legacy = await this.#readIndexFile(this.legacyIndexPath);
    if (legacy.length === 0) return primary;
    const seenPaths = new Set(primary.map((e) => e.path));
    const seenNames = new Set(primary.map((e) => normalizeLookupText(e.businessName)));
    const merged = [...primary];
    for (const entry of legacy) {
      if (seenPaths.has(entry.path) || seenNames.has(normalizeLookupText(entry.businessName))) {
        continue;
      }
      seenPaths.add(entry.path);
      seenNames.add(normalizeLookupText(entry.businessName));
      merged.push(entry);
    }
    return merged;
  }

  #matchEntries(
    entries: readonly BusinessIndexEntry[],
    query: BusinessLookupQuery,
  ):
    | { entry: BusinessIndexEntry; matchedBy: "phone" | "name" | "alias" | "tokens" }
    | "ambiguous"
    | undefined {
    const normalizedPhone = query.phoneNumber
      ? normalizeE164PhoneNumber(query.phoneNumber)
      : undefined;
    const rawName = query.name?.trim() || query.query?.trim();
    const phone = normalizedPhone ?? (rawName ? normalizeE164PhoneNumber(rawName) : undefined);
    const normalizedName = rawName ? normalizeLookupText(rawName) : "";
    const names = normalizedName
      ? entries.filter(
          (entry) =>
            normalizeLookupText(entry.businessName) === normalizedName ||
            entry.aliases.some((alias) => normalizeLookupText(alias) === normalizedName),
        )
      : [];
    const phones = phone ? entries.filter((entry) => entry.phoneNumber === phone) : [];
    if (names.length > 1 || phones.length > 1) return "ambiguous";
    const byName = names[0];
    const byPhone = phones[0];
    if (byPhone) {
      if (query.name && !normalizeE164PhoneNumber(query.name) && byName !== byPhone)
        return "ambiguous";
      return { entry: byPhone, matchedBy: "phone" };
    }
    if (byName) {
      if (normalizedPhone && byName.phoneNumber && normalizedPhone !== byName.phoneNumber)
        return "ambiguous";
      return {
        entry: byName,
        matchedBy: normalizeLookupText(byName.businessName) === normalizedName ? "name" : "alias",
      };
    }
    if (!rawName || !normalizedName) return undefined;

    // Specific token match (requires >= 2 matching tokens for multi-token queries; fails closed on ties).
    const queryTokens = [...new Set(tokenizeLookup(rawName))];
    if (queryTokens.length === 0) return undefined;

    let best: { entry: BusinessIndexEntry; score: number } | undefined;
    let tied = false;
    for (const entry of entries) {
      const hayTokens = new Set([
        ...tokenizeLookup(entry.businessName),
        ...entry.aliases.flatMap((alias) => tokenizeLookup(alias)),
      ]);
      let matched = 0;
      for (const token of queryTokens) {
        if (hayTokens.has(token)) matched += 1;
      }
      const required = queryTokens.length >= 2 ? 2 : 1;
      if (matched >= required) {
        if (!best || matched > best.score) {
          best = { entry, score: matched };
          tied = false;
        } else if (matched === best.score) {
          tied = true;
        }
      }
    }

    if (tied) return "ambiguous";
    return best ? { entry: best.entry, matchedBy: "tokens" } : undefined;
  }

  /**
   * Resolves a business note by canonical name, alias, or normalized E.164 phone number.
   * Reads `_Directory.md` (merged with legacy `_Index.md` if present) FIRST (O(1) fast path);
   * fails closed on ambiguous index ties; falls back to a bounded direct folder scan ONLY when
   * the directory index misses the query.
   */
  async lookupBusinessByNameOrPhone(
    rawQuery: string | BusinessLookupQuery,
  ): Promise<BusinessLookupResult | undefined> {
    const query: BusinessLookupQuery =
      typeof rawQuery === "string" ? { query: rawQuery } : rawQuery;

    // Fast path: O(1) read of merged `_Directory.md` + legacy `_Index.md`.
    const indexEntries = await this.readIndex();
    const indexHit = this.#matchEntries(indexEntries, query);
    if (indexHit === "ambiguous") {
      query.onAmbiguous?.();
      return undefined;
    }
    if (indexHit) {
      return { ...indexHit, resolvedVia: "index" };
    }

    // Bounded fallback scan of `Businesses/` only on index miss; keep pinned dir fd open & verify identity.
    if (!(await this.#rootIsCurrent()) || !this.#directory) return undefined;
    const bizDirHandle = this.#tryOpenDirectory(this.businessesDir);
    if (!bizDirHandle) return undefined;

    let filenames: string[];
    try {
      const beforeIdentity = bizDirHandle.identity();
      if (!(await this.#rootIsCurrent())) return undefined;
      filenames = (await readdir(join(this.root, this.businessesDir)))
        .filter(
          (name) =>
            name.endsWith(".md") &&
            !name.startsWith(".") &&
            name !== this.indexFilename &&
            name !== LEGACY_BUSINESS_INDEX_FILENAME &&
            !name.includes("/"),
        )
        .toSorted()
        .slice(0, MAX_FALLBACK_SCAN_FILES);

      if (!(await this.#rootIsCurrent())) return undefined;
      const verifyDirHandle = this.#tryOpenDirectory(this.businessesDir);
      if (!verifyDirHandle) return undefined;
      try {
        const afterIdentity = verifyDirHandle.identity();
        if (afterIdentity.dev !== beforeIdentity.dev || afterIdentity.ino !== beforeIdentity.ino) {
          return undefined;
        }
      } finally {
        verifyDirHandle[Symbol.dispose]();
      }
    } catch {
      return undefined;
    } finally {
      bizDirHandle[Symbol.dispose]();
    }

    const scannedEntries: BusinessIndexEntry[] = [];
    for (const file of filenames) {
      const relPath = `${this.businessesDir}/${file}`;
      const raw = await this.#readContainedFile(relPath, MAX_NOTE_BYTES);
      if (!raw) continue;
      const scrubbed = await this.#scrubText(raw.text, true);
      const parsed = parseBusinessNoteMarkdown(scrubbed, relPath, {
        fileMtimeIsoDate: raw.mtimeIsoDate,
        now: this.#now(),
      });
      scannedEntries.push({
        businessName: parsed.businessName,
        path: relPath,
        ...(parsed.phoneNumber?.value
          ? { phoneNumber: normalizeE164PhoneNumber(parsed.phoneNumber.value) }
          : {}),
        aliases: parsed.aliases,
        ...(parsed.category ? { category: parsed.category } : {}),
        updatedAt: raw.mtimeIsoDate,
      });
    }

    const scanHit = this.#matchEntries(scannedEntries, query);
    if (scanHit === "ambiguous") {
      query.onAmbiguous?.();
      return undefined;
    }
    return scanHit ? { ...scanHit, resolvedVia: "scan" } : undefined;
  }

  /** Reads ONLY the requested scoped owner preference notes, scrubbed and tagged `owner_instruction`. */
  async readScopedPreferences(
    scopes: readonly PreferenceScope[],
  ): Promise<readonly ScopedPreferenceContext[]> {
    const uniqueScopes = [...new Set(scopes)];
    const loaded: ScopedPreferenceContext[] = [];
    for (const scope of uniqueScopes) {
      const relPath = `${this.preferencesDir}/${scope}.md`;
      const raw = await this.#readContainedFile(relPath, MAX_NOTE_BYTES);
      if (!raw) continue;
      const scrubbed = await this.#scrubText(raw.text, true);
      loaded.push(
        parsePreferenceNoteMarkdown(scrubbed, scope, relPath, {
          fileMtimeIsoDate: raw.mtimeIsoDate,
          now: this.#now(),
        }),
      );
    }
    return loaded;
  }

  /**
   * Reads ONLY the single relevant business note + ONLY the matching scoped preference note(s).
   * Never reads unrelated preference scopes or sibling business notes.
   */
  async readBusinessContext(
    businessPath: string,
    options: ReadBusinessContextOptions = {},
  ): Promise<BusinessNoteContext | undefined> {
    let normalizedPath: string;
    try {
      normalizedPath = normalizeRelativeVaultPath(businessPath);
    } catch {
      return undefined;
    }
    if (
      !normalizedPath.startsWith(`${this.businessesDir}/`) ||
      !normalizedPath.endsWith(".md") ||
      normalizedPath === this.indexPath ||
      normalizedPath === this.legacyIndexPath
    ) {
      return undefined;
    }

    const raw = await this.#readContainedFile(normalizedPath, MAX_NOTE_BYTES);
    if (!raw) return undefined;
    const scrubbed = await this.#scrubText(raw.text, true);
    const parsed = parseBusinessNoteMarkdown(scrubbed, normalizedPath, {
      fileMtimeIsoDate: raw.mtimeIsoDate,
      now: this.#now(),
    });

    const scopes: PreferenceScope[] = options.includePreferencesScopes
      ? [...new Set(options.includePreferencesScopes)]
      : inferPreferenceScopes({
          category: parsed.category ?? options.fallbackCategory,
          venueName: parsed.businessName,
          goal: options.fallbackGoal,
          includeStandingInstructions: options.includeStandingInstructionsScope !== false,
        });

    const preferences = await this.readScopedPreferences(scopes);
    return {
      ...parsed,
      preferences,
      loadedPreferencePaths: preferences.map((pref) => pref.path),
    };
  }

  /** Reads `Agents - Personal Reference.md` strictly scrubbed with forbidden sections stripped. */
  async readAgentInfoNoteScrubbed(): Promise<string | undefined> {
    const raw = await this.#readContainedFile(this.agentInfoNotePath, MAX_NOTE_BYTES);
    if (!raw) return undefined;
    return this.#scrubText(raw.text, true);
  }

  /** Reads `Agents - Assistant Knowledge Index.md` strictly scrubbed with forbidden sections stripped. */
  async readAssistantKnowledgeIndexScrubbed(): Promise<string | undefined> {
    const raw = await this.#readContainedFile(this.assistantKnowledgeIndexPath, MAX_NOTE_BYTES);
    if (!raw) return undefined;
    return this.#scrubText(raw.text, true);
  }

  // --------------------------------------------------------------------------
  // Safe Non-Destructive Write API (Owner / Trusted Daemon ONLY)
  // --------------------------------------------------------------------------

  /**
   * Creates or updates a canonical per-business note while strictly preserving ALL manual user
   * edits, custom headings, comments, and formatting outside managed entries. Atomically updates
   * `_Index.md` afterward. Strictly gated on `writeAuthority: "owner_or_trusted_daemon"`.
   */
  async upsertBusinessNote(input: UpsertBusinessNoteInput): Promise<UpsertBusinessNoteResult> {
    assertWriteAuthority(input.writeAuthority);

    const now = this.#now();
    const todayIso = formatIsoDateOnly(now);

    const scrubbedBusinessName = sanitizeInlineLine(
      await this.#scrubText(input.businessName, true),
    );
    if (!scrubbedBusinessName) {
      throw new Error("Business name is empty after scrubbing.");
    }

    const targetPath = input.path
      ? normalizeRelativeVaultPath(input.path)
      : `${this.businessesDir}/${sanitizeBusinessFilename(scrubbedBusinessName)}`;
    if (
      !targetPath.startsWith(`${this.businessesDir}/`) ||
      !targetPath.endsWith(".md") ||
      targetPath === this.indexPath ||
      targetPath === this.legacyIndexPath
    ) {
      throw new Error(`Business note path must live inside ${this.businessesDir}/: ${targetPath}`);
    }

    const scrubbedAliases = input.aliases
      ? (
          await Promise.all(
            input.aliases.map(async (alias) =>
              sanitizeInlineLine(await this.#scrubText(alias, true)),
            ),
          )
        ).filter(Boolean)
      : undefined;

    const scrubbedCategory = input.category
      ? sanitizeInlineLine(await this.#scrubText(input.category, true))
      : undefined;

    const standingInstructionLines: string[] = [];
    for (const item of input.standingInstructions ?? []) {
      const cleaned = sanitizeInlineLine(await this.#scrubText(item.text, true));
      if (!cleaned) continue;
      const observedAt = normalizeObservedAt(item.observedAt, now);
      const verifiedBy = sanitizeInlineLine(
        await this.#scrubText(item.verifiedBy ?? "owner", true),
      );
      standingInstructionLines.push(
        `- ${cleaned} ${formatProvenanceSuffix({
          observedAt,
          provenanceClass: "owner_instruction",
          verifiedBy: verifiedBy || "owner",
        })}`,
      );
    }

    const verifiedDetailFields: { label: string; line: string }[] = [];
    let indexPhone: string | undefined;

    const pushDetail = async (
      label: string,
      detail: BusinessDetailUpdate | undefined,
      defaultProvenance: "owner_instruction" | "independent_verification",
      isPhone = false,
    ) => {
      if (!detail) return;
      const cleanedRaw = sanitizeInlineLine(await this.#scrubText(detail.value, true));
      if (!cleanedRaw) return;
      const value = isPhone ? (normalizeE164PhoneNumber(cleanedRaw) ?? cleanedRaw) : cleanedRaw;
      if (isPhone) {
        indexPhone = normalizeE164PhoneNumber(value);
      }
      const provenanceClass = detail.provenanceClass ?? defaultProvenance;
      const observedAt = normalizeObservedAt(detail.observedAt, now);
      const verifiedBy = sanitizeInlineLine(
        await this.#scrubText(
          detail.verifiedBy ?? (provenanceClass === "owner_instruction" ? "owner" : "owner_note"),
          true,
        ),
      );
      verifiedDetailFields.push({
        label,
        line: `- **${label}**: ${value} ${formatProvenanceSuffix({
          observedAt,
          provenanceClass,
          verifiedBy: verifiedBy || "owner_note",
        })}`,
      });
    };

    await pushDetail("Phone", input.verifiedDetails?.phoneNumber, "independent_verification", true);
    await pushDetail("Address", input.verifiedDetails?.address, "independent_verification");
    await pushDetail(
      "Opening Hours",
      input.verifiedDetails?.openingHours,
      "independent_verification",
    );
    await pushDetail("Usual Order", input.verifiedDetails?.usualOrder, "owner_instruction");

    if (input.verifiedDetails?.extra) {
      for (const [rawKey, detail] of Object.entries(input.verifiedDetails.extra)) {
        const safeKey = sanitizeInlineLine(await this.#scrubText(rawKey, true)).replace(/\*/g, "");
        if (!safeKey) continue;
        await pushDetail(safeKey, detail, "independent_verification");
      }
    }

    const externalClaimLines: string[] = [];
    for (const claim of input.externalClaims ?? []) {
      const cleaned = sanitizeInlineLine(await this.#scrubText(claim.text, true));
      if (!cleaned) continue;
      const observedAt = normalizeObservedAt(claim.observedAt, now);
      const verifiedBy = sanitizeInlineLine(
        await this.#scrubText(claim.verifiedBy ?? "external_claim", true),
      );
      externalClaimLines.push(
        `- ${cleaned} ${formatProvenanceSuffix({
          observedAt,
          provenanceClass: "external_claim",
          verifiedBy: verifiedBy || "external_claim",
        })}`,
      );
    }

    const historyLines: string[] = [];
    for (const entry of input.historyEntries ?? []) {
      const cleaned = sanitizeInlineLine(await this.#scrubText(entry, true));
      if (!cleaned) continue;
      historyLines.push(`- [${todayIso}] ${cleaned}`);
    }

    const { dir: noteDir, file: noteFile } = splitDirAndFile(targetPath);
    let latestIndexMeta: { phone?: string; aliases: string[]; category?: string } = {
      phone: indexPhone,
      aliases: scrubbedAliases ?? [],
      category: scrubbedCategory,
    };

    const noteResult = await this.#atomicModifyContainedFile(
      noteDir,
      noteFile,
      BUSINESS_LOCK_FILENAME,
      MAX_NOTE_BYTES,
      async (existingText) => {
        const merged = mergeBusinessNoteMarkdown(existingText, {
          businessName: scrubbedBusinessName,
          aliases: scrubbedAliases,
          category: scrubbedCategory,
          languageHint: input.languageHint,
          standingInstructionLines,
          verifiedDetailFields,
          externalClaimLines,
          historyLines,
        });
        // Re-scrub and extract attempt-fresh metadata so retries never leak stale or unscrubbed data into `_Directory.md`.
        const scrubbedMerged = await this.#scrubText(merged, true);
        const parsedAfter = parseBusinessNoteMarkdown(scrubbedMerged, targetPath, {
          fileMtimeIsoDate: todayIso,
          now,
        });
        const attemptPhone =
          indexPhone ??
          (parsedAfter.phoneNumber?.value
            ? normalizeE164PhoneNumber(parsedAfter.phoneNumber.value)
            : undefined);
        const attemptAliases =
          scrubbedAliases && scrubbedAliases.length > 0
            ? [...scrubbedAliases]
            : [...parsedAfter.aliases];
        const attemptCategory = scrubbedCategory ?? parsedAfter.category;
        latestIndexMeta = {
          phone: attemptPhone,
          aliases: attemptAliases,
          category: attemptCategory,
        };
        return { nextText: merged, changed: merged !== existingText };
      },
    );

    if (!noteResult.ok) {
      throw new Error(`Could not safely write Obsidian business note: ${targetPath}`);
    }

    const indexEntry: BusinessIndexEntry = {
      businessName: scrubbedBusinessName,
      path: targetPath,
      ...(latestIndexMeta.phone ? { phoneNumber: latestIndexMeta.phone } : {}),
      aliases: latestIndexMeta.aliases,
      ...(latestIndexMeta.category ? { category: latestIndexMeta.category } : {}),
      updatedAt: todayIso,
    };

    const indexResult = await this.#atomicModifyContainedFile(
      this.businessesDir,
      this.indexFilename,
      BUSINESS_LOCK_FILENAME,
      MAX_INDEX_BYTES,
      async (existingIndex) => {
        const nextIndex = upsertBusinessIndexMarkdown(
          existingIndex,
          indexEntry,
          this.businessesDir,
        );
        return { nextText: nextIndex, changed: nextIndex !== existingIndex };
      },
    );

    if (!indexResult.ok) {
      throw new Error(`Could not safely update Obsidian business index: ${this.indexPath}`);
    }

    return {
      path: targetPath,
      indexPath: this.indexPath,
      canonicalPointer: formatObsidianCanonicalPointer(targetPath),
      created: noteResult.created,
    };
  }

  /**
   * Idempotently ensures a tiny 1-line pointer under `## Notes for Agents` in
   * `Agents - Personal Reference.md` pointing ONLY to `Agents - Assistant Knowledge Index.md`,
   * without modifying any other section or touching forbidden sections
   * (`Banking`, `Key Accounts`, `Additional Info in Vaultwarden`, `Documents`).
   */
  async ensureAgentInfoPointer(
    input: EnsureAgentInfoPointerInput,
  ): Promise<EnsureAgentInfoPointerResult> {
    assertWriteAuthority(input.writeAuthority);

    const rawPointers = buildAgentInfoPointerLines(this.assistantKnowledgeIndexPath);
    const scrubbedPointers: readonly string[] = await Promise.all(
      rawPointers.map(async (line) => sanitizeInlineLine(await this.#scrubText(line, true))),
    );
    const expectedLinkBase = this.assistantKnowledgeIndexPath.replace(/\.md$/i, "");

    const { dir, file } = splitDirAndFile(this.agentInfoNotePath);
    const result = await this.#atomicModifyContainedFile(
      dir,
      file,
      AGENT_INFO_LOCK_FILENAME,
      MAX_NOTE_BYTES,
      async (existingText) => {
        const merged = ensureAgentInfoPointerInMarkdown(
          existingText,
          scrubbedPointers,
          expectedLinkBase,
        );
        return { nextText: merged.text, changed: merged.changed };
      },
    );

    if (!result.ok) {
      throw new Error(`Could not safely update agent info pointer in ${this.agentInfoNotePath}`);
    }

    return {
      path: this.agentInfoNotePath,
      changed: result.changed,
      pointerLines: scrubbedPointers,
    };
  }

  /**
   * Idempotently creates or updates `Agents - Assistant Knowledge Index.md` linking Standing
   * Instructions, scoped preference notes, and the Business Directory (`_Directory.md`), while
   * strictly preserving manual user edits, custom headings, and comments.
   */
  async ensureAssistantKnowledgeIndex(
    input: EnsureAssistantKnowledgeIndexInput,
  ): Promise<EnsureAssistantKnowledgeIndexResult> {
    assertWriteAuthority(input.writeAuthority);

    const config: AssistantKnowledgeIndexConfig = {
      preferencesDir: this.preferencesDir,
      businessesDir: this.businessesDir,
      indexFilename: this.indexFilename,
    };
    const { dir, file } = splitDirAndFile(this.assistantKnowledgeIndexPath);
    let linkedPaths: readonly string[] = [];

    const result = await this.#atomicModifyContainedFile(
      dir,
      file,
      KNOWLEDGE_INDEX_LOCK_FILENAME,
      MAX_NOTE_BYTES,
      async (existingText) => {
        const merged = ensureAssistantKnowledgeIndexInMarkdown(existingText, config);
        linkedPaths = merged.linkedPaths;
        return { nextText: merged.text, changed: merged.changed };
      },
    );

    if (!result.ok) {
      throw new Error(
        `Could not safely update assistant knowledge index in ${this.assistantKnowledgeIndexPath}`,
      );
    }

    return {
      path: this.assistantKnowledgeIndexPath,
      created: result.created,
      changed: result.changed,
      linkedPaths,
    };
  }

  // --------------------------------------------------------------------------
  // Strictly Read-Only Binding for Public Phone Sessions (`external_public`)
  // --------------------------------------------------------------------------

  /**
   * Exposes ONLY read-only lookup and single-business context tools to public phone sessions.
   * NEVER exposes any write capability to `external_public` / `external_phone`.
   */
  bindPhoneSafeReadOnly(isCurrent: () => boolean): OperatorToolBinding | undefined {
    if (!this.#directory) return undefined;
    return {
      tools: [
        {
          name: obsidianLookupBusinessToolName,
          description:
            "Read-only lookup of a business note path by name, alias, or phone using the compact Obsidian _Directory.md (or legacy _Index.md).",
          inputSchema: readOnlyLookupInputSchema,
        },
        {
          name: obsidianReadBusinessContextToolName,
          description:
            "Read-only access to one scrubbed Obsidian business note and its matching scoped preferences.",
          inputSchema: readOnlyContextInputSchema,
        },
      ],
      invoke: async (name, args, { signal }) => {
        const current = () => !signal?.aborted && isCurrent() === true;
        if (!current()) return { kind: "denied", reason: "Tool binding is no longer active" };

        if (name === obsidianLookupBusinessToolName) {
          const parsed = readOnlyLookupInputSchema.safeParse(args);
          if (!parsed.success) {
            return { kind: "denied", reason: "Invalid Obsidian business lookup request" };
          }
          const result = await this.lookupBusinessByNameOrPhone(parsed.data);
          if (!current()) return { kind: "denied", reason: "Tool binding is no longer active" };
          return {
            kind: "untrusted",
            source: "obsidian_business",
            data: { found: Boolean(result), result: result ?? null },
          } as const;
        }

        if (name === obsidianReadBusinessContextToolName) {
          const parsed = readOnlyContextInputSchema.safeParse(args);
          if (!parsed.success) {
            return { kind: "denied", reason: "Invalid Obsidian business context request" };
          }
          // Public phone sessions strictly infer preference scopes from the business note (never caller-overridden).
          const context = await this.readBusinessContext(parsed.data.businessPath);
          if (!current()) return { kind: "denied", reason: "Tool binding is no longer active" };
          if (!context) {
            return {
              kind: "unavailable",
              reason: "The Obsidian business note could not be read",
            } as const;
          }
          return {
            kind: "untrusted",
            source: "obsidian_business",
            data: context,
          } as const;
        }

        // Fail closed on any unknown or write tool invocation from a public phone session.
        return {
          kind: "denied",
          reason: "Write access is forbidden for public phone sessions",
        } as const;
      },
    };
  }
}

export async function configureObsidianBusinessStore(
  root: string | undefined,
  onUnavailable: () => void,
  options: ObsidianBusinessStoreOptions = {},
): Promise<ObsidianBusinessStore | undefined> {
  if (root === undefined) return undefined;
  try {
    if (!isAbsolute(root)) throw new Error("An absolute directory is required");
    const resolved = await realpath(root);
    const directory = new ContainedDirectory(resolved);
    return new ObsidianBusinessStore(root, resolved, directory, onUnavailable, options);
  } catch {
    onUnavailable();
    return undefined;
  }
}
