import { z } from "zod";

/** The calls that can still change by themselves: one that is up, or whose brief is being written. */
export type UnsettledCall = readonly [sessionId: string, callId: string];

/**
 * The conversation as one read left it. No event has a number across the legs, so it names the last
 * event of each. It holds no row that a later event or a restart could move.
 */
export type Snapshot = {
  /** When it was read. */
  at: number;
  /** The last event of each leg, by the row of the leg. */
  last: ReadonlyMap<number, number>;
  /**
   * A digest of what the reader was not shown, and of the calls that were over. While it stays the
   * same, nothing that was shown is gone and nothing older has come up.
   */
  settled: string;
  open: readonly UnsettledCall[];
};

export const callKey = (sessionId: string, callId: string) => JSON.stringify([sessionId, callId]);

/** The place of a request, message or call among all: when it last moved. The rest breaks ties. */
export type Position = { at: number; sessionId: string; sequence: number; key: string };

const openSchema = z.array(z.tuple([z.string().min(1), z.string().min(1)]));

/** Hundreds of legs have to fit in a query, so each takes a byte or two. */
export function encodeSnapshot({ at, last, settled, open }: Snapshot): string {
  const bytes: number[] = [];
  const write = (value: number) => {
    for (; value > 127; value = Math.floor(value / 128)) bytes.push((value % 128) | 128);
    bytes.push(value);
  };
  let previous = 0;
  for (const [row, sequence] of last) {
    // Rows follow each other unless a leg was deleted.
    const gap = row - previous - 1;
    write(sequence * 2 + (gap ? 1 : 0));
    if (gap) write(gap);
    previous = row;
  }
  return [
    "1",
    at.toString(36),
    settled,
    Buffer.from(bytes).toString("base64url"),
    open.length ? Buffer.from(JSON.stringify(open)).toString("base64url") : "",
  ].join(".");
}

/** Undefined for anything that this version did not write. */
export function decodeSnapshot(value: string): Snapshot | undefined {
  const [version, at, settled, legs, open, ...rest] = value.split(".");
  if (version !== "1" || !at || !settled || legs === undefined || open === undefined || rest.length)
    return;
  const bytes = Buffer.from(legs, "base64url");
  let offset = 0;
  const read = () => {
    let result = 0;
    for (let scale = 1; ; scale *= 128) {
      const byte = bytes[offset++];
      if (byte === undefined) return Number.NaN;
      result += (byte & 127) * scale;
      if (byte < 128) return result;
    }
  };
  const last = new Map<number, number>();
  let row = 0;
  while (offset < bytes.length) {
    const sequence = read();
    row += 1 + (sequence % 2 ? read() : 0);
    last.set(row, Math.floor(sequence / 2));
  }

  try {
    const time = Number.parseInt(at, 36);
    const calls = openSchema.parse(
      open ? JSON.parse(Buffer.from(open, "base64url").toString()) : [],
    );
    if ([...last].flat().every(Number.isSafeInteger) && new Date(time).toISOString())
      return { at: time, last, settled, open: calls };
  } catch {
    // Not one of ours.
  }
}

const positionSchema = z.tuple([z.int(), z.string(), z.int().nonnegative(), z.string()]);
const BEFORE = "~";

/** Where a page ended, in the conversation as the newest page left it. */
export const encodeBefore = (snapshot: Snapshot, { at, sessionId, sequence, key }: Position) =>
  encodeSnapshot(snapshot) +
  BEFORE +
  Buffer.from(JSON.stringify([at, sessionId, sequence, key])).toString("base64url");

export function decodeBefore(
  value: string,
): { snapshot: Snapshot; position: Position } | undefined {
  const [first = "", last = "", ...rest] = value.split(BEFORE);
  const snapshot = decodeSnapshot(first);
  if (!snapshot || rest.length) return;
  try {
    const [at, sessionId, sequence, key] = positionSchema.parse(
      JSON.parse(Buffer.from(last, "base64url").toString()),
    );
    return { snapshot, position: { at, sessionId, sequence, key } };
  } catch {
    // Not one of ours.
  }
}
