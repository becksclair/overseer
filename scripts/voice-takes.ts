/**
 * What is kept of a call so that the next one need not pay for it again.
 *
 * A take holds the small talk before anything happens and the lines the caller brings a new subject
 * up with. A later call starts where the small talk ended, and both sides know what was said. The
 * caller opens each subject with the same words in the same voice and improvises from there. So
 * calls of two builds differ in what the assistant does, not in what she was told.
 */
import { createHash } from "node:crypto";
import type { ContextSnapshot } from "../packages/protocol/src/index.ts";

/** `user` is the caller. */
export type Turn = { role: "assistant" | "user"; text: string };
export type Said = Turn & { at: number };
export type CallTake = {
  /** The brief and steps it was taken from. */
  of: string;
  opening: Turn[];
  cues: string[];
};

type Plan = { brief: string; fromTheTop?: true; steps: readonly { do: string; text?: string }[] };

const fingerprint = ({ brief, steps }: Plan) =>
  createHash("sha256")
    .update(JSON.stringify([brief, steps.map((step) => [step.do, step.text])]))
    .digest("hex")
    .slice(0, 16);

/** A take no longer fits once its scenario has been rewritten. */
export const fits = (take: CallTake, plan: Plan) => take.of === fingerprint(plan);

/** The steps that are left when the small talk is already known. */
export const afterOpening = <T extends { do: string }>(steps: readonly T[]) =>
  steps.slice(steps.findIndex((step) => step.do !== "talk"));

export function takeFrom(
  plan: Plan,
  said: readonly Said[],
  /** `words` are those the caller was given. What she had begun to say before them is not the cue. */
  moments: readonly { at: number; step: string; words?: string }[],
): CallTake {
  const happens = moments.find(({ step }) => !step.startsWith("talk"))?.at ?? Infinity;
  return {
    of: fingerprint(plan),
    opening: plan.fromTheTop
      ? []
      : said.filter(({ at }) => at < happens).map(({ role, text }) => ({ role, text })),
    cues: moments
      .filter(({ step }) => step.startsWith("cue"))
      .map(
        ({ at, words }) =>
          words ?? said.find((turn) => turn.role === "user" && turn.at >= at)?.text ?? "",
      ),
  };
}

/** The snapshot the daemon would have built, had the opening been spoken on this call. */
export function snapshotWith(snapshot: ContextSnapshot, opening: readonly Turn[]): ContextSnapshot {
  const dialogue = opening
    .map(({ role, text }, index) => ({ sequence: index + 1, role, text }))
    .toReversed();
  return {
    ...snapshot,
    capturedThroughSequence: Math.max(snapshot.capturedThroughSequence, dialogue.length),
    dialogue,
    metrics: {
      ...snapshot.metrics,
      dialogue: {
        ...snapshot.metrics.dialogue,
        includedItems: dialogue.length,
        includedUtf8Bytes: dialogue.reduce((sum, { text }) => sum + Buffer.byteLength(text), 0),
      },
    },
  };
}
