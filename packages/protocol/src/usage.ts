import { z } from "zod";

export const billingModeSchema = z.enum(["api", "subscription"]);

export const usageSurfaceSchema = z.enum([
  "voice",
  "brain",
  "subagent",
  "compaction",
  "routine",
  "ephemeral",
]);

const costBasisSchema = z.object({
  reported: z.number().int().nonnegative(),
  estimated: z.number().int().nonnegative(),
  missing: z.number().int().nonnegative(),
});

export const surfaceUsageSummarySchema = z.object({
  costBasis: costBasisSchema.optional(),
  costUsd: z.number(),
  calls: z.number(),
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  outputTokens: z.number(),
  reasoningTokens: z.number(),
  totalTokens: z.number(),
  subscriptionTokens: z.number(),
});

export const monthlyBrainSurfaceSummarySchema = surfaceUsageSummarySchema.extend({
  compactionCostUsd: z.number(),
});

export const providerModelUsageSummarySchema = z.object({
  provider: z.string(),
  model: z.string(),
  billingMode: billingModeSchema,
  costBasis: costBasisSchema.optional(),
  calls: z.number(),
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  outputTokens: z.number(),
  totalTokens: z.number(),
  costUsd: z.number(),
});

export const callUsageRollupSchema = z.object({
  voiceSessionId: z.string(),
  logicalCallId: z.string().optional(),
  totalCostUsd: z.number(),
  costBasis: costBasisSchema.optional(),
  voiceCostUsd: z.number(),
  llmCostUsd: z.number(),
  voice: z.object({
    activeSeconds: z.number(),
    pausedSeconds: z.number(),
    videoActiveSeconds: z.number().optional(),
    totalSeconds: z.number(),
    costUsd: z.number(),
    providerSessionCount: z.number(),
  }),
  bySurface: z.record(usageSurfaceSchema, surfaceUsageSummarySchema),
  byProviderModel: z.array(providerModelUsageSummarySchema),
  totalTokens: z.number(),
  cachedInputTokens: z.number(),
  subscriptionTokens: z.number(),
  updatedAt: z.string(),
});

export const monthlyUsageRollupSchema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  pricingVersion: z.string(),
  totalCostUsd: z.number(),
  costBasis: costBasisSchema.optional(),
  apiCostUsd: z.number(),
  voiceCostUsd: z.number(),
  llmCostUsd: z.number(),
  totalTokens: z.number(),
  cachedInputTokens: z.number(),
  subscriptionTokens: z.number(),
  voiceActiveSeconds: z.number(),
  voicePausedSeconds: z.number(),
  voiceVideoActiveSeconds: z.number().optional(),
  callCount: z.number(),
  surfaces: z.object({
    voice: surfaceUsageSummarySchema,
    brain: monthlyBrainSurfaceSummarySchema,
    subagents: surfaceUsageSummarySchema,
    routines: surfaceUsageSummarySchema,
  }),
  detailedSurfaces: z.record(usageSurfaceSchema, surfaceUsageSummarySchema),
  byProviderModel: z.array(providerModelUsageSummarySchema),
  availableMonths: z.array(z.string()),
});

export const callCostUpdatedControlMessageSchema = z.object({
  type: z.literal("CallCostUpdated"),
  voiceSessionId: z.string(),
  rollup: callUsageRollupSchema,
});

export type BillingMode = z.infer<typeof billingModeSchema>;
export type UsageSurface = z.infer<typeof usageSurfaceSchema>;
export type SurfaceUsageSummary = z.infer<typeof surfaceUsageSummarySchema>;
export type MonthlyBrainSurfaceSummary = z.infer<typeof monthlyBrainSurfaceSummarySchema>;
export type ProviderModelUsageSummary = z.infer<typeof providerModelUsageSummarySchema>;
export type CallUsageRollup = z.infer<typeof callUsageRollupSchema>;
export type MonthlyUsageRollup = z.infer<typeof monthlyUsageRollupSchema>;
export type CallCostUpdatedControlMessage = z.infer<typeof callCostUpdatedControlMessageSchema>;
