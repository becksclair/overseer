import type { Database } from "bun:sqlite";
import { isLimitedConnection, resetCalls } from "./call-limits.ts";
import { LegEvents, type ChatEvent } from "./conversation-events.ts";
import { onLegChanged } from "./leg-changes.ts";
import { isFreeOfSecrets } from "./main-conversation.ts";
import { SecretStretches, type SecretStretch, type StretchedLeg } from "./secret-stretches.ts";

export type ViewedLeg = StretchedLeg & {
  row: number;
  /** Its last event, whatever kind it is. */
  last: number;
};

/** What was reported about a leg since it was last looked at. */
type Reported = {
  sources: Set<string>;
  /** Replies after this event are judged again. */
  limitedAfter: number;
  /** Connections that belong to another call than before. */
  connections: Set<string>;
};

/** Events with one label: a message, or most of a request. */
type Labelled = { eventId: string; task: string | undefined; events: ChatEvent[]; isFree: boolean };

/** The index of the first of these events that comes after a sequence. */
export function indexAfter(events: readonly ChatEvent[], sequence: number): number {
  let from = 0;
  for (let to = events.length; from < to;) {
    const middle = (from + to) >> 1;
    if (events[middle]!.sequence > sequence) to = middle;
    else from = middle + 1;
  }
  return from;
}

/**
 * A leg with a secret, as the owner's other devices may see it. Each event is judged once when it
 * comes, and again only if something it was judged by has changed.
 */
export class LegView {
  readonly #database: Database;
  readonly #sessionId: string;
  readonly #stretches: readonly SecretStretch[];
  readonly #events: LegEvents;
  readonly #shown: ChatEvent[] = [];
  readonly #hidden: ChatEvent[] = [];
  readonly #isShown = new Map<string, boolean>();
  /** The requests and calls that heard the secret, as far as something of them goes on. */
  readonly #going = new Set<string>();
  /** The calls that had a Reset, each with the last event before its first one. */
  #resets: ReadonlyMap<string, number> | undefined;
  /** What may repeat the secret, in the order in which it began, and by what its label depends on. */
  readonly #labelled = new Map<string, Labelled>();
  readonly #inOrder: Labelled[] = [];
  readonly #bySource = new Map<string, Labelled[]>();
  /** The calls of which something is kept back, each with the first such event. */
  readonly #hiddenOf = new Map<string, ChatEvent[]>();
  #through = 0;

  constructor(database: Database, leg: ViewedLeg, stretches: readonly SecretStretch[]) {
    this.#database = database;
    this.#sessionId = leg.sessionId;
    this.#stretches = stretches;
    this.#events = new LegEvents(database, leg);
  }

  /** The last event that was judged. */
  get through(): number {
    return this.#through;
  }
  get shown(): readonly ChatEvent[] {
    return this.#shown;
  }
  /** The events of the chat that other devices do not get. */
  get hidden(): readonly ChatEvent[] {
    return this.#hidden;
  }
  /** Undefined for what is no event of the chat. */
  isShown(eventId: string): boolean | undefined {
    return this.#isShown.get(eventId);
  }
  /** The first event of a call that is kept back. */
  firstHidden(callId: string): ChatEvent | undefined {
    return this.#hiddenOf.get(callId)?.[0];
  }

  /**
   * Whether something of the whole leg goes by the call that one of these connections had, or by a
   * Reset that counts for a call from before what was judged already.
   */
  isOutdatedBy({ connections, limitedAfter }: Reported): boolean {
    return (
      [...connections].some(
        (connection) =>
          this.#events.hasMet(connection) ||
          isLimitedConnection(this.#database, this.#sessionId, connection),
      ) ||
      (limitedAfter < this.#through &&
        [...resetCalls(this.#database, this.#sessionId).values()].some(
          (after) => after >= limitedAfter && after < this.#through,
        ))
    );
  }

  /** Judges what is new, and what a change could have made another. Returns the events it moved. */
  update(last: number, reported?: Reported): ChatEvent[] {
    if (reported) this.#resets = undefined;
    if (last > this.#through) {
      for (const event of this.#events.rest(last)) this.#add(event);
      this.#through = last;
    }
    return reported ? this.#judgeAgain(reported) : [];
  }

  #add(event: ChatEvent) {
    if (!this.#mayRepeatSecret(event)) {
      this.#place(event, true);
      return;
    }
    const { eventId, task, type } = event;
    // Most of a request has no label of its own, and its label is the same for all of it.
    const name = type === "AssistantTurnFinal" || !task ? eventId : task;
    let labelled = this.#labelled.get(name);
    if (!labelled) {
      labelled = { eventId, task, events: [], isFree: this.#isFree({ eventId, task }) };
      this.#labelled.set(name, labelled);
      this.#inOrder.push(labelled);
      for (const source of new Set([eventId, ...(task ? [task] : [])])) {
        const known = this.#bySource.get(source);
        if (known) known.push(labelled);
        else this.#bySource.set(source, [labelled]);
      }
    }
    labelled.events.push(event);
    this.#place(event, labelled.isFree);
  }

  #isFree({ eventId, task }: Pick<Labelled, "eventId" | "task">): boolean {
    return isFreeOfSecrets(this.#database, this.#sessionId, { eventId, taskId: task });
  }

  #place(event: ChatEvent, isShown: boolean) {
    const into = isShown ? this.#shown : this.#hidden;
    into.splice(indexAfter(into, event.sequence), 0, event);
    this.#isShown.set(event.eventId, isShown);
    const { callId } = event;
    if (!callId || isShown) return;
    const ofCall = this.#hiddenOf.get(callId);
    if (ofCall) ofCall.splice(indexAfter(ofCall, event.sequence), 0, event);
    else this.#hiddenOf.set(callId, [event]);
  }

  #take(event: ChatEvent) {
    const remove = (from: ChatEvent[]) => void from.splice(indexAfter(from, event.sequence) - 1, 1);
    if (this.#isShown.get(event.eventId)) return remove(this.#shown);
    remove(this.#hidden);
    const ofCall = event.callId && this.#hiddenOf.get(event.callId);
    if (!ofCall) return;
    remove(ofCall);
    if (!ofCall.length) this.#hiddenOf.delete(event.callId!);
  }

  #judgeAgain({ sources, limitedAfter }: Reported): ChatEvent[] {
    const due = new Set<Labelled>();
    for (const source of sources)
      for (const labelled of this.#bySource.get(source) ?? []) due.add(labelled);
    // Only a spoken reply can be limited, and each has a label of its own.
    for (let index = this.#inOrder.length - 1; index >= 0; index--) {
      const labelled = this.#inOrder[index]!;
      if (labelled.events[0]!.sequence <= limitedAfter) break;
      due.add(labelled);
    }
    // All is read before anything is moved, so no error can hide that something was.
    const changed = [...due].filter((labelled) => this.#isFree(labelled) !== labelled.isFree);
    return changed.flatMap((labelled) => {
      labelled.isFree = !labelled.isFree;
      for (const event of labelled.events) {
        this.#take(event);
        this.#place(event, labelled.isFree);
      }
      return labelled.events;
    });
  }

  /**
   * Whether an event may repeat a secret: where one was opened, and later in the requests and calls
   * that go on from there. A call still knows what it heard before a Reset.
   */
  #mayRepeatSecret({ sequence, task, callId }: ChatEvent): boolean {
    const names = [...(task ? [`task:${task}`] : []), ...(callId ? [`call:${callId}`] : [])];
    const isWithin = this.#stretches.some(
      ({ after, through }) => sequence > after && sequence <= through,
    );
    if (isWithin) for (const name of names) this.#going.add(name);
    if (isWithin || names.some((name) => this.#going.has(name))) return true;
    if (!callId) return false;
    this.#resets ??= resetCalls(this.#database, this.#sessionId);
    const reset = this.#resets.get(callId);
    return (
      reset !== undefined &&
      this.#stretches.some(({ through }) => through >= reset && through < sequence)
    );
  }
}

/**
 * The one place that decides what the owner's other devices may see of each leg. The device that
 * holds a leg sees all of it, and so does everybody as long as no secret was opened there.
 *
 * What was judged before is used again. The key of a view has all that decides where in the leg a
 * secret may be, and is read from the ledger each time: the threads of the Brain, Resets, and
 * whether the leg is withheld. The labels and limits of single texts are too many for that, so what
 * changes them reports it to `legChanged`.
 */
export class SharedView {
  readonly #database: Database;
  readonly #secrets: SecretStretches;
  readonly #views = new Map<string, { view: LegView; key: string }>();
  readonly #reported = new Map<string, Reported>();
  /** The last event up to which another device may have been served each leg. */
  readonly #served = new Map<string, number>();
  /** The legs of which other devices were served something that is another now. */
  readonly #changed = new Set<string>();
  /**
   * The events that were taken back from other devices, and up to where nobody knows, since that
   * was before the start. A device that was away can still show them.
   */
  readonly #takenBack = new Map<string, { until: number; later: Set<number> }>();

  constructor(database: Database) {
    this.#database = database;
    this.#secrets = new SecretStretches(database);
  }

  /** Takes in what is reported from now on. Returns how to stop. */
  listen(): () => void {
    return onLegChanged(this.#database, (sessionId, change) => {
      if (typeof change === "string" || !this.#views.has(sessionId)) return;
      let reported = this.#reported.get(sessionId);
      if (!reported)
        this.#reported.set(
          sessionId,
          (reported = { sources: new Set(), limitedAfter: Infinity, connections: new Set() }),
        );
      if ("source" in change) reported.sources.add(change.source);
      else if ("limitedAfter" in change)
        reported.limitedAfter = Math.min(reported.limitedAfter, change.limitedAfter);
      else reported.connections.add(change.connection);
    });
  }

  /** The leg as other devices see it now, or undefined if they see all of it. */
  of(leg: ViewedLeg): LegView | undefined {
    const { sessionId, last } = leg;
    const stretches = this.#secrets.of(leg);
    const known = this.#views.get(sessionId);
    if (!stretches.length && !known) return;

    // Another connection to the ledger reports nothing here.
    const [version] = this.#database.query("PRAGMA data_version").values()[0] as [number];
    const key = JSON.stringify([stretches, version]);
    const reported = this.#reported.get(sessionId);
    if (
      known?.key === key &&
      known.view.through <= last &&
      !(reported && known.view.isOutdatedBy(reported))
    )
      try {
        const moved = known.view.update(last, reported);
        this.#noteChange(
          sessionId,
          known.view,
          moved.map(({ sequence }) => sequence),
        );
        this.#reported.delete(sessionId);
        return known.view;
      } catch (error) {
        // It may have got half of what is new.
        known.key = "";
        throw error;
      }

    let view: LegView | undefined;
    if (stretches.length) {
      view = new LegView(this.#database, leg, stretches);
      view.update(last);
    }
    const [before, now] = [known?.view, view].map(
      (of) => new Set(of?.hidden.map(({ sequence }) => sequence)),
    ) as [Set<number>, Set<number>];
    this.#noteChange(sessionId, view, [
      ...[...before].filter((sequence) => !now.has(sequence)),
      ...[...now].filter((sequence) => !before.has(sequence)),
    ]);
    if (view) this.#views.set(sessionId, { view, key });
    else this.#views.delete(sessionId);
    this.#reported.delete(sessionId);
    return view;
  }

  /** Notes that these events are kept back now, or no longer, as far as anyone was served them. */
  #noteChange(sessionId: string, view: LegView | undefined, events: Iterable<number>) {
    const served = this.#served.get(sessionId) ?? 0;
    const hidden = view?.hidden ?? [];
    for (const sequence of events) {
      if (sequence > served) continue;
      this.#changed.add(sessionId);
      if (hidden[indexAfter(hidden, sequence) - 1]?.sequence !== sequence) continue;
      const taken = this.#takenBack.get(sessionId);
      if (taken) taken.later.add(sequence);
      else this.#takenBack.set(sessionId, { until: 0, later: new Set([sequence]) });
    }
  }

  /** At the start: devices may still show any of what is there, whatever they may see now. */
  begin(leg: ViewedLeg): void {
    this.of(leg);
    this.serve(leg.sessionId, leg.last);
    this.#takenBack.set(leg.sessionId, { until: leg.last, later: new Set() });
  }

  /** Whether another device may have got an event live that it may not see any more. */
  isTakenBack({ sessionId, sequence }: ChatEvent): boolean {
    const taken = this.#takenBack.get(sessionId);
    return taken !== undefined && (sequence <= taken.until || taken.later.has(sequence));
  }

  /** Other devices may have been told of a leg up to this event, also of what is kept back there. */
  serve(sessionId: string, through: number): void {
    this.#served.set(sessionId, Math.max(this.#served.get(sessionId) ?? 0, through));
  }

  /** Whether something that other devices were served has changed since this was last asked. */
  takeChange(leg: ViewedLeg): boolean {
    this.of(leg);
    return this.#changed.delete(leg.sessionId);
  }

  keepOnly(sessionIds: ReadonlySet<string>): void {
    this.#secrets.keepOnly(sessionIds);
    for (const known of [this.#views, this.#reported, this.#served, this.#changed, this.#takenBack])
      for (const sessionId of known.keys()) if (!sessionIds.has(sessionId)) known.delete(sessionId);
  }
}
