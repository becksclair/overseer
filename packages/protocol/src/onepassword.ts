import { z } from "zod";

export const onePasswordTokenStatusSchema = z.enum([
  "missing",
  "ok",
  "insecure_permissions",
  "not_regular_file",
  "unreadable",
  "empty",
]);
export type OnePasswordTokenStatus = z.infer<typeof onePasswordTokenStatusSchema>;

export const onePasswordPlatformSchema = z.enum(["darwin", "linux", "win32", "other"]);
export type OnePasswordPlatform = z.infer<typeof onePasswordPlatformSchema>;

export const onePasswordVaultNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(
    (value) => !value.includes("/") && !/[\r\n\0]/u.test(value),
    "Vault name cannot contain slashes or control characters.",
  );

export const onePasswordTokenPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine(
    (value) => !/[\r\n\0]/u.test(value),
    "Token file path cannot contain control characters.",
  );

export const onePasswordDesktopAccountSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(
    (value) => !/[\r\n\0]/u.test(value),
    "Desktop account name cannot contain control characters.",
  );

/**
 * Non-secret 1Password status & settings snapshot returned by `GET` and `PUT /v1/settings/onepassword`.
 * Never contains the raw Service Account token.
 */
export const onePasswordSettingsSnapshotSchema = z
  .object({
    enabled: z.boolean(),
    platform: onePasswordPlatformSchema,
    desktopAuthSupported: z.boolean(),
    serviceAccountTokenPath: onePasswordTokenPathSchema,
    tokenConfigured: z.boolean(),
    tokenStatus: onePasswordTokenStatusSchema,
    tokenStatusMessage: z.string().max(256).nullable(),
    desktopAccountName: onePasswordDesktopAccountSchema.nullable(),
    allowedServiceAccountVaults: z.array(onePasswordVaultNameSchema).max(64),
    allowedDesktopVaults: z.array(onePasswordVaultNameSchema).max(64),
  })
  .strict();
export type OnePasswordSettingsSnapshot = z.infer<typeof onePasswordSettingsSnapshotSchema>;

/**
 * Update payload for `PUT /v1/settings/onepassword`.
 * `serviceAccountToken` is written atomically to the `0600` token file and never echoed back.
 */
export const onePasswordSettingsUpdateSchema = z
  .object({
    enabled: z.boolean().optional(),
    serviceAccountTokenPath: onePasswordTokenPathSchema.optional(),
    serviceAccountToken: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .refine((value) => !/[\r\n\0]/u.test(value), "Token cannot contain newlines or NUL bytes.")
      .optional(),
    clearServiceAccountToken: z.boolean().optional(),
    desktopAccountName: onePasswordDesktopAccountSchema.nullable().optional(),
    allowedServiceAccountVaults: z.array(onePasswordVaultNameSchema).max(64).optional(),
    allowedDesktopVaults: z.array(onePasswordVaultNameSchema).max(64).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.serviceAccountToken !== undefined && value.clearServiceAccountToken === true) {
      context.addIssue({
        code: "custom",
        message: "Cannot set and clear the Service Account token in the same request.",
        path: ["clearServiceAccountToken"],
      });
    }
  });
export type OnePasswordSettingsUpdate = z.infer<typeof onePasswordSettingsUpdateSchema>;

export const onePasswordModeTestResultSchema = z
  .object({
    configured: z.boolean(),
    ok: z.boolean(),
    reachableAllowlistedVaultCount: z.number().int().nonnegative(),
    allowlistedVaults: z.array(onePasswordVaultNameSchema).max(64),
    matchedVaults: z.array(onePasswordVaultNameSchema).max(64),
    missingVaults: z.array(onePasswordVaultNameSchema).max(64),
    error: z.string().max(512).nullable(),
  })
  .strict();
export type OnePasswordModeTestResult = z.infer<typeof onePasswordModeTestResultSchema>;

export const onePasswordTestResponseSchema = z
  .object({
    ok: z.boolean(),
    enabled: z.boolean(),
    serviceAccount: onePasswordModeTestResultSchema,
    desktopApp: onePasswordModeTestResultSchema,
  })
  .strict();
export type OnePasswordTestResponse = z.infer<typeof onePasswordTestResponseSchema>;
