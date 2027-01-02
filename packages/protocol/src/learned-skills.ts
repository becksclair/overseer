import { z } from "zod";

const text = z.string().trim().min(1);
const name = z.string().min(1);
/** Changes with every new text, so that nobody overwrites one they have not seen. */
const version = z.string().min(1);

/** A skill that the assistant taught herself. */
export const learnedSkillSchema = z.object({
  name,
  version,
  title: text,
  description: z.string(),
  procedure: z.string(),
  changedAt: z.iso.datetime(),
  /** How often it was opened for a request, and when last. */
  uses: z.int().min(0),
  lastUsedAt: z.iso.datetime().optional(),
  /** It is kept, and no longer used. */
  isSetAside: z.boolean(),
});
export const learnedSkillChangeSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("edit"),
    name,
    version,
    title: text,
    description: text,
    procedure: text,
  }),
  z.strictObject({ action: z.literal("set-aside"), name, version }),
  z.strictObject({ action: z.literal("bring-back"), name }),
]);
export const learnedSkillsSchema = z.object({
  skills: z.array(learnedSkillSchema),
  /** The first use that was counted. Any use before it is unknown. */
  countedSince: z.iso.datetime().optional(),
  /** Why a change was not made: it changed meanwhile, or the text cannot be kept like this. */
  refused: z.enum(["stale", "too-long", "unreadable"]).optional(),
});
export type LearnedSkill = z.infer<typeof learnedSkillSchema>;
export type LearnedSkillChange = z.infer<typeof learnedSkillChangeSchema>;
export type LearnedSkills = z.infer<typeof learnedSkillsSchema>;
