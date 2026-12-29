/** What is known of a quiet that the owner asked for. All connections of a call share one. */
export type Quiet = {
  /** What they had said when it was last read. */
  words?: string;
  /** How often it was read. Each reading goes by its number, since they can end in any order. */
  readings: number;
  /** The readings that have not ended and can still change something. */
  open: Set<number>;
  /** The newest reading that came to an answer. */
  answered: number;
  /** The wishes found since they last wanted none, oldest first, as far as they can still count. */
  wishes: Wish[];
  /** Reads once more what they said last, since that failed. */
  again?: (() => void) | undefined;
  /** Settles once it is known whether they want quiet. */
  known?: ReturnType<typeof Promise.withResolvers<void>>;
  /**
   * They are away since they "asked" for quiet, or may be: results wait and that was still "unread".
   * It lasts until the end of the turn in which they are back, also in standby.
   */
  away?: "asked" | "unread" | undefined;
};
type Wish = { readAs: number; words: string };
export const newQuiet = (): Quiet => ({
  readings: 0,
  open: new Set(),
  answered: 0,
  wishes: [],
});
/** The newest answer decides. Until then one that is still open can, also if a newer one failed. */
export const isQuietKnown = ({ open, answered }: Quiet) => [...open].every((one) => one < answered);
/**
 * With which words they asked for it. The first reading that finds it has them, or a later one of the
 * same turn. After that one can end with a hum.
 */
export const wishAfter = ({ wishes }: Quiet, after: number) =>
  wishes
    .filter(({ readAs }) => readAs > after)
    .reduce<Wish | undefined>(
      (wish, next) => (!wish || next.words.includes(wish.words) ? next : wish),
      undefined,
    );
/** Takes in what a reading came to, or that it failed. */
export function endReading(quiet: Quiet, wish: Wish, isAsked: boolean | undefined): void {
  const { readAs } = wish;
  // They have wanted none since.
  if (!quiet.open.delete(readAs)) return;
  if (isAsked !== undefined) quiet.answered = Math.max(quiet.answered, readAs);
  if (isAsked) quiet.wishes = [...quiet.wishes, wish].toSorted((a, b) => a.readAs - b.readAs);
  if (isAsked === false) {
    quiet.wishes = quiet.wishes.filter((one) => one.readAs > readAs);
    for (const one of quiet.open) if (one < readAs) quiet.open.delete(one);
  }
  // Each that is open can turn out to be the last that wanted none. Then the first after it counts.
  const counting = new Set([0, ...quiet.open].map((after) => wishAfter(quiet, after)));
  quiet.wishes = quiet.wishes.filter((one) => counting.has(one));
}
