import { areNamed, type Sources } from "@overseer/protocol";

/**
 * References to speech reported through onTurn, in conversation order. Either is missing if memory
 * must not keep it, if the operator keeps it, or if nobody said anything there.
 */
export type OrdinaryDialogue = {
  providerSessionId: string;
  userStartMs?: number;
  assistantStartMs?: number;
};

type Answer = {
  start: number;
  end: number;
  queuedUntil: number;
  onset?: number;
  final?: boolean;
  /** She spoke before the caller did. */
  isGreeting: boolean;
  /**
   * All that she was given since she last spoke is one finished result of a task, and nothing came
   * while she spoke of it. The operator keeps that result. In doubt, her own words are kept too.
   */
  isDelivery: boolean;
  isKeptOut?: boolean;
};

// ASR delivery slightly postdates the caller's audio. Allow a small offset on
// the inferred clock only, never on audio still queued at transcript receipt.
const INPUT_CLOCK_TOLERANCE_MS = 50;

type Exchange = {
  /** Missing if she went on speaking by herself. */
  user?: { start: number; end: number };
  answer?: Answer;
  /** Settled with the routing of the caller's words. False if they stay out, and her answer too. */
  ordinary?: boolean;
  /** The operator was given the caller's words, and keeps them. */
  handedOff?: boolean;
  /** Something later proves that nothing belongs to it any more, and that the answer was heard. */
  boundary?: boolean;
};

/**
 * Observe the two independent quiet timers and the outcome of routing. A handoff can still claim
 * the latest question after recovery, until another caller turn or hangup. Keep only clocks, even
 * when classification lags behind the conversation.
 */
export class OrdinaryDialogueTracker {
  private readonly pending: Exchange[] = [];
  /** What she said since the last answer, until the caller speaks. Late words can still fit between. */
  private replies: Answer[] = [];
  private readonly latest: Partial<Record<"user" | "assistant", number>> = {};
  private answer?: Answer;
  private readonly appends = new Map<string, string>();
  private reattaching = false;
  private callerOnly = false;
  /** What she was given to speak of since she last began to. */
  given: "nothing" | "result" | "more" = "nothing";

  constructor(
    private readonly providerSessionId: string,
    private readonly publish: (exchange: OrdinaryDialogue) => void,
  ) {}

  /** From here on, what is heard of her cannot be matched with certainty to what she said. */
  private ambiguous() {
    this.discard();
    this.callerOnly = true;
  }

  discard() {
    this.pending.length = 0;
    this.replies = [];
    this.answer = undefined;
  }

  lostSideband() {
    this.ambiguous();
    // A reattach can replay speech never seen on the first socket. Treat its
    // first caller turn as ambiguous even when it has a new event ID.
    this.reattaching = true;
  }

  /** A silent note only closes a handoff. She has nothing to pass on from it. */
  sent(kind: string, id: string, isNote = false) {
    if (!isNote) {
      this.given = "more";
      if (this.answer && !this.answer.final) this.answer.isDelivery = false;
    }
    this.appends.set(id, `session.${kind}.appended`);
    if (this.appends.size > 32) this.appends.delete(this.appends.keys().next().value!);
  }

  /** All parts of a finished result were sent. Before the first of them, she had been given this. */
  resultSent(before: OrdinaryDialogueTracker["given"], isSpeaking: boolean) {
    if (before === "nothing" && !isSpeaking) this.given = "result";
  }

  private callerSpoke() {
    if (this.given === "result") this.given = "more";
  }

  speechStarted() {
    this.callerSpoke();
    if (this.answer) this.answer.onset ??= Date.now();
  }

  observe(type: string, clientId?: unknown) {
    // What we send is accounted for as it is sent. Only a matching
    // acknowledgement of that exact send can skip this, and only once.
    if (typeof clientId === "string" && this.appends.get(clientId) === type && type) {
      this.appends.delete(clientId);
      return;
    }
    // Includes client-side appends (interrupt, late outcome) seen only as acknowledgements.
    if (
      type === "error" ||
      /interrupt|truncat|cancel|supersed|suggestion|tool_call|function_call|^session\.(?:commentary|instructions|thinking|steer|status|control)\./u.test(
        type,
      )
    )
      this.ambiguous();
  }

  hear(
    role: "user" | "assistant",
    event: Record<string, unknown>,
    opening: boolean,
    blocked: boolean,
    receivedAt: number,
  ) {
    const { start_ms: start, end_ms: end } = event;
    if (role === "user" && opening && this.reattaching) {
      this.reattaching = false;
      blocked = true;
    }
    if (
      blocked ||
      event.temporary ||
      event.interrupted ||
      event.truncated ||
      event.partial ||
      event.suggestion ||
      event.superseded ||
      event.replayed ||
      event.tool_call_id
    )
      return this.ambiguous();

    // Both streams use one media clock but arrive independently. Even fragments
    // of one utterance can share a timestamp. Never order them by socket arrival.
    const previous = this.latest[role];
    if (
      typeof start !== "number" ||
      !Number.isFinite(start) ||
      start < 0 ||
      typeof end !== "number" ||
      !Number.isFinite(end) ||
      end < start ||
      (previous !== undefined && (start < previous || (opening && start === previous)))
    )
      return this.discard();
    this.latest[role] = start;

    const last = this.pending.at(-1);
    if (role === "assistant") {
      if (opening) {
        const before = this.replies.at(-1) ?? last?.answer;
        if (start < Math.max(before?.end ?? 0, last?.user?.end ?? 0)) return this.discard();
        const answer: Answer = {
          start,
          end,
          queuedUntil: receivedAt + (end - start),
          isGreeting: this.latest.user === undefined,
          isDelivery: this.given === "result",
        };
        this.given = "nothing";
        if (last && !last.answer) last.answer = answer;
        else this.replies.push(answer);
        this.answer = answer;
      } else if (this.answer) {
        // Batched fragments can arrive long after the question. Count overlapping
        // media only once and never carry a previous reply's queue into this one.
        const duration = Math.max(0, end - Math.max(start, this.answer.end));
        this.answer.queuedUntil = Math.max(this.answer.queuedUntil, receivedAt) + duration;
        this.answer.end = Math.max(this.answer.end, end);
        // A later assistant fragment can reveal that she was interrupted.
        if (last?.user && !last.answer && this.answer.end > last.user.start) return this.discard();
      }
      return;
    }

    if (!opening) {
      if (last?.user) {
        if (last.answer && (start >= last.answer.start || end > last.answer.start))
          return this.discard();
        last.user.end = Math.max(last.user.end, end);
      }
      return;
    }
    this.callerSpoke();
    // A short question may reach us entirely after Live has begun answering. What she said before
    // it cannot be that answer.
    const index = this.replies.findIndex((reply) => end <= reply.start);
    const earlier = index < 0 ? this.replies : this.replies.slice(0, index);
    if (start < Math.max(earlier.at(-1)?.end ?? 0, last?.answer?.end ?? 0)) return this.discard();
    if (last) last.boundary = true;
    this.keep(earlier);
    this.pending.push({
      user: { start, end },
      ...(index >= 0 && { answer: this.replies[index]! }),
    });
    this.replies = index < 0 ? [] : this.replies.slice(index + 1);
    this.release();
  }

  /** What she said by herself and was heard in full. */
  private keep(replies: readonly Answer[]) {
    for (const answer of replies)
      if (!answer.isGreeting) this.pending.push({ answer, ordinary: true, boundary: true });
  }

  /** She finished speaking, with these sources in the call. Whatever comes later had no part in it. */
  answered(startMs: number, sources: Sources) {
    if (this.answer?.start !== startMs) return;
    this.answer.final = true;
    this.answer.isKeptOut = this.callerOnly || !areNamed(sources);
    this.release();
  }

  /** Whether the caller's words belong to the conversation, once that is decided. */
  routed(startMs: number | undefined, ordinary: boolean) {
    const entry = this.pending.find(({ user }) => user && user.start === startMs);
    if (!entry) return;
    entry.ordinary ??= ordinary;
    this.release();
  }

  /** The operator has the caller's words. */
  handedOff(startMs: number | undefined) {
    const entry = this.pending.find(({ user }) => user && user.start === startMs);
    if (!entry) return;
    Object.assign(entry, { ordinary: true, handedOff: true });
    this.release();
  }

  close(inputClockOrigin: number | undefined) {
    const last = this.pending.at(-1);
    const { answer } = this;
    // At hangup there is no subsequent caller timestamp to prove playout. A
    // speech onset without words may have cut the answer short before hangup.
    const isHeard =
      !!answer?.final &&
      inputClockOrigin !== undefined &&
      (answer.onset ?? Date.now()) >=
        Math.max(
          answer.queuedUntil,
          inputClockOrigin + answer.start,
          inputClockOrigin + answer.end - INPUT_CLOCK_TOLERANCE_MS,
        );
    if (last?.answer && (last.answer !== answer || isHeard)) last.boundary = true;
    this.keep(this.replies.filter((reply) => reply !== answer || isHeard));
    this.release();
    this.discard();
  }

  private release() {
    const settled = this.pending.filter(
      ({ boundary, ordinary, answer }) =>
        boundary && ordinary !== undefined && (ordinary === false || !answer || answer.final),
    );
    for (const entry of settled) {
      this.pending.splice(this.pending.indexOf(entry), 1);
      const { user, answer, ordinary, handedOff } = entry;
      const saysUser = ordinary && user && !handedOff;
      const saysAnswer =
        ordinary && answer && !answer.isKeptOut && !(answer.isDelivery && (!user || handedOff));
      if (saysUser || saysAnswer)
        this.publish({
          providerSessionId: this.providerSessionId,
          ...(saysUser && { userStartMs: user.start }),
          ...(saysAnswer && { assistantStartMs: answer.start }),
        });
    }
  }
}
