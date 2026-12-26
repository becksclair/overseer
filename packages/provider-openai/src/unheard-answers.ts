import type { Sources } from "@overseer/protocol";

/** What one side was heard to say, as Live timed it. */
type Utterance = { role: "user" | "assistant"; startMs: number; endMs: number };

/** An answer that was sent to be said and that, as far as is known, the owner has not heard. */
export type UnheardAnswer = {
  about: string;
  sources: Sources;
  /** How a compaction restates it. */
  result?: string | undefined;
  /** Where Live put it on the session clock. Without that it has not reached her yet. */
  atMs?: number;
  /** She has read all of it in a note that says so. */
  isNoted?: true;
  /** It was brought up in a silence, which is done once. */
  isRaised?: true | undefined;
  /** Nothing waits on it and she knows of it, so it is hers to say or not. */
  isLeftToHer?: true;
  /** Only its arrival over their words is noted on this kind of call. Then it is let go. */
  isPassing?: boolean;
};

/** Whether she spoke from `fromMs` to `toMs` with none of their words over hers: they heard that. */
function saidInAGap(heard: readonly Utterance[], fromMs: number, toMs: number) {
  const hers = heard.filter(
    ({ role, startMs }) => role === "assistant" && startMs >= fromMs && startMs < toMs,
  );
  return (
    hers.length > 0 &&
    !hers.some((said) =>
      heard.some(
        ({ role, startMs, endMs }) =>
          role === "user" && startMs < said.endMs && said.startMs < endMs,
      ),
    )
  );
}

/**
 * What she was given to say on a call, from the moment it is sent until the owner has heard it.
 * That Live took an answer does not mean that she said it: what arrives over their words, over her
 * own, or right before they speak is often passed over.
 */
export class UnheardAnswers {
  /** Oldest first, by the append that carried each. */
  readonly #answers = new Map<string, UnheardAnswer>();
  /** What was said while a result waited for its place among it. */
  #heard: Utterance[] = [];

  sent(id: string, answer: UnheardAnswer): void {
    this.#answers.set(id, answer);
  }

  /** Live refused it, so it never reached her. */
  refused(id: string): void {
    const answer = this.#answers.get(id);
    if (answer) this.settle(answer);
  }

  placed(id: string, atMs: number): UnheardAnswer | undefined {
    const answer = this.#answers.get(id);
    if (answer) answer.atMs = atMs;
    return answer;
  }

  heard(said: Utterance): void {
    if (this.#answers.size) this.#heard.push(said);
  }

  /**
   * Those that arrived strictly between their first and last word, except one that she then said in
   * a gap of theirs: two phrases with a short pause between them are one turn. `only` looks at that
   * one alone, whose place Live gave after the turn had closed.
   */
  arrivedOver(turn: { startMs: number; endMs: number }, only?: UnheardAnswer): UnheardAnswer[] {
    const over: UnheardAnswer[] = [];
    let isWaiting = false;
    for (const answer of only ? [only] : [...this.#answers.values()]) {
      const { atMs } = answer;
      if (atMs === undefined || atMs >= turn.endMs) {
        isWaiting = true;
        continue;
      }
      if (answer.isPassing) this.settle(answer);
      if (atMs > turn.startMs && !saidInAGap(this.#heard, atMs, turn.endMs)) over.push(answer);
    }
    if (!only && !isWaiting) this.#heard = [];
    return over;
  }

  /** Those that reached her before `ms` and that somebody may be waiting for. */
  before(ms: number): UnheardAnswer[] {
    return [...this.#answers.values()].filter(
      ({ atMs, isLeftToHer, isPassing }) =>
        atMs !== undefined && atMs < ms && !isLeftToHer && !isPassing,
    );
  }

  /** Whether it still counts. A Reset or a verdict may have taken it meanwhile. */
  has(answer: UnheardAnswer): boolean {
    return [...this.#answers.values()].includes(answer);
  }

  /** Whether a compaction must not call this result told. */
  hasResult(result: string): boolean {
    return [...this.#answers.values()].some(
      (answer) => !answer.isPassing && answer.result === result,
    );
  }

  settle(answer: UnheardAnswer): void {
    for (const [id, other] of this.#answers) if (other === answer) this.#answers.delete(id);
  }

  clear(): void {
    this.#answers.clear();
    this.#heard = [];
  }

  /** The voice model may have lost what it read, so each is told in full again. */
  forgetNotes(): void {
    for (const answer of this.#answers.values()) delete answer.isNoted;
  }

  /** For a new connection of the same call, whose clock is another one and which has read nothing. */
  carried(): UnheardAnswers {
    const next = new UnheardAnswers();
    for (const [id, { about, sources, result, isRaised, isPassing }] of this.#answers)
      if (!isPassing)
        next.sent(`carried_${id}`, {
          about,
          sources,
          result,
          isRaised,
          atMs: -Infinity,
        });
    return next;
  }
}
