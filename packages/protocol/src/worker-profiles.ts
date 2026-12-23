import { z } from "zod";

/** The kinds of work with their own model. `business-calls` runs the calls Kate places to a business. */
export const WORKER_PROFILE_IDS = [
  "everyday",
  "investigator",
  "optimizer",
  "business-calls",
] as const;
export const workerProfileIdSchema = z.enum(WORKER_PROFILE_IDS);

export const workerProfileSchema = z.strictObject({
  id: workerProfileIdSchema,
  /** What the profile is for. Kate chooses by reading this. */
  description: z.string().trim().min(1).max(600),
  provider: z.string().min(1).max(128),
  model: z.string().min(1).max(256),
  effort: z.string().min(1).max(32),
  /** Asks the provider for its priority tier. What it reports back is recorded separately. */
  fast: z.boolean(),
});

const settings = {
  revision: z.number().int().nonnegative(),
  profiles: z
    .array(workerProfileSchema)
    .length(WORKER_PROFILE_IDS.length)
    .refine((profiles) => profiles.every(({ id }, at) => id === WORKER_PROFILE_IDS[at]), {
      message: "Send every profile once, in order",
    }),
  /** Most that workers started from a profile may cost in a month. Subscriptions do not count. */
  monthlyLimitUsd: z.number().positive().max(100_000).nullable(),
};
/** `revision` is the one the change was made from. */
export const workerProfileSettingsSchema = z.strictObject(settings);

export const workerModelChoiceSchema = z.strictObject({
  provider: z.string().min(1).max(128),
  model: z.string().min(1).max(256),
  label: z.string().min(1).max(256),
  billing: z.enum(["api", "subscription"]),
  efforts: z.array(z.string().min(1).max(32)).max(32),
  fast: z.boolean(),
});
export const workerProfilesSchema = z.strictObject({
  ...settings,
  /** This month's metered cost of workers started from a profile. */
  spentUsd: z.number().nonnegative(),
  /** What this daemon has credentials for. A profile on any other model is refused. */
  choices: z.array(workerModelChoiceSchema),
});

export type WorkerProfileId = z.infer<typeof workerProfileIdSchema>;
export type WorkerProfile = z.infer<typeof workerProfileSchema>;
export type WorkerProfileSettings = z.infer<typeof workerProfileSettingsSchema>;
export type WorkerModelChoice = z.infer<typeof workerModelChoiceSchema>;
export type WorkerProfiles = z.infer<typeof workerProfilesSchema>;
