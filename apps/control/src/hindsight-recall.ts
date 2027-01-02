import { joinSources, type SourceLabel } from "@overseer/protocol";
import { withLater } from "./hindsight-later.ts";
import { CollectiveMemory } from "./hindsight-collective.ts";
import type { HindsightMemory } from "./hindsight-memory.ts";

export type Claim = {
  entry?: number;
  later?: number[];
  linkedOnly?: true;
  text: string;
  context?: string;
  domain?: string;
  owner?: string | null;
  partial?: boolean;
  part?: number;
  parts?: number;
  sourceRole?: "user" | "assistant";
  speaker?: string;
  listener?: string;
  sourceAuthor?: string;
  /** `sourceAuthor` wrote some of what it was made from, and not all of it or nobody knows. */
  othersWrotePart?: true;
  eventTime?: string;
  timeKind?: string;
  /** The memory service wrote it from what was said. Its time is that of the newest source. */
  derived?: true;
  /** Said on a call and written down by speech recognition. */
  heard?: true;
  /**
   * How many standing rules were saved from the exchange that it is of, or that its sources are of,
   * and were removed or changed since. It can still quote them.
   */
  rulesRemoved?: number;
  rulesChanged?: number;
  /** What it drew on outside. What it says of them is their claim. */
  sources?: readonly SourceLabel[];
};
/** In characters. A call is always told a memory of this length whole, and may be told part of a longer one. */
export const WHOLE_MEMORY_CHARS = 190;

type Dated = Pick<Claim, "sourceRole" | "eventTime">;
const saidAt = ({ eventTime = "" }: Dated) => Date.parse(eventTime);

/** Whether the owner said this after something else, which it can then correct. */
export const saidLater = (later: Dated, than: Dated) =>
  later.sourceRole === "user" && saidAt(later) > saidAt(than);

// Position and links belong to this page, not the identity of the claim.
const claimKey = (claim: Claim) =>
  JSON.stringify({ ...claim, entry: undefined, later: undefined, linkedOnly: undefined });

type Snapshot = {
  results: Claim[];
  firstEnd?: number;
  repeated?: Set<Claim>;
  following?: Map<Claim, Claim[]>;
  truncated?: boolean;
  omitted?: number;
  privateOnly?: boolean;
};
type Cursor = {
  query: string;
  snapshot: Snapshot;
  withdrawals: number;
  index: number;
  offset: number;
  reading?: boolean;
};
type Fragment = Claim & { result: number; offset: number; more: boolean };
export type RecallPage = {
  source: "hindsight";
  trust: "untrusted";
  results: (Claim | Fragment)[];
  page?: {
    partial: boolean;
    more: boolean;
    continuation?: string;
    /** Still to come is what the owner said after something here, which it can correct. */
    ownerSaidLater?: true;
    truncated: boolean;
    omitted: number;
  };
};

/** What a memory draws on outside. The record of someone else does, whatever it drew on itself. */
export const claimSources = ({
  sources = [],
  sourceAuthor,
}: Pick<Claim, "sources" | "sourceAuthor">): readonly SourceLabel[] => [
  ...sources,
  ...(sourceAuthor ? [{ kind: "outside" as const, name: sourceAuthor }] : []),
];

/** What an answer that uses these memories draws on. */
export const recalledSources = (results: readonly Pick<Claim, "sources" | "sourceAuthor">[]) =>
  joinSources([[{ kind: "memory" }], ...results.map(claimSources)]);

// The binding has no model token allowance. Bound each serialized page, including
// Brain's fence and escaping, and keep the remainder in this dispatch only.
const pageBytes = 64 * 1024;
const tag = "untrusted_data_" + "0".repeat(32);
const fenceBytes = Buffer.byteLength(`<${tag} source="hindsight"></${tag}>`);
function bytes(data: unknown) {
  return Buffer.byteLength(JSON.stringify(data).replaceAll("<", "\\u003c"));
}

// A single claim (or its stock MCP qualification) may exceed the whole page.
// Deliver context first and split only at Unicode scalar boundaries.
function fragment(claim: Claim, index: number, offset: number, budget: number) {
  const { text, context = "", ...provenance } = claim;
  const length = context.length + text.length;
  const part = (end: number): Fragment => ({
    ...provenance,
    result: index + 1,
    offset,
    more: end < length,
    ...(offset < context.length && { context: context.slice(offset, end) }),
    text: text.slice(Math.max(0, offset - context.length), Math.max(0, end - context.length)),
  });
  let low = offset;
  let high = Math.min(length, offset + budget);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (bytes(part(mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  const last =
    low <= context.length ? context.charCodeAt(low - 1) : text.charCodeAt(low - context.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) low--;
  if (low <= offset) throw new Error("Hindsight result does not fit the tool envelope");
  return { item: part(low), next: low };
}

/** A continuation is valid for one query on one live binding. Never persist its
 * response or re-run a ranked search to synthesize an unstable next page. */
export class RecallPages {
  readonly #pending = new Map<string, Cursor>();

  readonly #seen = new Set<string>();
  constructor(
    private readonly memory: CollectiveMemory | HindsightMemory,
    private readonly commandId?: string,
  ) {}

  async read(
    { query, continuation }: { query: string; continuation?: string },
    current: () => boolean,
    signal?: AbortSignal,
  ): Promise<RecallPage | undefined> {
    const withdrawals = () =>
      this.memory instanceof CollectiveMemory ? this.memory.withdrawals : 0;
    let snapshot: Snapshot;
    let index = 0;
    let offset = 0;
    if (continuation) {
      const cursor = this.#pending.get(continuation);
      if (!cursor || cursor.reading || cursor.query !== query) return;
      // Only a local page needs a separate revocation check. Reject duplicate
      // consumers before that request and let callers retry an interrupted read.
      cursor.reading = true;
      try {
        if (
          this.memory instanceof CollectiveMemory &&
          (await this.memory.verifyContinuation(signal)) !== cursor.snapshot.privateOnly
        )
          return;
        if (!current() || cursor.withdrawals !== withdrawals()) return;
        this.#pending.delete(continuation);
      } finally {
        cursor.reading = false;
      }
      ({ snapshot, index, offset } = cursor);
    } else {
      snapshot = await this.memory.recall({ query }, current, signal, this.commandId);
      if (!current()) return;
      const fresh: Claim[] = [];
      const rest: Claim[] = [];
      const ranked = new Set<string>();
      for (const claim of snapshot.results) {
        const key = claimKey(claim);
        if (snapshot.repeated?.has(claim) || this.#seen.has(key) || ranked.has(key))
          rest.push(claim);
        else fresh.push(claim);
        ranked.add(key);
      }
      const distinct = withLater(fresh, snapshot.following);
      snapshot = { ...snapshot, results: [...distinct, ...rest], firstEnd: distinct.length };
    }

    const { results: claims, truncated = false, omitted = 0 } = snapshot;
    const results: RecallPage["results"] = [];
    const next = crypto.randomUUID();
    const page = { partial: true, more: true, continuation: next, truncated, omitted };
    let remaining = pageBytes - fenceBytes - bytes({ results, ...page, ownerSaidLater: true });
    const end =
      snapshot.firstEnd !== undefined && (index < snapshot.firstEnd || !continuation)
        ? snapshot.firstEnd
        : claims.length;
    while (index < end) {
      const claim = claims[index]!;
      // Avoid repeatedly serializing an entire large result for each fragment.
      if (!offset && claim.text.length + (claim.context?.length ?? 0) <= remaining) {
        const size = bytes(claim) + (results.length ? 1 : 0);
        if (size <= remaining) {
          results.push(claim);
          this.#seen.add(claimKey(claim));
          remaining -= size;
          index++;
          continue;
        }
      }
      if (results.length) break;
      const piece = fragment(claim, index, offset, remaining);
      results.push(piece.item);
      if (piece.item.more) offset = piece.next;
      else {
        this.#seen.add(claimKey(claim));
        index++;
        offset = 0;
      }
      break;
    }
    const value: RecallPage = { source: "hindsight", trust: "untrusted", results };
    if (index < claims.length) {
      this.#pending.set(next, { query, snapshot, index, offset, withdrawals: withdrawals() });
      const left = claims.slice(index);
      const isCorrectable = results.some((claim) => left.some((later) => saidLater(later, claim)));
      value.page = { ...page, ...(isCorrectable && { ownerSaidLater: true }) };
    } else {
      const partial = truncated || omitted > 0 || claims.some((claim) => claim.partial);
      if (continuation || partial) value.page = { partial, more: false, truncated, omitted };
    }
    return value;
  }
}
