/** Only capture metadata crosses the renderer. Native takes the text on the authenticated socket. */
export type AssistantScreenStatus = {
  enabled: boolean;
  available: boolean;
  systemAllowed?: boolean;
  needsReselection?: boolean;
  captureId?: string;
  appName?: string;
  expiresAt?: number;
};

export type ScreenCall = { sessionId: string; connectionEpoch: number; voiceCallId: string };
export type ScreenControl = ScreenCall & {
  type: "android.screen.offer" | "android.screen.clear" | "android.screen.result";
  captureId: string;
  requestId?: string;
};

function sameCall(a?: ScreenCall, b?: ScreenCall) {
  return (
    !!a &&
    !!b &&
    a.sessionId === b.sessionId &&
    a.connectionEpoch === b.connectionEpoch &&
    a.voiceCallId === b.voiceCallId
  );
}

export class AssistantScreenShare {
  private capture?: {
    id: string;
    call?: ScreenCall;
    expiresAt?: number;
    offered: boolean;
    reading: boolean;
  };
  private expiry?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly hooks: {
      current: () => ScreenCall | undefined;
      render: (app?: string) => void;
      discard: (id: string) => void;
      send: (message: ScreenControl) => Promise<boolean>;
    },
  ) {}

  arm(id: string) {
    this.clear();
    this.capture = { id, offered: false, reading: false };
  }

  bind(id: string, call: ScreenCall) {
    if (this.capture?.id === id) this.capture.call = call;
    this.offer();
  }

  status(status: AssistantScreenStatus) {
    const capture = this.capture;
    if (!capture) return;
    if (!status.enabled || !status.available || status.systemAllowed === false) return this.clear();
    if (status.captureId !== capture.id || !status.expiresAt) {
      // Before onHandleAssist arrives there is only an invocation ID.
      if (capture.expiresAt !== undefined) this.clear();
      return;
    }
    if (status.expiresAt <= Date.now()) return this.clear();
    capture.expiresAt = status.expiresAt;
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => this.clear(), status.expiresAt - Date.now());
    this.hooks.render(status.appName || "Current app");
    this.offer();
  }

  offer() {
    const capture = this.capture;
    if (
      !capture?.expiresAt ||
      capture.offered ||
      !capture.call ||
      !sameCall(capture.call, this.hooks.current())
    )
      return;
    if (capture.expiresAt <= Date.now()) return this.clear();
    capture.offered = true;
    this.send({ ...capture.call, type: "android.screen.offer", captureId: capture.id });
  }

  receive(message: Record<string, unknown>) {
    const capture = this.capture;
    if (
      !capture?.offered ||
      !capture.call ||
      capture.id !== message.captureId ||
      capture.call.sessionId !== message.sessionId ||
      capture.call.connectionEpoch !== message.connectionEpoch
    )
      return;
    if (message.type === "android.screen.consumed") return this.clear(false);
    if (
      message.type !== "android.screen.read" ||
      typeof message.requestId !== "string" ||
      !message.requestId ||
      capture.reading
    )
      return;
    if (
      !sameCall(capture.call, this.hooks.current()) ||
      !capture.expiresAt ||
      capture.expiresAt <= Date.now()
    )
      return this.clear();
    capture.reading = true;
    this.send({
      ...capture.call,
      captureId: capture.id,
      type: "android.screen.result",
      requestId: message.requestId,
    });
  }

  private send(message: ScreenControl) {
    void this.hooks
      .send(message)
      .catch(() => false)
      .then((sent) => {
        if (!sent && this.capture?.id === message.captureId) this.clear();
      });
  }

  clearId(id: string) {
    if (this.capture?.id === id) this.clear();
  }

  clear(notify = true) {
    const capture = this.capture;
    if (!capture) return;
    this.capture = undefined;
    clearTimeout(this.expiry);
    this.hooks.render();
    this.hooks.discard(capture.id);
    if (notify && capture.offered && capture.call)
      void this.hooks
        .send({ ...capture.call, type: "android.screen.clear", captureId: capture.id })
        .catch(() => false);
  }
}
