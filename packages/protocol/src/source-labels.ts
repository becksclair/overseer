import { z } from "zod";

/** Where something the assistant read came from, when it was neither the owner nor the daemon. */
export const SOURCE_KINDS = [
  "calendar",
  "notes",
  "whatsapp",
  /** Text messages of the owner's phones. */
  "texts",
  "mail",
  "contacts",
  "location",
  "web",
  "files",
  "coding",
  /** The output of a script that the assistant ran in its own session. */
  "script",
  /** What the owner showed on camera or screen. Only words travel. */
  "shown",
  /** Long-term memory. */
  "memory",
  /** Another session of the owner. */
  "session",
  /** What an errand or another call brought back from someone on the phone. */
  "phone",
  /** Any other plugin or connected service. */
  "connector",
  /** Words of someone else, where nobody recorded which of these they came by. */
  "outside",
] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export const sourceLabelSchema = z.strictObject({
  kind: z.enum(SOURCE_KINDS),
  /** A stable ID, such as a chat. It never leaves the daemon. */
  ref: z.string().min(1).optional(),
  /** Whose or which it is, in the source's own words, so it is outside text. */
  name: z.string().min(1).optional(),
  /** Not read for this turn. An earlier one read it, or it came unasked, as in a briefing. */
  isCarried: z.literal(true).optional(),
});
export type SourceLabel = z.infer<typeof sourceLabelSchema>;
export const sourceLabelsSchema = z.array(sourceLabelSchema);

/**
 * What is known of the outside sources behind a text. Each state is spelled out, so that no reader
 * can take one for another:
 * - A list names every source. An empty one says that there are none.
 * - `kept-out` is for a text that memory must not keep. One of its sources always stays out, or
 *   could not be told when it was read.
 * - `unknown` means that nobody recorded them, as before there were labels.
 *
 * Memory keeps only a text whose sources are named.
 */
export const sourcesSchema = z.union([sourceLabelsSchema, z.enum(["kept-out", "unknown"])]);
export type Sources = readonly SourceLabel[] | Exclude<z.infer<typeof sourcesSchema>, unknown[]>;

export const areNamed = (sources: Sources): sources is readonly SourceLabel[] =>
  typeof sources !== "string";

/** What is the owner's own. */
export const OWN_KINDS: readonly SourceKind[] = ["memory", "session"];
/**
 * Whether its labels say that it can hold the words of someone other than the owner. Their memory
 * and their other sessions are the owner's own. What someone else wrote there has `outside` too.
 */
export const holdsOutsideText = (sources: Sources): boolean =>
  areNamed(sources) && sources.some(({ kind }) => !OWN_KINDS.includes(kind));

/**
 * For labels that were stored. Before there was `outside`, a memory that someone else wrote was a
 * memory with their name. The owner's own never had one.
 */
export function fromStored(sources: readonly SourceLabel[]): readonly SourceLabel[];
export function fromStored(sources: Sources): Sources;
export function fromStored(sources: Sources): Sources {
  if (!areNamed(sources)) return sources;
  return sources.map((label) =>
    label.kind === "memory" && label.name ? { ...label, kind: "outside" } : label,
  );
}

const identity = ({ kind, ref, name }: SourceLabel) => JSON.stringify([kind, ref ?? name]);

/** For what the context holds without this turn having read it. */
export const asCarried = (sources: Sources): Sources =>
  areNamed(sources)
    ? sources.map((label) => (label.isCarried ? label : { ...label, isCarried: true }))
    : sources;

/** The ID of a plugin says what kind of source it is. */
const aged = ({ kind, ref }: SourceLabel): SourceLabel => ({
  kind,
  ...(kind === "connector" && ref && { ref }),
  isCarried: true,
});

/** The sources that a context holds something of, for as long as it holds it. */
export class ContextSources {
  readonly #labels = new Map<string, SourceLabel>();
  readonly #onUnnamed?: () => void;
  #unnamed?: Exclude<Sources, readonly SourceLabel[]>;

  /** `onUnnamed` is told once, when the first source without a name comes in. */
  constructor(onUnnamed?: () => void) {
    this.#onUnnamed = onUnnamed;
  }

  /** Of the states without names `kept-out` is the stronger. Neither ever ends. */
  add(sources: Sources): void {
    if (!areNamed(sources)) {
      const isFirst = this.#unnamed === undefined;
      if (this.#unnamed !== "kept-out") this.#unnamed = sources;
      if (isFirst) this.#onUnnamed?.();
      return;
    }
    for (const label of sources) {
      const key = identity(label);
      const known = this.#labels.get(key);
      if (known && !known.isCarried) continue;
      this.#labels.delete(key);
      this.#labels.set(key, known && label.isCarried ? known : label);
    }
  }

  /**
   * A new turn begins. What the last one read keeps its name, since talk goes on about it. Of what
   * is older only the kind stays, or a long conversation would name every chat it ever saw.
   */
  carry(): void {
    const labels = [...this.#labels.values()];
    this.#labels.clear();
    for (const label of labels)
      this.add([label.isCarried ? aged(label) : { ...label, isCarried: true }]);
  }

  /** What a reply given now may draw on. */
  get current(): Sources {
    return this.#unnamed ?? [...this.#labels.values()];
  }
}

/** The sources of something written from several texts. */
export function joinSources(all: Iterable<Sources>): Sources {
  const joined = new ContextSources();
  for (const sources of all) joined.add(sources);
  return joined.current;
}
