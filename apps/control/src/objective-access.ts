import type { Database } from "bun:sqlite";
import {
  joinSources,
  type Objective,
  type ObjectiveOrigin,
  type ObjectiveSummary,
  type Sources,
  type TurnRef,
} from "@overseer/protocol";
import type { OperatorLane } from "@overseer/operator-contract";
import type { ContextPointerStore } from "./context-pointers.ts";
import {
  everythingBehind,
  objectiveSources,
  seenByOthers,
  summarize,
  type ObjectiveAuthor,
} from "./objective-changes.ts";
import type { ObjectiveStore } from "./objective-store.ts";
import { lentSources } from "./source-labels.ts";

/** The request that is answered, and what the thread drew on by now. The host says so. */
export type ObjectiveRequest = {
  silent?: boolean;
  turn?: TurnRef;
  earlier?: TurnRef[];
  sources: Sources;
  phoneCall?: string;
};

/** What the reader is given, with what it draws on. Both go into the thread together. */
export type Drawn<T> = T & { sources: Sources };

type Change =
  | "allowGrant"
  | "allowPurchase"
  | "create"
  | "update"
  | "correct"
  | "merge"
  | "pause"
  | "end";
type Input<K extends Change> = K extends "create" | "merge"
  ? [input: Parameters<ObjectiveStore[K]>[0]]
  : [id: string, input: Parameters<ObjectiveStore[Exclude<K, "create" | "merge">]>[1]];

/**
 * The objectives as one Brain thread reads and changes them, in the chat or for a call. Make one for
 * each request. Whatever it hands out is recorded as read by the thread first, so that forgetting
 * reaches the thread, the call that it tells, and every text that it writes in an objective later.
 * Text that is kept out is not in it, only that there is some.
 */
export class ThreadObjectives {
  readonly #database: Database;
  readonly #store: ObjectiveStore;
  readonly #pointers: ContextPointerStore;
  readonly #sessionId: string;
  readonly #lane: OperatorLane;
  readonly #threadId: string | undefined;
  /** What this request was given. */
  readonly #given = new Map<string, Sources>();

  constructor(
    ledger: {
      database: Database;
      objectives: ObjectiveStore;
      contextPointers: ContextPointerStore;
    },
    { sessionId, lane }: { sessionId: string; lane: OperatorLane },
  ) {
    this.#database = ledger.database;
    this.#store = ledger.objectives;
    this.#pointers = ledger.contextPointers;
    this.#sessionId = sessionId;
    this.#lane = lane;
    this.#threadId = this.#pointers.threadOf(sessionId, lane);
  }

  /** Those that go on soonest come first. A new one has to name the open ones as `seenOpen`. */
  list(which: { isOpen?: boolean } = {}): Drawn<{ objectives: ObjectiveSummary[] }> {
    const shown = this.#store.list(which).flatMap(({ id }) => this.#show(id) ?? []);
    return { objectives: shown.map(summarize), sources: this.#sourcesOf(shown) };
  }

  /** One of them as it is now, with the owner's words that started it. */
  read(id: string): Drawn<{ objective: Objective; origin: ObjectiveOrigin | null }> | undefined {
    const objective = this.#show(id);
    return (
      objective && {
        objective,
        origin: this.#store.origin(objective),
        sources: this.#sourcesOf([objective]),
      }
    );
  }

  /** Any change, by the rules of the store, with everything that the thread has read behind it. */
  change<K extends Change>(
    kind: K,
    request: ObjectiveRequest,
    ...input: Input<K>
  ):
    | Drawn<ReturnType<ObjectiveStore[K]>>
    | { ok: false; reason: "source_unavailable"; sources: [] } {
    const author = this.#author(request);
    if (!author) return { ok: false, reason: "source_unavailable", sources: [] };
    const apply = this.#store[kind] as (...all: unknown[]) => ReturnType<ObjectiveStore[K]>;
    const result = apply.call(this.#store, ...input, author);
    const handed = result.ok
      ? [result.objective.id]
      : "current" in result
        ? [result.current.id]
        : "open" in result
          ? result.open.map(({ id }) => id)
          : [];
    const shown = handed.flatMap((id) => this.#show(id) ?? []);
    return { ...result, sources: this.#sourcesOf(shown) };
  }

  #sourcesOf(shown: readonly Objective[]): Sources {
    return joinSources([
      ...shown.map((objective) => lentSources(objectiveSources(objective))),
      ...(shown.length > 0 ? [[{ kind: "session" as const }]] : []),
    ]);
  }

  get #isCurrent(): boolean {
    return (
      this.#threadId !== undefined &&
      this.#pointers.threadOf(this.#sessionId, this.#lane) === this.#threadId
    );
  }

  /** Nothing is awaited between the record and the text. */
  #show(id: string): Objective | undefined {
    const pointer = this.#isCurrent && this.#pointers.getByRef(id, "objective", id);
    const objective = pointer && this.#store.readable(id);
    if (!objective) return undefined;
    this.#pointers.recordRead(this.#sessionId, this.#threadId, [pointer]);
    const shown = seenByOthers(objective);
    this.#given.set(id, this.#sourcesOf([shown]));
    return shown;
  }

  /** Undefined once something that this request was given was taken back, or its thread is over. */
  #author({
    silent,
    turn,
    sources,
    earlier = [],
    phoneCall,
  }: ObjectiveRequest): ObjectiveAuthor | undefined {
    if (!this.#isCurrent) return undefined;
    const read = this.#database
      .query<{ id: string }, [string]>(`
        SELECT DISTINCT o.objective_id AS id FROM leg_reads l
        JOIN objectives o ON o.objective_id = l.source_session_id WHERE l.thread_id = ?
      `)
      .all(this.#threadId!)
      .map(({ id }) => id);
    if ([...this.#given.keys()].some((id) => !read.includes(id))) return undefined;
    return {
      by: "kate",
      ...(silent && { revisesInstructions: true }),
      ...(turn && { turn }),
      ...(phoneCall && { phoneCall }),
      sources: joinSources([sources, ...this.#given.values()]),
      read: [...read.map(everythingBehind), ...earlier],
    };
  }
}
