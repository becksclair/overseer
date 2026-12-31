/**
 * Release-machine configuration for the update channel, kept out of the source tree.
 *
 * Values come from `~/.overseer/release.env` (dotenv syntax). A non-empty process environment
 * variable overrides the file. Release builds fail when a value they need is missing, so an
 * installed app is never shipped without its update origin.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";

const HTTPS_BASE = /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[A-Za-z0-9._~%-]+)*$/;

// The Android release build reads the origin through this file; see apps/android/android/release.gradle.
const RULES = {
  OVERSEER_UPDATES_ORIGIN: HTTPS_BASE,
  OVERSEER_UPDATES_SSH_HOST: /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
  OVERSEER_UPDATES_REMOTE_ROOT: /^(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)+$/,
  OVERSEER_ANDROID_GOOGLE_SERVICES_JSON: /^(?:~\/|\/)[^\0\r\n]*[^\0\r\n/]$/,
} as const;

const OPTIONAL_RULES = {
  OVERSEER_PUBLIC_UPDATES_ORIGIN: HTTPS_BASE,
  OVERSEER_ARCORE_API_KEY: /^[A-Za-z0-9_-]{16,128}$/,
  OVERSEER_ARCORE_IOS_API_KEY: /^[A-Za-z0-9_-]{16,128}$/,
  OVERSEER_LINUX_BUILD_SSH_HOST: /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
  OVERSEER_LINUX_BUILD_REPO:
    /^(?:~\/[A-Za-z0-9_][A-Za-z0-9._-]*|\/[A-Za-z0-9_][A-Za-z0-9._-]*)(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/,
  OVERSEER_LINUX_ARCH: /^(?:x64|arm64)$/,
  OVERSEER_LINUX_SIGNING_KEY:
    /^(?:~\/|\/)(?:\.(?!\.?(?:\/|$))[A-Za-z0-9._-]+|[A-Za-z0-9_][A-Za-z0-9._-]*)(?:\/(?:\.(?!\.?(?:\/|$))[A-Za-z0-9._-]+|[A-Za-z0-9_][A-Za-z0-9._-]*))*$/,
  OVERSEER_LINUX_SIGNING_PUBLIC_KEY:
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/,
} as const;

export type ReleaseKey = keyof typeof RULES;
export type OptionalReleaseKey = keyof typeof OPTIONAL_RULES;

export function releaseEnvPath(): string {
  return join(homedir(), ".overseer", "release.env");
}

function readReleaseEnvFile(path: string): Record<string, string | undefined> {
  try {
    return parseEnv(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return {};
  }
}

export function readReleaseConfig<K extends ReleaseKey>(...keys: K[]): Record<K, string> {
  const path = releaseEnvPath();
  const file = readReleaseEnvFile(path);

  const config = {} as Record<K, string>;
  for (const key of keys) {
    const value = (process.env[key] || file[key] || "").trim().replace(/\/+$/, "");
    if (!value) throw new Error(`${key} is required: set it in ${path} or the environment`);
    if (!RULES[key].test(value)) throw new Error(`${key} in ${path} or the environment is invalid`);
    config[key] = value;
  }
  return config;
}

export function readOptionalReleaseConfig<K extends OptionalReleaseKey>(
  ...keys: K[]
): Partial<Record<K, string>> {
  const path = releaseEnvPath();
  const file = readReleaseEnvFile(path);

  const config: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const value = process.env[key]?.trim() || file[key]?.trim() || "";
    if (!value) continue;
    if (!OPTIONAL_RULES[key].test(value)) {
      throw new Error(`${key} in ${path} or the environment is invalid`);
    }
    config[key] = value;
  }
  return config;
}

// The Android release build reads its config through this, so both builds share one parser.
if (import.meta.main) {
  const optional = process.argv[2] === "--optional";
  const key = optional ? process.argv[3] : process.argv[2];
  if (optional) {
    if (process.argv.length !== 4 || !key || !Object.hasOwn(OPTIONAL_RULES, key)) {
      console.error(
        `usage: bun scripts/release-config.ts --optional <${Object.keys(OPTIONAL_RULES).join("|")}>`,
      );
      process.exit(2);
    }
    try {
      const value = readOptionalReleaseConfig(key as OptionalReleaseKey)[key as OptionalReleaseKey];
      if (value) console.log(value);
    } catch (error) {
      console.error((error as Error).message);
      process.exit(1);
    }
  } else {
    if (process.argv.length !== 3 || !key || !Object.hasOwn(RULES, key)) {
      console.error(`usage: bun scripts/release-config.ts <${Object.keys(RULES).join("|")}>`);
      process.exit(2);
    }
    try {
      console.log(readReleaseConfig(key as ReleaseKey)[key as ReleaseKey]);
    } catch (error) {
      console.error((error as Error).message);
      process.exit(1);
    }
  }
}
