export type FoundPhone = Readonly<{ index: number; number?: string | undefined }>;

const HOUR = String.raw`(?:[01]?\d|2[0-4])`;
const CLOCK = String.raw`${HOUR}[.:][0-5]\d`;
const RANGE = String.raw`${HOUR}(?:[.:][0-5]\d)?\s?[-–/]\s?${HOUR}(?:[.:][0-5]\d)?`;
const DAY = String.raw`(?:0?[1-9]|[12]\d|3[01])`;
const MONTH = String.raw`(?:0?[1-9]|1[0-2])`;
/** Dates and opening hours, which listings print right beside the number. */
const NOT_A_PHONE = new RegExp(
  String.raw`(?<!\d|\d[.:/-])(?:\d{4}-${MONTH}-${DAY}|${DAY}([./-])${MONTH}\1(?:\d{4}|\d{2})|${RANGE}|${CLOCK}|24 su (?:24|7)|\d{1,3}\s?(?:ore|h|hours?|giorni|days|euro)(?!\p{L})|\d{1,3}\s?€)(?!\d|[.:/-]\d)`,
  "giu",
);

const GAP = String.raw`(?:\s?\(|\)\s?|[\s.-])?`;
/** A run of digits that starts like an Italian number, with "055/1234567" as one way to write it. */
const RUN = new RegExp(
  String.raw`(?<![+\d]|\d[./-])((?:\+|00)39${GAP})?([038](?:\d{1,3}\s?/\s?\d)?(?:${GAP}\d){5,})(?!${GAP}\d|\s?[/:]\s?\d)`,
  "gu",
);

/**
 * The part of a run that is one number. A mobile has ten digits, a freephone line nine, and a
 * landline eight to ten with the zero it keeps after +39. Undefined when what follows leaves the end
 * in doubt.
 */
function oneNumber(run: string): string | undefined {
  const size = run.startsWith("8") ? 9 : 10;
  const groups = run.match(/\d+/gu)!;
  let digits = "";
  let last = "";
  for (last of groups) {
    digits += last;
    if (digits.length >= size) break;
  }
  if (digits.length === size && /^(?:3|80)/u.test(digits)) return digits;
  if (!digits.startsWith("0") || digits.length < 8 || digits.length > size) return undefined;
  const isWhole = digits.length === size || digits.length === groups.join("").length;
  // A lone last digit can just as well count something else.
  return isWhole && last.length > 1 ? digits : undefined;
}

/** The Italian numbers in a text, with or without +39. */
export function italianPhones(text: string): FoundPhone[] {
  const masked = text.replace(NOT_A_PHONE, (found) => "_".repeat(found.length));
  return [...masked.matchAll(RUN)].map(({ index, 2: run }) => {
    const digits = oneNumber(run!);
    return { index, number: digits && `+39${digits}` };
  });
}
