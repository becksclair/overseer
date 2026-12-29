export type FoundPhone = Readonly<{ index: number; number?: string | undefined }>;

const GAP = String.raw`(?:[^\S\n]?\(|\)[^\S\n]?|[^\S\n]|[.-])?`;
/** A run of digits that starts like an Italian number, with "055/1234567" as one way to write it. */
const RUN = new RegExp(
  String.raw`(?<![+\d]|\d[.:/-])((?:\+|00)39${GAP})?([038](?:\d{1,3} ?/ ?\d)?(?:${GAP}\d){5,})`,
  "gu",
);
/** "09.00-18.00", "07.01.2027" and "07 01 2027" start like a landline. */
const DATE_OR_HOURS = /^\d{2}(?:[.-]\d{2}(?!\d)| \d{2} (?:19|20)\d{2}(?!\d))/u;
/** Nothing after the run can belong to it or change what its last digits count. */
const ENDS_THERE = /^[^\S\n]*(?:$|[\n,;)|]|\.(?!\d)|[-–—]\s+(?!\d))/u;

/**
 * The one number that a run starts with. A mobile has ten digits, a freephone line nine, and a
 * landline eight to ten with the zero it keeps after +39. Listings print hours, dates and counts
 * right behind a landline, so it has none unless its end is beyond doubt.
 */
function oneNumber(run: string, after: string): string | undefined {
  const groups = run.match(/\d+/gu)!;
  const starts = groups.map((_, i) => groups.slice(0, i + 1).join(""));
  if (!run.startsWith("0")) return starts.find((digits) => /^(?:3\d{9}|80\d{7})$/u.test(digits));
  const possible = starts.filter((digits) => /^0[1-9]\d{6,8}$/u.test(digits));
  const longest = possible.at(-1);
  if (longest === groups.join("") && ENDS_THERE.test(after)) return longest;
  return possible.length === 1 && groups[starts.indexOf(longest!)]!.length >= 4
    ? longest
    : undefined;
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
