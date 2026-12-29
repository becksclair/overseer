/**
 * Compares roughly what a voice says with the text it reads. The transcript can write a price, a
 * time or a title in other words than the text, so this never judges a single word. It only looks
 * for a run of words of which hardly any is in the other one: an answer, a remark of her own, or a
 * part of the text that was left out.
 */

/** These scripts put no spaces between words, so each sign counts as one. */
const UNSPACED = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]\p{M}*`;
const WORD = new RegExp(
  String.raw`${UNSPACED}|(?:(?!${UNSPACED})[\p{L}\p{N}]\p{M}*)+(?:['’](?:(?!${UNSPACED})\p{L}\p{M}*)+)*`,
  "gu",
);
/** What is not written in letters is often said in several words: "480913", "🎉". */
const SIGN = /[\p{N}\p{S}]/gu;
const WORDS_PER_SIGN = 3;

/**
 * In a run of so many words at least so many are found. These numbers let every recorded reading
 * pass, in English and Spanish, with its prices, times, titles and codes.
 */
const RUN = 7;
const LEAST_IN_RUN = 2;
/** Of a whole reading, at least this share is. */
const LEAST_SHARE = 1 / 3;
/** Fewer words tell nothing. "OK" can come back as "Okay". */
const ENOUGH_WORDS = 5;
/** A text of so few words can be a short form that is said in other ones: "OK", "8 p.m.", "etc." */
const WORDS_IN_SHORT = 2;
/** One word that is found far ahead may belong there or not. The next ones tell. */
const SETTLED_AFTER = 3;

type Word = { word: string; start: number; end: number };

const wordsOf = (text: string): Word[] =>
  Array.from(text.matchAll(WORD), ({ 0: word, index }) => ({
    word: word
      .normalize("NFKD")
      .replace(/[\p{M}'’]/gu, "")
      .toLowerCase(),
    start: index,
    end: index + word.length,
  }));

/** The longest run of words, in order, that both have. Of equal ones, the first in the text. */
function common(text: readonly Word[], said: readonly Word[]): [number, number][] {
  const width = said.length + 1;
  const lengths = new Uint16Array((text.length + 1) * width);
  for (let i = 1; i <= text.length; i++)
    for (let j = 1; j <= said.length; j++)
      lengths[i * width + j] =
        text[i - 1]!.word === said[j - 1]!.word
          ? lengths[(i - 1) * width + j - 1]! + 1
          : Math.max(lengths[(i - 1) * width + j]!, lengths[i * width + j - 1]!);

  const pairs: [number, number][] = [];
  for (let i = text.length, j = said.length; i && j;) {
    const here = lengths[i * width + j]!;
    if (lengths[(i - 1) * width + j] === here) i -= 1;
    else if (lengths[i * width + j - 1] === here) j -= 1;
    else pairs.push([--i, --j]);
  }
  return pairs.toReversed();
}

const lettersOnly = (words: readonly Word[]) => words.filter(({ word }) => word.search(SIGN) < 0);
const sizeOf = (words: readonly Word[]) => words.reduce((size, { word }) => size + word.length, 0);

const count = (found: readonly boolean[]) => found.filter(Boolean).length;
const hasStrangeRun = (found: readonly boolean[]) =>
  found.some((_, start) => {
    const run = found.slice(start, start + RUN);
    return run.length === RUN && count(run) < LEAST_IN_RUN;
  });
/** Too little of either is in the other one, taken together. */
const isSomethingElse = (inText: readonly boolean[], inSpeech: readonly boolean[]) =>
  Math.max(inText.length, inSpeech.length) >= ENOUGH_WORDS &&
  count(inText) + count(inSpeech) < (inText.length + inSpeech.length) * LEAST_SHARE;

const isAstray = (inText: readonly boolean[], inSpeech: readonly boolean[]) =>
  hasStrangeRun(inText) || hasStrangeRun(inSpeech) || isSomethingElse(inText, inSpeech);

/** How many words the text has, how many were said, and how many of those are in the text. */
export type ReadingCounts = { written: number; said: number; found: number };

export type ReadingMatch = {
  /** Where in the text the last word is that was said. */
  reach: number;
  /** The last word of the text was said. */
  complete: boolean;
  /** How many words had been said when the text was read to its end. What follows is her own. */
  readAt: number | undefined;
  /** Something else is being said, or a large part was left out. */
  strayed: boolean;
  /** The same, if nothing more comes. */
  strayedAtEnd: boolean;
  /** If nothing more comes, nothing of the text is missing. */
  completeAtEnd: boolean;
  counts: ReadingCounts;
};

export function matchReading(text: string, transcript: string): ReadingMatch {
  const written = wordsOf(text);
  const said = wordsOf(transcript);
  const pairs = common(written, said);

  /** For each word that can be compared, whether the other one has it. */
  const inText: boolean[] = [];
  const inSpeech: boolean[] = [];
  let settledText = 0;
  let [i, j] = [0, 0];
  /** How many of the words said from `j` on can stand for signs between here and there. */
  const inOtherWords = (to: number, end: number) => {
    const skipped = text.slice(
      written[i - 1]?.end ?? 0,
      to >= written.length ? undefined : written[to]!.start,
    );
    return Math.min(end - j, (skipped.match(SIGN)?.length ?? 0) * WORDS_PER_SIGN);
  };
  for (const [index, [nextI, nextJ]] of pairs.entries()) {
    const extra = nextJ - j - inOtherWords(nextI, nextJ);
    inSpeech.push(...Array<boolean>(extra).fill(false), true);
    inText.push(...lettersOnly(written.slice(i, nextI)).map(() => false), true);
    if (index < pairs.length - SETTLED_AFTER) settledText = inText.length;
    [i, j] = [nextI + 1, nextJ + 1];
  }

  const left = written.slice(i);
  const wordsLeft = lettersOnly(left).length;
  const isLeftSaid = Boolean(transcript.trim()) && sizeOf(said.slice(j)) >= sizeOf(left);
  // She can have come to so much of the rest, as nothing tells what she says there.
  const reached = i + said.length - j;
  const signs = inOtherWords(reached, said.length);
  const textAtEnd = [...inText, ...lettersOnly(written.slice(i, reached)).map(() => false)];
  const speechAtEnd = [...inSpeech, ...Array<boolean>(said.length - j - signs).fill(false)];

  // A number at the end can be said in words. Other words at the end have to be heard.
  const isRead =
    isLeftSaid && !wordsLeft && (pairs.length > 0 || !left.length) && !isAstray(inText, inSpeech);
  const strayed = hasStrangeRun(speechAtEnd) || hasStrangeRun(inText.slice(0, settledText));
  return {
    reach: written[i - 1]?.end ?? 0,
    complete: Boolean(transcript.trim()) && !left.length,
    readAt: isRead ? j + (left.length && signs) : undefined,
    strayed,
    strayedAtEnd: strayed || isAstray(textAtEnd, speechAtEnd),
    // "Okay" for "OK" has nothing in common with it.
    completeAtEnd: isRead || (isLeftSaid && !pairs.length && wordsLeft <= WORDS_IN_SHORT),
    counts: { written: written.length, said: said.length, found: pairs.length },
  };
}
