import { saidInAGap, type Utterance } from "./unheard-answers.ts";

type LookKind = "look" | "mac";
/** What came back from the camera, a screen or the Mac on something the owner had asked. */
type Look = {
  kind: LookKind;
  question: string;
  /** Where Live put it on the session clock or, until it says so, the last that was heard before. */
  atMs: number;
};

/**
 * The looks whose answer the owner may have missed. What she saw is for this call alone, so unlike
 * `UnheardAnswers` nobody is asked whether she told it, and this holds no word of it. Only the times
 * count: once she was heard to say something after it, it counts as told.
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
      if (!saidInAGap(this.#heard, look.atMs, turn.startMs)) return true;
      this.letGo(look);
      return false;
    });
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
    for (const { kind, atMs } of this.#looks.values())
      if (!saidInAGap(this.#heard, atMs, Infinity)) next.leave(kind);
    return next;
  }
}
