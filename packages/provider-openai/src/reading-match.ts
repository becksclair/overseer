/**
 * Follows a voice through the text it reads, by the transcript of what it says. The transcript
 * repeats the words as they are written, so an ordinary word has to be the same, and none may be
 * missing or added: one small word can turn a message around. Only what is written with digits or
 * symbols can be said in other words, like "12 percent" for "12%", and only right there. It knows no
 * language, so digits are compared with digits, and a number that is said in words is taken as said.
 */
type Token = {
  word: string;
  end: number;
  digits: string;
  /** Goes on with the number before it, like the "05" of "1.05". */
  goesOn: boolean;
  /** Can be short for a longer word that goes through its letters: "Dr.", "CET", "vs". */
  short: boolean;
  /** Each letter can stand for a word: "CET". */
  isCapitals: boolean;
  /** Can be short for any words: the "lb" of "5 lb", the letters of "e.g." */
  unit: boolean;
};
type Source = {
  tokens: Token[];
  /** How many words can be said there for symbols, before each token and after the last one. */
  room: number[];
  /** Whether a decimal point, or one like it, stands there. */
  points: boolean[];
};

/** These scripts put no spaces between words, so each sign counts as one. */
const UNSPACED = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]\p{M}*`;
const TOKEN = new RegExp(
  String.raw`${UNSPACED}|(?:(?!${UNSPACED})[\p{L}\p{N}]\p{M}*)+(?:['’](?:(?!${UNSPACED})\p{L}\p{M}*)+)*`,
  "gu",
);
const SYMBOL = /[\p{S}%‰&@#*/\\_§]/gu;
/** A mark without a space around it, like the dot of an address or the hyphen of a code. */
const JOINT = /^\p{P}$/u;
const LETTERS_IN_SHORT = 5;
/** A period that does not end a sentence, like the one of "approx. 5". */
const INSIDE = /^\.\s*[\p{Ll}\p{Nd}]/u;
const NO_VOWEL = /^[b-df-hj-np-tv-xz]+$/u;

/** What a digit or a symbol takes in words, at most: "ninety nine", "degrees", "por ciento". */
const WORDS_PER_DIGIT = 2;
const WORDS_PER_SYMBOL = 3;
/** So much was read as written after a difference that it is not only a word that comes late. */
const SETTLED_AFTER = 3;
/** So many words that are not in the text are no other way to say what is in it. */
const STRANGE_WORDS = 6;

const fold = (word: string) =>
  word
    .normalize("NFKD")
    .replace(/[\p{M}'’]/gu, "")
    .toLowerCase();
const digitsOf = (word: string) =>
  Array.from(word.matchAll(/\p{Nd}/gu), ([digit]) => digitValue(digit)).join("");
/** Every script has its ten digits in a row, from zero on. */
function digitValue(digit: string) {
  let value = 0;
  for (let code = digit.codePointAt(0)! - 1; value < 9; value += 1, code -= 1)
    if (!/^\p{Nd}$/u.test(String.fromCodePoint(code))) break;
  return value;
}

function read(text: string): Source {
  const found = [...text.matchAll(TOKEN)];
  const gaps = Array.from({ length: found.length + 1 }, (_, index) => {
    const before = found[index - 1];
    return text.slice(before ? before.index + before[0].length : 0, found[index]?.index);
  });
  const digits = found.map(([word]) => digitsOf(word));
  const isJoint = (index: number) => index > 0 && index < found.length && JOINT.test(gaps[index]!);
  const points = gaps.map((gap, index) =>
    Boolean(/^[.,]$/u.test(gap) && digits[index - 1] && digits[index]),
  );
  const room = gaps.map((gap, index) => {
    const symbols = gap.match(SYMBOL)?.length ?? (isJoint(index) ? 1 : 0);
    // The "cents" of "1 dollar and 50 cents".
    return symbols * WORDS_PER_SYMBOL + (points[index - 1] ? 1 : 0);
  });
  const tokens = found.map(([written], index) => {
    const word = fold(written);
    const end = found[index]!.index + written.length;
    const isCapitals = word.length > 1 && written === written.toUpperCase() && written !== word;
    const isDotted = INSIDE.test(text.slice(end));
    const unit =
      Boolean(digits[index - 1]) ||
      (word.length === 1 && (isJoint(index) || isJoint(index + 1))) ||
      (isCapitals && isDotted);
    const short =
      word.length <= LETTERS_IN_SHORT && (unit || isCapitals || NO_VOWEL.test(word) || isDotted);
    const goesOn = isJoint(index) && Boolean(digits[index - 1] && digits[index]);
    return { word, end, digits: digits[index]!, goesOn, short, isCapitals, unit: unit && short };
  });
  return { tokens, room, points };
}

/** The longest run of words, in order, that both have. Of equal ones, the first in the text. */
function common(text: readonly Token[], said: readonly Token[]): [number, number][] {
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

const joined = (tokens: readonly Token[]) => tokens.map(({ word }) => word).join("");

/** Whether some words can stand for a short form. */
function spellsOut({ word, short, isCapitals, unit }: Token, words: readonly Token[]) {
  if (!short) return false;
  if (unit && joined(words).length >= 3 * word.length) return true;
  // "DO" is no short form of "don't".
  if (isCapitals && !NO_VOWEL.test(word) && words.length < 2) return false;
  return words.some((_, from) => {
    const letters = joined(words.slice(from));
    let at = 0;
    for (const letter of letters) if (letter === word[at]) at += 1;
    return at === word.length && letters[0] === word[0] && letters.length >= word.length + 2;
  });
}

/** Whether some words in a row make up this one: "p. m." for "pm". */
const isSpelled = (word: string, words: readonly Token[]) =>
  words.some((_, from) => {
    let left = word;
    for (const { word: part } of words.slice(from)) {
      if (!left || !left.startsWith(part)) break;
      left = left.slice(part.length);
    }
    return !left;
  });

/** The letters of a code or of an amount with its unit: the "x" of "X123", the "kg" of "5kg". */
const lettersOf = (token: Token): Token[] => {
  if (!token.digits) return [token];
  const word = token.word.replace(/\p{N}/gu, "");
  const unit = /^\p{N}/u.test(token.word) && word.length <= LETTERS_IN_SHORT;
  return word ? [{ ...token, word, digits: "", unit, short: unit || NO_VOWEL.test(word) }] : [];
};

/** Where one number ends and another begins. A decimal point does so, and one before thousands not. */
function borders(numbers: readonly Token[]) {
  const all = new Set<number>();
  const firm: number[] = [];
  let at = 0;
  for (const { digits, goesOn } of numbers) {
    all.add(at);
    if (goesOn && at && digits.length !== 3) firm.push(at);
    at += digits.length;
  }
  return { all, firm };
}

/** "06:45" can be said as "6 45", and "480913" as "480 913". But "1.05" is neither "1.5" nor "10.5". */
function hasSameDigits(written: readonly Token[], said: readonly Token[]) {
  const [text, voice] = [written, said].map((tokens) => tokens.filter(({ digits }) => digits)) as [
    Token[],
    Token[],
  ];
  const ways = (numbers: readonly Token[]) => [
    numbers.map(({ digits }) => digits).join(""),
    numbers
      .map(({ digits, goesOn }) => (goesOn ? digits : digits.replace(/^0+(?=.)/u, "")))
      .join(""),
  ];
  const [exact] = ways(text);
  if (exact !== ways(voice)[0]) return ways(text).some((way) => ways(voice).includes(way));
  const [a, b] = [borders(text), borders(voice)];
  return a.firm.every((at) => b.all.has(at)) && b.firm.every((at) => a.all.has(at));
}

/** Whether `said` is a way to say this part of the text, of which no word was said as written. */
function isSaid(written: readonly Token[], room: number, said: readonly Token[]): boolean {
  const digits = joined(written.filter((token) => token.digits)).replace(/\D/gu, "");
  if (!digits && joined(written) === joined(said)) return true;
  const inWords = digits.length > 0 && !said.some((token) => token.digits);
  if (!inWords && !hasSameDigits(written, said)) return false;

  const words = said.flatMap(lettersOf);
  // Every digit takes a letter at least, but for the zeros of a round number.
  if (inWords && joined(words).length < Math.max(1, digits.replace(/0+$/u, "").length))
    return false;
  // In words, "3rd" is "third".
  const plain = inWords ? written.filter((token) => !token.digits) : written.flatMap(lettersOf);
  const shorts = plain.filter(({ word }) => !isSpelled(word, words));
  if (!shorts.every((token) => spellsOut(token, words))) return false;
  const most =
    plain.length +
    room +
    shorts.length * WORDS_PER_SYMBOL +
    (inWords ? digits.length * WORDS_PER_DIGIT : 0);
  return words.length <= most;
}

const sum = (counts: readonly number[]) => counts.reduce((total, count) => total + count, 0);

export type ReadingMatch = {
  /** Where in the text the last word is that was said. */
  reach: number;
  /** The text was said to its end, and nothing else. */
  complete: boolean;
  /** How many words were said. */
  words: number;
  /** Something else was said, or something was left out. */
  strayed: boolean;
  /** If nothing more comes, something else was said. Without it, the voice only stopped early. */
  strayedAtEnd: boolean;
};

export function matchReading(text: string, transcript: string): ReadingMatch {
  const { tokens, room, points } = read(text);
  const said = read(transcript).tokens;
  const pairs = common(tokens, said);
  const last = pairs.length;

  /** What is written and what was said between two of the words that are the same. */
  const between = (index: number, through = index) => {
    const [i, j] = pairs[index - 1] ?? [-1, -1];
    const [nextI, nextJ] = pairs[through] ?? [tokens.length, said.length];
    return {
      start: i + 1,
      // The rest of a number has to be said in digits as well: "1,284" is no "1".
      isInDigits: nextI > i + 1 && Boolean(points[i + 1] || points[nextI]),
      hasPoint: points.slice(i + 1, nextI + 1).some(Boolean),
      written: tokens.slice(i + 1, nextI),
      room: sum(room.slice(i + 1, nextI + 1)),
      spoken: said.slice(j + 1, nextJ),
    };
  };
  const agrees = (index: number) => {
    const { written, spoken, room: words, isInDigits } = between(index);
    if (!written.length && !spoken.length) return true;
    if (isInDigits && !spoken.some(({ digits }) => digits)) return false;
    return isSaid(written, words, spoken);
  };
  /** "1.50 dollars" can be said as "1 dollar and 50 cents", which is another order. */
  const isReordered = (index: number) =>
    [index - 2, index - 1, index].some((from) =>
      [1, 2].some((more) => {
        if (from < 0 || from + more < index || from + more > last) return false;
        const { written, room: words, spoken, hasPoint } = between(from, from + more);
        const isMoved = Array.from({ length: more + 1 }, (_, at) => between(from + at)).some(
          (part) => part.written.length > 0,
        );
        const isSame =
          hasSameDigits(written, spoken) &&
          written.every(({ word, digits }) => digits || isSpelled(word, spoken));
        return (
          hasPoint && isMoved && isSame && spoken.length <= written.length + Math.max(0, words)
        );
      }),
    );
  const differs = (index: number) => !agrees(index) && !isReordered(index);
  const isFollowed = (index: number) => {
    const from = pairs[index];
    const to = pairs[index + SETTLED_AFTER - 1];
    return Boolean(
      from && to && to[0] - from[0] === SETTLED_AFTER - 1 && to[1] - from[1] === SETTLED_AFTER - 1,
    );
  };

  const differences = pairs.map((_, index) => index).filter(differs);
  const isEndSaid = !differs(last);
  const open = isEndSaid ? differences : [...differences, last];
  /** What was said in places where the text has something else, but for what symbols can take. */
  const strange = open.map((index) => {
    const { start, written, spoken } = between(index);
    const near = written.slice(0, STRANGE_WORDS);
    const symbols = sum(room.slice(start, start + near.length + 1));
    return spoken.length - symbols - sum(near.map(({ digits }) => digits.length)) * WORDS_PER_DIGIT;
  });
  return {
    reach: tokens[pairs.at(-1)?.[0] ?? -1]?.end ?? 0,
    words: said.length,
    complete: Boolean(transcript.trim()) && !open.length,
    strayed:
      differences.some(isFollowed) ||
      sum(strange.map((words) => Math.max(0, words))) > STRANGE_WORDS,
    strayedAtEnd: differences.length > 0 || (!isEndSaid && between(last).spoken.length > 0),
  };
}
