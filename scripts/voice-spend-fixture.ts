import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Sets the limit that all runs share, for the invented record at `path`. */
export function setSharedLimit(path: string, usd = 1_000, since = "2026-01-01T00:00Z") {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(join(dirname(path), "voice-tests-limit.json"), JSON.stringify({ usd, since }));
  return path;
}
