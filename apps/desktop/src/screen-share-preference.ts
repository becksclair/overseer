import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DisplayMediaSourcePreference } from "./desktop-host-policy.ts";

export const screenSharePreferencePath = (directory: string) =>
  join(directory, "desktop-screen-share.json");

export function parseScreenSharePreference(raw: unknown): DisplayMediaSourcePreference | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.sourceId !== "string" || record.sourceId.trim().length === 0) return null;
  if (record.kind !== "screen" && record.kind !== "window") return null;
  const displayId =
    typeof record.displayId === "string" && record.displayId.trim().length > 0
      ? record.displayId.trim()
      : undefined;
  const name =
    typeof record.name === "string" && record.name.trim().length > 0
      ? record.name.trim()
      : undefined;
  return {
    sourceId: record.sourceId.trim(),
    kind: record.kind,
    ...(displayId ? { displayId } : {}),
    ...(name ? { name } : {}),
  };
}

/** Reads the remembered screen/window preference from disk, returning `null` if absent or unreadable. */
export function readScreenSharePreference(directory: string): DisplayMediaSourcePreference | null {
  let text: string;
  try {
    text = readFileSync(screenSharePreferencePath(directory), "utf8");
  } catch {
    return null;
  }
  try {
    return parseScreenSharePreference(JSON.parse(text));
  } catch {
    return null;
  }
}

/** Persists the user's chosen screen/window preference atomically with owner-only permissions. */
export function writeScreenSharePreference(
  directory: string,
  preference: DisplayMediaSourcePreference,
): void {
  const targetPath = screenSharePreferencePath(directory);
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const staging = `${targetPath}.${process.pid}.tmp`;
  writeFileSync(staging, `${JSON.stringify(preference)}\n`, { mode: 0o600 });
  chmodSync(staging, 0o600);
  renameSync(staging, targetPath);
}

/** Removes any remembered screen/window preference so sharing follows the focused display again. */
export function clearScreenSharePreference(directory: string): void {
  try {
    rmSync(screenSharePreferencePath(directory), { force: true });
  } catch {
    // Clearing a missing preference is a no-op.
  }
}
