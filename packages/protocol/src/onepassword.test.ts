import { expect, test } from "bun:test";
import {
  onePasswordSettingsSnapshotSchema,
  onePasswordSettingsUpdateSchema,
  onePasswordTestResponseSchema,
  type OnePasswordSettingsSnapshot,
} from "./onepassword.ts";

test("onePasswordSettingsSnapshotSchema validates token-free status snapshot and rejects extra fields", () => {
  const valid: OnePasswordSettingsSnapshot = {
    enabled: true,
    platform: "darwin",
    desktopAuthSupported: true,
    serviceAccountTokenPath: "~/.overseer/1password-sa.token",
    tokenConfigured: true,
    tokenStatus: "ok",
    tokenStatusMessage: null,
    desktopAccountName: "Personal Account",
    allowedServiceAccountVaults: ["Agents"],
    allowedDesktopVaults: ["Personal", "Private"],
    allowedPluginSecretRefs: {
      "my-plugin/api": ["op://Agents/MyService/api_key"],
    },
  };
  expect(onePasswordSettingsSnapshotSchema.parse(valid)).toEqual(valid);

  // Raw token fields must never appear in GET/PUT snapshots.
  expect(
    onePasswordSettingsSnapshotSchema.safeParse({
      ...valid,
      serviceAccountToken: "ops_secret_never_allowed",
    }).success,
  ).toBe(false);
});

test("onePasswordSettingsUpdateSchema validates updates and rejects conflicting token actions or bad vault names", () => {
  expect(
    onePasswordSettingsUpdateSchema.parse({
      enabled: true,
      serviceAccountTokenPath: "~/.overseer/1password-sa.token",
      serviceAccountToken: "ops_test_token_value",
      desktopAccountName: null,
      allowedServiceAccountVaults: ["Agents"],
      allowedDesktopVaults: ["Personal"],
      allowedPluginSecretRefs: {
        "my-plugin/api": ["op://Agents/MyService/api_key"],
      },
    }),
  ).toMatchObject({ enabled: true, desktopAccountName: null });

  // Setting and clearing the token simultaneously is rejected.
  expect(
    onePasswordSettingsUpdateSchema.safeParse({
      serviceAccountToken: "ops_test_token_value",
      clearServiceAccountToken: true,
    }).success,
  ).toBe(false);

  // Slashes inside vault names would break op:// reference parsing.
  expect(
    onePasswordSettingsUpdateSchema.safeParse({
      allowedServiceAccountVaults: ["Agents/Bad"],
    }).success,
  ).toBe(false);

  // Multiline tokens are rejected.
  expect(
    onePasswordSettingsUpdateSchema.safeParse({
      serviceAccountToken: "ops_line1\nops_line2",
    }).success,
  ).toBe(false);
});

test("onePasswordTestResponseSchema validates per-mode connection test results", () => {
  const response = {
    ok: true,
    enabled: true,
    serviceAccount: {
      configured: true,
      ok: true,
      reachableAllowlistedVaultCount: 1,
      allowlistedVaults: ["Agents"],
      matchedVaults: ["Agents"],
      missingVaults: [],
      error: null,
    },
    desktopApp: {
      configured: false,
      ok: false,
      reachableAllowlistedVaultCount: 0,
      allowlistedVaults: [],
      matchedVaults: [],
      missingVaults: [],
      error: null,
    },
  };
  expect(onePasswordTestResponseSchema.parse(response)).toEqual(response);
});
