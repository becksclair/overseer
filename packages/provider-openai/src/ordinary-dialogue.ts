/** References to speech reported through onTurn, in conversation order. */
export type OrdinaryDialogue = {
  providerSessionId: string;
  userStartMs: number;
  assistantStartMs?: number;
};

type Exchange = {
  userStartMs: number;
  assistantStartMs?: number;
  answered?: boolean;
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
  private through = 0;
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
  }

  lostSideband() {
    this.discard();
    this.privateContext();
    // A reattach can replay speech never seen on the first socket. Treat its
    // first caller turn as ambiguous even when it has a new event ID.
    this.reattaching = true;
  }

  observe(type: string) {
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
  ) {
    const { start_ms: start, end_ms: end } = event;
    if (role === "user" && opening && this.reattaching) {
      this.reattaching = false;
      blocked = true;
    }
    const previous = this.through;
    if (typeof end === "number" && Number.isFinite(end)) this.through = Math.max(previous, end);
    if (
      blocked ||
      typeof start !== "number" ||
      !Number.isFinite(start) ||
      start < previous ||
      typeof end !== "number" ||
      !Number.isFinite(end) ||
      end <= start ||
      event.temporary ||
      event.interrupted ||
      event.suggestion ||
      event.delegation_id ||
      event.superseded ||
      event.replayed ||
      event.tool_call_id
    ) {
      this.privateContext();
      return this.discard();
    }

    const last = this.pending.at(-1);
    if (role === "user") {
      if (!opening) {
        if (last?.assistantStartMs !== undefined) this.discard();
        return;
      }
      if (last?.answered) {
        last.boundary = true;
        this.release();
      } else if (last) this.pending.pop();
      if (this.pending.length >= 12) this.pending.shift();
      this.pending.push({ userStartMs: start });
    } else if (opening && last) {
      if (last.assistantStartMs !== undefined) return this.discard();
      last.assistantStartMs = start;
    }
  }

  answered(startMs: number) {
    const last = this.pending.at(-1);
    if (last?.assistantStartMs === startMs) last.answered = true;
  }

  routed(startMs: number | undefined, ordinary: boolean) {
    const index = this.pending.findIndex((entry) => entry.userStartMs === startMs);
    if (index < 0) return;
    if (ordinary) this.pending[index]!.ordinary = true;
    else this.pending.splice(index, 1);
    this.release();
  }

  close() {
    const last = this.pending.at(-1);
    if (last?.answered) last.boundary = true;
    this.release();
    this.discard();
  }

  private release() {
    while (this.pending[0]?.boundary && this.pending[0].ordinary) {
      const { userStartMs, assistantStartMs } = this.pending.shift()!;
      this.publish({
        providerSessionId: this.providerSessionId,
        userStartMs,
        ...(!this.callerOnly && { assistantStartMs }),
      });
    }
  }
}
