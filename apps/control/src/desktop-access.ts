import type { ComputerUseState } from "@overseer/protocol";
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
  state: (state: ComputerUseState) => void;
  enabled: boolean;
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
  mode: DesktopMode;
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

/** One foreground Mac surface. A grant belongs to the socket, never to the saved session. */
export class DesktopAccess {
  #connection?: Connection;
  constructor(
    readonly options: {
      preview: Preview;
      available: (sessionId: string) => boolean;
      invalidate: (sessionId: string) => void;
      interrupt: (sessionId: string, id: string) => void;
      onState?: (sessionId: string) => void;
    },
  ) {}

  attach(owner: DesktopOwner, current: () => boolean, state: Connection["state"]) {
    this.close();
    const connection = { owner, current, state, enabled: false, speechEpoch: 0 };
    this.#connection = connection;
    this.#publish(connection, "connected");
  }

  #active(c: Connection) {
    try {
      return this.#connection === c && c.current() && this.options.available(c.owner.sessionId);
    } catch {
      return false;
    }
  }

  #publish(c: Connection, reason: string) {
    const available = this.#active(c);
    const { enabled, owner } = c;
    note("computer_use.state", { session: owner.sessionId, enabled, available, reason });
    c.state({
      type: "computer-use.state",
      sessionId: c.owner.sessionId,
      connectionEpoch: c.owner.connectionEpoch,
      enabled: c.enabled && available,
      available,
      ...(!available && {
        reason:
          "Use the Overseer app on the computer that runs the service, with Sky CUA and a Brain model.",
      }),
    });
    if (reason === "turned on" || reason === "turned off") this.options.onState?.(owner.sessionId);
  }

  #revoke(c: Connection) {
    c.enabled = false;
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
    const wasEnabled = c.enabled;
    const reason = sessionId === undefined ? "replaced or shut down" : "owner left";
    note("computer_use.closed", { session: c.owner.sessionId, enabled: c.enabled, reason });
    this.#revoke(c);
    if (wasEnabled) this.options.onState?.(c.owner.sessionId);
  }

  /** Whether the owner has handed the Mac over in this session. */
  isOn(sessionId: string): boolean {
    const c = this.#connection;
    return c?.owner.sessionId === sessionId && c.enabled && this.#active(c);
  }

  mode(owner?: DesktopOwner): DesktopMode | undefined {
    const c = this.#connection;
    if (!c || !owner || !matches(c.owner, owner) || !this.#active(c)) return;
    return c.enabled ? "on" : "read";
  }

  set(owner: DesktopOwner, enabled: boolean) {
    const c = this.#connection;
    if (!c || !matches(c.owner, owner)) return false;
    if (!enabled || !this.#active(c)) this.#revoke(c);
    else if (!c.enabled) {
      this.#revoke(c);
      c.enabled = true;
      this.options.preview.start(() => c.enabled && this.#active(c));
    }
    this.#publish(c, enabled ? "turned on" : "turned off");
    return true;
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
    if (c && c.owner.sessionId === sessionId && c.owner.connectionEpoch === epoch)
      this.speech(c.owner, "cancel");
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
    mode: DesktopMode,
    dependentTurn?: string,
    priorChange?: { moves: number; renames: number },
  ): DesktopRun | undefined {
    const c = this.#connection;
    if (!c || c.run || c.hold || this.mode(owner) !== mode) return;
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
        mode !== "on" ||
        !checked?.length ||
        checked.filter((r) => r.operation === "move").length !== priorChange.moves ||
        checked.filter((r) => r.operation === "rename").length !== priorChange.renames
      )
        return;
      fileScope = { correcting: checked };
    } else if (mode === "on") {
      if (dependentTurn === undefined) fileScope = {};
      else {
        fileScope = previous?.scope ?? {};
        // A superseded request might not have reached its first Finder lookup.
        // Leave native tools unavailable when there is no pinned origin.
        fileScope.reopen ??= null;
      }
    }
    const abort = new AbortController();
    const current = () => !abort.signal.aborted && c.run === run && this.mode(owner) === mode;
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
      mode,
      fileScope,
      signal: abort.signal,
      current,
      dispatchable: () => current() && !c.hold,
      speechEpoch: () => c.speechEpoch,
      async ready() {
        while (c.hold && current()) await c.hold.promise;
        return current();
      },
      preview: () => (mode === "on" && current() ? this.options.preview.latest() : undefined),
      finish,
      cancel: () => {
        if (c.run !== run) return;
        note("computer_use.stopped", { session: owner.sessionId, task: id, held: !!c.hold });
        finish();
        this.options.interrupt(owner.sessionId, id);
      },
    };
    c.run = run;
    note("computer_use.run", { session: owner.sessionId, task: id, mode, dependentTurn });
    return run;
  }
}
