import type { ChatTimelineRow, IdentifiedRow } from "./model.ts";

export interface Entry {
  row: IdentifiedRow;
  /** Where the row belongs within its leg: the first event that made it. */
  first: number;
  /** The event its content is from. */
  last: number;
  /** When it happened, and never before anything that comes earlier in its leg. */
  at: number;
}

/**
 * The rows of a conversation by time, in whatever order they arrive. Rows of one leg keep the order
 * of its events, because its clock can be wrong. A row without `sequence` comes after all that are
 * there already.
 */
export function createRecords() {
  const entries = new Map<string, Entry>();
  /** The last entry of each leg in `order`. */
  const ends = new Map<string | undefined, Entry>();
  let order: Entry[] = [];
  let sorted = true;
  let arrivals = 0;
  let rows: readonly IdentifiedRow[] | undefined = [];

  /** Whether it could go to the end, where almost every new row belongs. */
  function placedLast(entry: Entry): boolean {
    const before = ends.get(entry.row.sessionId);
    if (before && before.first > entry.first) return false;
    entry.at = Math.max(entry.at, before?.at ?? 0);
    if (entry.at < (order.at(-1)?.at ?? 0)) return false;
    order.push(entry);
    ends.set(entry.row.sessionId, entry);
    return true;
  }
  function sort() {
    sorted = true;
    ends.clear();
    order = Array.from(entries.values()).toSorted((a, b) => a.first - b.first);
    for (const entry of order) {
      entry.at = Math.max(timeOf(entry.row), ends.get(entry.row.sessionId)?.at ?? 0);
      ends.set(entry.row.sessionId, entry);
    }
    // Sorting is stable, so two rows of one leg at the same time keep their order.
    order.sort((a, b) => a.at - b.at);
  }
  return {
    snapshot(selection?: readonly { id: string }[]) {
      return selection
        ? selection.map(({ id }) => entries.get(id)!)
        : Array.from(entries.values()).filter(({ row }) => row.sequence !== undefined);
    },
    restore(saved: readonly Entry[]) {
      const missing = saved.filter(({ row }) => !entries.has(row.id));
      for (const entry of missing) entries.set(entry.row.id, entry);
      sorted = false;
      rows = undefined;
      return missing;
    },
    get: (id: string) => entries.get(id)?.row,
    size: () => entries.size,
    /** Returns the row as it was before, if it was there. An older account of a row changes nothing. */
    add(row: ChatTimelineRow & { id: string }): IdentifiedRow | undefined {
      const known = entries.get(row.id);
      const sequence = row.sequence ?? ++arrivals;
      if (!known) {
        const seenAt = Math.max(Date.now(), sorted ? (order.at(-1)?.at ?? 0) : 0);
        const added: IdentifiedRow = { ...row, firstCreatedAt: row.createdAt, seenAt };
        const entry = { row: added, first: sequence, last: sequence, at: timeOf(added) };
        entries.set(row.id, entry);
        sorted &&= placedLast(entry);
        rows = undefined;
        return;
      }
      const { row: previous } = known;
      const isNewer = row.sequence === undefined || sequence >= known.last;
      const isEarlier = row.sequence !== undefined && sequence < known.first;
      if (isNewer) known.last = sequence;
      if (isEarlier) {
        known.first = sequence;
        sorted = false;
      }
      known.row = {
        ...(isNewer ? row : previous),
        id: row.id,
        firstCreatedAt: isEarlier ? row.createdAt : previous.firstCreatedAt,
        seenAt: previous.seenAt,
      };
      rows = undefined;
      return previous;
    },
    /** Oldest first. The same array until something changes. */
    rows(): readonly IdentifiedRow[] {
      if (!sorted) sort();
      rows ??= order.map(({ row }) => row);
      return rows;
    },
    /** The row that an event of a leg made, or else the one closest to that time. */
    at(
      place: { sessionId: string; at: number; sequence?: number },
      isReadable: (id: string) => boolean = () => true,
    ) {
      const { sessionId, sequence } = place;
      let exact: Entry | undefined;
      let closest: Entry | undefined;
      for (const entry of entries.values()) {
        if (entry.row.sessionId !== sessionId || !isReadable(entry.row.id)) continue;
        const covers = sequence !== undefined && entry.first <= sequence && sequence <= entry.last;
        // A row of work can span many events, among them some that made a row of their own. What an
        // event says is the last row that it made.
        if (covers && (!exact || entry.last - entry.first <= exact.last - exact.first))
          exact = entry;
        if (!closest || Math.abs(entry.at - place.at) < Math.abs(closest.at - place.at))
          closest = entry;
      }
      const found = exact ?? closest;
      return found && { id: found.row.id, isExact: found === exact };
    },
    clear() {
      entries.clear();
      ends.clear();
      order = [];
      sorted = true;
      rows = [];
    },
  };
}

function timeOf(row: IdentifiedRow): number {
  const at = Date.parse(row.firstCreatedAt ?? "");
  return Number.isFinite(at) ? at : row.seenAt!;
}
