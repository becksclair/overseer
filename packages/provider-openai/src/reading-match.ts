/**
 * Follows a voice through the text it reads, by the transcript of what it says. A transcript may
 * write "12 percent" for "12%" and "example dot org" for "example.org", so what stands with a
 * number or a symbol only has to be there, while ordinary words have to be the same.
 */
type Word = { word: string; end: number; loose: boolean };

const WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:['’][\p{L}\p{M}]+)*/gu;
/** How many words after a number can be its unit: "25 km/h", "5 pm", "14 January". */
const UNIT_WORDS = 2;

const fold = (word: string) =>
  word
    .normalize("NFD")
    .replace(/[\p{M}'’]/gu, "")
    .toLowerCase();

function wordsIn(text: string): Word[] {
  const found = [...text.matchAll(WORD)];
  let unit = 0;
  return found.map((match, index) => {
    const [word] = match;
    const end = match.index + word.length;
    const next = found[index + 1];
    const previous = found[index - 1];
    const joined =
      (next !== undefined && !/\s/u.test(text.slice(end, next.index))) ||
      (previous !== undefined &&
        !/\s/u.test(text.slice(previous.index + previous[0].length, match.index)));
    const isNumber = /\p{N}/u.test(word);
    const loose = isNumber || joined || unit > 0 || /^\p{Lu}{2,4}$/u.test(word);
    unit = isNumber ? UNIT_WORDS : Math.max(0, unit - 1);
    return { word: fold(word), end, loose };
  });
}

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

const strict = (words: readonly Word[]) => words.filter(({ loose }) => !loose).length;

export type ReadingMatch = {
  /** Where in the text the last word is that was said. */
  reach: number;
  /** The text was said to its end. */
  complete: boolean;
  /** Something else is being said, or much of the text is left out. */
  strayed: boolean;
};

export function matchReading(text: string, said: string): ReadingMatch {
  const source = wordsIn(text);
  const spoken = wordsIn(said);
  // An emoji has no words of its own, and any are right for it.
  if (!source.length)
    return { reach: 0, complete: said.trim().length > 0, strayed: spoken.length > 12 };

  const pairs = common(source, spoken);
  const [lastRead, lastSaid] = pairs.at(-1) ?? [-1, -1];
  const read = source.slice(0, lastRead + 1);
  const left = source.slice(lastRead + 1);
  const after = spoken.length - lastSaid - 1;

  // The last word may be written differently, like a name.
  const complete = left.length === 0 || (after > 0 && strict(left) <= 1);
  const added = spoken.length - pairs.length;
  const numbers = source.length - strict(source);
  const skipped = strict(read) - pairs.filter(([index]) => !source[index]!.loose).length;
  return {
    reach: read.at(-1)?.end ?? 0,
    complete,
    strayed: added > 8 + 5 * numbers + 0.35 * spoken.length || skipped > 6 + 0.35 * strict(read),
  };
}
