import type { Observation } from "./contract.ts";

export interface PickRequest {
  question: string;
  /** Oldest first, only what was known when the question was asked. */
  observations: readonly Pick<Observation, "id" | "text">[];
  /** How many moments to choose. */
  count: number;
}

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
 * The log entries whose frames are most likely to answer a question, best first. Picks by shared
 * words, with no model call and so no added delay. Rare words weigh more, and later mentions win
 * ties because most questions are about where something is now. A model that read the log instead
 * was no more accurate on two clips and took about 0.3 s longer.
 */
export function pickByWords({ question, observations, count }: PickRequest): string[] {
  const wanted = new Set(words(question));
  const entries = observations.map((entry) => ({ entry, words: new Set(words(entry.text)) }));

  const weight = new Map<string, number>();
  for (const word of wanted) {
    const uses = entries.filter((entry) => entry.words.has(word)).length;
    if (uses > 0) weight.set(word, Math.log(1 + entries.length / uses));
  }

  return entries
    .map(({ entry, words: used }, index) => ({
      id: entry.id,
      index,
      score: [...weight].reduce((sum, [word, value]) => sum + (used.has(word) ? value : 0), 0),
    }))
    .filter((entry) => entry.score > 0)
    .toSorted((a, b) => b.score - a.score || b.index - a.index)
    .slice(0, count)
    .map((entry) => entry.id);
}
