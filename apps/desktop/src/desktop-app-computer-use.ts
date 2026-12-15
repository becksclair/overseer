export type ComputerUseIdentity = {
  sessionId: string;
  connectionEpoch: number;
};

export type ClientComputerUseMessage = {
  type: "client.computer-use";
  enabled: boolean;
  sessionId: string;
  connectionEpoch: number;
};

export type ComputerUseStateMessage = {
  type: "computer-use.state";
  enabled: boolean;
  available: boolean;
  sessionId: string;
  connectionEpoch: number;
  reason?: string;
};

export type ComputerUseView = {
  visible: boolean;
  pressed: boolean;
  disabled: boolean;
  pending: boolean;
  pendingTarget: boolean | undefined;
  available: boolean;
  state: "off" | "on" | "unavailable" | "error";
  label: string;
  description: string;
  announcement: string;
  error: string | undefined;
};

export type ComputerUseControllerOptions = {
  supported: boolean;
  ensureControl: () => Promise<ComputerUseIdentity>;
  send: (message: ClientComputerUseMessage) => Promise<{ sent: boolean; reason?: string }>;
  onRender: (view: ComputerUseView) => void;
  onError?: (message: string) => void;
  timeoutMs?: number;
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
};

export const COMPUTER_USE_CONFIRM_TIMEOUT_MS = 8_000;

const OFF_DESCRIPTION =
  "Computer Use is off. Turn on to allow ambient screen observation and direct Mac actions in this session without per-action prompts. While off, a direct voice request can still allow one scoped look.";

const ON_DESCRIPTION =
  "Computer Use is on for this session. Overseer can observe your screen ambiently and run native Mac actions without per-action prompts. Click to turn off and stop ambient work (a direct voice request can still allow one scoped look).";

const TURNING_ON_DESCRIPTION =
  "Turning Computer Use on… Click again to cancel and stay off. While off, a direct voice request can still allow one scoped look.";

const TURNING_OFF_DESCRIPTION =
  "Turning Computer Use off and stopping ambient work… A direct voice request can still allow one scoped look.";

function sameIdentity(
  left: ComputerUseIdentity | undefined,
  right: ComputerUseIdentity | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.sessionId === right.sessionId &&
    left.connectionEpoch === right.connectionEpoch
  );
}

function normalizeSentence(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return /[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`;
}

export function parseComputerUseStateMessage(raw: unknown): ComputerUseStateMessage | null {
  if (typeof raw !== "object" || raw === null) return null;
  const candidate = raw as Record<string, unknown>;
  if (candidate.type !== "computer-use.state") return null;
  if (typeof candidate.enabled !== "boolean") return null;
  if (typeof candidate.available !== "boolean") return null;
  if (typeof candidate.sessionId !== "string" || candidate.sessionId.length === 0) return null;
  if (
    typeof candidate.connectionEpoch !== "number" ||
    !Number.isInteger(candidate.connectionEpoch) ||
    candidate.connectionEpoch < 1
  )
    return null;
  if (candidate.reason !== undefined && typeof candidate.reason !== "string") return null;
  return {
    type: "computer-use.state",
    enabled: candidate.enabled,
    available: candidate.available,
    sessionId: candidate.sessionId,
    connectionEpoch: candidate.connectionEpoch,
    ...(candidate.reason !== undefined ? { reason: candidate.reason } : {}),
  };
}

export function createComputerUseController(options: ComputerUseControllerOptions) {
  const {
    supported,
    ensureControl,
    send,
    onRender,
    onError,
    timeoutMs = COMPUTER_USE_CONFIRM_TIMEOUT_MS,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = options;

  let identity: ComputerUseIdentity | undefined;
  let staged: ComputerUseStateMessage | undefined;
  let enabled = false;
  let available = true;
  let reason: string | undefined;
  let blockedBySession = false;
  let pendingTarget: boolean | undefined;
  let awaitingConnect = false;
  let error: string | undefined;
  let announcement = "";
  let requestSeq = 0;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;

  function clearPendingTimer() {
    if (pendingTimer !== undefined) {
      clearTimer(pendingTimer);
      pendingTimer = undefined;
    }
  }

  function buildDescription(): string {
    const cleanReason = normalizeSentence(reason);
    const cleanError = normalizeSentence(error);
    if (pendingTarget === true) return TURNING_ON_DESCRIPTION;
    if (pendingTarget === false) return TURNING_OFF_DESCRIPTION;
    if (cleanError) {
      return enabled
        ? `Couldn't turn Computer Use off: ${cleanError} Computer Use may still be on — click to try turning it off again.`
        : `Couldn't turn Computer Use on: ${cleanError} Computer Use remains off (a direct voice request can still allow one scoped look).`;
    }
    if (enabled) return ON_DESCRIPTION;
    if (!available) {
      return cleanReason
        ? `Computer Use is unavailable: ${cleanReason} A direct voice request can still allow one scoped look.`
        : "Computer Use is unavailable for this session. A direct voice request can still allow one scoped look.";
    }
    if (blockedBySession) {
      return "Computer Use cannot be turned on while this session is being deleted. While off, a direct voice request can still allow one scoped look.";
    }
    return OFF_DESCRIPTION;
  }

  function buildLabel(): string {
    if (!supported) return "Computer Use: Unavailable";
    if (pendingTarget === true) return "Computer Use: Turning on";
    if (pendingTarget === false) return "Computer Use: Turning off";
    if (enabled) return "Computer Use: On";
    if (!available) return "Computer Use: Unavailable";
    return "Computer Use: Off";
  }

  function view(): ComputerUseView {
    const pressed = supported && enabled;
    const pending = supported && pendingTarget !== undefined;
    // Turning off (or cancelling a pending enable) must stay accessible even if the session is
    // busy, unavailable, or deleting.
    const disabled = !supported || (!pressed && !pending && (!available || blockedBySession));
    const state: ComputerUseView["state"] = error
      ? "error"
      : pressed
        ? "on"
        : !available
          ? "unavailable"
          : "off";
    return {
      visible: supported,
      pressed,
      disabled,
      pending,
      pendingTarget: supported ? pendingTarget : undefined,
      available: supported && available,
      state,
      label: buildLabel(),
      description: buildDescription(),
      announcement,
      error,
    };
  }

  function emit(nextAnnouncement?: string) {
    if (nextAnnouncement !== undefined) announcement = nextAnnouncement;
    onRender(view());
  }

  function reportFailure(message: string) {
    error = message;
    announcement = message;
    onError?.(message);
    onRender(view());
  }

  function armConfirmationTimeout(seq: number, bound: ComputerUseIdentity, target: boolean) {
    clearPendingTimer();
    pendingTimer = setTimer(() => {
      pendingTimer = undefined;
      if (requestSeq !== seq || pendingTarget !== target || !sameIdentity(identity, bound)) return;
      pendingTarget = undefined;
      reportFailure(
        target
          ? "Computer Use didn't confirm turning on in time."
          : "Computer Use didn't confirm turning off in time. Try again.",
      );
    }, timeoutMs);
  }

  function reset(announceOff = false) {
    requestSeq += 1;
    clearPendingTimer();
    const wasEnabled = enabled;
    identity = undefined;
    staged = undefined;
    enabled = false;
    available = true;
    reason = undefined;
    pendingTarget = undefined;
    awaitingConnect = false;
    error = undefined;
    emit(announceOff && wasEnabled ? "Computer Use turned off." : "");
  }

  function prepareConnect() {
    clearPendingTimer();
    identity = undefined;
    staged = undefined;
    enabled = false;
    available = true;
    reason = undefined;
    error = undefined;
    if (awaitingConnect && pendingTarget === true) {
      emit();
      return;
    }
    requestSeq += 1;
    pendingTarget = undefined;
    awaitingConnect = false;
    emit("");
  }

  function receiveState(message: ComputerUseStateMessage) {
    if (!supported) return;
    if (!identity) {
      staged = message;
      return;
    }
    if (!sameIdentity(identity, message)) return;

    const previousEnabled = enabled;
    const previousAvailable = available;
    enabled = message.enabled;
    available = message.available;
    reason = message.reason?.trim() || undefined;

    if (pendingTarget === true) {
      if (awaitingConnect && !message.enabled && message.available) {
        // Initial off snapshot on connect while an explicit toggle-on is about to send.
        error = undefined;
      } else {
        clearPendingTimer();
        pendingTarget = undefined;
        if (message.enabled || !message.available) {
          error = undefined;
        } else {
          error = reason ?? "Computer Use stayed off.";
        }
      }
    } else if (pendingTarget === false) {
      // Wait for an authoritative off confirmation; a concurrent state snapshot still reporting
      // enabled=true should not cancel an in-flight revoke.
      if (!message.enabled) {
        clearPendingTimer();
        pendingTarget = undefined;
        error = undefined;
      }
    } else if (message.enabled || !message.available) {
      error = undefined;
    }

    let nextAnnouncement: string | undefined;
    if (enabled !== previousEnabled) {
      nextAnnouncement = enabled ? "Computer Use is on." : "Computer Use is off.";
    } else if (!available && previousAvailable) {
      nextAnnouncement = reason
        ? `Computer Use is unavailable: ${reason}`
        : "Computer Use is unavailable.";
    }
    emit(nextAnnouncement);
  }

  function bindConnection(next: ComputerUseIdentity) {
    if (!supported) return;
    if (sameIdentity(identity, next)) return;
    clearPendingTimer();
    const preservingPendingEnable = awaitingConnect && pendingTarget === true;
    if (!preservingPendingEnable) {
      requestSeq += 1;
      pendingTarget = undefined;
      awaitingConnect = false;
    }
    const pendingStaged = staged;
    staged = undefined;
    identity = { sessionId: next.sessionId, connectionEpoch: next.connectionEpoch };
    enabled = false;
    available = true;
    reason = undefined;
    error = undefined;
    if (pendingStaged && sameIdentity(identity, pendingStaged)) {
      receiveState(pendingStaged);
      return;
    }
    emit(preservingPendingEnable ? undefined : "");
  }

  function setSessionBlocked(blocked: boolean) {
    if (blockedBySession === blocked) return;
    blockedBySession = blocked;
    emit();
  }

  async function toggle(): Promise<void> {
    if (!supported) return;
    const target = !enabled && pendingTarget === undefined;
    if (target && (!available || blockedBySession)) return;

    const seq = ++requestSeq;
    clearPendingTimer();
    awaitingConnect = false;
    error = undefined;

    if (!target) {
      if (!identity) {
        pendingTarget = undefined;
        enabled = false;
        emit("Computer Use is off.");
        return;
      }
      const bound = identity;
      pendingTarget = false;
      emit("Turning Computer Use off.");
      armConfirmationTimeout(seq, bound, false);
      try {
        const result = await send({
          type: "client.computer-use",
          enabled: false,
          sessionId: bound.sessionId,
          connectionEpoch: bound.connectionEpoch,
        });
        if (requestSeq !== seq || !sameIdentity(identity, bound)) return;
        if (!result.sent) {
          clearPendingTimer();
          pendingTarget = undefined;
          reportFailure(result.reason ?? "Couldn't turn Computer Use off.");
        }
      } catch (cause) {
        if (requestSeq !== seq || !sameIdentity(identity, bound)) return;
        clearPendingTimer();
        pendingTarget = undefined;
        reportFailure(cause instanceof Error ? cause.message : "Couldn't turn Computer Use off.");
      }
      return;
    }

    pendingTarget = true;
    emit("Turning Computer Use on.");
    try {
      let bound = identity;
      if (!bound) {
        awaitingConnect = true;
        const connected = await ensureControl();
        awaitingConnect = false;
        if (requestSeq !== seq) return;
        if (!sameIdentity(identity, connected)) bindConnection(connected);
        bound = identity;
        if (!bound || !sameIdentity(bound, connected)) {
          pendingTarget = undefined;
          emit();
          return;
        }
        if (enabled) {
          pendingTarget = undefined;
          emit();
          return;
        }
        if (!available || blockedBySession) {
          pendingTarget = undefined;
          emit();
          return;
        }
        pendingTarget = true;
        emit();
      }
      armConfirmationTimeout(seq, bound, true);
      const result = await send({
        type: "client.computer-use",
        enabled: true,
        sessionId: bound.sessionId,
        connectionEpoch: bound.connectionEpoch,
      });
      if (requestSeq !== seq || !sameIdentity(identity, bound)) return;
      if (!result.sent) {
        clearPendingTimer();
        pendingTarget = undefined;
        reportFailure(result.reason ?? "Couldn't turn Computer Use on.");
      }
    } catch (cause) {
      awaitingConnect = false;
      if (requestSeq !== seq) return;
      clearPendingTimer();
      pendingTarget = undefined;
      reportFailure(cause instanceof Error ? cause.message : "Couldn't turn Computer Use on.");
    }
  }

  emit("");

  return {
    view,
    prepareConnect,
    bindConnection,
    receiveState,
    reset,
    setSessionBlocked,
    toggle,
  };
}

export function bindComputerUseButton(
  elements: {
    button: HTMLButtonElement;
    description: HTMLElement;
    live: HTMLElement;
  },
  onToggle: () => void | Promise<void>,
) {
  const { button, description, live } = elements;
  let lastAnnouncement = "";

  const clearDismissed = () => {
    delete description.dataset.dismissed;
  };

  const handleClick = () => {
    clearDismissed();
    void onToggle();
  };

  const handleKeydown = (event: KeyboardEvent) => {
    if (event.key === "Escape") description.dataset.dismissed = "true";
  };

  button.addEventListener("click", handleClick);
  button.addEventListener("keydown", handleKeydown);
  button.addEventListener("mouseleave", clearDismissed);
  button.addEventListener("blur", clearDismissed);

  return {
    render(view: ComputerUseView) {
      button.hidden = !view.visible;
      button.disabled = view.disabled;
      button.setAttribute("aria-pressed", String(view.pressed));
      button.setAttribute("aria-label", view.label);
      if (view.pending) button.setAttribute("aria-busy", "true");
      else button.removeAttribute("aria-busy");
      button.title = view.description;
      button.dataset.state = view.state;
      button.dataset.pending = String(view.pending);
      description.hidden = !view.visible;
      description.textContent = view.description;
      if (view.announcement !== lastAnnouncement) {
        lastAnnouncement = view.announcement;
        live.textContent = view.announcement;
      }
    },
    destroy() {
      button.removeEventListener("click", handleClick);
      button.removeEventListener("keydown", handleKeydown);
      button.removeEventListener("mouseleave", clearDismissed);
      button.removeEventListener("blur", clearDismissed);
    },
  };
}
