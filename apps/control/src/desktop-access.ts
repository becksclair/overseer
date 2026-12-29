import type { DaemonToolScope } from "./daemon-tool-approvals.ts";
import type { DesktopPreviewWindow } from "./desktop-preview.ts";
import { note } from "./diagnostic-note.ts";
import type { FinderScope } from "./finder-files.ts";

export type DesktopOwner = Omit<DaemonToolScope, "taskId" | "dispatchId">;
export type DesktopMode = "read" | "on";
type Preview = {
  start(current: () => boolean): void;
  stop(): void;
  latest(): DesktopPreviewWindow | undefined;
};
type Connection = {
  owner: DesktopOwner;
  current: () => boolean;
  onUse: (inUse: boolean) => void;
  /** A spoken request has the computer in use. */
  isEngaged: boolean;
  speechEpoch: number;
  hold?: ReturnType<typeof Promise.withResolvers<void>>;
  pendingScope?: FinderScope;
  checked?: FinderScope["correcting"];
  run?: DesktopRun;
  /** Reads made ahead for this turn while it is judged. */
  ahead?: { turnId: string; stop: () => void };
  replacement?: { turnId: string; scope?: FinderScope; checked?: FinderScope["correcting"] };
};
/** Permission to read ahead of a turn's verdict. Only that turn's own request can keep it. */
export type DesktopAhead = {
  signal: AbortSignal;
  current: () => boolean;
  speechEpoch: () => number;
  preview: () => DesktopPreviewWindow | undefined;
  /** Ties it to the turn's request instead. False when it already ended. */
  claim: () => boolean;
  stop: () => void;
};
/** The screen has moved on by then, whatever the verdict. */
export const aheadMs = 3000;

export type DesktopRun = {
  id: string;
  readonly fileScope?: FinderScope;
  signal: AbortSignal;
  current: () => boolean;
  ready: () => Promise<boolean>;
  dispatchable: () => boolean;
  speechEpoch: () => number;
  preview: () => DesktopPreviewWindow | undefined;
  finish: (answer?: { verified?: boolean; pending?: boolean }) => void;
  cancel: () => void;
};

function matches(a: DesktopOwner, b: DesktopOwner) {
  return (
    a.sessionId === b.sessionId &&
    a.connectionEpoch === b.connectionEpoch &&
    a.ownerId === b.ownerId &&
    a.threadGeneration === b.threadGeneration &&
    a.contextEpoch === b.contextEpoch
  );
}

/**
 * The computer beside the app of a call. What the owner says decides: a question or a request about
 * it engages it, until they talk about something else. It belongs to the socket, never to the saved
 * session.
 */
export class DesktopAccess {
  #connection?: Connection;
  constructor(
    readonly options: {
      preview: Preview;
      available: (sessionId: string) => boolean;
      invalidate: (sessionId: string) => void;
      interrupt: (sessionId: string, id: string) => void;
    },
  ) {}

  /** `onUse` is told when the computer is in use for the owner, and when it no longer is. */
  attach(owner: DesktopOwner, current: () => boolean, onUse: (inUse: boolean) => void = () => {}) {
    this.close();
    const connection = { owner, current, onUse, isEngaged: false, speechEpoch: 0 };
    this.#connection = connection;
    this.#note(connection, "connected");
  }

  #active(c: Connection) {
    try {
      return this.#connection === c && c.current() && this.options.available(c.owner.sessionId);
    } catch {
      return false;
    }
  }

  #use(c: Connection, isEngaged: boolean) {
    if (c.isEngaged === isEngaged) return;
    c.isEngaged = isEngaged;
    c.onUse(isEngaged);
  }

  #note({ owner, isEngaged }: Connection, reason: string) {
    note("computer_use.state", { session: owner.sessionId, enabled: isEngaged, reason });
  }

  #revoke(c: Connection) {
    this.#use(c, false);
    c.ahead?.stop();
    c.checked = undefined;
    c.replacement = undefined;
    c.pendingScope = undefined;
    this.options.preview.stop();
    c.run?.cancel();
    c.hold?.resolve();
    c.hold = undefined;
    this.options.invalidate(c.owner.sessionId);
  }

  close(sessionId?: string, epoch?: number) {
    const c = this.#connection;
    if (
      !c ||
      (sessionId !== undefined && c.owner.sessionId !== sessionId) ||
      (epoch !== undefined && c.owner.connectionEpoch !== epoch)
    )
      return;
    this.#connection = undefined;
    const reason = sessionId === undefined ? "replaced or shut down" : "owner left";
    note("computer_use.closed", { session: c.owner.sessionId, enabled: c.isEngaged, reason });
    this.#revoke(c);
  }

  /** Whether a spoken request has the computer in use in this session. */
  isEngaged(sessionId: string): boolean {
    const c = this.#connection;
    return c?.owner.sessionId === sessionId && c.isEngaged && this.#active(c);
  }

  mode(owner?: DesktopOwner): DesktopMode | undefined {
    const c = this.#connection;
    if (!c || !owner || !matches(c.owner, owner) || !this.#active(c)) return;
    return c.isEngaged ? "on" : "read";
  }

  /** The owner asked for something there. That is all it takes. */
  engage(owner: DesktopOwner): boolean {
    const c = this.#connection;
    if (!c || !this.mode(owner)) return false;
    if (c.isEngaged) return true;
    this.#use(c, true);
    this.options.preview.start(() => c.isEngaged && this.#active(c));
    this.#note(c, "requested");
    return true;
  }

  /** They talk about something else, and nothing is being done there. */
  release(owner: DesktopOwner) {
    const c = this.#connection;
    if (!c?.isEngaged || !matches(c.owner, owner) || c.run || c.hold) return;
    this.#use(c, false);
    c.ahead?.stop();
    c.checked = undefined;
    c.replacement = undefined;
    c.pendingScope = undefined;
    this.options.preview.stop();
    this.#note(c, "released");
  }

  // The microphone edge must hold a pending action even while the turn judge is outstanding.
  speech(owner: DesktopOwner, phase: "start" | "resume" | "cancel" | "replace", turnId?: string) {
    const c = this.#connection;
    if (!c || !matches(c.owner, owner)) return;
    const held = !!c.hold;
    note("computer_use.speech", { session: owner.sessionId, task: c.run?.id, phase, turnId, held });
    // The verdict on that turn is in, or she is speaking again. Only its own request may go on.
    if (phase !== "replace" || turnId !== c.ahead?.turnId) c.ahead?.stop();
    c.replacement = undefined;
    if (phase === "start") {
      c.hold ??= Promise.withResolvers<void>();
      return;
    }
    if (phase === "replace" && turnId && c.hold && this.mode(owner) === "on") {
      const scope = c.run?.fileScope ?? c.pendingScope;
      if (scope) c.replacement = { turnId, scope };
      else if (c.checked) c.replacement = { turnId, checked: c.checked };
    }
    if (phase !== "resume") c.checked = undefined;
    c.pendingScope = undefined;
    if (phase !== "resume") c.run?.cancel();
    else if (c.hold) c.speechEpoch++;
    c.hold?.resolve();
    c.hold = undefined;
  }

  endCall(sessionId: string, epoch: number) {
    const c = this.#connection;
    if (!c || c.owner.sessionId !== sessionId || c.owner.connectionEpoch !== epoch) return;
    this.speech(c.owner, "cancel");
    this.release(c.owner);
  }

  /** Read ahead for a finished turn that is still being judged. Its speech hold stays in place. */
  ahead(owner: DesktopOwner, turnId: string): DesktopAhead | undefined {
    const c = this.#connection;
    if (!c || c.run || !c.hold || this.mode(owner) !== "on") return;
    c.ahead?.stop();
    const abort = new AbortController();
    const timer = setTimeout(() => stop(), aheadMs);
    const release = () => {
      clearTimeout(timer);
      if (c.ahead === held) c.ahead = undefined;
    };
    const stop = () => {
      release();
      abort.abort();
    };
    const held = (c.ahead = { turnId, stop });
    const current = () => !abort.signal.aborted && this.mode(owner) === "on";
    return {
      signal: abort.signal,
      current,
      speechEpoch: () => c.speechEpoch,
      preview: () => (current() ? this.options.preview.latest() : undefined),
      claim() {
        if (c.ahead !== held || !current()) return false;
        release();
        return true;
      },
      stop,
    };
  }

  begin(
    owner: DesktopOwner,
    id: string,
    dependentTurn?: string,
    priorChange?: { moves: number; renames: number },
  ): DesktopRun | undefined {
    const c = this.#connection;
    if (!c || c.run || c.hold || this.mode(owner) !== "on") return;
    const previous = c.replacement?.turnId === dependentTurn ? c.replacement : undefined;
    c.replacement = undefined;
    c.pendingScope = undefined;
    c.checked = undefined;
    let fileScope: FinderScope | undefined;
    if (priorChange) {
      // A completed correction can restrict an independently pinned folder.
      // It cannot reopen a prior grant or inherit the browser's inputs.
      const checked = previous?.checked;
      if (
        !checked?.length ||
        checked.filter((r) => r.operation === "move").length !== priorChange.moves ||
        checked.filter((r) => r.operation === "rename").length !== priorChange.renames
      )
        return;
      fileScope = { correcting: checked };
    } else {
      if (dependentTurn === undefined) fileScope = {};
      else {
        fileScope = previous?.scope ?? {};
        // A superseded request might not have reached its first Finder lookup.
        // Leave native tools unavailable when there is no pinned origin.
        fileScope.reopen ??= null;
      }
    }
    const abort = new AbortController();
    const current = () => !abort.signal.aborted && c.run === run && this.mode(owner) === "on";
    // A held request may have already verified changes before this turn.
    // Only the effects of the new turn belong to its own final receipt.
    const previousChanges = fileScope?.verified?.length ?? 0;
    const finish: DesktopRun["finish"] = (answer) => {
      if (c.run !== run) return;
      if (answer) note("computer_use.finished", { session: owner.sessionId, task: id, ...answer });
      // Speech and standby can delay delivery of an already checked change.
      // Preserve its receipt separately from the scope of any current hold.
      if (answer?.verified && fileScope?.verified?.length && !fileScope.unconfirmed && current())
        c.checked = fileScope.verified.slice(previousChanges);
      if (answer?.pending && fileScope && current()) {
        // Only speech already holding this answer can carry the pinned folder.
        // Standby can also delay a warning. A correction that wakes the call
        // must still stop both drivers, without acquiring any file authority.
        if (c.hold) c.pendingScope = fileScope;
        else if (fileScope.unconfirmed) c.pendingScope = { unconfirmed: true, reopen: null };
      }
      c.run = undefined;
      abort.abort();
    };
    const run: DesktopRun = {
      id,
      fileScope,
      signal: abort.signal,
      current,
      dispatchable: () => current() && !c.hold,
      speechEpoch: () => c.speechEpoch,
      async ready() {
        while (c.hold && current()) await c.hold.promise;
        return current();
      },
      preview: () => (current() ? this.options.preview.latest() : undefined),
      finish,
      cancel: () => {
        if (c.run !== run) return;
        note("computer_use.stopped", { session: owner.sessionId, task: id, held: !!c.hold });
        finish();
        this.options.interrupt(owner.sessionId, id);
      },
    };
    c.run = run;
    note("computer_use.run", { session: owner.sessionId, task: id, dependentTurn });
    return run;
  }
}
