import type { OperatorLane, OperatorToolBinding } from "@overseer/operator-contract";
import type { PhoneAuthState } from "@overseer/protocol";
import type { NodeReplWorkerPool } from "./node-repl-worker.ts";
import type { Ledger } from "./ledger.ts";
import { LANES } from "./operator-lanes.ts";

/** Each lane has a kernel of its own, so that neither finds in it what the other has read. */
export type NodeRepls = Readonly<
  Record<
    OperatorLane,
    Pick<
      NodeReplWorkerPool,
      "available" | "bind" | "getStatus" | "endTurn" | "closeSession" | "close"
    >
  >
>;

/** One party on one phone call, in one lane. */
type Line = {
  key: string;
  lane: OperatorLane;
  party: PhoneAuthState;
  /** The requests that have used it and still run. */
  running: Set<string>;
  isOver: boolean;
};

const LINE = "#line-";
/** The conversation that a kernel belongs to, by the key it has in its pool. */
export const conversationOf = (key: string) => key.split(LINE)[0]!;

/**
 * Whether the owner can go on with what a session was used for, however long the break: it is one of
 * their main conversation, and not on a phone that was removed. A phone call never comes back.
 */
export function canComeBack(ledger: Ledger, key: string): boolean {
  if (key.includes(LINE) || !ledger.conversation.has(key)) return false;
  const phone = ledger.sessionDeviceId(key);
  return !phone || ledger.androidDevices().some((one) => one.deviceId === phone && !one.revokedAt);
}

/**
 * Her JavaScript sessions in the owner's conversations. A conversation has one in each lane. A phone
 * call has its own, so nobody on the line finds what the owner or an earlier caller left there. It
 * ends with the call. Only a job of the owner goes on after that, and keeps it until it is done.
 */
export class ScriptSessions {
  readonly #lines = new Map<string, Set<Line>>();
  #count = 0;

  constructor(private readonly repls: NodeRepls | undefined) {}

  bind({
    sessionId,
    dispatchId,
    lane,
    party,
    isCurrent,
  }: {
    sessionId: string;
    dispatchId: string;
    lane: OperatorLane;
    /** Who is on the phone line, if the request is from there. */
    party: PhoneAuthState | undefined;
    isCurrent: () => boolean;
  }): OperatorToolBinding | undefined {
    const line = this.#lineOf(sessionId, dispatchId, lane, party);
    const binding = this.repls?.[lane].bind({
      sessionId: line?.key ?? sessionId,
      isCurrent,
      turnId: () => dispatchId,
    });
    if (!binding || !line) return binding;
    return {
      ...binding,
      invoke: (name, args, call) => {
        if (isCurrent()) {
          line.running.add(dispatchId);
          this.#linesOf(sessionId).add(line);
        }
        return binding.invoke(name, args, call);
      },
    };
  }

  /** The request is over, and so is a session that was only kept for it. */
  async requestEnded(sessionId: string, dispatchId: string, lane: OperatorLane) {
    const line = [...(this.#lines.get(sessionId) ?? [])].find(
      (one) => one.lane === lane && one.running.delete(dispatchId),
    );
    if (line?.isOver) await this.#closeUnused(sessionId);
    else await this.repls?.[lane].endTurn(line?.key ?? sessionId, dispatchId);
  }

  /** The call is over, or someone else is on the line now. */
  async lineEnded(sessionId: string) {
    for (const line of this.#lines.get(sessionId) ?? []) line.isOver = true;
    await this.#closeUnused(sessionId);
  }

  /** Closes all of a conversation, whatever still runs. */
  async close(sessionId: string) {
    const lines = [...(this.#lines.get(sessionId) ?? [])];
    this.#lines.delete(sessionId);
    await Promise.all([
      ...LANES.map((lane) => this.repls?.[lane].closeSession(sessionId)),
      ...lines.map(({ lane, key }) => this.repls?.[lane].closeSession(key)),
    ]);
  }

  #linesOf(sessionId: string) {
    const lines = this.#lines.get(sessionId) ?? new Set();
    this.#lines.set(sessionId, lines);
    return lines;
  }

  #lineOf(sessionId: string, dispatchId: string, lane: OperatorLane, party?: PhoneAuthState) {
    const lines = [...(this.#lines.get(sessionId) ?? [])];
    // A job that goes on after the call finds what it left.
    const own = lines.find(
      (one) => one.lane === lane && one.running.has(dispatchId) && (!party || one.party === party),
    );
    if (own || !party) return own;
    const current = lines.filter((one) => !one.isOver);
    if (current.some((one) => one.party !== party))
      void this.lineEnded(sessionId).catch(() => undefined);
    const known = current.find((one) => one.lane === lane && one.party === party);
    if (known) return known;
    const line: Line = {
      key: `${sessionId}${LINE}${++this.#count}`,
      lane,
      party,
      running: new Set(),
      isOver: false,
    };
    this.#linesOf(sessionId).add(line);
    return line;
  }

  async #closeUnused(sessionId: string) {
    const lines = this.#lines.get(sessionId);
    const unused = [...(lines ?? [])].filter(
      ({ isOver, party, running }) => isOver && (party !== "owner_unlocked" || !running.size),
    );
    for (const line of unused) lines!.delete(line);
    if (!lines?.size) this.#lines.delete(sessionId);
    await Promise.all(unused.map(({ lane, key }) => this.repls?.[lane].closeSession(key)));
  }
}
