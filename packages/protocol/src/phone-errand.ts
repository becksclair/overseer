import { z } from "zod";
import { CALL_LANGUAGES } from "./locale.ts";
import { e164PhoneNumberSchema } from "./phone-line.ts";
import { provenanceRecordSchema } from "./provenance.ts";

const loneSurrogate = /\p{Surrogate}/u;

const boundedSafeString = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !loneSurrogate.test(value) && !value.includes("\0"));

export const PHONE_ERRAND_STATES = [
  "pending_dial",
  "dialing",
  "active",
  "awaiting_venue_callback",
  "awaiting_owner_input",
  "scheduled_retry",
  "confirmed",
  "partial",
  "declined",
  "uncertain",
  "unanswered",
  "cancelled",
  "failed",
] as const;

export const phoneErrandStateSchema = z.enum(PHONE_ERRAND_STATES);
export const PhoneErrandStateSchema = phoneErrandStateSchema;
export type PhoneErrandState = z.infer<typeof phoneErrandStateSchema>;

export const SPEAKER_ATTRIBUTED_FACT_FIELDS = [
  "confirmation_ref",
  "eta_or_time",
  "price",
  "terms",
  "date",
  "address",
  "part_number",
  "substitution",
  "callback_promise",
  "decline_reason",
] as const;

export const speakerAttributedFactFieldSchema = z.enum(SPEAKER_ATTRIBUTED_FACT_FIELDS);
export type SpeakerAttributedFactField = z.infer<typeof speakerAttributedFactFieldSchema>;

export const SPEAKER_ATTRIBUTED_SPEAKERS = ["venue", "assistant"] as const;
export const speakerAttributedSpeakerSchema = z.enum(SPEAKER_ATTRIBUTED_SPEAKERS);
export type SpeakerAttributedSpeaker = z.infer<typeof speakerAttributedSpeakerSchema>;

export const speakerAttributedFactSchema = z
  .object({
    field: speakerAttributedFactFieldSchema,
    value: boundedSafeString(400),
    speaker: speakerAttributedSpeakerSchema,
    turnIndex: z.number().int().nonnegative(),
    supersedesPrevious: z.boolean().optional(),
    acceptedByVenue: z.boolean(),
    acceptedByAssistant: z.boolean().optional(),
    provenance: provenanceRecordSchema,
  })
  .strict();

export const SpeakerAttributedFactSchema = speakerAttributedFactSchema;
export type SpeakerAttributedFact = z.infer<typeof speakerAttributedFactSchema>;

export const PHONE_ERRAND_OUTCOME_CLASSIFICATIONS = [
  "confirmed",
  "partial",
  "pending_callback",
  "uncertain",
  "declined",
  "unanswered",
  "escalated",
  "failed",
] as const;

export const phoneErrandOutcomeClassificationSchema = z.enum(PHONE_ERRAND_OUTCOME_CLASSIFICATIONS);
export const PhoneErrandOutcomeClassificationSchema = phoneErrandOutcomeClassificationSchema;
export type PhoneErrandOutcomeClassification = z.infer<
  typeof phoneErrandOutcomeClassificationSchema
>;

export const PHONE_ERRAND_EFFECT_TYPES = [
  "owner_chat_notify",
  "now_followup_open",
  "now_followup_close",
  "calendar_upsert",
  "hindsight_retain",
  "inbox_upsert",
  "retry_dial",
  "alternate_venue_dial",
  "commitment_commit",
] as const;

export const phoneErrandEffectTypeSchema = z.enum(PHONE_ERRAND_EFFECT_TYPES);
export type PhoneErrandEffectType = z.infer<typeof phoneErrandEffectTypeSchema>;

export const phoneErrandAlternateVenueSchema = z
  .object({
    venueName: boundedSafeString(200),
    phoneNumber: e164PhoneNumberSchema.optional(),
    priority: z.number().int().min(0).max(100).optional(),
  })
  .strict();
export type PhoneErrandAlternateVenue = z.infer<typeof phoneErrandAlternateVenueSchema>;

export const phoneErrandBusinessHoursWindowSchema = z
  .object({
    timezone: boundedSafeString(80).optional(),
    openMinuteOfDay: z.number().int().min(0).max(1_439),
    closeMinuteOfDay: z.number().int().min(1).max(1_440),
    daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
  })
  .strict()
  .refine(
    (window) => window.closeMinuteOfDay > window.openMinuteOfDay,
    "closeMinuteOfDay must be strictly greater than openMinuteOfDay",
  );
export type PhoneErrandBusinessHoursWindow = z.infer<typeof phoneErrandBusinessHoursWindowSchema>;

/** Commitments the owner can pre-authorize on an errand. */
export const PHONE_ERRAND_COMMITMENT_ACTIONS = ["purchase", "booking"] as const;

export const phoneErrandPolicySchema = z
  .object({
    permittedActions: z
      .array(z.enum(PHONE_ERRAND_COMMITMENT_ACTIONS))
      .max(PHONE_ERRAND_COMMITMENT_ACTIONS.length)
      .optional()
      .describe(
        "Commitments the owner authorized the caller to accept within these limits without asking again. A budget or a request for a price does not authorize one. Omit unless the owner authorized the action.",
      ),
    maxBudgetEur: z.number().finite().nonnegative().max(100_000).optional(),
    maxFeeEur: z.number().finite().nonnegative().max(10_000).optional(),
    allowSubstitutions: z.boolean().optional(),
    approvedSubstitutions: z.array(boundedSafeString(160)).max(24).optional(),
    allowAlternateVenues: z.boolean().optional(),
    alternateVenues: z.array(phoneErrandAlternateVenueSchema).max(8).optional(),
    standingPreferences: z.array(boundedSafeString(200)).max(24).optional(),
    businessHoursWindow: phoneErrandBusinessHoursWindowSchema.optional(),
    maxRetryAttempts: z.number().int().min(0).max(10).optional(),
    callbackDeadlineAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();

export const PhoneErrandPolicySchema = phoneErrandPolicySchema;
export type PhoneErrandPolicy = z.infer<typeof phoneErrandPolicySchema>;

export const phoneErrandAcceptedTermsSchema = z
  .object({
    confirmationReference: boundedSafeString(120).optional(),
    etaOrTime: boundedSafeString(160).optional(),
    date: boundedSafeString(120).optional(),
    price: boundedSafeString(80).optional(),
    terms: boundedSafeString(400).optional(),
    minimum: boundedSafeString(360).optional(),
    notice: boundedSafeString(360).optional(),
    address: boundedSafeString(240).optional(),
    partNumber: boundedSafeString(120).optional(),
    substitution: boundedSafeString(240).optional(),
    deliveryWindow: boundedSafeString(160).optional(),
    summary: boundedSafeString(600).optional(),
    facts: z.array(speakerAttributedFactSchema).max(64).optional(),
  })
  .strict();
export type PhoneErrandAcceptedTerms = z.infer<typeof phoneErrandAcceptedTermsSchema>;

/** Structured by the private owner-side operator. Never inferred from words in the brief. */
export const phoneErrandMandateSchema = z.strictObject({
  action: z.enum(["information", "transaction", "status"]),
  requested: z
    .array(
      z.enum([
        "price",
        "etaOrTime",
        "date",
        "confirmationReference",
        "partNumber",
        "notice",
        "minimum",
      ]),
    )
    .optional(),
  partySize: z.number().int().positive().safe().optional(),
  /** Codes to spell out, as they stand in the goal or the details. */
  codes: z.array(boundedSafeString(100)).max(100).optional(),
  officialBusiness: z.boolean().optional(),
  preferenceScope: z
    .enum([
      "Food, Dining & Delivery",
      "Repairs & Services",
      "Appointments & Clinics",
      "Couriers & Deliveries",
    ])
    .optional(),
  useUsual: z.boolean().optional(),
  searchReceipts: z.boolean().optional(),
  planItemId: boundedSafeString(128).optional(),
  dependsOn: z.array(boundedSafeString(128)).optional(),
});
export type PhoneErrandMandate = z.infer<typeof phoneErrandMandateSchema>;

/** Room for seven different days with split hours, plus special dates. */
export const PHONE_ERRAND_OPENING_HOURS_MAX_CHARS = 600;

const ownerReply = z.strictObject({
  answer: boundedSafeString(400),
  proposal: boundedSafeString(1_003).optional(),
});

/** Scrubbed operational brief persisted with an errand; zero secrets, passphrases, or raw audio. */
export const phoneErrandBriefSnapshotSchema = z
  .object({
    goal: boundedSafeString(600),
    venueName: boundedSafeString(200),
    phoneNumber: e164PhoneNumberSchema,
    targetLanguage: z.enum(CALL_LANGUAGES),
    personaId: z.enum(["marta-public", "kate-public", "renata-public"]),
    personaDisplayName: boundedSafeString(128),
    voice: boundedSafeString(64).nullable().optional(),
    orderOrDetails: boundedSafeString(1_000),
    theUsual: boundedSafeString(600).optional(),
    preferredTime: boundedSafeString(160).optional(),
    openingHours: boundedSafeString(PHONE_ERRAND_OPENING_HOURS_MAX_CHARS).optional(),
    venueAddress: boundedSafeString(240).optional(),
    officialBusiness: z.boolean(),
    clientNameForExternalParty: boundedSafeString(120),
    sourcesConsulted: z.array(boundedSafeString(40)).max(8).optional(),
    // Older entries can contain both a venue's proposal and the owner's answer.
    ownerInstructions: z
      .array(z.union([boundedSafeString(400), ownerReply]))
      .max(16)
      .optional(),
    rehearsal: z.literal(true).optional(),
    mandate: phoneErrandMandateSchema.optional(),
    planDigest: z.string().length(64).optional(),
    originatingGeneration: z.number().int().positive().optional(),
    /** The request of the owner that it was placed for. */
    originatingTaskId: boundedSafeString(160).optional(),
    checkStatusFirst: z.boolean().optional(),
    /** Why what the last call settled does not suit the owner. The next one is to have it changed. */
    toPutRight: boundedSafeString(600).optional(),
    /** What the calls so far may have left standing at the venue. `possible` includes unreviewed calls. */
    earlierCommitment: z.enum(["none", "possible", "made"]).optional(),
    pendingDialReason: z
      .enum([
        "initial_business_hours",
        "owner_resume",
        "alternate_venue",
        "missed_callback",
        "retry",
      ])
      .optional(),
  })
  .strict();
export type PhoneErrandBriefSnapshot = z.infer<typeof phoneErrandBriefSnapshotSchema>;

/** An errand itself keeps no audio. Each phone call has its own recording policy. */
export const phoneErrandRecordSchema = z
  .object({
    errandId: boundedSafeString(128),
    originatingSessionId: boundedSafeString(160),
    venueName: boundedSafeString(200),
    normalizedPhone: e164PhoneNumberSchema,
    alternatePhones: z.array(e164PhoneNumberSchema).max(16).default([]),
    goal: boundedSafeString(600),
    state: phoneErrandStateSchema,
    outcomeClassification: phoneErrandOutcomeClassificationSchema.nullable().optional(),
    brief: phoneErrandBriefSnapshotSchema.nullable().optional(),
    policy: phoneErrandPolicySchema.nullable().optional(),
    acceptedTerms: phoneErrandAcceptedTermsSchema.nullable().optional(),
    pendingQuestion: boundedSafeString(600).nullable().optional(),
    callbackExpectedUntil: z.iso.datetime({ offset: true }).nullable().optional(),
    callbackWindowText: boundedSafeString(200).nullable().optional(),
    nowFollowupId: boundedSafeString(128).nullable().optional(),
    nowFollowupSection: z
      .enum(["Needs review", "Assistant Tasks", "Waiting"])
      .nullable()
      .optional(),
    calendarEventId: boundedSafeString(200).nullable().optional(),
    commitmentLocked: z.boolean().default(false),
    retryCount: z.number().int().nonnegative().default(0),
    nextRetryAt: z.iso.datetime({ offset: true }).nullable().optional(),
    activePhoneSessionId: boundedSafeString(160).nullable().optional(),
    lastEscalationId: boundedSafeString(128).nullable().optional(),
    createdAt: z.iso.datetime({ offset: true }),
    updatedAt: z.iso.datetime({ offset: true }),
    completedAt: z.iso.datetime({ offset: true }).nullable().optional(),
    recordCalls: z.literal(false).default(false),
  })
  .strict();

export const PhoneErrandRecordSchema = phoneErrandRecordSchema;
export type PhoneErrandRecord = z.infer<typeof phoneErrandRecordSchema>;

export const phoneErrandAttemptSchema = z
  .object({
    attemptId: boundedSafeString(128),
    errandId: boundedSafeString(128),
    direction: z.enum(["inbound", "outbound"]),
    phoneSessionId: boundedSafeString(160).nullable().optional(),
    callerNumberNormalized: e164PhoneNumberSchema.nullable().optional(),
    matchConfidence: z
      .enum(["direct_outbound", "single_exact", "corroborated_tool", "corroborated_transcript"])
      .nullable()
      .optional(),
    startedAt: z.iso.datetime({ offset: true }),
    endedAt: z.iso.datetime({ offset: true }).nullable().optional(),
    connected: z.boolean(),
    outcomeClassification: phoneErrandOutcomeClassificationSchema.nullable().optional(),
    extractedFacts: z.array(speakerAttributedFactSchema).max(64).default([]),
    scrubbedSummary: boundedSafeString(1_000).nullable().optional(),
    createdAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export type PhoneErrandAttempt = z.infer<typeof phoneErrandAttemptSchema>;
