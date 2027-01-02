import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { LearnedSkill, LearnedSkillChange, LearnedSkills } from "@overseer/protocol";
import { frontmatterOf, MAX_PROCEDURE_BYTES, readableProcedure } from "./discovery.ts";
import { ARCHIVE_DIRECTORY, archiveSkill, listArchivedSkillContents } from "./maintenance.ts";
import { isSwitchedOff, procedureWriting, written } from "./save-procedure.ts";
import { skillUses } from "./skill-uses.ts";
import {
  listSkillContents,
  parseSkillFrontmatter,
  readSkill,
  sha256,
  SkillWriteError,
  writeSkill,
} from "./skill.ts";

type Stored = { name: string; learned: boolean; content: string };
const learned = (all: Stored[]) => all.filter((each) => each.learned);

/** What she taught herself, for the owner to read and change, and for her to look through. */
export function learnedSkills(workspace: string) {
  const { bringBack } = procedureWriting(workspace);

  async function list(): Promise<Omit<LearnedSkills, "refused">> {
    // The first save makes the folder, and looking must not.
    if (!existsSync(workspace)) return { skills: [] };
    const { skills: used, since } = await skillUses(workspace).read();
    const shown =
      (directory: string, isArchived: boolean) =>
      async (each: Stored): Promise<LearnedSkill> => {
        const { name, content } = each;
        const fields = parseSkillFrontmatter(content);
        const { mtime } = await stat(join(workspace, directory, name, "SKILL.md"));
        const use = used[name];
        return {
          name,
          version: sha256(content),
          title: fields?.title || name,
          description: fields?.description ?? "",
          procedure: content.slice(frontmatterOf(content)?.[0].length ?? 0).trim(),
          changedAt: mtime.toISOString(),
          uses: use?.count ?? 0,
          ...(use && { lastUsedAt: use.lastAt }),
          isSetAside: isArchived || isSwitchedOff(content),
        };
      };
    const skills = await Promise.all([
      ...learned(await listSkillContents(workspace)).map(shown(".agents/skills", false)),
      ...learned(await listArchivedSkillContents(workspace)).map(shown(ARCHIVE_DIRECTORY, true)),
    ]);
    return { skills, ...(since && { countedSince: since }) };
  }

  async function apply(change: LearnedSkillChange): Promise<LearnedSkills["refused"]> {
    const { name } = change;
    if (change.action === "bring-back") {
      const { kind } = await bringBack(name);
      return kind === "result" ? undefined : "stale";
    }
    if (change.action === "set-aside") {
      await archiveSkill(workspace, name, { expected: change.version });
      return;
    }
    const { content } = await readSkill(workspace, name);
    const from = (content && parseSkillFrontmatter(content)?.from) || ["owner"];
    const text = written({ ...change, from });
    if (Buffer.byteLength(text) > MAX_PROCEDURE_BYTES) return "too-long";
    if (!readableProcedure(name, text)) return "unreadable";
    await writeSkill(workspace, name, text, change.version);
  }

  return {
    list,
    /** The owner's own change. Without it she finds the new text with her next request. */
    async change(change: LearnedSkillChange): Promise<LearnedSkills> {
      let refused: LearnedSkills["refused"];
      try {
        refused = await apply(change);
      } catch (error) {
        if (!(error instanceof SkillWriteError)) throw error;
        refused = error.code === "invalid" ? "unreadable" : "stale";
      }
      return { ...(await list()), ...(refused && { refused }) };
    },
  };
}
