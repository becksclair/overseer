/** How many items the chat shows at first, and how many more each time the reader comes near an end. */
const FIRST = 40;
const STEP = 8;

/**
 * The part of a long conversation that is laid out, by the keys of its items. The end stays open:
 * what arrives is shown until the reader has gone so far back that the newest items were left out.
 */
export function createRange<T>(keyOf: (item: T) => string) {
  let items: readonly T[] = [];
  let shown: readonly T[] = [];
  let start: string | undefined;
  let end: string | undefined;
  /** Where the first shown item was, counted from the end, in case it is gone. */
  let fromEnd = FIRST;

  let wanted: ((item: T) => boolean) | undefined;

  const indexOf = (key: string | undefined) =>
    key === undefined ? -1 : items.findIndex((item) => keyOf(item) === key);
  const first = () => {
    const at = indexOf(start);
    return at >= 0 ? at : Math.max(0, items.length - fromEnd);
  };
  const last = () => {
    const at = indexOf(end);
    return at >= 0 ? at : items.length - 1;
  };
  function set(from: number, to: number) {
    from = Math.max(0, from);
    start = from < items.length ? keyOf(items[from]!) : undefined;
    end = to >= items.length - 1 ? undefined : keyOf(items[to]!);
    fromEnd = items.length - from;
  }
  return {
    /** Takes all items, and returns those to lay out. */
    apply(next: readonly T[]): readonly T[] {
      items = next;
      // The end of the conversation is open until the reader leaves the first items behind.
      if (start !== undefined) set(first(), last());
      const at = wanted ? items.findIndex(wanted) : -1;
      wanted = undefined;
      if (at >= 0 && (at < first() || at > last())) set(at - STEP, at + STEP);
      shown = items.slice(first(), last() + 1);
      return shown;
    },
    shown: () => shown,
    /** How many items come before the first one that is laid out. */
    above: () => first(),
    reachesEnd: () => end === undefined,
    /** Adds older items, and leaves out this many at the end. Returns whether there were any. */
    older(leaveOut = 0): boolean {
      const from = first();
      if (!from) return false;
      set(from - STEP, last() - leaveOut);
      return true;
    },
    newer(leaveOut = 0): boolean {
      if (end === undefined) return false;
      set(first() + leaveOut, last() + STEP);
      return true;
    },
    /** Goes to the item that this is true of, with the items that come next. */
    around(matches: (item: T) => boolean) {
      wanted = matches;
    },
    reset() {
      start = end = wanted = undefined;
      fromEnd = FIRST;
    },
  };
}
