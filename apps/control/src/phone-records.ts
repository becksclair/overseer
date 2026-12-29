/** As long as a page of any connected app. Nothing is cut, and the rest is on the next page. */
const PAGE_CHARS = 16_384;

/** As many whole items as fit on a page, and always the first. Returns whether some are left. */
export function* fitting<T>(rows: Iterable<T>): Generator<T, boolean> {
  let room = PAGE_CHARS;
  for (const item of rows) {
    const size = JSON.stringify(item).length;
    if (size > room && room < PAGE_CHARS) return true;
    room -= size;
    yield item;
  }
  return false;
}

export const folded = (value: string) =>
  value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** Whether each word is somewhere in one of the values, however it is written. */
export function hasWords(words: string, values: readonly string[]) {
  const all = values.map(folded);
  return folded(words)
    .split(/\s+/u)
    .every((word) => all.some((value) => value.includes(word)));
}

const digits = (value: string) => value.replace(/\D/gu, "");
/** Shorter ones are the numbers of services, which are complete as they are. */
const LOCAL_DIGITS = 7;
/** Leaves out what only says how a number is dialled from somewhere. */
function dialled(value: string) {
  const local = digits(value).replace(/^0+/u, "");
  return local.length < LOCAL_DIGITS ? digits(value) : local;
}
export function isSameNumber(one: string, other: string) {
  const [a, b] = [dialled(one), dialled(other)];
  if (a === b) return a !== "";
  return Math.min(a.length, b.length) >= LOCAL_DIGITS && (a.endsWith(b) || b.endsWith(a));
}
/** The same for any two that `isSameNumber` joins, so that one can be looked up. */
export const numberKey = (value: string) => dialled(value).slice(-LOCAL_DIGITS);
/** Whether the first says more of a number, such as its country. */
export const isFuller = (one: string, other: string) => dialled(one).length > dialled(other).length;

/** What a refused read says, since a place that was made up would skip what comes before it. */
export const UNCHANGED =
  "A place such as next has to be the one of the last answer, unchanged. Leave it out to read from the start.";
