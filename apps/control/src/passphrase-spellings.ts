import { PHONE_LINE_PASSPHRASE_MIN_LENGTH } from "@overseer/protocol";

/** Other ways to write a part of the passphrase, such as `harbor` for `harbour` or `42` for `forty two`. */
export type PassphraseSpelling = { part: string; spellings: string[] };

export type TextSpan = { start: number; end: number };
type SpokenWord = TextSpan & { word: string };
/** Where a text says the passphrase. `heard` gives the words of the text, if they are shared. */
export type PassphraseFinder = (text: string, heard?: () => readonly SpokenWord[]) => TextSpan[];

/** The text with `mark` in place of each of these spans, and one for those that overlap. */
export function replaceSpans(text: string, spans: readonly TextSpan[], mark: string): string {
  let out = "";
  let cursor = 0;
  for (const { start, end } of spans.toSorted((one, other) => one.start - other.start)) {
    if (start >= cursor) out += text.slice(cursor, start) + mark;
    cursor = Math.max(cursor, end);
  }
  return out + text.slice(cursor);
}

/** The words of a text in lower case and without accents, and where each stands. */
export function spokenWords(text: string): SpokenWord[] {
  return [...text.matchAll(/[\p{L}\p{M}\p{N}]+/gu)].flatMap(({ 0: found, index }) => {
    const word = found
      .normalize("NFD")
      .toLowerCase()
      .replace(/\p{M}+/gu, "");
    return word ? [{ start: index, end: index + found.length, word }] : [];
  });
}

/** The words of a text without the gaps between them. */
const lettersOf = (text: string) =>
  text
    .normalize("NFD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");

const wordsOf = (text: string) => spokenWords(text).map(({ word }) => word);

/** A gap between two digits is part of the number: "20 5" is not 205, and "3.5" is not 35. */
const digitsMeet = (before: string, after: string) =>
  /\p{N}$/u.test(before) && /^\p{N}/u.test(after);

/** Where `part` stands among the words. */
const placesOf = (part: readonly string[], words: readonly string[]) =>
  words.flatMap((_, at) => (part.every((word, index) => words[at + index] === word) ? [at] : []));

const MAX_PARTS = 64;
const MAX_SPELLINGS = 64;
/** Whatever else stands in a spelling is lost in the comparison: "rock & roll" would be "rock roll". */
const WRITTEN = /^[\p{L}\p{M}\p{N}\s.,:'’-]+$/u;
const digitsOf = (words: readonly string[]) => words.join("").replace(/\P{N}+/gu, "");

/** What of a model's answer can be used: spellings of words that the passphrase has. */
export function usableSpellings(
  passphrase: string,
  answer: readonly PassphraseSpelling[],
): PassphraseSpelling[] {
  const words = wordsOf(passphrase);
  const seen = new Set<string>();
  return answer.slice(0, MAX_PARTS).flatMap(({ part, spellings }) => {
    const partWords = wordsOf(part);
    if (!partWords.length || !placesOf(partWords, words).length) return [];
    seen.add(`${partWords.join(" ")}=${partWords.join(" ")}`);
    const digits = digitsOf(partWords);
    const usable = spellings.slice(0, MAX_SPELLINGS).filter((spelling) => {
      const written = wordsOf(spelling);
      const writtenDigits = digitsOf(written);
      const same = `${partWords.join(" ")}=${written.join(" ")}`;
      if (
        !WRITTEN.test(spelling) ||
        !written.length ||
        seen.has(same) ||
        (digits && writtenDigits && digits !== writtenDigits)
      )
        return false;
      seen.add(same);
      return true;
    });
    return usable.length ? [{ part, spellings: usable }] : [];
  });
}

/** The later of two ends, where either can be missing. */
const later = (one: number | undefined, other: number | undefined) =>
  one === undefined || (other !== undefined && other > one) ? other : one;

/**
 * Finds where a text says the passphrase in any of its spellings. What opens the line and what is
 * scrubbed both come from here, so nothing can open it and stay in the transcript.
 *
 * Words may also be joined or split, as in "blue bird" for "bluebird". One side has to have it as one
 * word: "an ice" is not "a nice".
 */
export function passphraseFinder(
  passphrase: string,
  spellings: readonly PassphraseSpelling[] = [],
): PassphraseFinder {
  const words = wordsOf(passphrase);
  // From each place in the passphrase, the words that can come next and the place they lead to.
  // The places past `whole` lie inside a spelling of several words.
  const whole = words.length;
  const next: { word: string; to: number }[][] = words.map((word, at) => [{ word, to: at + 1 }]);
  next.push([]);
  for (const { part, spellings: others } of spellings) {
    const partWords = wordsOf(part);
    if (!partWords.length) continue;
    for (const start of placesOf(partWords, words))
      for (const other of others) {
        const written = wordsOf(other);
        let from = start;
        for (const [index, word] of written.entries()) {
          const isLast = index === written.length - 1;
          const to = isLast ? start + partWords.length : next.push([]) - 1;
          next[from]!.push({ word, to });
          from = to;
        }
      }
  }

  return (text, wordsHeard = () => spokenWords(text)) => {
    if (!whole) return [];
    // Splitting a long text is most of the work. Without gaps, it has to hold one of the first words.
    const letters = lettersOf(text);
    if (!next[0]!.some(({ word }) => letters.includes(word))) return [];
    const heard = wordsHeard();
    // How far the passphrase reaches from a place in it and one in the text, each worked out once.
    const known = new Map<string, number | undefined>();
    const once = (key: string, work: () => number | undefined) => {
      if (!known.has(key)) known.set(key, work());
      return known.get(key);
    };

    /** Where the longest rest of the passphrase from `place` ends, if it is said from word `at` on. */
    const endFrom = (place: number, at: number): number | undefined => {
      if (place === whole) return at;
      if (at === heard.length) return undefined;
      return once(`${place}:${at}`, () => {
        let end = endWithin(place, at, 0, "");
        for (const { word, to } of next[place]!) {
          let joined = "";
          for (let last = at; last < heard.length && joined.length < word.length; last++) {
            if (digitsMeet(joined, heard[last]!.word)) break;
            joined += heard[last]!.word;
            if (joined === word) end = later(end, endFrom(to, last + 1));
          }
        }
        return end;
      });
    };
    /** The same from within one heard word that holds several of the passphrase. */
    const endWithin = (
      place: number,
      at: number,
      from: number,
      before: string,
    ): number | undefined =>
      once(`${place}:${at}:${from}:${/\p{N}$/u.test(before)}`, () => {
        const whatIsHeard = heard[at]!.word;
        let end: number | undefined;
        for (const { word, to } of next[place]!) {
          if (!whatIsHeard.startsWith(word, from) || digitsMeet(before, word)) continue;
          const rest = from + word.length;
          if (rest < whatIsHeard.length) end = later(end, endWithin(to, at, rest, word));
          else if (before) end = later(end, endFrom(to, at + 1));
        }
        return end;
      });

    const spans: TextSpan[] = [];
    for (let at = 0; at < heard.length;) {
      const first = heard[at]!.word;
      // Most words of a text begin nothing, which is quickly seen.
      const begins = next[0]!.some(({ word }) => word.startsWith(first) || first.startsWith(word));
      const end = (begins ? endFrom(0, at) : undefined) ?? at;
      const length = heard.slice(at, end).reduce((sum, { word }) => sum + word.length, 0);
      if (length < PHONE_LINE_PASSPHRASE_MIN_LENGTH) at += 1;
      else {
        spans.push({ start: heard[at]!.start, end: heard[end - 1]!.end });
        at = end;
      }
    }
    return spans;
  };
}
