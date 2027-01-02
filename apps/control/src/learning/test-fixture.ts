import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Disposable workspaces. */
const directories: string[] = [];

export function cleanup() {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
}

export const learnedSkill = (step: string) =>
  `---\nname: retry-playback\ndescription: Use when playback fails.\nmetadata:\n  author: kate-learning\n---\n\n1. ${step}\n`;

export function project() {
  const workspace = mkdtempSync(join(tmpdir(), "overseer-learn-project-"));
  directories.push(workspace);
  return workspace;
}
