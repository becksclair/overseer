import { z } from "zod";

/** Where something the assistant read came from, when it was neither the owner nor the daemon. */
export const SOURCE_KINDS = [
  "calendar",
  "notes",
  "whatsapp",
  "mail",
  "contacts",
  "location",
  "web",
  "files",
  "coding",
  /** Long-term memory. */
  "memory",
  /** Another session of the owner. */
  "session",
  /** What an errand or another call brought back from someone on the phone. */
  "phone",
  /** Any other plugin or connected service. */
  "connector",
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
 * The outside sources behind a text. An empty list means that there are none. Undefined means that
 * memory must not keep the text: a source is unknown, or it is one that is always kept out.
 */
export type Sources = readonly SourceLabel[] | undefined;

const identity = ({ kind, ref, name }: SourceLabel) => JSON.stringify([kind, ref ?? name]);

/** For what the context holds without this turn having read it. */
export const asCarried = (sources: Sources): Sources =>
  sources?.map((label) => (label.isCarried ? label : { ...label, isCarried: true }));

/** The ID of a plugin says what kind of source it is. */
const aged = ({ kind, ref }: SourceLabel): SourceLabel => ({
  kind,
  ...(kind === "connector" && ref && { ref }),
  isCarried: true,
});

/** The sources that a context holds something of, for as long as it holds it. */
export class ContextSources {
  readonly #labels = new Map<string, SourceLabel>();
  #isKeptOut = false;

  /** Undefined marks something that memory must not keep. */
  add(sources: Sources): void {
    if (!sources) this.#isKeptOut = true;
    for (const label of sources ?? []) {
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
    return this.#isKeptOut ? undefined : [...this.#labels.values()];
  }
}

/** The sources of something written from several texts. */
export function joinSources(all: Iterable<Sources>): Sources {
  const joined = new ContextSources();
  for (const sources of all) joined.add(sources);
  return joined.current;
}
