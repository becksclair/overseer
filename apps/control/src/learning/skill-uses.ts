import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile0600 } from "../private-file.ts";

type Use = { count: number; lastAt: string };
type Uses = { since?: string; skills: Record<string, Use> };

/** How often each skill was opened for a request. It lies with the skills, so it moves with them. */
export function skillUses(workspace: string, onError?: (error: unknown) => void) {
  const file = join(workspace, ".overseer-learning", "uses.json");
  let writing = Promise.resolve();

  async function read(): Promise<Uses> {
    try {
      return JSON.parse(await readFile(file, "utf8")) as Uses;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { skills: {} };
      throw error;
    }
  }

  return {
    read,
    /** One after the other, so that two at once both count. */
    add(name: string, at = new Date().toISOString()): Promise<void> {
      writing = writing
        .then(async () => {
          const { since = at, skills } = await read();
          const count = (skills[name]?.count ?? 0) + 1;
          const all = { since, skills: { ...skills, [name]: { count, lastAt: at } } };
          await atomicWriteFile0600(file, `${JSON.stringify(all, null, 1)}\n`);
        })
        .catch((error: unknown) => onError?.(error));
      return writing;
    },
  };
}
