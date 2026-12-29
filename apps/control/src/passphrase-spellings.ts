import { PHONE_LINE_PASSPHRASE_MIN_LENGTH } from "@overseer/protocol";

/** Other ways to write a part of the passphrase, such as `harbor` for `harbour` or `42` for `forty two`. */
export type PassphraseSpelling = { part: string; spellings: string[] };

export type TextSpan = { start: number; end: number };
type SpokenWord = TextSpan & { word: string };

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
  return answer.slice(0, MAX_PARTS).flatMap(({ part, spellings }) => {
    const partWords = wordsOf(part);
    if (!partWords.length || !placesOf(partWords, words).length) return [];
    const digits = digitsOf(partWords);
    const usable = spellings.slice(0, MAX_SPELLINGS).filter((spelling) => {
      const written = wordsOf(spelling);
      const writtenDigits = digitsOf(written);
      return (
        WRITTEN.test(spelling) &&
        written.length > 0 &&
        written.join(" ") !== partWords.join(" ") &&
        !(digits && writtenDigits && digits !== writtenDigits)
      );
    });
    return usable.length ? [{ part, spellings: usable }] : [];
  });
}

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
): (text: string) => TextSpan[] {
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

  /** Where the longest passphrase that begins with this word ends. */
  const endFrom = (heard: readonly SpokenWord[], start: number): number | undefined => {
    let end: number | undefined;
    const seen = new Set<string>();
    const reach = (place: number, at: number): void => {
      const key = `${place}:${at}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (place === whole) {
        const letters = heard.slice(start, at).reduce((sum, { word }) => sum + word.length, 0);
        if (letters >= PHONE_LINE_PASSPHRASE_MIN_LENGTH) end = Math.max(end ?? 0, at);
        return;
      }
      if (at === heard.length) return;
      for (const { word, to } of next[place]!) {
        let joined = "";
        for (let last = at; last < heard.length && joined.length < word.length; last++) {
          if (digitsMeet(joined, heard[last]!.word)) break;
          joined += heard[last]!.word;
          if (joined === word) reach(to, last + 1);
        }
      }
      holds(place, at, heard[at]!.word, "");
    };
    /** Whether one heard word is several of the passphrase. */
    const holds = (place: number, at: number, rest: string, before: string): void => {
      for (const { word, to } of next[place]!) {
        if (!rest.startsWith(word) || digitsMeet(before, word)) continue;
        if (word.length < rest.length) holds(to, at, rest.slice(word.length), word);
        else if (before) reach(to, at + 1);
      }
    };
    reach(0, start);
    return end;
  };

  return (text) => {
    if (!whole) return [];
    const heard = spokenWords(text);
    const spans: TextSpan[] = [];
    for (let at = 0; at < heard.length;) {
      const end = endFrom(heard, at);
      if (end === undefined) at += 1;
      else {
        spans.push({ start: heard[at]!.start, end: heard[end - 1]!.end });
        at = end;
      }
    }
    return spans;
  };
}
