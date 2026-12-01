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

// The Android release build reads the origin through this file; see apps/android/android/release.gradle.
const RULES = {
  OVERSEER_UPDATES_ORIGIN: /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[A-Za-z0-9._~%-]+)*$/,
  OVERSEER_UPDATES_SSH_HOST: /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
  OVERSEER_UPDATES_REMOTE_ROOT: /^(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)+$/,
} as const;

export type ReleaseKey = keyof typeof RULES;

export function releaseEnvPath(): string {
  return join(homedir(), ".overseer", "release.env");
}

export function readReleaseConfig<K extends ReleaseKey>(...keys: K[]): Record<K, string> {
  const path = releaseEnvPath();
  let file: Record<string, string | undefined> = {};
  try {
    file = parseEnv(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const config = {} as Record<K, string>;
  for (const key of keys) {
    const value = (process.env[key] || file[key] || "").trim().replace(/\/+$/, "");
    if (!value) throw new Error(`${key} is required: set it in ${path} or the environment`);
    if (!RULES[key].test(value)) throw new Error(`${key} in ${path} or the environment is invalid`);
    config[key] = value;
  }
  return config;
}

// The Android release build reads its origin through this, so both builds share one parser.
if (import.meta.main) {
  const key = process.argv[2] as ReleaseKey;
  if (!Object.hasOwn(RULES, key)) {
    console.error(`usage: bun scripts/release-config.ts <${Object.keys(RULES).join("|")}>`);
    process.exit(2);
  }
  try {
    console.log(readReleaseConfig(key)[key]);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
