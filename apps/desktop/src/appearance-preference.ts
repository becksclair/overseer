import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Appearance = "light" | "dark";

const preferencePath = (directory: string) => join(directory, "desktop-appearance.json");

export const isAppearance = (value: unknown): value is Appearance =>
  value === "light" || value === "dark";

/** The appearance chosen in the header. Halo is dark until someone picks light. */
export function readAppearance(directory: string): Appearance {
  try {
    const saved: unknown = JSON.parse(readFileSync(preferencePath(directory), "utf8"));
    const appearance = (saved as { appearance?: unknown } | null)?.appearance;
    return isAppearance(appearance) ? appearance : "dark";
  } catch {
    return "dark";
  }
}

export function writeAppearance(directory: string, appearance: Appearance): void {
  const target = preferencePath(directory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const staging = `${target}.${process.pid}.tmp`;
  writeFileSync(staging, `${JSON.stringify({ appearance })}\n`, { mode: 0o600 });
  renameSync(staging, target);
}
