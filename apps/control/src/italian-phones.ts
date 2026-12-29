export type FoundPhone = Readonly<{ index: number; number?: string | undefined }>;

const GAP = String.raw`(?:[^\S\n]?\(|\)[^\S\n]?|[^\S\n]|[.-])?`;
/** A run of digits that starts like an Italian number, with "055/1234567" as one way to write it. */
const RUN = new RegExp(
  String.raw`(?<![+\d]|\d[.:/-])((?:\+|00)39${GAP})?([038](?:\d{1,3} ?/ ?\d)?(?:${GAP}\d){5,})`,
  "gu",
);
/** "09.00-18.00", "07.01.2027" and "07 01 2027" start like a landline. */
const DATE_OR_HOURS = /^\d{2}(?:[.-]\d{2}(?!\d)| \d{2} (?:19|20)\d{2}(?!\d))/u;
/** The next digits, with no word or line in between that keeps them apart from the number. */
const NEXT_DIGITS = /^[^\p{L}\d\n]*(\d+)/u;

/**
 * The one number that a run starts with. A mobile has ten digits, a freephone line nine, and a
 * landline eight to ten with the zero it keeps after +39. Listings print hours, ratings and counts
 * right behind a landline. So it is only read when it ends in a group of four digits or more, and
 * the digits that come next would make it too long.
 */
function oneNumber(run: string, after: string): string | undefined {
  const groups = run.match(/\d+/gu)!;
  let digits = "";
  for (const [i, group] of groups.entries()) {
    digits += group;
    if (/^(?:3\d{9}|80\d{7})$/u.test(digits)) return digits;
    if (!/^0[1-9]\d{6,8}$/u.test(digits)) continue;
    const next = groups[i + 1] ?? NEXT_DIGITS.exec(after)?.[1] ?? "";
    const isWhole = !next || digits.length + next.length > 10;
    return isWhole && group.length >= 4 ? digits : undefined;
  }
  return undefined;
}

/** The Italian numbers in a text, with or without +39. One without a `number` is in doubt. */
export function italianPhones(text: string): FoundPhone[] {
  return [...text.matchAll(RUN)].map(({ 0: written, 1: prefix, 2: run, index }) => {
    const digits =
      prefix || !DATE_OR_HOURS.test(run!)
        ? oneNumber(run!, text.slice(index + written.length))
        : undefined;
    return { index, number: digits && `+39${digits}` };
  });
}
