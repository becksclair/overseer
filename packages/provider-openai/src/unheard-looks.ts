import type { Utterance } from "./unheard-answers.ts";

export type LookKind = "look" | "mac";
/** What came back from the camera, a screen or the Mac on something the owner had asked. */
type Look = {
  kind: LookKind;
  question: string;
  /** Of the capture it came from. The app that clears one counts them. */
  generation?: number;
  /** Until when they were asking. */
  askedMs: number;
  /** Where Live put it on the session clock or, until it says so, the last that was heard before. */
  atMs: number;
  /** The last that each side had said when it was sent. */
  before: LastSaid;
};
type LastSaid = Record<Utterance["role"], number>;

/** A pause that is no longer than this belongs to what somebody is saying. */
const PAUSE_MS = 1_000;
/**
 * One piece of a transcript. Nobody breaks off sooner than that because someone else began. Two
 * things count as heard although they may not have been: a very short "Wait." after which she stops
 * and they say no more, and words of theirs whose transcript comes so late that her turn is over.
 */
const PIECE_MS = 200;

/**
 * How long she speaks in the clear until that is taken for the answer, and how soon after a pause she
 * goes on with it. Both are chosen, not measured. Less than that may be "Hm, let me see.", so what
 * follows counts too. They lean towards a note that was not needed: a very short answer brings one if
 * they talk over what she says next. What gets lost is an answer cut off after longer talk.
 */
const ANSWER_MS = 1_600;
const GOES_ON_MS = 4_000;

/**
 * What they say while they wait, she answers first. That takes no longer than this, so a longer one
 * has the answer in it. Chosen as well, and it leans the other way: remarks while waiting are common,
 * and she rarely talks for so long about anything else then.
 */
const REMARK_REPLY_MS = 4_000;

/** How many times she may answer them until what she says no longer counts as from the look. */
const REPLIES = 2;
/** After a silence as long as this, what she says has something else for a cause. */
const SILENCE_MS = 60_000;

const isHers = ({ role }: Pick<Utterance, "role">) => role === "assistant";

type Stretch = Utterance & { pieces: Utterance[] };
const overlap = (one: Utterance, other: Utterance) =>
  one.startMs < other.endMs && other.startMs < one.endMs;
/**
 * What each side said without a longer pause, in order. A pause in which the other side began to
 * speak ends a stretch, however short it is: "Thanks." and the next question are two of them if she
 * said "Sure." in between.
 */
function stretches(heard: readonly Utterance[]): Stretch[] {
  const found: Stretch[] = [];
  for (const piece of heard.toSorted((a, b) => a.startMs - b.startMs)) {
    const { role, startMs, endMs } = piece;
    const last = found.findLast((one) => one.role === role);
    const other = found.findLast((one) => one.role !== role);
    // Who begins on the last word of the other side still speaks after it.
    const hasOtherBegun = last && other && other.startMs >= last.endMs - PIECE_MS;
    if (last && startMs - last.endMs <= (hasOtherBegun ? PIECE_MS : PAUSE_MS)) {
      last.endMs = Math.max(last.endMs, endMs);
      last.pieces.push(piece);
    } else found.push({ role, startMs, endMs, pieces: [piece] });
  }
  return found;
}

/**
 * Whether they may have missed what she said in this stretch: their words covered most of it, or
 * she stopped soon after they had begun and they went on. A word of theirs in between, or on her
 * last one, covers nothing. Neither does anything that they said in her pauses.
 */
function wasTalkedOver(hers: Stretch, theirs: readonly Stretch[]): boolean {
  const over = theirs.filter(({ pieces }) =>
    pieces.some((one) => hers.pieces.some((piece) => overlap(one, piece))),
  );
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
 * over that. Once it is told, nothing that either side says later changes that.
 */
export class UnheardLooks {
  /** By the append that carried the last part of each. */
  readonly #looks = new Map<string, Look>();
  #heard: Utterance[] = [];
  readonly #last: LastSaid = { user: 0, assistant: 0 };
  /** What was still open on an earlier connection. This one knows no more of it. */
  readonly #left = new Set<LookKind>();
  /** She has read that they may have missed something, and can still come back to it. */
  #repeating?: { kind: LookKind; replies: number; isReplying: boolean };

  sent(id: string, look: Omit<Look, "atMs" | "before">): void {
    this.#looks.set(id, { ...look, atMs: this.#lastMs(), before: { ...this.#last } });
  }

  #lastMs(): number {
    return Math.max(this.#last.user, this.#last.assistant);
  }

  placed(id: string, atMs: number): void {
    const look = this.#looks.get(id);
    if (look) look.atMs = atMs;
  }

  heard(said: Utterance): void {
    if (this.#looks.size) this.#heard.push(said);
    if (said.startMs - this.#lastMs() > SILENCE_MS) this.#repeating = undefined;
    this.#last[said.role] = Math.max(this.#last[said.role], said.endMs || 0);
  }

  /** Those that she was given before this turn of theirs and that they may have missed. */
  missedBefore(turn: { startMs: number }): Look[] {
    return [...this.#looks.values()].filter((look) => {
      if (look.atMs >= turn.startMs) return false;
      const outcome = this.#outcome(look, turn.startMs);
      if (outcome === "told") this.letGo(look);
      return outcome === "missed";
    });
  }

  /**
   * What had become of it when they began to speak at `untilMs`: "missed" also if she had said
   * nothing by then, and "open" while she may still go on.
   */
  #outcome(look: Look, untilMs: number): "told" | "missed" | "open" {
    const said = stretches(this.#heard.filter((one) => !isHers(one) || one.startMs >= look.atMs));
    const theirs = said.filter((one) => !isHers(one));
    const hers = said.filter(isHers);
    const [first] = hers;
    if (!first || first.startMs >= untilMs) return "missed";
    const isAnswer = this.#isAnswer(look, first);
    let clearMs = 0;
    let endMs = first.startMs;
    for (const stretch of hers) {
      if (stretch.startMs - endMs > GOES_ON_MS) return "told";
      if (wasTalkedOver(stretch, theirs)) return "missed";
      ({ endMs } = stretch);
      if (isAnswer || stretch !== first) clearMs += endMs - stretch.startMs;
      if (clearMs >= ANSWER_MS) return "told";
    }
    return untilMs - endMs > GOES_ON_MS ? "told" : "open";
  }

  /**
   * Whether her first words after it can be the answer. She may only have finished what she was
   * saying when it came, or only replied to something that they had said after they asked.
   */
  #isAnswer({ atMs, askedMs, before }: Look, first: Stretch): boolean {
    const earlier = this.#heard.filter((one) => one.startMs < first.startMs);
    const wasSpeaking = earlier.some(
      (one) => isHers(one) && one.startMs < atMs && first.startMs - one.endMs <= PIECE_MS,
    );
    const lastOf = (role: Utterance["role"]) =>
      Math.max(before[role], ...earlier.filter((one) => one.role === role).map((one) => one.endMs));
    const theirsMs = lastOf("user");
    const isReply = theirsMs > askedMs && theirsMs > lastOf("assistant");
    return !wasSpeaking && !(isReply && first.endMs - first.startMs <= REMARK_REPLY_MS);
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
   * Whose turn begins now, the kind of look that she may repeat in it, and whether a reply of hers
   * begins with it. All that she says until
   * they speak again is one reply. Which of her words are from the look is not known here, so this
   * errs in both directions: a reply about something else is kept back too, and an answer that she
   * repeats later than that is not.
   */
  begins(role: Utterance["role"]): { kind: LookKind; isNewReply: boolean } | undefined {
    const now = this.#repeating;
    if (!now) return;
    if (role === "user") {
      now.isReplying = false;
      return;
    }
    const isNewReply = !now.isReplying;
    if (isNewReply) now.replies += 1;
    now.isReplying = true;
    if (now.replies <= REPLIES) return { kind: now.kind, isNewReply };
    this.#repeating = undefined;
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
   * still knows what she has read, so what she may repeat stays kept back. `isReplaced` says that
   * nobody cleared anything: a newer capture only takes the place of the older ones.
   */
  clear(generation = Infinity, isReplaced = false): void {
    if (!isReplaced) this.#left.clear();
    const without = isReplaced ? Infinity : -Infinity;
    for (const look of this.#looks.values())
      if ((look.generation ?? without) < generation) this.letGo(look);
  }

  /**
   * For a new connection of the same call: that something is open, and neither question nor answer.
   * `nowMs` is the time on the session clock, if that is known. A silence until then counts too.
   */
  carried(nowMs = 0): UnheardLooks {
    const next = UnheardLooks.restored(this.#left);
    const untilMs = Math.max(nowMs, this.#lastMs() + 1);
    for (const look of this.#looks.values())
      if (this.#outcome(look, untilMs) !== "told") next.leave(look.kind);
    return next;
  }

  /** The same after a restart, when nothing more was stored either. */
  static restored(kinds: Iterable<LookKind>): UnheardLooks {
    const next = new UnheardLooks();
    for (const kind of kinds) next.leave(kind);
    return next;
  }
}
