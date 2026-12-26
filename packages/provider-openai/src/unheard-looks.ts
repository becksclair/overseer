import type { Utterance } from "./unheard-answers.ts";

type LookKind = "look" | "mac";
/** What came back from the camera, a screen or the Mac on something the owner had asked. */
type Look = {
  kind: LookKind;
  question: string;
  /** Of the capture it came from. The app that clears one counts them. */
  generation?: number;
  /** Where Live put it on the session clock or, until it says so, the last that was heard before. */
  atMs: number;
};

/** A pause that is no longer than this belongs to what somebody is saying. */
const PAUSE_MS = 1_000;
/**
 * One piece of a transcript. Nobody breaks off sooner than that because someone else began. Two
 * things count as heard although they may not have been: a very short "Wait." after which she stops
 * and they say no more, and words of theirs whose transcript comes so late that her turn is over.
 */
const PIECE_MS = 200;

/** How many times she may answer them until what she says no longer counts as from the look. */
const REPLIES = 2;
/** After a silence as long as this, what she says has something else for a cause. */
const SILENCE_MS = 60_000;

const isHers = ({ role }: Pick<Utterance, "role">) => role === "assistant";

type Stretch = { role: Utterance["role"]; startMs: number; endMs: number };
/**
 * What each side said without a longer pause, in order. A pause in which the other side began to
 * speak ends a stretch, however short it is: "Thanks." and the next question are two of them if she
 * said "Sure." in between.
 */
function stretches(heard: readonly Utterance[]): Stretch[] {
  const found: Stretch[] = [];
  for (const { role, startMs, endMs } of heard.toSorted((a, b) => a.startMs - b.startMs)) {
    const last = found.findLast((one) => one.role === role);
    const other = found.findLast((one) => one.role !== role);
    // Who begins on the last word of the other side still speaks after it.
    const hasOtherBegun = last && other && other.startMs >= last.endMs - PIECE_MS;
    if (last && startMs - last.endMs <= (hasOtherBegun ? PIECE_MS : PAUSE_MS))
      last.endMs = Math.max(last.endMs, endMs);
    else found.push({ role, startMs, endMs });
  }
  return found;
}

/**
 * Whether they may have missed what she said in this stretch: their words covered most of it, or
 * she stopped soon after they had begun and they went on. A word of theirs in between, or on her
 * last one, covers nothing.
 */
function wasTalkedOver(hers: Stretch, theirs: readonly Stretch[]): boolean {
  const over = theirs.filter((one) => one.startMs < hers.endMs && hers.startMs < one.endMs);
  const coveredMs = over.reduce(
    (sum, one) => sum + Math.min(one.endMs, hers.endMs) - Math.max(one.startMs, hers.startMs),
    0,
  );
  return (
    coveredMs > (hers.endMs - hers.startMs) / 2 ||
    over.some((one) => hers.endMs - one.startMs > PIECE_MS && one.endMs >= hers.endMs)
  );
}

/**
 * The looks whose answer the owner may have missed. What she saw is for this call alone, so unlike
 * `UnheardAnswers` nobody is asked whether she told it, and this holds no word of it. Only the times
 * count: what she says first after it is taken for the answer, and it is told unless they talked
 * over that. What either side says later changes nothing.
 */
export class UnheardLooks {
  /** By the append that carried the last part of each. */
  readonly #looks = new Map<string, Look>();
  #heard: Utterance[] = [];
  #lastMs = 0;
  /** What was still open on an earlier connection. This one knows no more of it. */
  readonly #left = new Set<LookKind>();
  /** She has read that they may have missed something, and can still come back to it. */
  #repeating?: { kind: LookKind; replies: number; isReplying: boolean };

  sent(id: string, look: Omit<Look, "atMs">): void {
    this.#looks.set(id, { ...look, atMs: this.#lastMs });
  }

  placed(id: string, atMs: number): void {
    const look = this.#looks.get(id);
    if (look) look.atMs = atMs;
  }

  heard(said: Utterance): void {
    if (this.#looks.size) this.#heard.push(said);
    if (said.startMs - this.#lastMs > SILENCE_MS) this.#repeating = undefined;
    this.#lastMs = Math.max(this.#lastMs, said.endMs || 0);
  }

  /** Those that she was given before this turn of theirs and that they may have missed. */
  missedBefore(turn: { startMs: number }): Look[] {
    return [...this.#looks.values()].filter((look) => {
      if (look.atMs >= turn.startMs) return false;
      if (this.#isMissed(look, turn.startMs)) return true;
      this.letGo(look);
      return false;
    });
  }

  /** She had said nothing since by `untilMs`, or they may not have heard it. */
  #isMissed({ atMs }: Look, untilMs = Infinity): boolean {
    const said = stretches(this.#heard.filter((one) => !isHers(one) || one.startMs >= atMs));
    const theirs = said.filter((one) => !isHers(one));
    const [first, ...later] = said.filter(isHers);
    if (!first || first.startMs >= untilMs) return true;
    // She may only have finished what she was saying when it came.
    const wasSpeaking = this.#heard.some(
      (one) => isHers(one) && one.startMs < atMs && first.startMs - one.endMs <= PIECE_MS,
    );
    return [first, ...(wasSpeaking ? later.slice(0, 1) : [])].some((hers) =>
      wasTalkedOver(hers, theirs),
    );
  }

  /** She told it, or has read that they may have missed it, which is said once. */
  letGo(look: Look): void {
    for (const [id, other] of this.#looks) if (other === look) this.#looks.delete(id);
    if (!this.#looks.size) this.#heard = [];
  }

  /** She has read that they may have missed one of this kind. The Mac is kept back from more. */
  noted(kind: LookKind): void {
    const isMac = kind === "mac" || this.#repeating?.kind === "mac";
    this.#repeating = { kind: isMac ? "mac" : "look", replies: 0, isReplying: false };
  }

  /**
   * Whose turn begins now, and the kind of look that she may repeat in it. All that she says until
   * they speak again is one reply. Which of her words are from the look is not known here, so this
   * errs in both directions: a reply about something else is kept back too, and an answer that she
   * repeats later than that is not.
   */
  begins(role: Utterance["role"]): LookKind | undefined {
    const now = this.#repeating;
    if (!now) return;
    if (role === "user") {
      now.isReplying = false;
      return;
    }
    if (!now.isReplying) now.replies += 1;
    now.isReplying = true;
    if (now.replies > REPLIES) this.#repeating = undefined;
    return this.#repeating?.kind;
  }

  /** What she has read of and not replied to yet. */
  unreplied(): LookKind | undefined {
    return this.#repeating?.replies ? undefined : this.#repeating?.kind;
  }

  /** The connection goes while this is still being looked into. */
  leave(kind: LookKind): void {
    this.#left.add(kind);
  }

  /** What an earlier connection left open, until she has read that. */
  left(): ReadonlySet<LookKind> {
    return this.#left;
  }

  forgetLeft(): void {
    this.#left.clear();
  }

  /**
   * All of them, or those that did not come from a capture of `generation` or a later one. What an
   * earlier connection left open goes either way, since nothing says which capture that was. She
   * still knows what she has read, so what she may repeat stays kept back.
   */
  clear(generation = Infinity): void {
    this.#left.clear();
    for (const look of this.#looks.values())
      if ((look.generation ?? -Infinity) < generation) this.letGo(look);
  }

  /** For a new connection of the same call: that something is open, and neither question nor answer. */
  carried(): UnheardLooks {
    const next = new UnheardLooks();
    for (const kind of this.#left) next.leave(kind);
    for (const look of this.#looks.values()) if (this.#isMissed(look)) next.leave(look.kind);
    return next;
  }
}
