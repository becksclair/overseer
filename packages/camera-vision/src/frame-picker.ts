import type { Observation, SceneMs, VisionClient, VisionUsage } from "./contract.ts";
import { NO_USAGE } from "./contract.ts";
import { PICK_INSTRUCTIONS, questionContext } from "./prompts.ts";

export interface PickRequest {
  question: string;
  askedAtMs: SceneMs;
  /** Oldest first, only what was known when the question was asked. */
  observations: readonly Observation[];
  /** How many moments to choose. */
  count: number;
}

export interface Picked {
  /** Log entry ids, best first. */
  ids: readonly string[];
  /** Reported, not timed by the caller, so a cached replay counts the real delay. */
  latencyMs: number;
  usage: VisionUsage;
}

/** Chooses the log entries whose frames are most likely to answer a question. */
export type MomentPicker = (request: PickRequest, signal?: AbortSignal) => Promise<Picked>;

const STOP_WORDS = new Set(
  "a about after all am an and any are at be been before being but by can could did do does doing done for from get had has have he her here him his how i if in into is it its just kate last left look me my near now of off on or out over put right see she so some that the their them then there they thing things this to up us was we were what when where which who why will with you your".split(
    " ",
  ),
);

function stem(word: string): string {
  return word.replace(/(?:'s|ies|es|s|ing|ed)$/u, "");
}

function words(text: string): string[] {
  const found = text.toLowerCase().match(/[a-z]+(?:'[a-z]+)?/gu) ?? [];
  return found.filter((word) => word.length > 2 && !STOP_WORDS.has(word)).map(stem);
}

/**
 * Picks by shared words, with no model call and so no added delay. Rare words weigh more, and later
 * mentions win ties because most questions are about where something is now. It cannot connect
 * "pasta sauce" with "red jar". A model-backed picker can.
 */
export const pickByWords: MomentPicker = async ({ question, observations, count }) => {
  const wanted = new Set(words(question));
  const entries = observations.map((entry) => ({ entry, words: new Set(words(entry.text)) }));

  const weight = new Map<string, number>();
  for (const word of wanted) {
    const uses = entries.filter((entry) => entry.words.has(word)).length;
    if (uses > 0) weight.set(word, Math.log(1 + entries.length / uses));
  }

  const ids = entries
    .map(({ entry, words: used }, index) => ({
      id: entry.id,
      index,
      score: [...weight].reduce((sum, [word, value]) => sum + (used.has(word) ? value : 0), 0),
    }))
    .filter((entry) => entry.score > 0)
    .toSorted((a, b) => b.score - a.score || b.index - a.index)
    .slice(0, count)
    .map((entry) => entry.id);
  return { ids, latencyMs: 0, usage: NO_USAGE };
};

/**
 * Asks a model to read the log, so a thing the log calls by another name is still found. Shared
 * words fill any places left, and stand in when the model fails.
 */
export function createModelPicker(client: VisionClient): MomentPicker {
  return async (request, signal) => {
    const byWords = await pickByWords(request);
    if (request.observations.length === 0) return byWords;

    const reply = await client.look({
      purpose: "examine",
      instructions: PICK_INSTRUCTIONS,
      context: questionContext(request.question, request.askedAtMs, request.observations),
      frames: [],
      maxOutputTokens: 300,
      signal,
    });
    const known = new Set(request.observations.map((entry) => entry.id));
    const read = reply.ok ? (reply.text.match(/log-\d+/gu) ?? []) : [];
    const ids = [...new Set([...read.filter((id) => known.has(id)), ...byWords.ids])];
    return {
      ids: ids.slice(0, request.count),
      latencyMs: reply.latencyMs,
      usage: reply.usage ?? NO_USAGE,
    };
  };
}
