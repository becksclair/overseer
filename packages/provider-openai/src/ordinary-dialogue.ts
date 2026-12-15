/** References to speech reported through onTurn, in conversation order. */
export type OrdinaryDialogue = {
  providerSessionId: string;
  userStartMs: number;
  assistantStartMs?: number;
};

type Answer = { start: number; end: number; queuedUntil: number; onset?: number; final?: boolean };

// ASR delivery slightly postdates the caller's audio. Allow a small offset on
// the inferred clock only, never on audio still queued at transcript receipt.
const INPUT_CLOCK_TOLERANCE_MS = 50;

type Exchange = {
  userStartMs: number;
  userEndMs: number;
  answer?: Answer;
  ordinary?: boolean;
  boundary?: boolean;
};

/**
 * Observe the two independent quiet timers and the existing recovery verdict. A handoff
 * can still claim the latest question after recovery, until another caller turn or hangup.
 * Keep only clocks, even when classification lags behind the conversation.
 */
export class OrdinaryDialogueTracker {
  private readonly pending: Exchange[] = [];
  private readonly latest: Partial<Record<"user" | "assistant", number>> = {};
  private answer?: Answer;
  private readonly appends = new Map<string, string>();
  private reattaching = false;
  private callerOnly = false;

  constructor(
    private readonly providerSessionId: string,
    private readonly publish: (exchange: OrdinaryDialogue) => void,
  ) {}

  privateContext() {
    this.callerOnly = true;
  }

  discard() {
    this.pending.length = 0;
    this.answer = undefined;
  }

  lostSideband() {
    this.discard();
    this.privateContext();
    // A reattach can replay speech never seen on the first socket. Treat its
    // first caller turn as ambiguous even when it has a new event ID.
    this.reattaching = true;
  }

  sent(kind: string, id: string) {
    if (kind !== "instructions" && kind !== "thinking") return;
    this.appends.set(id, `session.${kind}.appended`);
    if (this.appends.size > 32) this.appends.delete(this.appends.keys().next().value!);
  }

  speechStarted() {
    if (this.answer) this.answer.onset ??= Date.now();
  }

  observe(type: string, clientId?: unknown) {
    // The local append already applied the privacy policy. Only a matching
    // acknowledgement of that exact send can skip it, and only once.
    if (typeof clientId === "string" && this.appends.get(clientId) === type && type) {
      this.appends.delete(clientId);
      return;
    }
    // Includes client-side appends (interrupt, late outcome) seen only as acknowledgements.
    if (
      type === "error" ||
      type === "session.delegation.created" ||
      /interrupt|truncat|cancel|supersed|suggestion|tool_call|function_call|^session\.(?:commentary|instructions|thinking|steer|status|control)\./u.test(
        type,
      )
    ) {
      this.discard();
      this.privateContext();
    }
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
      event.delegation_id ||
      event.superseded ||
      event.replayed ||
      event.tool_call_id
    ) {
      this.privateContext();
      return this.discard();
    }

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
        const answer: Answer = { start, end, queuedUntil: receivedAt + (end - start) };
        if (last?.answer) {
          // Hold one possible next reply until a caller fits between the two.
          // Without that caller this is a split, not a finished exchange.
          if (this.answer !== last.answer || start < last.answer.end) return this.discard();
        } else if (last) {
          if (start < last.userEndMs) return this.discard();
          last.answer = answer;
        }
        this.answer = answer;
      } else if (this.answer) {
        // Batched fragments can arrive long after the question. Count overlapping
        // media only once and never carry a previous reply's queue into this one.
        const duration = Math.max(0, end - Math.max(start, this.answer.end));
        this.answer.queuedUntil = Math.max(this.answer.queuedUntil, receivedAt) + duration;
        this.answer.end = Math.max(this.answer.end, end);
        // A later assistant fragment can reveal that she was interrupted.
        if (last && !last.answer && this.answer.end > last.userStartMs) return this.discard();
      }
      return;
    }

    if (!opening) {
      if (last) {
        if (last.answer && (start >= last.answer.start || end > last.answer.start))
          return this.discard();
        last.userEndMs = Math.max(last.userEndMs, end);
      }
      return;
    }
    const entry: Exchange = { userStartMs: start, userEndMs: end };
    if (this.answer && this.answer !== last?.answer) {
      // A short question may reach us entirely after Live has begun answering.
      // A greeting or an earlier reply cannot be that answer.
      if (end <= this.answer.start) entry.answer = this.answer;
      else if (start < this.answer.end) return this.discard();
    }
    if (last?.answer) {
      if (start < last.answer.end) return this.discard();
      if (this.answer !== last.answer && !entry.answer) this.discard();
      else {
        last.boundary = true;
        this.release();
      }
    } else if (last) this.pending.pop();
    if (this.pending.length >= 12) this.pending.shift();
    this.pending.push(entry);
  }

  answered(startMs: number) {
    if (this.answer?.start === startMs) {
      this.answer.final = true;
      this.release();
    }
  }

  routed(startMs: number | undefined, ordinary: boolean) {
    // Recovery may have already approved this turn before its outer route settles.
    const index = this.pending.findIndex(
      (entry) => entry.userStartMs === startMs && !entry.ordinary,
    );
    if (index < 0) return;
    if (ordinary) this.pending[index]!.ordinary = true;
    else this.pending.splice(index, 1);
    this.release();
  }

  close(inputClockOrigin: number | undefined) {
    const last = this.pending.at(-1);
    // At hangup there is no subsequent caller timestamp to prove playout. A
    // speech onset without words may have cut the answer short before hangup.
    if (last?.answer?.final && last.answer === this.answer && inputClockOrigin !== undefined) {
      const { answer } = last;
      const until = Math.max(
        answer.queuedUntil,
        inputClockOrigin + answer.start,
        inputClockOrigin + answer.end - INPUT_CLOCK_TOLERANCE_MS,
      );
      if ((answer.onset ?? Date.now()) >= until) last.boundary = true;
    }
    this.release();
    this.discard();
  }

  private release() {
    while (this.pending[0]?.boundary && this.pending[0].ordinary && this.pending[0].answer?.final) {
      const { userStartMs, answer } = this.pending.shift()!;
      this.publish({
        providerSessionId: this.providerSessionId,
        userStartMs,
        ...(!this.callerOnly && answer && { assistantStartMs: answer.start }),
      });
    }
  }
}
