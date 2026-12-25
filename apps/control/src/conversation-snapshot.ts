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
  /** The row of the last connection of a call. Rows grow, whatever the clock does. */
  calls: number;
  open: readonly UnsettledCall[];
};

/**
 * A snapshot on its way through a client. The check is a digest of all the position says and of the
 * history that it stands for, so it fails once either is another one.
 */
export type Checked = { snapshot: Snapshot; check: string };

export const callKey = (sessionId: string, callId: string) => JSON.stringify([sessionId, callId]);

/** The place of a request, message or call among all: when it last moved. The rest breaks ties. */
export type Position = { at: number; sessionId: string; sequence: number; key: string };

const VERSION = "2";
const CHECK = /^[\w-]{22}$/u;
const openSchema = z.array(z.tuple([z.string().min(1), z.string().min(1)]));

/** Hundreds of legs have to fit in a query, so each takes a byte or two. */
export function encodeSnapshot({ at, last, calls, open }: Snapshot, check: string): string {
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
    VERSION,
    at.toString(36),
    calls.toString(36),
    check,
    Buffer.from(bytes).toString("base64url"),
    open.length ? Buffer.from(JSON.stringify(open)).toString("base64url") : "",
  ].join(".");
}

/** Undefined for anything that this version did not write. */
export function decodeSnapshot(value: string): Checked | undefined {
  const [version, at, connection, check, legs, open, ...rest] = value.split(".");
  if (
    version !== VERSION ||
    !at ||
    !connection ||
    !check ||
    !CHECK.test(check) ||
    legs === undefined ||
    open === undefined
  )
    return;
  if (rest.length) return;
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
    const calls = Number.parseInt(connection, 36);
    const unsettled = openSchema.parse(
      open ? JSON.parse(Buffer.from(open, "base64url").toString()) : [],
    );
    const snapshot = { at: time, last, calls, open: unsettled };
    // Decoding forgives characters that no position has, and the check does not cover them.
    if (
      [time, calls, ...[...last].flat()].every(Number.isSafeInteger) &&
      new Date(time).toISOString() &&
      encodeSnapshot(snapshot, check) === value
    )
      return { snapshot, check };
  } catch {
    // Not one of ours.
  }
}

const positionSchema = z.tuple([z.int(), z.string(), z.int().nonnegative(), z.string()]);
const BEFORE = "~";

/** Where a page ended, in the conversation as the newest page left it. */
export const encodeBefore = (
  snapshot: Snapshot,
  { at, sessionId, sequence, key }: Position,
  check: string,
) =>
  encodeSnapshot(snapshot, check) +
  BEFORE +
  Buffer.from(JSON.stringify([at, sessionId, sequence, key])).toString("base64url");

export function decodeBefore(value: string): (Checked & { position: Position }) | undefined {
  const [first = "", last = "", ...rest] = value.split(BEFORE);
  const checked = decodeSnapshot(first);
  if (!checked || rest.length) return;
  try {
    const [at, sessionId, sequence, key] = positionSchema.parse(
      JSON.parse(Buffer.from(last, "base64url").toString()),
    );
    const position = { at, sessionId, sequence, key };
    if (encodeBefore(checked.snapshot, position, checked.check) === value)
      return { ...checked, position };
  } catch {
    // Not one of ours.
  }
}
