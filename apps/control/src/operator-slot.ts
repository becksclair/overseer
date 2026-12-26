import type { OperatorLane, OperatorResult } from "@overseer/operator-contract";

/**
 * Who holds the operator, and what may still reach its thread.
 *
 * - `idle`: nothing holds it. A new task may be accepted, and the queue may claim one.
 * - `claiming`: a task holds it and nothing has been handed to T3 for it. A Cancel ends the task
 *   locally, with no interrupt.
 * - `sending`: a prompt is on its way to the thread. A Cancel waits for T3's answer before it
 *   interrupts, so the interrupt cannot overtake the prompt, find no run, and leave the prompt to
 *   start a run nobody tracks.
 * - `running`: T3 has, or may have, the task. Cancel can interrupt once admission is confirmed.
 * - `aborting`: an interrupt is on its way, or T3 left its answer ambiguous. Nothing more is sent,
 *   and the slot stays held after its task ends, until T3 answers the interrupt for certain, so it
 *   cannot land on the next task's run.
 * - `settling`: an accepted interrupt's turn has not ended yet; the next task waits for it.
 * - `writing`: no task, but she uses a thread to write to the owner unasked. Whatever they ask for
 *   ends that turn, and starts once it has ended.
 *
 * The state follows from what the slot holds, in that order of precedence: interrupts, then
 * sends, then the task, then the settling turn. Each method is one transition.
 */
export type SlotState =
  | "idle"
  | "claiming"
  | "sending"
  | "running"
  | "aborting"
  | "settling"
  | "writing";

type SlotTask = { commandId: string; sessionId: string; lane: OperatorLane };

type PendingAbort = {
  /** The interrupt's own command, which is its request id at T3. */
  commandId: string;
  /** The task the interrupt was sent for. */
  taskCommandId: string;
  /** T3 answered it ambiguously, so it may still land; otherwise it is still on its way. */
  unresolved: boolean;
  /** Asks T3 again under the same request id, which is an authoritative lookup. */
  reconcile: () => Promise<OperatorResult | undefined>;
};

export type OperatorSlotOptions = {
  /** Records the settling session durably, so a restart still fences the next task. */
  persistSettling: (task: SlotTask | undefined) => void;
  /** The slot became idle: the queue may now claim the operator. */
  onIdle: () => void;
  /** The slot has no task left but holds interrupts T3 has not answered for certain. */
  onOrphanedAborts: () => void;
};

export class OperatorSlot<Task extends SlotTask> {
  readonly #options: OperatorSlotOptions;
  #task: Task | undefined;
  /** The session whose thread is held: the task's, or the ended task's while anything remains. */
  #sessionId: string | undefined;
  /** A prompt for the task has been handed to T3. */
  #begun = false;
  #sends = 0;
  #quiet: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  #answer: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  readonly #aborts = new Map<string, PendingAbort>();
  /** Settling: the task whose cancelled turn it waits on, or null when an earlier process set it. */
  #settlingFor: string | null | undefined;
  #isWriting = false;

  constructor(options: OperatorSlotOptions) {
    this.#options = options;
  }

  get state(): SlotState {
    if (this.#aborts.size) return "aborting";
    if (this.#sends) return "sending";
    if (this.#task) return this.#begun ? "running" : "claiming";
    if (this.#settlingFor !== undefined) return "settling";
    if (this.#isWriting) return "writing";
    return "idle";
  }

  /** The task the operator is working for. */
  get task(): Task | undefined {
    return this.#task;
  }

  get free(): boolean {
    return this.state === "idle";
  }

  /** The session whose thread the slot holds, if any. */
  get holder(): string | undefined {
    return this.#task?.sessionId ?? (this.free ? undefined : this.#sessionId);
  }

  /** The task whose cancelled turn the slot is settling, when this process cancelled it. */
  get settlingFor(): string | undefined {
    return this.#settlingFor ?? undefined;
  }

  /** Startup: the recovered task, `begun` when T3 may already have it, or a settling turn. */
  restore(
    task: Task | undefined,
    begun: boolean,
    settling: boolean,
    settlingSessionId: string | undefined,
  ): void {
    this.#task = task;
    this.#begun = task !== undefined && begun;
    this.#sessionId = task?.sessionId ?? settlingSessionId;
    if (!task && settling) this.#settlingFor = null;
  }

  /** idle → claiming. A recovered task that was never sent may be claimed again. */
  claim(task: Task): void {
    const recovered = this.#task?.commandId === task.commandId && this.state === "claiming";
    if (!this.free && !recovered)
      throw new Error(`The operator slot is ${this.state}; it cannot claim ${task.commandId}`);
    this.#task = task;
    this.#begun = false;
    this.#sessionId = task.sessionId;
  }

  /** idle → writing, on the thread of this session. The returned function ends it. */
  beginWriting(sessionId: string): () => void {
    if (!this.free) throw new Error(`The operator slot is ${this.state}; she cannot write now`);
    this.#sessionId = sessionId;
    this.#isWriting = true;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.#isWriting = false;
      this.#changed();
    };
  }

  /**
   * claiming or running → sending, for `task`. The returned function is the send's answer; call
   * it once the answer is recorded, and the slot returns to the task's state.
   */
  beginSend(task: Task): () => void {
    if (this.#task?.commandId !== task.commandId || this.#aborts.size)
      throw new Error(`The operator slot is ${this.state}; it cannot send for ${task.commandId}`);
    this.#begun = true;
    this.#sends += 1;
    let answered = false;
    return () => {
      if (answered) return;
      answered = true;
      this.#sends -= 1;
      this.#answer?.resolve();
      this.#answer = undefined;
      if (this.#sends > 0) return;
      this.#quiet?.resolve();
      this.#quiet = undefined;
      this.#changed();
    };
  }

  /** Resolves once no send is on its way to the thread. */
  afterSends(): Promise<void> {
    if (!this.#sends) return Promise.resolve();
    this.#quiet ??= Promise.withResolvers<void>();
    return this.#quiet.promise;
  }

  /** Resolves once any send on its way to the thread has its answer. */
  nextAnswer(): Promise<void> {
    if (!this.#sends) return Promise.resolve();
    this.#answer ??= Promise.withResolvers<void>();
    return this.#answer.promise;
  }

  /** Whether more may be sent for `task`: it holds the slot and no interrupt is pending. */
  maySend(task: { commandId: string }): boolean {
    return this.#task?.commandId === task.commandId && this.#aborts.size === 0;
  }

  /** running → aborting: an interrupt for `taskCommandId` is on its way. */
  abortSent(commandId: string, taskCommandId: string, reconcile: PendingAbort["reconcile"]): void {
    if (this.#sends) throw new Error("An interrupt may not overtake a send on the thread");
    this.#aborts.set(commandId, { commandId, taskCommandId, unresolved: false, reconcile });
  }

  /** Startup restores interrupts before the queue can admit another task. */
  restoreAbort(
    commandId: string,
    taskCommandId: string,
    sessionId: string | undefined,
    reconcile: PendingAbort["reconcile"],
  ): void {
    this.#sessionId ??= sessionId;
    this.#aborts.set(commandId, { commandId, taskCommandId, reconcile, unresolved: true });
  }

  /** T3 answered the interrupt. Only an ambiguous answer keeps it pending. */
  abortAnswered(commandId: string, kind: OperatorResult["kind"]): void {
    const abort = this.#aborts.get(commandId);
    if (!abort) return;
    if (kind === "indeterminate") abort.unresolved = true;
    else this.#aborts.delete(commandId);
    this.#changed();
  }

  /** Whether an interrupt for the task is still on its way, as opposed to answered. */
  abortInFlight(taskCommandId: string): boolean {
    return [...this.#aborts.values()].some(
      (abort) => abort.taskCommandId === taskCommandId && !abort.unresolved,
    );
  }

  /** Interrupts T3 answered ambiguously, to ask again. */
  unresolvedAborts(): PendingAbort[] {
    return [...this.#aborts.values()].filter((abort) => abort.unresolved);
  }

  /**
   * The task ended. With `settle`, an accepted interrupt's turn has yet to end, and the slot
   * waits for it. Anything still on its way to the thread keeps the slot held.
   */
  endTask(task: Task, settle = false): void {
    if (this.#task?.commandId !== task.commandId) return;
    this.#task = undefined;
    this.#begun = false;
    if (settle) {
      this.#settlingFor = task.commandId;
      this.#options.persistSettling(task);
    }
    this.#changed();
  }

  /** settling → idle: the turn the slot waited on has ended. */
  settled(): void {
    if (this.#settlingFor === undefined) return;
    this.#settlingFor = undefined;
    this.#options.persistSettling(undefined);
    this.#changed();
  }

  #changed(): void {
    if (this.free) {
      this.#sessionId = undefined;
      this.#options.onIdle();
    } else if (!this.#task && !this.#sends && this.unresolvedAborts().length)
      this.#options.onOrphanedAborts();
  }
}
