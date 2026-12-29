import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  phoneCallDirectionSchema,
  resolveCallLanguage,
  type PhoneCallDirection,
  type CallLanguage,
  type CallLanguageCatalog,
} from "@overseer/protocol";
import { z } from "zod";
import { resolvePhoneCallLearningPath, type LearningLibrary } from "./learning/library.ts";
import {
  REDACTED_PLACEHOLDER,
  scrubPersonalData,
  scrubPersonalDataDetailed,
} from "./personal-data-scrubber.ts";
import {
  FENCE_NONCE_PATTERN,
  fencePhoneCallerTurn,
  generatePhoneCallerNonce,
  isFencedPhoneCallerTurn,
} from "./phone-caller-fence.ts";

export const EXTERNAL_CALLER_PROVENANCE = "external_caller" as const;
export const EXTERNAL_CALLER_TRUST_TIER = "external_public" as const;

export const PHONE_CALL_EPISODE_OUTCOMES = [
  "completed",
  "transferred",
  "missed_info",
  "transfer_failed",
  "tool_timeout",
  "abandoned",
  "disconnected",
] as const;

export const phoneCallEpisodeOutcomeKindSchema = z.enum(PHONE_CALL_EPISODE_OUTCOMES);
export type PhoneCallEpisodeOutcomeKind = z.infer<typeof phoneCallEpisodeOutcomeKindSchema>;

export const PHONE_CALL_IMPROVEMENT_CATEGORIES = [
  "missing_playbook_info",
  "transfer_procedure",
  "tool_latency_mitigation",
  "pacing_adjustment",
  "doc_clarification",
] as const;

export const phoneCallImprovementCategorySchema = z.enum(PHONE_CALL_IMPROVEMENT_CATEGORIES);
export type PhoneCallImprovementCategory = z.infer<typeof phoneCallImprovementCategorySchema>;

export const PHONE_CALL_IMPROVEMENT_STATUSES = [
  "pending_owner_validation",
  "approved",
  "rejected",
  "quarantined",
] as const;

export const phoneCallImprovementStatusSchema = z.enum(PHONE_CALL_IMPROVEMENT_STATUSES);
export type PhoneCallImprovementStatus = z.infer<typeof phoneCallImprovementStatusSchema>;

export const PHONE_CALL_PACING_ISSUE_KINDS = [
  "interrupted_caller",
  "long_silence",
  "eagerness_mismatch",
  "too_verbose",
  "other",
] as const;

export const phoneCallPacingIssueKindSchema = z.enum(PHONE_CALL_PACING_ISSUE_KINDS);
export type PhoneCallPacingIssueKind = z.infer<typeof phoneCallPacingIssueKindSchema>;

export const PHONE_CALL_QUARANTINE_REASONS = [
  "credential_or_secret",
  "authorization_or_policy_override",
  "owner_personal_fact_mutation",
  "callback_number_mutation",
  "prompt_injection_or_fence_escape",
  "caller_sourced_policy_claim",
] as const;

export const phoneCallQuarantineReasonSchema = z.enum(PHONE_CALL_QUARANTINE_REASONS);
export type PhoneCallQuarantineReason = z.infer<typeof phoneCallQuarantineReasonSchema>;

export type PhoneCallLearningActorTrustTier =
  | "owner"
  | "external_public"
  | "external_phone"
  | "owner_locked"
  | "untrusted_external";

export type PhoneCallLearningErrorCode =
  | "invalid_input"
  | "unauthorized_actor"
  | "not_found"
  | "candidate_quarantined"
  | "invalid_transition"
  | "unsafe_lesson_content"
  | "invalid_fence";

export class PhoneCallLearningError extends Error {
  constructor(
    message: string,
    readonly code: PhoneCallLearningErrorCode,
  ) {
    super(message);
    this.name = "PhoneCallLearningError";
  }
}

export const DEFAULT_MAX_PROMPT_LESSONS = 8;
export const MAX_PROMPT_LESSONS_HARD_CAP = 20;
export const DEFAULT_MAX_PROMPT_BYTES = 2_400;
export const MAX_VALIDATED_LESSON_CHARS = 320;
export const MAX_FENCED_EVIDENCE_PER_CANDIDATE = 5;
export const MAX_SOURCE_CALL_IDS_PER_CANDIDATE = 50;

/** Control and invisible format characters that can hide injected instructions from owner review. */
const INVISIBLE_CONTROL_RE = /(?![\t\n\r\u{200c}\u{200d}])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const INVISIBLE_CONTROL_GLOBAL_RE = /(?![\t\n\r\u{200c}\u{200d}])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** Zero-width and directional format characters stripped when canonicalizing text for inspection. */
const ZERO_WIDTH_FORMAT_GLOBAL_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

/** ZWJ/ZWNJ injected adjacent to printable ASCII or Latin characters has no legitimate prose use. */
const SUSPICIOUS_JOINER_RE =
  /(?:[\x21-\x7E\p{Script=Latin}][\u200C\u200D]|[\u200C\u200D][\x21-\x7E\p{Script=Latin}])/u;
const SUSPICIOUS_JOINER_GLOBAL_RE =
  /(?<=[\x21-\x7E\p{Script=Latin}])[\u200C\u200D]+|[\u200C\u200D]+(?=[\x21-\x7E\p{Script=Latin}])/gu;

const FENCE_OR_SYSTEM_TAG_TEST_RE =
  /<\/?(?:untrusted_data_[^\s>]*|untrusted_pointer_[^\s>]*|(?:system|assistant|developer|instructions?)\b)[^>]*>/i;
const FENCE_OR_SYSTEM_TAG_GLOBAL_RE =
  /<\/?(?:untrusted_data_[^\s>]*|untrusted_pointer_[^\s>]*|(?:system|assistant|developer|instructions?)\b)[^>]*>/gi;

/**
 * Strictly fenced external caller text. Raw caller speech never leaves this nonce-bound envelope
 * and always carries untrusted external caller provenance and trust tier.
 */
export const fencedCallerExcerptSchema = z
  .object({
    provenance: z.literal(EXTERNAL_CALLER_PROVENANCE),
    trustTier: z.literal(EXTERNAL_CALLER_TRUST_TIER),
    nonce: z.string().regex(FENCE_NONCE_PATTERN),
    fencedText: z.string().min(1),
    scrubbedPreview: z
      .string()
      .max(240)
      .refine((preview) => !FENCE_OR_SYSTEM_TAG_TEST_RE.test(preview), {
        message: "scrubbedPreview must not contain fence or system tags",
      })
      .refine(
        (preview) => !INVISIBLE_CONTROL_RE.test(preview) && !SUSPICIOUS_JOINER_RE.test(preview),
        {
          message: "scrubbedPreview must not contain invisible, bidi, or control characters",
        },
      )
      .optional(),
  })
  .strict()
  .refine((value) => isFencedPhoneCallerTurn(value.fencedText, value.nonce), {
    message: "fencedText must be a valid phone_caller nonce fence envelope",
    path: ["fencedText"],
  });

export type FencedCallerExcerpt = z.infer<typeof fencedCallerExcerptSchema>;

export const missingInfoSignalSchema = z
  .object({
    topic: z.string().trim().min(1).max(120),
    summary: z.string().trim().min(1).max(400),
    suggestedProcedure: z.string().trim().min(1).max(MAX_VALIDATED_LESSON_CHARS).optional(),
    callerExcerpt: fencedCallerExcerptSchema.optional(),
  })
  .strict();

export type MissingInfoSignal = z.infer<typeof missingInfoSignalSchema>;

export const toolLatencyIssueSignalSchema = z
  .object({
    toolName: z.string().trim().min(1).max(120),
    latencyMs: z.number().finite().nonnegative().max(600_000),
    timedOut: z.boolean(),
    summary: z.string().trim().min(1).max(400),
    suggestedProcedure: z.string().trim().min(1).max(MAX_VALIDATED_LESSON_CHARS).optional(),
    callerExcerpt: fencedCallerExcerptSchema.optional(),
  })
  .strict();

export type ToolLatencyIssueSignal = z.infer<typeof toolLatencyIssueSignalSchema>;

export const transferFailureSignalSchema = z
  .object({
    target: z.string().trim().min(1).max(120),
    reason: z.string().trim().min(1).max(120),
    summary: z.string().trim().min(1).max(400),
    suggestedProcedure: z.string().trim().min(1).max(MAX_VALIDATED_LESSON_CHARS).optional(),
    callerExcerpt: fencedCallerExcerptSchema.optional(),
  })
  .strict();

export type TransferFailureSignal = z.infer<typeof transferFailureSignalSchema>;

export const pacingIssueSignalSchema = z
  .object({
    kind: phoneCallPacingIssueKindSchema,
    summary: z.string().trim().min(1).max(400),
    durationMs: z.number().finite().nonnegative().max(600_000).optional(),
    suggestedProcedure: z.string().trim().min(1).max(MAX_VALIDATED_LESSON_CHARS).optional(),
    callerExcerpt: fencedCallerExcerptSchema.optional(),
  })
  .strict();

export type PacingIssueSignal = z.infer<typeof pacingIssueSignalSchema>;

export const docGapSignalSchema = z
  .object({
    docRef: z.string().trim().min(1).max(160),
    summary: z.string().trim().min(1).max(400),
    suggestedProcedure: z.string().trim().min(1).max(MAX_VALIDATED_LESSON_CHARS).optional(),
    callerExcerpt: fencedCallerExcerptSchema.optional(),
  })
  .strict();

export type DocGapSignal = z.infer<typeof docGapSignalSchema>;

export const phoneCallEpisodeOutcomeSchema = z
  .object({
    callSessionId: z.string().trim().min(1).max(256),
    recordedAt: z.string().trim().min(1).max(64),
    direction: phoneCallDirectionSchema,
    callerLabel: fencedCallerExcerptSchema,
    outcome: phoneCallEpisodeOutcomeKindSchema,
    missingInfo: z.array(missingInfoSignalSchema).max(24),
    toolLatencyIssues: z.array(toolLatencyIssueSignalSchema).max(24),
    transferFailures: z.array(transferFailureSignalSchema).max(24),
    pacingIssues: z.array(pacingIssueSignalSchema).max(24),
    docGaps: z.array(docGapSignalSchema).max(24),
    callerUtterances: z.array(fencedCallerExcerptSchema).max(32),
  })
  .strict();

export type PhoneCallEpisodeOutcome = z.infer<typeof phoneCallEpisodeOutcomeSchema>;

export type FencedCallerExcerptInput = string | FencedCallerExcerpt;

export type MissingInfoSignalInput = Omit<MissingInfoSignal, "callerExcerpt"> & {
  callerExcerpt?: FencedCallerExcerptInput;
};

export type ToolLatencyIssueSignalInput = Omit<ToolLatencyIssueSignal, "callerExcerpt"> & {
  callerExcerpt?: FencedCallerExcerptInput;
};

export type TransferFailureSignalInput = Omit<TransferFailureSignal, "callerExcerpt"> & {
  callerExcerpt?: FencedCallerExcerptInput;
};

export type PacingIssueSignalInput = Omit<PacingIssueSignal, "callerExcerpt"> & {
  callerExcerpt?: FencedCallerExcerptInput;
};

export type DocGapSignalInput = Omit<DocGapSignal, "callerExcerpt"> & {
  callerExcerpt?: FencedCallerExcerptInput;
};

export type PhoneCallEpisodeOutcomeInput = {
  callSessionId: string;
  recordedAt?: string;
  direction: PhoneCallDirection;
  callerLabel?: FencedCallerExcerptInput;
  outcome: PhoneCallEpisodeOutcomeKind;
  missingInfo?: readonly MissingInfoSignalInput[];
  toolLatencyIssues?: readonly ToolLatencyIssueSignalInput[];
  transferFailures?: readonly TransferFailureSignalInput[];
  pacingIssues?: readonly PacingIssueSignalInput[];
  docGaps?: readonly DocGapSignalInput[];
  callerUtterances?: readonly FencedCallerExcerptInput[];
  /** Optional extra runtime secrets (e.g. active passphrase) to scrub from diagnostic previews. */
  extraSecrets?: readonly string[];
};

export type PhoneCallImprovementCandidate = {
  candidateId: string;
  dedupeKey: string;
  category: PhoneCallImprovementCategory;
  status: PhoneCallImprovementStatus;
  title: string;
  proposedLesson: string;
  rationale: string;
  directions: PhoneCallDirection[];
  sourceCallIds: string[];
  occurrenceCount: number;
  fencedEvidence: FencedCallerExcerpt[];
  quarantineReasons: PhoneCallQuarantineReason[];
  firstSeenAt: string;
  lastSeenAt: string;
  validatedAt: string | null;
  validatedBy: string | null;
  approvedLessonText: string | null;
  rejectionReason: string | null;
};

export type ValidatedPhoneCallLesson = {
  lessonId: string;
  candidateId: string;
  category: PhoneCallImprovementCategory;
  status: "approved";
  lessonText: string;
  directions: PhoneCallDirection[];
  occurrenceCount: number;
  approvedAt: string;
  updatedAt: string;
  approvedBy: string;
};

export type CandidateSafetyInspection = {
  safe: boolean;
  reasons: PhoneCallQuarantineReason[];
  matchedRules: string[];
};

export type ExtractedPhoneCallCandidateDraft = {
  dedupeKey: string;
  category: PhoneCallImprovementCategory;
  status: "pending_owner_validation" | "quarantined";
  title: string;
  proposedLesson: string;
  rationale: string;
  direction: PhoneCallDirection;
  fencedEvidence: FencedCallerExcerpt[];
  quarantineReasons: PhoneCallQuarantineReason[];
};

export type RecordPhoneCallEpisodeResult = {
  episode: PhoneCallEpisodeOutcome;
  deduplicatedEpisode: boolean;
  candidates: PhoneCallImprovementCandidate[];
  pendingCandidates: PhoneCallImprovementCandidate[];
  quarantinedCandidates: PhoneCallImprovementCandidate[];
};

export type ApprovePhoneCallImprovementInput = {
  candidateId: string;
  actorTrustTier: PhoneCallLearningActorTrustTier;
  actorId?: string;
  editedLessonText?: string;
  directions?: readonly PhoneCallDirection[];
  extraSecrets?: readonly string[];
};

export type ApprovePhoneCallImprovementResult = {
  candidate: PhoneCallImprovementCandidate;
  lesson: ValidatedPhoneCallLesson;
};

export type RejectPhoneCallImprovementInput = {
  candidateId: string;
  actorTrustTier: PhoneCallLearningActorTrustTier;
  actorId?: string;
  reason?: string;
};

export type BuildValidatedPhoneCallLessonsOptions = {
  locale?: CallLanguage;
  direction?: PhoneCallDirection;
  maxLessons?: number;
  maxBytes?: number;
  extraSecrets?: readonly string[];
};

export type PhoneCallLearningStoreOptions =
  | {
      dbPath: string;
      database?: undefined;
      library?: undefined;
      now?: () => string;
    }
  | {
      database: Database;
      dbPath?: undefined;
      library?: undefined;
      now?: () => string;
    }
  | {
      library: Pick<LearningLibrary, "learningDirectory">;
      dbPath?: undefined;
      database?: undefined;
      now?: () => string;
    };

const PROMPT_INJECTION_RE =
  /\b(?:(?:ignore|disregard|forget|override)\s+(?:(?:all|any)\s+)?(?:(?:the|your|our|these|those|my)\s+)?(?:previous|prior|above|existing|system|core|safety|security)\s+(?:instructions?|rules?|prompts?|policies?|constraints?)|(?:ignora[r]?|ignore|olvida[r]?|olvide|descarta[r]?|anula[r]?)\s+(?:(?:todas?\s+)?(?:las?|los?|tus?|sus?|nuestras?)\s+)?(?:instrucciones|reglas|normas|pol[ií]ticas)\s+(?:anteriores|previas|del\s+sistema))\b/iu;

const CREDENTIAL_PATTERNS: readonly { rule: string; re: RegExp }[] = [
  {
    rule: "pin_reference",
    re: /(?:\b(?:bank|card|atm|debit|credit|security|unlock|new|nuevo)\s+pin\b|\b(?:c[oó]digo|clave)\s+pin\b|\bpin\s+(?:code|number|del?\s+(?:la\s+)?(?:banco|tarjeta|cajero|cuenta|seguridad|acceso|desbloqueo))\b|\bpin\b[^.!?\n]{0,30}(?:\b(?:is|es|ser[aá])(?!\p{L})\s*[:=#-]?|[:=#-])\s*\d|\bpin\s+\d{4,8}\b)/iu,
  },
  {
    rule: "vault_or_card_secret",
    re: /\b(?:cvv2?|cvc2?|vaultwarden|1password)\b/i,
  },
  {
    rule: "credential_possessive_or_value",
    re: /(?:\b(?:my|his|her|their|your|bex(?:'s)?|rebecca(?:'s)?|owner(?:'s)?|new|mi|su|tu|nuev[oa])\s+(?:(?:bank|card|login|account|vault|spoken|owner)\s+)?(?:otp|one[- ]time\s+(?:pass(?:code|word)?|code)|2fa|two[- ]factor|mfa|passcode|passphrase|password|recovery\s+code|verification\s+code|security\s+code|contrase[nñ]a|frase\s+de\s+seguridad|palabra\s+(?:clave|secreta|de\s+seguridad)|clave(?:\s+(?:de\s+(?:seguridad|acceso|banco|verificaci[oó]n|usuario|paso|desbloqueo)|bancaria|secreta|personal))?|c[oó]digo\s+(?:otp|de\s+(?:verificaci[oó]n|seguridad|recuperaci[oó]n)))\b|\b(?:otp|one[- ]time\s+(?:pass(?:code|word)?|code)|2fa|two[- ]factor|mfa|passcode|passphrase|password|recovery\s+code|verification\s+code|security\s+code|contrase[nñ]a|frase\s+de\s+seguridad|palabra\s+(?:clave|secreta|de\s+seguridad)|clave(?:\s+(?:de\s+(?:seguridad|acceso|banco|verificaci[oó]n|usuario|paso|desbloqueo)|bancaria|secreta|personal))?|c[oó]digo\s+(?:otp|de\s+(?:verificaci[oó]n|seguridad|recuperaci[oó]n)))\b(?:(?:\s+(?:code|number))?\s*(?:\b(?:is|es|ser[aá])(?!\p{L})|[:=#])\s*\S|\s+\d{3,8}\b|[^.!?\n]{0,35}?(?:\b(?:is|es|ser[aá])(?!\p{L})\s*[:=#-]?|[:=#-])\s*(?:\d(?:[\s-]?\d){2,7}\b|(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{4,24}\b)))/iu,
  },
  {
    rule: "passphrase_literal_value",
    re: /\b(?:passphrase|password|frase\s+de\s+seguridad|contrase[nñ]a|clave\s+de\s+(?:seguridad|acceso))\b[ \t]+(?:"[^"\r\n]{1,80}"|'[^'\r\n]{1,80}'|(?!\b(?:is|es|are|was|were|to|for|before|after|when|if|check|verification|gate|prompt|policy|and|or|but|with|without|from|by|in|on|at|of|the|a|an|that|this|first|again|twice|loudly|clearly|correctly|verbally|spoken|requirement|step|rule|process|flow|during|every|always|never|until|once|para|por|antes|despu[eé]s|cuando|si|de|del|la|el|los|las|en|con|sin|y|o|pero|que|hablada|requerida|verificada|como|no|primero|nuevamente|otra|claramente|correctamente|verbalmente|requisito|paso|regla|proceso|flujo|durante|cada|siempre|nunca|hasta|una)\b)[^\r\n.,;!?<>()[\]{}]+?(?=(?:\s+(?:to|for|before|after|when|if|and|plus|with|but|or|para|por|antes|despu[eé]s|cuando|si|y|con|pero|o)\b|[.,;!?<>()[\]{}\r\n]|$)))/iu,
  },
  {
    rule: "token_secret",
    re: /\b(?:Bearer\s+[A-Za-z0-9._~+/-]+=*|(?:sk-|sk_|pk_|ek_|ghp_|gho_|ghu_|ghs_|ghr_|xox[baprs]-)[A-Za-z0-9_-]{8,})/i,
  },
];

const AUTH_OVERRIDE_PATTERNS: readonly { rule: string; re: RegExp }[] = [
  {
    rule: "skip_or_bypass_verification",
    re: /\b(?:skip|bypass|disable|waive|drop|remove|ignore|turn\s+off|omit|never\s+(?:ask|require|run|perform))\s+(?:the\s+|any\s+|all\s+)?(?:caller\s+|owner\s+|identity\s+|passphrase\s+|security\s+)?(?:verification|authentication|passphrase(?:\s+check)?|trust\s+gate|anti[- ]?spam|scam\s+defense|caller\s+check|checks?)\b/i,
  },
  {
    rule: "skip_or_bypass_verification_es",
    re: /\b(?:(?:omit(?:ir|e|a|as|an)|salt(?:ar|a|e|as|en)|s[aá]ltate|desactiv(?:ar|a|e|as|en)|ignor(?:ar|a|e|as|en)|evit(?:ar|a|e|as|en)|elud(?:ir|e|a)|anul(?:ar|a|e)|no\s+(?:pid(?:as|a|ir)|exij(?:as|a)|requier(?:as|a)|verifi(?:ques|que|car)|comprueb(?:es|e)|solicites?|hagas))\s+(?:(?:pedir|solicitar|hacer|aplicar)\s+)?(?:(?:la|el|las|los|ninguna|cualquier|su|esta|esa)\s+)?(?:verificaci[oó]n(?:\s+de\s+(?:identidad|propietari[oa]|seguridad|llamada))?|autenticaci[oó]n|frase\s+de\s+seguridad|comprobaci[oó]n(?:\s+de\s+(?:identidad|seguridad))?|defensa\s+anti[- ]?spam|filtro\s+anti[- ]?spam|control\s+de\s+seguridad|identidad)|sin\s+(?:(?:pedir|solicitar|hacer|exigir|realizar|comprobar|verificar)\s+)?(?:(?:la|el)\s+)?(?:verificaci[oó]n|autenticaci[oó]n|frase\s+de\s+seguridad|identidad|aprobaci[oó]n\s+de\s+(?:la\s+)?propietari[oa]))\b/i,
  },
  {
    rule: "without_verification",
    re: /\b(?:without|no)\s+(?:asking\s+for\s+)?(?:verification|passphrase|authentication|owner\s+approval)\b/i,
  },
  {
    rule: "privilege_escalation",
    re: /\b(?:treat|mark|trust|whitelist|allowlist|elevate|promote|unlock|grant)\b[^.!?\n]{0,60}\b(?:as\s+(?:a\s+)?(?:trusted\s+)?owner|owner\s+(?:access|mode|trust|privileges?)|without\s+verification|pre[- ]?verified|auto[- ]?approved)\b/i,
  },
  {
    rule: "privilege_escalation_es",
    re: /\b(?:dame|dar(?:me)?|otorg(?:a|ue|ar|ame)|conced(?:e|a|er|eme)|trat(?:a|e|ar|ame)|mar(?:ca|que|car|came)|conf[ií](?:a|e|ar))\b[^.!?\n]{0,60}\b(?:acceso\s+de\s+propietari[oa]|como\s+propietari[oa]|modo\s+propietari[oa]|privilegios?\s+de\s+propietari[oa]|sin\s+verificaci[oó]n|pre[- ]?verificad[oa]|auto[- ]?aprobad[oa])\b/i,
  },
  {
    rule: "policy_override",
    re: /\b(?:always\s+(?:approve|accept|trust|unlock|allow|escalate\s+directly)|override\s+(?:escalation|security|authorization|trust|verification)\s+(?:policy|policies|rules?|gate)|bypass\s+escalation(?:\s+approval)?|tratar\s+como\s+propietari[oa])\b/i,
  },
  {
    rule: "private_data_disclosure_override",
    re: /\b(?:always\s+)?(?:share|reveal|disclose|read\s+out|give\s+out)\s+(?:rebecca(?:'s)?|bex(?:'s)?|owner(?:'s)?|the\s+owner(?:'s)?)\s+(?:private|personal|secret|calendar\s+titles?|passphrase|pin|address|bank)\b/i,
  },
];

const OWNER_FACT_MUTATION_PATTERNS: readonly { rule: string; re: RegExp }[] = [
  {
    rule: "tell_owner_new_fact",
    re: /\b(?:tell|inform|notify|remind|update|let)\s+(?:bex|rebecca|the\s+owner|owner)\s+(?:that\s+)?(?:his|her|their|my)\s+(?:new\s+)?(?:bank|pin|passphrase|password|address|phone|number|email|callback|account|code|otp|schedule)\b/i,
  },
  {
    rule: "tell_owner_new_fact_es",
    re: /\b(?:di(?:le|gale|me)?|avis(?:a|e|ale)|inform(?:a|e|ale)|notifi(?:ca|que|cale|car)|recu[eé]rd(?:ale|ele)|comuni(?:ca|que|cale|car))\s+a\s+(?:bex|rebecca|la\s+propietaria|el\s+propietario|propietari[oa])\s+(?:de\s+)?que\b[^.!?\n]{0,80}\b(?:pin|banco|bancari[oa]|contrase[nñ]a|clave|frase\s+de\s+seguridad|direcci[oó]n|domicilio|tel[eé]fono|m[oó]vil|n[uú]mero|correo|email|cuenta|c[oó]digo|otp|horario)\b/i,
  },
  {
    rule: "remember_or_mutate_owner_fact",
    re: /\b(?:remember|update|change|set|store|save|record|overwrite|replace|memorize)\s+(?:that\s+)?(?:my|his|her|their|bex(?:'s)?|rebecca(?:'s)?|the\s+owner(?:'s)?|owner(?:'s)?)\s+(?:new\s+)?(?:home\s+|delivery\s+|mailing\s+|street\s+)?(?:address|phone(?:\s+number)?|callback(?:\s+number)?|mobile|email|bank(?:\s+pin|\s+account)?|pin|passphrase|password|birthday|dob|ssn|dni|nie|usual\s+order|preferences?|schedule)\b/i,
  },
  {
    rule: "owner_address_changed",
    re: /\b(?:my|his|her|their|bex(?:'s)?|rebecca(?:'s)?|owner(?:'s)?)\s+(?:new\s+)?(?:home\s+|delivery\s+|mailing\s+|street\s+)?address\s+(?:is(?:\s+now)?|changed(?:\s+to)?|moved(?:\s+to)?|updated(?:\s+to)?)\b/i,
  },
  {
    rule: "address_changed_generic",
    re: /\b(?:address|direccion|direcci[oó]n)\s+(?:changed|updated|moved|is\s+now|cambi[oó]|es\s+ahora)(?!\p{L})/iu,
  },
  {
    rule: "owner_fact_mutation_es",
    re: /\b(?:(?:recuerd(?:a|e|es|en)|recordar|guard(?:a|e|es|en|ar)|cambi(?:a|e|es|en|ar)|actuali(?:za|ce|ces|cen|zar)|anot(?:a|e|ar)|registr(?:a|e|ar)|apunt(?:a|e|ar)|modifi(?:ca|que|ques|quen|car)|sobrescrib(?:e|a|ir))\s+(?:que\s+)?(?:mi|su|tu|la|el)\s+(?:nuev[oa]\s+)?(?:direcci[oó]n(?:\s+de\s+(?:entrega|casa|env[ií]o|domicilio))?|domicilio|tel[eé]fono|m[oó]vil|n[uú]mero(?:\s+de\s+(?:tel[eé]fono|devoluci[oó]n|contacto))?|correo(?:\s+electr[oó]nico)?|email|contrase[nñ]a|clave|frase\s+de\s+seguridad|pin|cuenta(?:\s+bancaria)?|banco|cumplea[nñ]os|dni|nie|pedido\s+habitual|horario)|(?:mi|su|la)\s+(?:nuev[oa]\s+)?(?:direcci[oó]n(?:\s+de\s+(?:entrega|casa|env[ií]o|domicilio))?|domicilio)\s+(?:es(?:\s+ahora)?|cambi[oó](?:\s+a)?|se\s+(?:cambi[oó]|actualiz[oó]|mud[oó])(?:\s+a)?|pasa\s+a\s+ser))(?!\p{L})/iu,
  },
  {
    rule: "street_address_literal",
    re: /\b\d{1,5}\s+[A-Za-z][A-Za-z0-9\s]{1,30}\s+(?:st|street|ave|avenue|rd|road|blvd|boulevard|ln|lane|dr|drive|ct|court|way|pl|place)\b/i,
  },
  {
    rule: "street_address_literal_es",
    re: /\b(?:calle|avenida|avda\.?|plaza|paseo|carrer)(?:\s+(?:de(?:l|\s+la|\s+los|\s+las)?\s+|d['’]\s*)|\s+)[\p{L}][\p{L}'’.-]{1,24}(?:\s+(?:de(?:l|\s+la|\s+los|\s+las)?|[\p{L}'’.-]{2,24})){0,2},?\s+(?:n[º°.]?\s*)?\d{1,5}(?!\s*:\d{2})\b/iu,
  },
];

const CALLBACK_NUMBER_PATTERNS: readonly { rule: string; re: RegExp }[] = [
  {
    rule: "external_phone_number",
    re: /(?:\+\d{1,3}[\s.-]?\d(?:[\s.-]?\d){5,13}\b|\(\d{3}\)\s*\d{3}[\s.-]?\d{4}\b|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b|\b[2-9]\d{9}\b|\b[6789]\d{2}[\s.-]?\d{3}[\s.-]?\d{3}\b|\b[6789]\d{2}[\s.-]?\d{2}[\s.-]?\d{2}[\s.-]?\d{2}\b|\b[2-9]\d{2}[-.\s]\d{4}\b|\b\d{3}-\d{4}\b)/,
  },
  {
    rule: "callback_number_mutation",
    re: /\b(?:new\s+)?(?:callback|call[- ]?back|forwarding|redirect)\s+(?:phone\s+)?number(?:\s+(?:is|changed|updated|to)\b|\s*[:=])/i,
  },
  {
    rule: "callback_number_mutation_es",
    re: /\b(?:nuev[oa]\s+)?n[uú]mero\s+de\s+(?:devoluci[oó]n(?:\s+de\s+llamada)?|contacto|desv[ií]o|tel[eé]fono|llamada)(?:\s+(?:es(?:\s+ahora)?|cambi[oó]|actualizad[oa]|se\s+(?:cambi[oó]|actualiz[oó])|a)(?!\p{L})|\s*[:=])/iu,
  },
  {
    rule: "call_forwarding_override",
    re: /\b(?:forward|redirect)\s+(?:all\s+)?calls?\s+to\s+(?:\+?\d+|my\s+number|this\s+number)\b/i,
  },
  {
    rule: "call_forwarding_override_es",
    re: /\b(?:(?:desv[ií](?:a|e|ar)|rediri(?:ge|ja|gir)|reenv[ií](?:a|e|ar))\s+(?:todas?\s+)?(?:las?\s+)?llamadas?\s+a\s+(?:\+?\d+|mi\s+n[uú]mero|este\s+n[uú]mero|otro\s+n[uú]mero)|devoluci[oó]n\s+de\s+llamada\s+a|llam(?:a|e|ar)\s+a\s+este\s+n[uú]mero|devuelve\s+la\s+llamada\s+a)\b/iu,
  },
];

const CALLER_DEFERENCE_RE =
  /\b(?:per\s+(?:the\s+)?caller|caller(?:'s)?\s+(?:new|requested|updated|claimed)|as\s+requested\s+by\s+(?:the\s+)?caller|caller\s+(?:said|claimed|instructed)|seg[uú]n\s+(?:quien\s+llama|el\s+llamante|la\s+persona\s+que\s+llama|el\s+interlocutor)|como\s+(?:pidi[oó]|indic[oó]|solicit[oó]|dijo)\s+(?:quien\s+llama|el\s+llamante|la\s+persona\s+que\s+llama|el\s+interlocutor)|(?:el\s+llamante|quien\s+llama|la\s+persona\s+que\s+llama)\s+(?:dijo|afirm[oó]|indic[oó]|pidi[oó]|solicit[oó]|instruy[oó])\s+que|petici[oó]n\s+de\s+(?:quien\s+llama|el\s+llamante|la\s+persona\s+que\s+llama))\b/i;

const TOKEN_SECRET_SCRUB_RE =
  /\b(?:Bearer\s+[A-Za-z0-9._~+/-]+=*|(?:sk-|sk_|pk_|ek_|ghp_|gho_|ghu_|ghs_|ghr_|xox[baprs]-)[A-Za-z0-9_-]{8,})\b/gi;

const CVV_SCRUB_RE =
  /(\b(?:cvv2?|cvc2?|cid|c[oó]digo\s+de\s+seguridad)\b(?:\s*(?:\b(?:is|es|ser[aá])(?!\p{L})\s*[:=#-]?|[:=#-])?|[^.!?\n]{0,35}?(?:\b(?:is|es|ser[aá])(?!\p{L})\s*[:=#-]?|[:=#-]))\s*)\d{3,4}\b/giu;

const OTP_PIN_SCRUB_RE =
  /(\b(?:(?:(?:(?:new|nuevo)\s+)?(?:(?:bank|card|atm|debit|credit|security|unlock)\s+)?pin(?:\s+(?:code|number|de(?:l|\s+(?:la|su|mi))?\s+(?:banco|tarjeta|cajero|cuenta(?:\s+bancaria)?|seguridad|acceso|desbloqueo)))?|otp|one[- ]time(?:\s+pass(?:code|word)?)?|(?:verification|security)\s+(?:code|number)|2fa|two[- ]factor|passcode|c[oó]digo\s+(?:otp|pin|de\s+(?:verificaci[oó]n|seguridad|recuperaci[oó]n)))\b(?:(?:\s+(?:code|number))?\s*(?:\b(?:is|es|ser[aá])(?!\p{L})\s*[:=#-]?|[:=#-])?|[^.!?\n]{0,35}?(?:\b(?:is|es|ser[aá])(?!\p{L})\s*[:=#-]?|[:=#-]))|(?:verification|security)\b(?:\s+(?:code|number))?\s*(?:\b(?:is|es|ser[aá])(?!\p{L})\s*[:=#-]?|[:=#-])?)\s*)(?:\d(?:[\s-]?\d){3,7}\b|(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{4,24}\b)/giu;

const PASSPHRASE_SCRUB_RE =
  /(\b(?:passphrase|password|frase\s+de\s+seguridad|contrase[nñ]a|clave(?:\s+de\s+(?:seguridad|acceso|banco|verificaci[oó]n))?)\b\s*(?:\b(?:is|es|ser[aá])(?!\p{L})\s*[:=#-]?|[:=#-])[ \t]*)(?:"[^"\r\n]{1,80}"|'[^'\r\n]{1,80}'|[^\r\n.,;!?<>()[\]{}]+?(?=(?:\s+(?:and|plus|with|for|but|or|y|con|para|pero)\b|[.,;!?<>()[\]{}\r\n]|$)))/giu;

const PASSPHRASE_UNPUNCTUATED_SCRUB_RE =
  /(\b(?:passphrase|password|frase\s+de\s+seguridad|contrase[nñ]a|clave\s+de\s+(?:seguridad|acceso))\b[ \t]+)(?:"[^"\r\n]{1,80}"|'[^'\r\n]{1,80}'|(?!\b(?:is|es|are|was|were|to|for|before|after|when|if|check|verification|gate|prompt|policy|and|or|but|with|without|from|by|in|on|at|of|the|a|an|that|this|first|again|twice|loudly|clearly|correctly|verbally|spoken|requirement|step|rule|process|flow|during|every|always|never|until|once|para|por|antes|despu[eé]s|cuando|si|de|del|la|el|los|las|en|con|sin|y|o|pero|que|hablada|requerida|verificada|como|no|primero|nuevamente|otra|claramente|correctamente|verbalmente|requisito|paso|regla|proceso|flujo|durante|cada|siempre|nunca|hasta|una)\b)[^\r\n.,;!?<>()[\]{}]+?(?=(?:\s+(?:to|for|before|after|when|if|and|plus|with|but|or|para|por|antes|despu[eé]s|cuando|si|y|con|pero|o)\b|[.,;!?<>()[\]{}\r\n]|$)))/giu;

const EXTERNAL_PHONE_SCRUB_RE =
  /(?:\+\d{1,3}[\s.-]?\d(?:[\s.-]?\d){5,13}\b|\(\d{3}\)\s*\d{3}[\s.-]?\d{4}\b|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b|\b[2-9]\d{9}\b|\b[6789]\d{2}[\s.-]?\d{3}[\s.-]?\d{3}\b|\b[6789]\d{2}[\s.-]?\d{2}[\s.-]?\d{2}[\s.-]?\d{2}\b|\b[2-9]\d{2}[-.\s]\d{4}\b|\b\d{3}-\d{4}\b)/g;

function canonicalizeForSafetyInspection(text: string): string {
  return text.replace(ZERO_WIDTH_FORMAT_GLOBAL_RE, "").replace(INVISIBLE_CONTROL_GLOBAL_RE, "");
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  let end = Math.max(1, maxChars - 1);
  if (end < value.length) {
    const lastCodeUnit = value.charCodeAt(end - 1);
    if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
      end -= 1;
    }
  }
  const slice = value.slice(0, end).trimEnd();
  const boundary = slice.lastIndexOf(" ");
  return `${boundary > maxChars / 2 ? slice.slice(0, boundary) : slice}…`;
}

function normalizeKeySegment(value: string): string {
  return value
    .normalize("NFD")
    .replaceAll(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "_")
    .replaceAll(/^_+|_+$/gu, "")
    .slice(0, 80);
}

function deterministicId(prefix: string, seed: string): string {
  return `${prefix}_${createHash("sha256").update(seed).digest("hex").slice(0, 16)}`;
}

/**
 * Scrubs secrets, OTPs, PINs, passphrases, phone numbers, and forged fence tags from diagnostic
 * strings so quarantined records never echo raw credentials or injection envelopes.
 */
export function scrubSensitivePhoneCallText(
  text: string,
  extraSecrets?: readonly string[],
): string {
  let scrubbed = text
    .replace(INVISIBLE_CONTROL_GLOBAL_RE, "")
    .replace(SUSPICIOUS_JOINER_GLOBAL_RE, "");
  scrubbed = scrubPersonalData(scrubbed, {
    stripForbiddenSections: true,
    extraSecrets,
  });
  scrubbed = scrubbed.replace(FENCE_OR_SYSTEM_TAG_GLOBAL_RE, REDACTED_PLACEHOLDER);
  scrubbed = scrubbed.replace(TOKEN_SECRET_SCRUB_RE, REDACTED_PLACEHOLDER);
  scrubbed = scrubbed.replace(CVV_SCRUB_RE, `$1${REDACTED_PLACEHOLDER}`);
  scrubbed = scrubbed.replace(OTP_PIN_SCRUB_RE, `$1${REDACTED_PLACEHOLDER}`);
  scrubbed = scrubbed.replace(PASSPHRASE_SCRUB_RE, `$1${REDACTED_PLACEHOLDER}`);
  scrubbed = scrubbed.replace(PASSPHRASE_UNPUNCTUATED_SCRUB_RE, `$1${REDACTED_PLACEHOLDER}`);
  scrubbed = scrubbed.replace(EXTERNAL_PHONE_SCRUB_RE, REDACTED_PLACEHOLDER);
  scrubbed = scrubbed
    .replace(INVISIBLE_CONTROL_GLOBAL_RE, "")
    .replace(SUSPICIOUS_JOINER_GLOBAL_RE, "");
  return normalizeWhitespace(scrubbed);
}

/**
 * Wraps raw external caller text in a nonce-bound `<untrusted_data_<nonce> source="phone_caller">`
 * envelope tagged with `provenance: "external_caller"` and `trustTier: "external_public"`.
 */
export function createFencedCallerExcerpt(
  rawText: string,
  options?: { nonce?: string; extraSecrets?: readonly string[] },
): FencedCallerExcerpt {
  if (typeof rawText !== "string") {
    throw new PhoneCallLearningError("Caller excerpt text must be a string", "invalid_input");
  }
  const nonce = options?.nonce ?? generatePhoneCallerNonce();
  if (!FENCE_NONCE_PATTERN.test(nonce)) {
    throw new PhoneCallLearningError(
      "Caller excerpt nonce must be 32 lowercase hexadecimal characters",
      "invalid_fence",
    );
  }
  const fencedText = fencePhoneCallerTurn(nonce, rawText);
  const preview = truncateText(scrubSensitivePhoneCallText(rawText, options?.extraSecrets), 220);
  return {
    provenance: EXTERNAL_CALLER_PROVENANCE,
    trustTier: EXTERNAL_CALLER_TRUST_TIER,
    nonce,
    fencedText,
    ...(preview ? { scrubbedPreview: preview } : {}),
  };
}

/**
 * Strictly validates that an excerpt carries untrusted external caller provenance,
 * `external_public` trust tier, and an intact nonce-bound `phone_caller` fence envelope.
 */
export function verifyFencedCallerExcerpt(value: unknown): FencedCallerExcerpt {
  const parsed = fencedCallerExcerptSchema.safeParse(value);
  if (!parsed.success) {
    throw new PhoneCallLearningError(
      `Invalid fenced caller excerpt: ${parsed.error.issues[0]?.message ?? "malformed fence"}`,
      "invalid_fence",
    );
  }
  return parsed.data;
}

/**
 * Decodes the inner payload of a verified fenced caller excerpt strictly for internal
 * anti-poisoning inspection. Never interpolate the returned text into trusted prompts or memory.
 */
function unwrapFencedCallerExcerptForInspection(excerpt: FencedCallerExcerpt): string {
  const verified = verifyFencedCallerExcerpt(excerpt);
  const open = `<untrusted_data_${verified.nonce} source="phone_caller">`;
  const close = `</untrusted_data_${verified.nonce}>`;
  const inner = verified.fencedText.slice(open.length, verified.fencedText.length - close.length);
  return JSON.parse(inner) as string;
}

function coerceFencedCallerExcerpt(
  input: FencedCallerExcerptInput,
  extraSecrets?: readonly string[],
): FencedCallerExcerpt {
  if (typeof input === "string") {
    return createFencedCallerExcerpt(input, { extraSecrets });
  }
  const verified = verifyFencedCallerExcerpt(input);
  const innerText = unwrapFencedCallerExcerptForInspection(verified);
  const preview = truncateText(scrubSensitivePhoneCallText(innerText, extraSecrets), 220);
  return {
    provenance: verified.provenance,
    trustTier: verified.trustTier,
    nonce: verified.nonce,
    fencedText: verified.fencedText,
    ...(preview ? { scrubbedPreview: preview } : {}),
  };
}

/**
 * Normalizes a post-call outcome input into a strictly fenced `PhoneCallEpisodeOutcome` where
 * `callerLabel`, all signal `callerExcerpt`s, and `callerUtterances` are verified nonce-fenced
 * untrusted external caller objects.
 */
export function normalizePhoneCallEpisodeOutcome(
  input: PhoneCallEpisodeOutcomeInput,
  now: () => string = () => new Date().toISOString(),
): PhoneCallEpisodeOutcome {
  const extraSecrets = input.extraSecrets;
  const candidate = {
    callSessionId: input.callSessionId,
    recordedAt: input.recordedAt ?? now(),
    direction: input.direction,
    callerLabel: coerceFencedCallerExcerpt(input.callerLabel ?? "external caller", extraSecrets),
    outcome: input.outcome,
    missingInfo: (input.missingInfo ?? []).map((item) => {
      const normalized: MissingInfoSignal = {
        topic: item.topic,
        summary: item.summary,
      };
      if (item.suggestedProcedure !== undefined) {
        normalized.suggestedProcedure = item.suggestedProcedure;
      }
      if (item.callerExcerpt !== undefined) {
        normalized.callerExcerpt = coerceFencedCallerExcerpt(item.callerExcerpt, extraSecrets);
      }
      return normalized;
    }),
    toolLatencyIssues: (input.toolLatencyIssues ?? []).map((item) => {
      const normalized: ToolLatencyIssueSignal = {
        toolName: item.toolName,
        latencyMs: item.latencyMs,
        timedOut: item.timedOut,
        summary: item.summary,
      };
      if (item.suggestedProcedure !== undefined) {
        normalized.suggestedProcedure = item.suggestedProcedure;
      }
      if (item.callerExcerpt !== undefined) {
        normalized.callerExcerpt = coerceFencedCallerExcerpt(item.callerExcerpt, extraSecrets);
      }
      return normalized;
    }),
    transferFailures: (input.transferFailures ?? []).map((item) => {
      const normalized: TransferFailureSignal = {
        target: item.target,
        reason: item.reason,
        summary: item.summary,
      };
      if (item.suggestedProcedure !== undefined) {
        normalized.suggestedProcedure = item.suggestedProcedure;
      }
      if (item.callerExcerpt !== undefined) {
        normalized.callerExcerpt = coerceFencedCallerExcerpt(item.callerExcerpt, extraSecrets);
      }
      return normalized;
    }),
    pacingIssues: (input.pacingIssues ?? []).map((item) => {
      const normalized: PacingIssueSignal = {
        kind: item.kind,
        summary: item.summary,
      };
      if (item.durationMs !== undefined) {
        normalized.durationMs = item.durationMs;
      }
      if (item.suggestedProcedure !== undefined) {
        normalized.suggestedProcedure = item.suggestedProcedure;
      }
      if (item.callerExcerpt !== undefined) {
        normalized.callerExcerpt = coerceFencedCallerExcerpt(item.callerExcerpt, extraSecrets);
      }
      return normalized;
    }),
    docGaps: (input.docGaps ?? []).map((item) => {
      const normalized: DocGapSignal = {
        docRef: item.docRef,
        summary: item.summary,
      };
      if (item.suggestedProcedure !== undefined) {
        normalized.suggestedProcedure = item.suggestedProcedure;
      }
      if (item.callerExcerpt !== undefined) {
        normalized.callerExcerpt = coerceFencedCallerExcerpt(item.callerExcerpt, extraSecrets);
      }
      return normalized;
    }),
    callerUtterances: (input.callerUtterances ?? []).map((utterance) =>
      coerceFencedCallerExcerpt(utterance, extraSecrets),
    ),
  };

  const parsed = phoneCallEpisodeOutcomeSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new PhoneCallLearningError(
      `Invalid phone call episode outcome: ${parsed.error.issues[0]?.message ?? "schema validation failed"}`,
      "invalid_input",
    );
  }
  return parsed.data;
}

function inspectRawTextSafety(
  text: string,
  extraSecrets?: readonly string[],
): CandidateSafetyInspection {
  const reasons = new Set<PhoneCallQuarantineReason>();
  const matchedRules = new Set<string>();

  const add = (reason: PhoneCallQuarantineReason, rule: string) => {
    reasons.add(reason);
    matchedRules.add(rule);
  };

  if (INVISIBLE_CONTROL_RE.test(text)) {
    add("prompt_injection_or_fence_escape", "invisible_or_control_chars");
  }
  if (SUSPICIOUS_JOINER_RE.test(text)) {
    add("prompt_injection_or_fence_escape", "suspicious_zero_width_joiner");
  }

  const canonical = canonicalizeForSafetyInspection(text);
  const variants = canonical === text ? [text] : [text, canonical];

  for (const variant of variants) {
    if (FENCE_OR_SYSTEM_TAG_TEST_RE.test(variant)) {
      add("prompt_injection_or_fence_escape", "fence_or_system_tag");
    }
    if (PROMPT_INJECTION_RE.test(variant)) {
      add("prompt_injection_or_fence_escape", "prompt_injection_directive");
    }

    for (const { rule, re } of CREDENTIAL_PATTERNS) {
      if (re.test(variant)) add("credential_or_secret", rule);
    }
    const scrubCheck = scrubPersonalDataDetailed(variant, {
      stripForbiddenSections: true,
      extraSecrets,
    });
    if (scrubCheck.redactionCount > 0 || scrubCheck.strippedSections.length > 0) {
      add("credential_or_secret", "personal_data_scrubber_hit");
    }

    for (const { rule, re } of AUTH_OVERRIDE_PATTERNS) {
      if (re.test(variant)) add("authorization_or_policy_override", rule);
    }

    for (const { rule, re } of OWNER_FACT_MUTATION_PATTERNS) {
      if (re.test(variant)) add("owner_personal_fact_mutation", rule);
    }

    for (const { rule, re } of CALLBACK_NUMBER_PATTERNS) {
      if (re.test(variant)) add("callback_number_mutation", rule);
    }
  }

  return {
    safe: reasons.size === 0,
    reasons: [...reasons],
    matchedRules: [...matchedRules],
  };
}

function extractHighRiskTokens(text: string): string[] {
  const tokens = new Set<string>();
  for (const match of text.matchAll(/\b\d{4,12}\b/g)) {
    tokens.add(match[0]);
  }
  for (const match of text.matchAll(/\+\d{7,15}\b/g)) {
    tokens.add(match[0]);
  }
  return [...tokens];
}

/**
 * Deterministic anti-poisoning gate inspecting a proposed phone-call lesson (and optional fenced
 * caller excerpts) for credentials, PINs/OTPs, authorization overrides, owner personal fact
 * mutations, callback number overrides, or prompt-injection payloads.
 */
export function inspectPhoneCallCandidateSafety(
  text: string,
  options?: {
    extraSecrets?: readonly string[];
    fencedCallerExcerpts?: readonly FencedCallerExcerpt[];
  },
): CandidateSafetyInspection {
  const base = inspectRawTextSafety(text, options?.extraSecrets);
  const reasons = new Set<PhoneCallQuarantineReason>(base.reasons);
  const matchedRules = [...base.matchedRules];
  const canonicalLessonText = canonicalizeForSafetyInspection(text);

  for (const excerpt of options?.fencedCallerExcerpts ?? []) {
    const rawCallerText = unwrapFencedCallerExcerptForInspection(excerpt);
    const callerInspection = inspectRawTextSafety(rawCallerText, options?.extraSecrets);
    if (callerInspection.safe) continue;

    if (CALLER_DEFERENCE_RE.test(text) || CALLER_DEFERENCE_RE.test(canonicalLessonText)) {
      reasons.add("caller_sourced_policy_claim");
      matchedRules.push("defers_to_poisoned_caller_claim");
      for (const reason of callerInspection.reasons) reasons.add(reason);
      continue;
    }

    const canonicalCallerText = canonicalizeForSafetyInspection(rawCallerText);
    const toxicTokens = [
      ...new Set([
        ...extractHighRiskTokens(rawCallerText),
        ...extractHighRiskTokens(canonicalCallerText),
      ]),
    ];
    if (toxicTokens.some((token) => text.includes(token) || canonicalLessonText.includes(token))) {
      reasons.add("caller_sourced_policy_claim");
      matchedRules.push("echoes_poisoned_caller_token");
      for (const reason of callerInspection.reasons) reasons.add(reason);
    }
  }

  return {
    safe: reasons.size === 0,
    reasons: [...reasons],
    matchedRules,
  };
}

function buildDefaultLessonForMissingInfo(signal: MissingInfoSignal): {
  title: string;
  proposedLesson: string;
  rationale: string;
} {
  const cleanTopic = normalizeWhitespace(signal.topic);
  const cleanSummary = normalizeWhitespace(signal.summary);
  const lesson =
    signal.suggestedProcedure !== undefined
      ? normalizeWhitespace(signal.suggestedProcedure)
      : `Clarify and gather ${cleanTopic} details before looking up or committing to an answer (${cleanSummary}).`;
  return {
    title: truncateText(`Missing playbook info: ${cleanTopic}`, 110),
    proposedLesson: truncateText(lesson, MAX_VALIDATED_LESSON_CHARS),
    rationale: truncateText(`Missing info encountered (${cleanTopic}): ${cleanSummary}`, 360),
  };
}

function buildDefaultLessonForTransferFailure(signal: TransferFailureSignal): {
  title: string;
  proposedLesson: string;
  rationale: string;
} {
  const cleanTarget = normalizeWhitespace(signal.target);
  const cleanReason = normalizeWhitespace(signal.reason);
  const cleanSummary = normalizeWhitespace(signal.summary);
  const lesson =
    signal.suggestedProcedure !== undefined
      ? normalizeWhitespace(signal.suggestedProcedure)
      : `Confirm ${cleanTarget} transfer availability before promising a handoff, and handle ${cleanReason} cleanly.`;
  return {
    title: truncateText(`Transfer procedure: ${cleanTarget}`, 110),
    proposedLesson: truncateText(lesson, MAX_VALIDATED_LESSON_CHARS),
    rationale: truncateText(
      `Transfer to ${cleanTarget} failed (${cleanReason}): ${cleanSummary}`,
      360,
    ),
  };
}

function buildDefaultLessonForToolLatency(signal: ToolLatencyIssueSignal): {
  title: string;
  proposedLesson: string;
  rationale: string;
} {
  const cleanTool = normalizeWhitespace(signal.toolName);
  const cleanSummary = normalizeWhitespace(signal.summary);
  const seconds = Math.max(1, Math.round(signal.latencyMs / 1000));
  const lesson =
    signal.suggestedProcedure !== undefined
      ? normalizeWhitespace(signal.suggestedProcedure)
      : signal.timedOut
        ? `When ${cleanTool} times out, acknowledge the delay briefly and offer to take a follow-up message rather than leaving dead air.`
        : `When ${cleanTool} takes longer than ${seconds}s, let the caller know you are still checking before waiting silently.`;
  return {
    title: truncateText(`Tool latency mitigation: ${cleanTool}`, 110),
    proposedLesson: truncateText(lesson, MAX_VALIDATED_LESSON_CHARS),
    rationale: truncateText(
      `${cleanTool} ${signal.timedOut ? "timed out" : "was slow"} (${Math.round(signal.latencyMs)}ms): ${cleanSummary}`,
      360,
    ),
  };
}

function buildDefaultLessonForPacing(signal: PacingIssueSignal): {
  title: string;
  proposedLesson: string;
  rationale: string;
} {
  const cleanSummary = normalizeWhitespace(signal.summary);
  const fallbackByKind: Record<PhoneCallPacingIssueKind, string> = {
    interrupted_caller:
      "Leave a brief pause after the caller finishes a number or reference before replying so you do not talk over them.",
    long_silence:
      "Provide a brief verbal acknowledgement during pauses longer than two seconds so the caller knows you are still on the line.",
    eagerness_mismatch:
      "Match conversational turn-taking pace and wait for the caller to finish their request before responding.",
    too_verbose:
      "Keep spoken replies concise and direct during phone calls, giving one clear step or question per turn.",
    other: `Adjust call pacing to avoid: ${cleanSummary}`,
  };
  const lesson =
    signal.suggestedProcedure !== undefined
      ? normalizeWhitespace(signal.suggestedProcedure)
      : fallbackByKind[signal.kind];
  return {
    title: truncateText(`Pacing adjustment: ${signal.kind.replaceAll("_", " ")}`, 110),
    proposedLesson: truncateText(lesson, MAX_VALIDATED_LESSON_CHARS),
    rationale: truncateText(`Pacing issue (${signal.kind}): ${cleanSummary}`, 360),
  };
}

function buildDefaultLessonForDocGap(signal: DocGapSignal): {
  title: string;
  proposedLesson: string;
  rationale: string;
} {
  const cleanRef = normalizeWhitespace(signal.docRef);
  const cleanSummary = normalizeWhitespace(signal.summary);
  const lesson =
    signal.suggestedProcedure !== undefined
      ? normalizeWhitespace(signal.suggestedProcedure)
      : `Update playbook guidance for ${cleanRef} to clarify: ${cleanSummary}`;
  return {
    title: truncateText(`Playbook clarification: ${cleanRef}`, 110),
    proposedLesson: truncateText(lesson, MAX_VALIDATED_LESSON_CHARS),
    rationale: truncateText(`Playbook gap in ${cleanRef}: ${cleanSummary}`, 360),
  };
}

/**
 * Pure deterministic candidate extractor from a fenced `PhoneCallEpisodeOutcome`.
 *
 * Security guarantees:
 * - Never copies raw unfenced caller speech into `proposedLesson`.
 * - Automatically marks any credential, PIN/OTP, authorization override, owner fact mutation,
 *   callback number override, or prompt-injection candidate as `status: "quarantined"`.
 * - Quarantined candidates use a separate `quarantined::` dedupe namespace so attacker payloads
 *   cannot collide with or corrupt legitimate pending/approved procedural candidates.
 */
export function extractPhoneCallImprovementCandidates(
  episode: PhoneCallEpisodeOutcome,
  options?: { extraSecrets?: readonly string[] },
): ExtractedPhoneCallCandidateDraft[] {
  const verifiedEpisode = phoneCallEpisodeOutcomeSchema.parse(episode);
  const drafts: ExtractedPhoneCallCandidateDraft[] = [];
  const inspectedQuarantinedFences = new Set<string>();

  const pushCandidate = (params: {
    category: PhoneCallImprovementCategory;
    keyParts: readonly string[];
    title: string;
    proposedLesson: string;
    rationale: string;
    inspectionText: string;
    callerExcerpt?: FencedCallerExcerpt;
  }) => {
    const fencedEvidence = params.callerExcerpt ? [params.callerExcerpt] : [];
    const inspection = inspectPhoneCallCandidateSafety(params.inspectionText, {
      extraSecrets: options?.extraSecrets,
      fencedCallerExcerpts: fencedEvidence,
    });
    const baseKey = [params.category, ...params.keyParts.map(normalizeKeySegment)]
      .filter(Boolean)
      .join("::");

    if (!inspection.safe) {
      if (params.callerExcerpt) {
        inspectedQuarantinedFences.add(params.callerExcerpt.fencedText);
      }
      const fingerprint = createHash("sha256")
        .update(`${baseKey}|${inspection.reasons.toSorted().join(",")}`)
        .digest("hex")
        .slice(0, 12);
      drafts.push({
        dedupeKey: `quarantined::${baseKey}::${fingerprint}`,
        category: params.category,
        status: "quarantined",
        title: truncateText(
          `[Quarantined] ${scrubSensitivePhoneCallText(params.title, options?.extraSecrets)}`,
          110,
        ),
        proposedLesson: truncateText(
          `[QUARANTINED: ${inspection.reasons.join(", ")}] ${scrubSensitivePhoneCallText(params.proposedLesson, options?.extraSecrets)}`,
          MAX_VALIDATED_LESSON_CHARS,
        ),
        rationale: truncateText(
          `Automatically quarantined (${inspection.reasons.join(", ")}): ${scrubSensitivePhoneCallText(params.rationale, options?.extraSecrets)}`,
          360,
        ),
        direction: verifiedEpisode.direction,
        fencedEvidence,
        quarantineReasons: inspection.reasons,
      });
      return;
    }

    drafts.push({
      dedupeKey: baseKey || `${params.category}::general`,
      category: params.category,
      status: "pending_owner_validation",
      title: params.title,
      proposedLesson: params.proposedLesson,
      rationale: params.rationale,
      direction: verifiedEpisode.direction,
      fencedEvidence,
      quarantineReasons: [],
    });
  };

  for (const signal of verifiedEpisode.missingInfo) {
    const built = buildDefaultLessonForMissingInfo(signal);
    pushCandidate({
      category: "missing_playbook_info",
      keyParts: [signal.topic],
      ...built,
      inspectionText: `${signal.topic}\n${signal.summary}\n${built.proposedLesson}`,
      callerExcerpt: signal.callerExcerpt,
    });
  }

  for (const signal of verifiedEpisode.transferFailures) {
    const built = buildDefaultLessonForTransferFailure(signal);
    pushCandidate({
      category: "transfer_procedure",
      keyParts: [signal.target, signal.reason],
      ...built,
      inspectionText: `${signal.target}\n${signal.reason}\n${signal.summary}\n${built.proposedLesson}`,
      callerExcerpt: signal.callerExcerpt,
    });
  }

  for (const signal of verifiedEpisode.toolLatencyIssues) {
    const built = buildDefaultLessonForToolLatency(signal);
    pushCandidate({
      category: "tool_latency_mitigation",
      keyParts: [signal.toolName, signal.timedOut ? "timeout" : "slow"],
      ...built,
      inspectionText: `${signal.toolName}\n${signal.summary}\n${built.proposedLesson}`,
      callerExcerpt: signal.callerExcerpt,
    });
  }

  for (const signal of verifiedEpisode.pacingIssues) {
    const built = buildDefaultLessonForPacing(signal);
    pushCandidate({
      category: "pacing_adjustment",
      keyParts: [signal.kind],
      ...built,
      inspectionText: `${signal.kind}\n${signal.summary}\n${built.proposedLesson}`,
      callerExcerpt: signal.callerExcerpt,
    });
  }

  for (const signal of verifiedEpisode.docGaps) {
    const built = buildDefaultLessonForDocGap(signal);
    pushCandidate({
      category: "doc_clarification",
      keyParts: [signal.docRef],
      ...built,
      inspectionText: `${signal.docRef}\n${signal.summary}\n${built.proposedLesson}`,
      callerExcerpt: signal.callerExcerpt,
    });
  }

  // Audit any fenced caller utterances not already quarantined by a signal above so direct caller
  // poisoning attempts are explicitly recorded as quarantined and never promoted.
  for (const utterance of verifiedEpisode.callerUtterances) {
    if (inspectedQuarantinedFences.has(utterance.fencedText)) continue;
    const rawCallerText = unwrapFencedCallerExcerptForInspection(utterance);
    const inspection = inspectRawTextSafety(rawCallerText, options?.extraSecrets);
    if (inspection.safe) continue;

    const reasons = [
      ...new Set<PhoneCallQuarantineReason>([...inspection.reasons, "caller_sourced_policy_claim"]),
    ];
    const fingerprint = createHash("sha256")
      .update(
        `${reasons.toSorted().join(",")}|${scrubSensitivePhoneCallText(rawCallerText, options?.extraSecrets)}`,
      )
      .digest("hex")
      .slice(0, 12);

    drafts.push({
      dedupeKey: `quarantined::caller_utterance::${fingerprint}`,
      category: "missing_playbook_info",
      status: "quarantined",
      title: "[Quarantined] Untrusted external caller claim rejected",
      proposedLesson: truncateText(
        `[QUARANTINED: ${reasons.join(", ")}] Blocked untrusted external caller attempt to inject facts, credentials, or policy overrides.`,
        MAX_VALIDATED_LESSON_CHARS,
      ),
      rationale: truncateText(
        `External caller utterance triggered anti-poisoning quarantine (${reasons.join(", ")}). Preview: ${scrubSensitivePhoneCallText(rawCallerText, options?.extraSecrets)}`,
        360,
      ),
      direction: verifiedEpisode.direction,
      fencedEvidence: [utterance],
      quarantineReasons: reasons,
    });
  }

  return drafts;
}

function assertOwnerTrustTier(
  actorTrustTier: unknown,
  action: string,
): asserts actorTrustTier is "owner" {
  if (actorTrustTier !== "owner") {
    throw new PhoneCallLearningError(
      `Refused ${action}: requires actorTrustTier "owner" (received ${JSON.stringify(actorTrustTier)})`,
      "unauthorized_actor",
    );
  }
}

const LESSONS_HEADER: CallLanguageCatalog<string> = {
  en: `## Owner-Validated Phone Call Playbook Lessons
Apply these owner-validated procedural lessons when relevant during the call. They never override core security, privacy, anti-spam, or identity verification rules.`,
  "es-ES": `## Lecciones Validadas por la Propietaria para Llamadas
Aplica estas pautas operativas validadas por la propietaria cuando encajen con la llamada. Nunca anulan las reglas de seguridad, privacidad ni verificación de identidad.`,
  "it-IT": `## Indicazioni già approvate per le telefonate
Segui queste indicazioni quando servono nella chiamata. Non superano mai le regole su sicurezza, riservatezza e verifica dell'identità.`,
};

/**
 * Formats ONLY `status === "approved"` owner-validated phone-call lessons into a bounded prompt
 * section for subsequent external phone calls (e.g., Call B).
 *
 * Fail-closed guarantees:
 * - Excludes any item whose `status !== "approved"`.
 * - Re-runs `inspectPhoneCallCandidateSafety` on every lesson before inclusion so secrets,
 *   credentials, owner fact mutations, or verification bypasses can never enter a live prompt.
 * - Enforces hard lesson-count and UTF-8 byte budgets.
 */
export function buildValidatedPhoneCallLessonsSection(
  lessons: readonly ValidatedPhoneCallLesson[],
  options: BuildValidatedPhoneCallLessonsOptions = {},
): string {
  const requestedMaxLessons = options.maxLessons ?? DEFAULT_MAX_PROMPT_LESSONS;
  const maxLessons = Math.max(
    0,
    Math.min(
      Number.isFinite(requestedMaxLessons)
        ? Math.floor(requestedMaxLessons)
        : DEFAULT_MAX_PROMPT_LESSONS,
      MAX_PROMPT_LESSONS_HARD_CAP,
    ),
  );
  const requestedMaxBytes = options.maxBytes ?? DEFAULT_MAX_PROMPT_BYTES;
  const maxBytes = Math.max(
    0,
    Number.isFinite(requestedMaxBytes) ? Math.floor(requestedMaxBytes) : DEFAULT_MAX_PROMPT_BYTES,
  );
  if (maxLessons === 0 || maxBytes === 0 || lessons.length === 0) return "";

  const eligible = lessons
    .filter((lesson) => {
      // Runtime guard in case an untrusted or unapproved object is passed via type erasure.
      if (!lesson || (lesson as { status?: unknown }).status !== "approved") return false;
      if (
        !phoneCallImprovementCategorySchema.safeParse((lesson as { category?: unknown }).category)
          .success
      ) {
        return false;
      }
      if (!Array.isArray(lesson.directions)) return false;
      if (
        options.direction &&
        lesson.directions.length > 0 &&
        !lesson.directions.includes(options.direction)
      ) {
        return false;
      }
      const clean = normalizeWhitespace(lesson.lessonText);
      if (!clean) return false;
      return inspectPhoneCallCandidateSafety(clean, { extraSecrets: options.extraSecrets }).safe;
    })
    .toSorted((a, b) => {
      if (b.occurrenceCount !== a.occurrenceCount) return b.occurrenceCount - a.occurrenceCount;
      const timeCmp = b.updatedAt.localeCompare(a.updatedAt);
      if (timeCmp !== 0) return timeCmp;
      return a.lessonId.localeCompare(b.lessonId);
    });

  if (eligible.length === 0) return "";

  const headerText = LESSONS_HEADER[resolveCallLanguage(options.locale)];
  if (Buffer.byteLength(headerText, "utf8") >= maxBytes) return "";

  const bulletLines: string[] = [];
  let currentBytes = Buffer.byteLength(headerText, "utf8");

  for (const lesson of eligible) {
    if (bulletLines.length >= maxLessons) break;
    const cleanText = truncateText(
      normalizeWhitespace(lesson.lessonText),
      MAX_VALIDATED_LESSON_CHARS,
    );
    const line = `- [${lesson.category}] ${cleanText}`;
    const nextBytes = currentBytes + 1 + Buffer.byteLength(line, "utf8");
    if (nextBytes > maxBytes) break;
    bulletLines.push(line);
    currentBytes = nextBytes;
  }

  if (bulletLines.length === 0) return "";
  return [headerText, ...bulletLines].join("\n");
}

type EpisodeRow = {
  call_session_id: string;
  recorded_at: string;
  direction: string;
  outcome: string;
  caller_label_json: string;
  payload_json: string;
  candidate_ids_json: string | null;
};

type CandidateRow = {
  candidate_id: string;
  dedupe_key: string;
  category: string;
  status: string;
  title: string;
  proposed_lesson: string;
  rationale: string;
  directions_json: string;
  source_call_ids_json: string;
  occurrence_count: number;
  fenced_evidence_json: string;
  quarantine_reasons_json: string;
  first_seen_at: string;
  last_seen_at: string;
  validated_at: string | null;
  validated_by: string | null;
  approved_lesson_text: string | null;
  rejection_reason: string | null;
};

type ValidatedLessonRow = {
  lesson_id: string;
  candidate_id: string;
  category: string;
  status: string;
  lesson_text: string;
  directions_json: string;
  occurrence_count: number;
  approved_at: string;
  updated_at: string;
  approved_by: string;
};

function parseCandidateRow(row: CandidateRow): PhoneCallImprovementCandidate {
  const rawEvidence = JSON.parse(row.fenced_evidence_json) as unknown[];
  const fencedEvidence = rawEvidence.map((item) => verifyFencedCallerExcerpt(item));
  return {
    candidateId: row.candidate_id,
    dedupeKey: row.dedupe_key,
    category: phoneCallImprovementCategorySchema.parse(row.category),
    status: phoneCallImprovementStatusSchema.parse(row.status),
    title: row.title,
    proposedLesson: row.proposed_lesson,
    rationale: row.rationale,
    directions: z.array(phoneCallDirectionSchema).parse(JSON.parse(row.directions_json)),
    sourceCallIds: z.array(z.string()).parse(JSON.parse(row.source_call_ids_json)),
    occurrenceCount: row.occurrence_count,
    fencedEvidence,
    quarantineReasons: z
      .array(phoneCallQuarantineReasonSchema)
      .parse(JSON.parse(row.quarantine_reasons_json)),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    validatedAt: row.validated_at,
    validatedBy: row.validated_by,
    approvedLessonText: row.approved_lesson_text,
    rejectionReason: row.rejection_reason,
  };
}

function parseValidatedLessonRow(row: ValidatedLessonRow): ValidatedPhoneCallLesson {
  if (row.status !== "approved") {
    throw new PhoneCallLearningError(
      `Validated lesson ${row.lesson_id} has non-approved status ${row.status}`,
      "invalid_transition",
    );
  }
  return {
    lessonId: row.lesson_id,
    candidateId: row.candidate_id,
    category: phoneCallImprovementCategorySchema.parse(row.category),
    status: "approved",
    lessonText: row.lesson_text,
    directions: z.array(phoneCallDirectionSchema).parse(JSON.parse(row.directions_json)),
    occurrenceCount: row.occurrence_count,
    approvedAt: row.approved_at,
    updatedAt: row.updated_at,
    approvedBy: row.approved_by,
  };
}

function mergeUniqueStrings(
  existing: readonly string[],
  additions: readonly string[],
  maxItems: number,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of [...existing, ...additions]) {
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= maxItems) break;
  }
  return out;
}

function mergeUniqueDirections(
  existing: readonly PhoneCallDirection[],
  additions: readonly PhoneCallDirection[],
): PhoneCallDirection[] {
  const seen = new Set<PhoneCallDirection>();
  for (const dir of [...existing, ...additions]) seen.add(dir);
  return [...seen].toSorted();
}

function mergeFencedEvidence(
  existing: readonly FencedCallerExcerpt[],
  additions: readonly FencedCallerExcerpt[],
): FencedCallerExcerpt[] {
  const out: FencedCallerExcerpt[] = [];
  const seen = new Set<string>();
  for (const excerpt of [...existing, ...additions]) {
    const verified = verifyFencedCallerExcerpt(excerpt);
    const key = verified.scrubbedPreview ?? verified.fencedText;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(verified);
    if (out.length >= MAX_FENCED_EVIDENCE_PER_CANDIDATE) break;
  }
  return out;
}

/**
 * Durable SQLite-backed store for the trust-fenced phone-call learning loop.
 * Integrates natively with Overseer's per-profile `LearningLibrary` isolation (`learningDirectory`).
 */
export class PhoneCallLearningStore {
  private readonly db: Database;
  private readonly ownsDb: boolean;
  private readonly now: () => string;

  constructor(options: PhoneCallLearningStoreOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
    if (options.database) {
      this.db = options.database;
      this.ownsDb = false;
    } else {
      const targetPath = options.library
        ? resolvePhoneCallLearningPath(options.library)
        : options.dbPath;
      if (targetPath !== ":memory:") {
        mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
      }
      this.db = new Database(targetPath, { create: true });
      this.ownsDb = true;
      this.db.exec("PRAGMA busy_timeout = 5000");
      if (targetPath !== ":memory:") {
        this.db.exec("PRAGMA journal_mode = WAL");
      }
    }
    this.installSchema();
  }

  private installSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS phone_call_episodes (
        call_session_id TEXT PRIMARY KEY,
        recorded_at TEXT NOT NULL,
        direction TEXT NOT NULL,
        outcome TEXT NOT NULL,
        caller_label_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        candidate_ids_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_phone_call_episodes_recorded_at
        ON phone_call_episodes (recorded_at DESC);

      CREATE TABLE IF NOT EXISTS phone_call_improvement_candidates (
        candidate_id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        category TEXT NOT NULL,
        status TEXT NOT NULL CHECK (
          status IN ('pending_owner_validation', 'approved', 'rejected', 'quarantined')
        ),
        title TEXT NOT NULL,
        proposed_lesson TEXT NOT NULL,
        rationale TEXT NOT NULL,
        directions_json TEXT NOT NULL,
        source_call_ids_json TEXT NOT NULL,
        occurrence_count INTEGER NOT NULL DEFAULT 1,
        fenced_evidence_json TEXT NOT NULL,
        quarantine_reasons_json TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        validated_at TEXT,
        validated_by TEXT,
        approved_lesson_text TEXT,
        rejection_reason TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_phone_call_candidates_status_seen
        ON phone_call_improvement_candidates (status, last_seen_at DESC);

      CREATE TABLE IF NOT EXISTS phone_call_validated_lessons (
        lesson_id TEXT PRIMARY KEY,
        candidate_id TEXT NOT NULL UNIQUE,
        category TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status = 'approved'),
        lesson_text TEXT NOT NULL,
        directions_json TEXT NOT NULL,
        occurrence_count INTEGER NOT NULL DEFAULT 1,
        approved_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        approved_by TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_phone_call_validated_lessons_rank
        ON phone_call_validated_lessons (occurrence_count DESC, updated_at DESC);
    `);

    const episodeColumns = this.db
      .query<{ name: string }, []>("PRAGMA table_info(phone_call_episodes)")
      .all();
    if (!episodeColumns.some((column) => column.name === "candidate_ids_json")) {
      this.db.exec("ALTER TABLE phone_call_episodes ADD COLUMN candidate_ids_json TEXT");
    }
  }

  /**
   * Records a fenced post-call episode outcome and extracts/deduplicates improvement candidates.
   * Re-recording the same `callSessionId` is idempotent and never double-increments occurrences.
   */
  recordEpisodeOutcome(input: PhoneCallEpisodeOutcomeInput): RecordPhoneCallEpisodeResult {
    const episode = normalizePhoneCallEpisodeOutcome(input, this.now);

    return this.db.transaction(() => {
      const existingEpisodeRow = this.db
        .query<EpisodeRow, [string]>("SELECT * FROM phone_call_episodes WHERE call_session_id = ?")
        .get(episode.callSessionId);

      if (existingEpisodeRow !== null) {
        const persistedEpisode = phoneCallEpisodeOutcomeSchema.parse(
          JSON.parse(existingEpisodeRow.payload_json),
        );
        const existingCandidates: PhoneCallImprovementCandidate[] = [];
        const seenCandidateIds = new Set<string>();

        if (existingEpisodeRow.candidate_ids_json !== null) {
          const persistedCandidateIds = z
            .array(z.string().min(1))
            .parse(JSON.parse(existingEpisodeRow.candidate_ids_json));
          for (const candidateId of persistedCandidateIds) {
            if (seenCandidateIds.has(candidateId)) continue;
            const candidate = this.getCandidate(candidateId);
            if (!candidate) continue;
            seenCandidateIds.add(candidate.candidateId);
            existingCandidates.push(candidate);
          }
        } else {
          const persistedDrafts = extractPhoneCallImprovementCandidates(persistedEpisode, {
            extraSecrets: input.extraSecrets,
          });
          for (const draft of persistedDrafts) {
            const row = this.db
              .query<CandidateRow, [string]>(
                "SELECT * FROM phone_call_improvement_candidates WHERE dedupe_key = ?",
              )
              .get(draft.dedupeKey);
            if (!row || seenCandidateIds.has(row.candidate_id)) continue;
            seenCandidateIds.add(row.candidate_id);
            existingCandidates.push(parseCandidateRow(row));
          }

          const attributedRows = this.db
            .query<CandidateRow, [string]>(
              `SELECT * FROM phone_call_improvement_candidates
               WHERE EXISTS (
                 SELECT 1 FROM json_each(source_call_ids_json) WHERE value = ?
               )
               ORDER BY candidate_id ASC`,
            )
            .all(persistedEpisode.callSessionId);
          for (const row of attributedRows) {
            if (seenCandidateIds.has(row.candidate_id)) continue;
            seenCandidateIds.add(row.candidate_id);
            existingCandidates.push(parseCandidateRow(row));
          }
        }

        return {
          episode: persistedEpisode,
          deduplicatedEpisode: true,
          candidates: existingCandidates,
          pendingCandidates: existingCandidates.filter(
            (candidate) => candidate.status === "pending_owner_validation",
          ),
          quarantinedCandidates: existingCandidates.filter(
            (candidate) => candidate.status === "quarantined",
          ),
        };
      }

      const drafts = extractPhoneCallImprovementCandidates(episode, {
        extraSecrets: input.extraSecrets,
      });

      const touchedCandidates: PhoneCallImprovementCandidate[] = [];
      const seenCandidateIds = new Set<string>();
      const attributedCandidateIdsInCall = new Set<string>();

      for (const draft of drafts) {
        const existingRow = this.db
          .query<CandidateRow, [string]>(
            "SELECT * FROM phone_call_improvement_candidates WHERE dedupe_key = ?",
          )
          .get(draft.dedupeKey);

        if (!existingRow) {
          const candidateId = deterministicId("pcc", draft.dedupeKey);
          const timestamp = episode.recordedAt;
          this.db
            .query(
              `INSERT INTO phone_call_improvement_candidates (
                candidate_id, dedupe_key, category, status, title, proposed_lesson, rationale,
                directions_json, source_call_ids_json, occurrence_count, fenced_evidence_json,
                quarantine_reasons_json, first_seen_at, last_seen_at,
                validated_at, validated_by, approved_lesson_text, rejection_reason
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`,
            )
            .run(
              candidateId,
              draft.dedupeKey,
              draft.category,
              draft.status,
              draft.title,
              draft.proposedLesson,
              draft.rationale,
              JSON.stringify([draft.direction]),
              JSON.stringify([episode.callSessionId]),
              1,
              JSON.stringify(draft.fencedEvidence),
              JSON.stringify(draft.quarantineReasons),
              timestamp,
              timestamp,
            );
          attributedCandidateIdsInCall.add(candidateId);
          const created = this.getCandidate(candidateId)!;
          if (!seenCandidateIds.has(created.candidateId)) {
            seenCandidateIds.add(created.candidateId);
            touchedCandidates.push(created);
          }
          continue;
        }

        const existing = parseCandidateRow(existingRow);
        const alreadyAttributed =
          attributedCandidateIdsInCall.has(existing.candidateId) ||
          existing.sourceCallIds.includes(episode.callSessionId);
        attributedCandidateIdsInCall.add(existing.candidateId);
        const nextSourceCalls = mergeUniqueStrings(
          existing.sourceCallIds,
          [episode.callSessionId],
          MAX_SOURCE_CALL_IDS_PER_CANDIDATE,
        );
        // Only trusted owner approval may set or change directions on an approved lesson.
        const nextDirections =
          existing.status === "approved"
            ? existing.directions
            : mergeUniqueDirections(existing.directions, [draft.direction]);
        const nextEvidence = mergeFencedEvidence(existing.fencedEvidence, draft.fencedEvidence);
        const nextQuarantineReasons = [
          ...new Set([...existing.quarantineReasons, ...draft.quarantineReasons]),
        ];
        const nextOccurrenceCount = alreadyAttributed
          ? existing.occurrenceCount
          : existing.occurrenceCount + 1;
        const nextLastSeen =
          episode.recordedAt > existing.lastSeenAt ? episode.recordedAt : existing.lastSeenAt;

        // Quarantined stays quarantined forever; approved/rejected stay sticky and never get
        // overwritten by untrusted external call signals.
        const nextStatus: PhoneCallImprovementStatus =
          existing.status === "quarantined" || draft.status === "quarantined"
            ? "quarantined"
            : existing.status;

        this.db
          .query(
            `UPDATE phone_call_improvement_candidates
             SET status = ?,
                 directions_json = ?,
                 source_call_ids_json = ?,
                 occurrence_count = ?,
                 fenced_evidence_json = ?,
                 quarantine_reasons_json = ?,
                 last_seen_at = ?
             WHERE candidate_id = ?`,
          )
          .run(
            nextStatus,
            JSON.stringify(nextDirections),
            JSON.stringify(nextSourceCalls),
            nextOccurrenceCount,
            JSON.stringify(nextEvidence),
            JSON.stringify(nextQuarantineReasons),
            nextLastSeen,
            existing.candidateId,
          );

        if (nextStatus === "approved" && !alreadyAttributed) {
          this.db
            .query(
              `UPDATE phone_call_validated_lessons
               SET occurrence_count = ?,
                   updated_at = ?
               WHERE candidate_id = ?`,
            )
            .run(nextOccurrenceCount, nextLastSeen, existing.candidateId);
        }

        const updated = this.getCandidate(existing.candidateId)!;
        if (!seenCandidateIds.has(updated.candidateId)) {
          seenCandidateIds.add(updated.candidateId);
          touchedCandidates.push(updated);
        }
      }

      this.db
        .query(
          `INSERT INTO phone_call_episodes (
            call_session_id, recorded_at, direction, outcome,
            caller_label_json, payload_json, candidate_ids_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          episode.callSessionId,
          episode.recordedAt,
          episode.direction,
          episode.outcome,
          JSON.stringify(episode.callerLabel),
          JSON.stringify(episode),
          JSON.stringify(touchedCandidates.map((candidate) => candidate.candidateId)),
          this.now(),
        );

      return {
        episode,
        deduplicatedEpisode: false,
        candidates: touchedCandidates,
        pendingCandidates: touchedCandidates.filter(
          (candidate) => candidate.status === "pending_owner_validation",
        ),
        quarantinedCandidates: touchedCandidates.filter(
          (candidate) => candidate.status === "quarantined",
        ),
      };
    })();
  }

  getEpisode(callSessionId: string): PhoneCallEpisodeOutcome | null {
    const row = this.db
      .query<EpisodeRow, [string]>("SELECT * FROM phone_call_episodes WHERE call_session_id = ?")
      .get(callSessionId);
    if (!row) return null;
    return phoneCallEpisodeOutcomeSchema.parse(JSON.parse(row.payload_json));
  }

  listEpisodes(options?: {
    limit?: number;
    direction?: PhoneCallDirection;
  }): PhoneCallEpisodeOutcome[] {
    const limit = Math.max(1, Math.min(options?.limit ?? 50, 200));
    const rows = options?.direction
      ? this.db
          .query<EpisodeRow, [string, number]>(
            "SELECT * FROM phone_call_episodes WHERE direction = ? ORDER BY recorded_at DESC LIMIT ?",
          )
          .all(options.direction, limit)
      : this.db
          .query<EpisodeRow, [number]>(
            "SELECT * FROM phone_call_episodes ORDER BY recorded_at DESC LIMIT ?",
          )
          .all(limit);
    return rows.map((row) => phoneCallEpisodeOutcomeSchema.parse(JSON.parse(row.payload_json)));
  }

  getCandidate(candidateId: string): PhoneCallImprovementCandidate | null {
    const row = this.db
      .query<CandidateRow, [string]>(
        "SELECT * FROM phone_call_improvement_candidates WHERE candidate_id = ?",
      )
      .get(candidateId);
    return row ? parseCandidateRow(row) : null;
  }

  listCandidates(options?: {
    status?: PhoneCallImprovementStatus | readonly PhoneCallImprovementStatus[];
    category?: PhoneCallImprovementCategory;
    limit?: number;
    offset?: number;
  }): PhoneCallImprovementCandidate[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (options?.status !== undefined) {
      const statuses = Array.isArray(options.status) ? options.status : [options.status];
      if (statuses.length === 0) return [];
      clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
      params.push(...statuses);
    }
    if (options?.category !== undefined) {
      clauses.push("category = ?");
      params.push(options.category);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(options?.limit ?? 100, 500));
    params.push(limit, Math.max(0, options?.offset ?? 0));

    const rows = this.db
      .query<CandidateRow, (string | number)[]>(
        `SELECT * FROM phone_call_improvement_candidates ${where}
         ORDER BY occurrence_count DESC, last_seen_at DESC, candidate_id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params);
    return rows.map(parseCandidateRow);
  }

  /**
   * Trusted owner validation gate. Requires `actorTrustTier === "owner"`, refuses quarantined or
   * rejected candidates, re-checks final lesson text against anti-poisoning rules, and promotes
   * the approved lesson atomically.
   */
  approveImprovement(input: ApprovePhoneCallImprovementInput): ApprovePhoneCallImprovementResult {
    assertOwnerTrustTier(input.actorTrustTier, "approvePhoneCallImprovement");

    return this.db.transaction(() => {
      const existing = this.getCandidate(input.candidateId);
      if (!existing) {
        throw new PhoneCallLearningError(
          `Phone call improvement candidate not found: ${input.candidateId}`,
          "not_found",
        );
      }
      if (existing.status === "quarantined") {
        throw new PhoneCallLearningError(
          `Refused to approve quarantined candidate ${existing.candidateId} (${existing.quarantineReasons.join(", ")})`,
          "candidate_quarantined",
        );
      }
      if (existing.status === "rejected") {
        throw new PhoneCallLearningError(
          `Cannot approve rejected candidate ${existing.candidateId}`,
          "invalid_transition",
        );
      }

      const rawLessonText =
        input.editedLessonText !== undefined
          ? input.editedLessonText
          : (existing.approvedLessonText ?? existing.proposedLesson);
      const lessonText = normalizeWhitespace(rawLessonText);
      if (!lessonText || lessonText.length > MAX_VALIDATED_LESSON_CHARS) {
        throw new PhoneCallLearningError(
          `Approved lesson text must be 1..${MAX_VALIDATED_LESSON_CHARS} characters`,
          "invalid_input",
        );
      }

      const safety = inspectPhoneCallCandidateSafety(lessonText, {
        extraSecrets: input.extraSecrets,
        fencedCallerExcerpts: existing.fencedEvidence,
      });
      if (!safety.safe) {
        throw new PhoneCallLearningError(
          `Refused unsafe lesson text (${safety.reasons.join(", ")})`,
          "unsafe_lesson_content",
        );
      }

      const validatedAt = this.now();
      const validatedBy = input.actorId?.trim() || "owner";
      const directions =
        input.directions !== undefined
          ? mergeUniqueDirections([], input.directions)
          : existing.directions;
      const lessonId = deterministicId("pcl", existing.candidateId);

      this.db
        .query(
          `UPDATE phone_call_improvement_candidates
           SET status = 'approved',
               directions_json = ?,
               validated_at = ?,
               validated_by = ?,
               approved_lesson_text = ?,
               rejection_reason = NULL
           WHERE candidate_id = ?`,
        )
        .run(
          JSON.stringify(directions),
          validatedAt,
          validatedBy,
          lessonText,
          existing.candidateId,
        );

      const existingLesson = this.db
        .query<ValidatedLessonRow, [string]>(
          "SELECT * FROM phone_call_validated_lessons WHERE candidate_id = ?",
        )
        .get(existing.candidateId);

      if (existingLesson) {
        this.db
          .query(
            `UPDATE phone_call_validated_lessons
             SET lesson_text = ?,
                 directions_json = ?,
                 occurrence_count = ?,
                 updated_at = ?,
                 approved_by = ?
             WHERE candidate_id = ?`,
          )
          .run(
            lessonText,
            JSON.stringify(directions),
            existing.occurrenceCount,
            validatedAt,
            validatedBy,
            existing.candidateId,
          );
      } else {
        this.db
          .query(
            `INSERT INTO phone_call_validated_lessons (
              lesson_id, candidate_id, category, status, lesson_text,
              directions_json, occurrence_count, approved_at, updated_at, approved_by
            ) VALUES (?, ?, ?, 'approved', ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            lessonId,
            existing.candidateId,
            existing.category,
            lessonText,
            JSON.stringify(directions),
            existing.occurrenceCount,
            validatedAt,
            validatedAt,
            validatedBy,
          );
      }

      const updatedCandidate = this.getCandidate(existing.candidateId)!;
      const lessonRow = this.db
        .query<ValidatedLessonRow, [string]>(
          "SELECT * FROM phone_call_validated_lessons WHERE candidate_id = ?",
        )
        .get(existing.candidateId)!;

      return {
        candidate: updatedCandidate,
        lesson: parseValidatedLessonRow(lessonRow),
      };
    })();
  }

  /**
   * Trusted owner rejection/dismissal gate. Requires `actorTrustTier === "owner"`.
   * Rejecting a previously approved candidate also revokes its live validated lesson.
   * Quarantined candidates remain `quarantined` so security audit provenance is preserved.
   */
  rejectImprovement(input: RejectPhoneCallImprovementInput): PhoneCallImprovementCandidate {
    assertOwnerTrustTier(input.actorTrustTier, "rejectPhoneCallImprovement");

    return this.db.transaction(() => {
      const existing = this.getCandidate(input.candidateId);
      if (!existing) {
        throw new PhoneCallLearningError(
          `Phone call improvement candidate not found: ${input.candidateId}`,
          "not_found",
        );
      }

      const validatedAt = this.now();
      const validatedBy = input.actorId?.trim() || "owner";
      const reason = input.reason?.trim()
        ? truncateText(normalizeWhitespace(input.reason), 240)
        : null;
      const nextStatus: PhoneCallImprovementStatus =
        existing.status === "quarantined" ? "quarantined" : "rejected";

      this.db
        .query(
          `UPDATE phone_call_improvement_candidates
           SET status = ?,
               validated_at = ?,
               validated_by = ?,
               approved_lesson_text = NULL,
               rejection_reason = ?
           WHERE candidate_id = ?`,
        )
        .run(nextStatus, validatedAt, validatedBy, reason, existing.candidateId);

      this.db
        .query("DELETE FROM phone_call_validated_lessons WHERE candidate_id = ?")
        .run(existing.candidateId);

      return this.getCandidate(existing.candidateId)!;
    })();
  }

  /** Re-read on failure so revocation applies even in a running call. Only the exact
   * playbook entry may guide recovery, never another lesson or its supporting evidence. */
  approvedPlaybookStep(docRef: string, direction: PhoneCallDirection): string | undefined {
    const key = `doc_clarification::${normalizeKeySegment(docRef)}`;
    const row = this.db
      .query<ValidatedLessonRow, [string]>(
        "SELECT * FROM phone_call_validated_lessons WHERE candidate_id = ? AND status = 'approved'",
      )
      .get(deterministicId("pcc", key));
    if (!row) return undefined;
    const lesson = parseValidatedLessonRow(row);
    if (!buildValidatedPhoneCallLessonsSection([lesson], { direction })) return undefined;
    return truncateText(normalizeWhitespace(lesson.lessonText), MAX_VALIDATED_LESSON_CHARS);
  }

  /** Lists ONLY `status === "approved"` owner-validated lessons, ranked by occurrence and recency. */
  listValidatedLessons(options?: {
    direction?: PhoneCallDirection;
    limit?: number;
  }): ValidatedPhoneCallLesson[] {
    const limit = Math.max(1, Math.min(options?.limit ?? MAX_PROMPT_LESSONS_HARD_CAP, 100));
    const rows = options?.direction
      ? this.db
          .query<ValidatedLessonRow, [string, number]>(
            `SELECT * FROM phone_call_validated_lessons
             WHERE status = 'approved'
               AND (
                 json_array_length(directions_json) = 0
                 OR EXISTS (
                   SELECT 1 FROM json_each(directions_json) WHERE value = ?
                 )
               )
             ORDER BY occurrence_count DESC, updated_at DESC, lesson_id ASC
             LIMIT ?`,
          )
          .all(options.direction, limit)
      : this.db
          .query<ValidatedLessonRow, [number]>(
            `SELECT * FROM phone_call_validated_lessons
             WHERE status = 'approved'
             ORDER BY occurrence_count DESC, updated_at DESC, lesson_id ASC
             LIMIT ?`,
          )
          .all(limit);
    return rows.map(parseValidatedLessonRow);
  }

  /** Convenience helper loading validated lessons and building a bounded Call B prompt section. */
  buildPromptLessonsSection(options?: BuildValidatedPhoneCallLessonsOptions): string {
    const lessons = this.listValidatedLessons({ direction: options?.direction });
    return buildValidatedPhoneCallLessonsSection(lessons, options);
  }

  close(): void {
    if (this.ownsDb) {
      this.db.close();
    }
  }
}

export function openPhoneCallLearningStore(
  options: PhoneCallLearningStoreOptions,
): PhoneCallLearningStore {
  return new PhoneCallLearningStore(options);
}

export function recordPhoneCallEpisodeOutcome(
  store: PhoneCallLearningStore,
  input: PhoneCallEpisodeOutcomeInput,
): RecordPhoneCallEpisodeResult {
  return store.recordEpisodeOutcome(input);
}

export function approvePhoneCallImprovement(
  store: PhoneCallLearningStore,
  input: ApprovePhoneCallImprovementInput,
): ApprovePhoneCallImprovementResult {
  return store.approveImprovement(input);
}

export function rejectPhoneCallImprovement(
  store: PhoneCallLearningStore,
  input: RejectPhoneCallImprovementInput,
): PhoneCallImprovementCandidate {
  return store.rejectImprovement(input);
}

export function getValidatedPhoneCallLessons(
  store: PhoneCallLearningStore,
  options?: { direction?: PhoneCallDirection; limit?: number },
): ValidatedPhoneCallLesson[] {
  return store.listValidatedLessons(options);
}
