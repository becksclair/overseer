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
  /** Not read for this turn, but the context still held something drawn from it. */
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

  /** What was read until now was read for an earlier turn. */
  carry(): void {
    for (const [key, label] of this.#labels)
      if (!label.isCarried) this.#labels.set(key, { ...label, isCarried: true });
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
