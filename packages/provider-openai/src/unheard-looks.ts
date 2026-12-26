import type { Utterance } from "./unheard-answers.ts";

type LookKind = "look" | "mac";
/** What came back from the camera, a screen or the Mac on something the owner had asked. */
type Look = {
  kind: LookKind;
  question: string;
  /** Where Live put it on the session clock or, until it says so, the last that was heard before. */
  atMs: number;
};

/** A pause that is no longer than this belongs to what somebody is saying. */
const PAUSE_MS = 1_000;
/** One piece of a transcript. Nobody breaks off sooner than that because someone else began. */
const PIECE_MS = 200;

type Stretch = { startMs: number; endMs: number };
/** What one side said without a longer pause, in order. */
function stretches(heard: readonly Utterance[], role: Utterance["role"], fromMs = -Infinity) {
  const found: Stretch[] = [];
  const said = heard.filter((one) => one.role === role && one.startMs >= fromMs);
  for (const { startMs, endMs } of said.toSorted((a, b) => a.startMs - b.startMs)) {
    const last = found.at(-1);
    if (last && startMs - last.endMs <= PAUSE_MS) last.endMs = Math.max(last.endMs, endMs);
    else found.push({ startMs, endMs });
  }
  return found;
}

/**
 * Whether what she said from `fromMs` on may have been missed: their words covered most of it, or
 * she stopped soon after they had begun and they went on. A word of theirs in between, or on her
 * last one, covers nothing.
 */
function wasTalkedOver(heard: readonly Utterance[], fromMs: number): boolean {
  const theirs = stretches(heard, "user");
  return stretches(heard, "assistant", fromMs).some((hers) => {
    const over = theirs.filter((one) => one.startMs < hers.endMs && hers.startMs < one.endMs);
    const coveredMs = over.reduce(
      (sum, one) => sum + Math.min(one.endMs, hers.endMs) - Math.max(one.startMs, hers.startMs),
      0,
    );
    return (
      coveredMs > (hers.endMs - hers.startMs) / 2 ||
      over.some((one) => hers.endMs - one.startMs > PIECE_MS && one.endMs >= hers.endMs)
    );
  });
}

/**
 * The looks whose answer the owner may have missed. What she saw is for this call alone, so unlike
 * `UnheardAnswers` nobody is asked whether she told it, and this holds no word of it. Only the times
 * count: once she has said something after it and was not talked over, it counts as told.
 */
export class UnheardLooks {
  /** By the append that carried the last part of each. */
  readonly #looks = new Map<string, Look>();
  #heard: Utterance[] = [];
  #lastMs = 0;
  /** What was still open on an earlier connection. This one knows no more of it. */
  readonly #left = new Set<LookKind>();

  sent(id: string, look: Pick<Look, "kind" | "question">): void {
    this.#looks.set(id, { ...look, atMs: this.#lastMs });
  }

  placed(id: string, atMs: number): void {
    const look = this.#looks.get(id);
    if (look) look.atMs = atMs;
  }

  heard(said: Utterance): void {
    if (this.#looks.size) this.#heard.push(said);
    this.#lastMs = Math.max(this.#lastMs, said.endMs || 0);
  }

  /** Those that she was given before this turn of theirs and that they may have missed. */
  missedBefore(turn: { startMs: number }): Look[] {
    return [...this.#looks.values()].filter((look) => {
      if (look.atMs >= turn.startMs) return false;
      const hers = stretches(this.#heard, "assistant", look.atMs);
      if (!hers.some(({ startMs }) => startMs < turn.startMs) || this.#isMissed(look)) return true;
      this.letGo(look);
      return false;
    });
  }

  /** She has said nothing since, or they may not have heard it. */
  #isMissed({ atMs }: Look): boolean {
    return !stretches(this.#heard, "assistant", atMs).length || wasTalkedOver(this.#heard, atMs);
  }

  /** She told it, or has read that they may have missed it, which is said once. */
  letGo(look: Look): void {
    for (const [id, other] of this.#looks) if (other === look) this.#looks.delete(id);
    if (!this.#looks.size) this.#heard = [];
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

  clear(): void {
    this.#looks.clear();
    this.#left.clear();
    this.#heard = [];
  }

  /** For a new connection of the same call: that something is open, and neither question nor answer. */
  carried(): UnheardLooks {
    const next = new UnheardLooks();
    for (const kind of this.#left) next.leave(kind);
    for (const look of this.#looks.values()) if (this.#isMissed(look)) next.leave(look.kind);
    return next;
  }
}
