/** How far a request has come: what counts as doing something for it again depends on that. */
export type RequestProgress = {
  /** How often Overseer has sent it back, for the rest of it or for another try. */
  run: number;
  /** How often the owner has added something to it. */
  additions: number;
  /**
   * This run follows a reply, and no word of the owner has reached it since. Overseer started it by
   * itself, so whatever that reply asked them is still open.
   */
  isOwnerSilent?: boolean;
};

/**
 * Whether a request that stands at `now` would do again what it did `then`. Only an earlier run
 * counts: within one run a call can be wanted twice, as in any request.
 *
 * `unasked`: the owner has said nothing since, so nobody wants it twice. `unclear`: they have, and
 * only they know whether that asks for it again.
 */
export function repetition(
  then: RequestProgress,
  now: RequestProgress,
): "unasked" | "unclear" | undefined {
  if (then.run >= now.run) return;
  return then.additions < now.additions ? "unclear" : "unasked";
}

/** What a request did, and how far it had come. */
export class RequestRecord<T> {
  constructor(
    private readonly now: () => RequestProgress = () => ({ run: 0, additions: 0 }),
    private readonly done: { what: T; at: RequestProgress }[] = [],
  ) {}

  /** The same record for work that this run starts, and that stays its work once it is over. */
  forThisRun(): RequestRecord<T> {
    const { run, isOwnerSilent = false } = this.now();
    return new RequestRecord(() => ({ ...this.now(), run, isOwnerSilent }), this.done);
  }

  /** The same record for a run that goes on with it, and has a count of its own. */
  seenBy(now: () => RequestProgress): RequestRecord<T> {
    return new RequestRecord(now, this.done);
  }

  /** The same for what an answer of the owner brings back once the run is over. It repeats nothing. */
  afterAnswer(): RequestRecord<T> {
    return this.seenBy(() => ({ run: 0, additions: this.now().additions }));
  }

  /** The owner has added something. A later run may count that anew. */
  ownerAdded() {
    for (const one of this.done) one.at = { ...one.at, additions: -1 };
  }

  /** Nobody has asked for what this run does, so what leaves or destroys something needs a card. */
  get isOwnerSilent(): boolean {
    return this.now().isOwnerSilent === true;
  }

  add(what: T) {
    this.done.push({ what, at: this.now() });
  }

  /** What was done for the request so far, by any run of it. */
  some(is: (what: T) => boolean): boolean {
    return this.done.some(({ what }) => is(what));
  }

  /** What an earlier run did, oldest first. */
  earlier() {
    const now = this.now();
    return this.done.flatMap(({ what, at }) => {
      const repeat = repetition(at, now);
      return repeat ? [{ what, repeat }] : [];
    });
  }

  /**
   * All that this request did, oldest first, also in this run, for what the owner allows only once.
   */
  all() {
    const { additions } = this.now();
    return this.done.map(({ what, at }) => ({ what, hasOwnerAdded: at.additions < additions }));
  }

  /** What an earlier run did that nobody has asked for again. */
  unasked(): T[] {
    return this.earlier().flatMap(({ what, repeat }) => (repeat === "unasked" ? [what] : []));
  }
}
