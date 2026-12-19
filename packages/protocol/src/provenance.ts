import { z } from "zod";

const loneSurrogate = /\p{Surrogate}/u;

const boundedSafeString = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !loneSurrogate.test(value) && !value.includes("\0"));

export const CLAIM_SOURCE_KINDS = [
  "owner_instruction",
  "verified_owner_note",
  "independent_verification",
  "external_claim",
  "inference",
] as const;

export const claimSourceKindSchema = z.enum(CLAIM_SOURCE_KINDS);
export const ClaimSourceKindSchema = claimSourceKindSchema;
export type ClaimSourceKind = z.infer<typeof claimSourceKindSchema>;

export const PROVENANCE_FRESHNESS_STATES = ["fresh", "aging", "stale"] as const;
export const provenanceFreshnessSchema = z.enum(PROVENANCE_FRESHNESS_STATES);
export type ProvenanceFreshness = z.infer<typeof provenanceFreshnessSchema>;

export const provenanceRecordSchema = z
  .object({
    sourceKind: claimSourceKindSchema,
    sourceId: boundedSafeString(200),
    sourceLabel: boundedSafeString(200).optional(),
    observedAt: z.iso.datetime({ offset: true }),
    validUntil: z.iso.datetime({ offset: true }).optional(),
    freshness: provenanceFreshnessSchema.optional(),
    verifiedBy: z.array(boundedSafeString(160)).max(16).optional(),
    confidence: z.number().finite().min(0).max(1).optional(),
  })
  .strict();

export const ProvenanceRecordSchema = provenanceRecordSchema;
export type ProvenanceRecord = z.infer<typeof provenanceRecordSchema>;
