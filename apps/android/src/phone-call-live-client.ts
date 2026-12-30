import {
  phoneLineLiveWsResponseEventSchema,
  type ActivePhoneCallSnapshot,
  type PhoneLineHangupResponse,
  type PhoneLineLiveWsCommand,
  type PhoneLineLiveWsResponseEvent,
  type PhoneLineTakeOverResponse,
  type PhoneLineWhisperResponse,
} from "@overseer/protocol";
import type { PhoneCallPanelApi } from "@overseer/ui";

export type AndroidPhoneCallLiveTransport = {
  send(message: PhoneLineLiveWsCommand): Promise<{ sent: boolean; reason?: string }>;
  localTakeOver?: (input?: {
    reason?: string;
    sessionId?: string;
  }) => Promise<PhoneLineTakeOverResponse>;
  timeoutMs?: number;
  createId?: () => string;
};

export type AndroidPhoneCallLiveClient = PhoneCallPanelApi & {
  handleMessage(message: unknown): boolean;
  rejectPending(reason: string): void;
  pendingCount(): number;
};

type PendingRequest = {
  action: PhoneLineLiveWsResponseEvent["action"];
  timer: ReturnType<typeof setTimeout>;
  resolve: (event: PhoneLineLiveWsResponseEvent) => void;
};

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Control-WebSocket RPC client for live phone-call monitoring, silent whisper-steer, and one-tap
 * hangup on Android. Uses the already-authenticated control socket (`Native.sendControl` +
 * `controlMessage`) so no native Android Java changes are required.
 */
export function createAndroidPhoneCallLiveClient(
  transport: AndroidPhoneCallLiveTransport,
): AndroidPhoneCallLiveClient {
  const pending = new Map<string, PendingRequest>();
  const timeoutMs = transport.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const createId = transport.createId ?? (() => crypto.randomUUID());

  const settle = (requestId: string): PendingRequest | undefined => {
    const entry = pending.get(requestId);
    if (!entry) return undefined;
    pending.delete(requestId);
    clearTimeout(entry.timer);
    return entry;
  };

  const request = (
    action: PhoneLineLiveWsResponseEvent["action"],
    buildCommand: (requestId: string) => PhoneLineLiveWsCommand,
  ): Promise<PhoneLineLiveWsResponseEvent> => {
    const requestId = createId();
    const existing = settle(requestId);
    existing?.resolve({
      type: "phone_line.active_call.response",
      requestId,
      action: existing.action,
      ok: false,
      reason: "Superseded by a duplicate phone-line request ID.",
    });
    const command = buildCommand(requestId);

    const responsePromise = new Promise<PhoneLineLiveWsResponseEvent>((resolve) => {
      const timer = setTimeout(() => {
        const entry = settle(requestId);
        entry?.resolve({
          type: "phone_line.active_call.response",
          requestId,
          action,
          ok: false,
          reason: "Phone-line request timed out.",
        });
      }, timeoutMs);
      pending.set(requestId, { action, timer, resolve });
    });

    let sending: Promise<{ sent: boolean; reason?: string }>;
    try {
      sending = Promise.resolve(transport.send(command));
    } catch (error) {
      sending = Promise.reject(error);
    }

    void sending.then(
      (result) => {
        if (result.sent) return;
        const entry = settle(requestId);
        entry?.resolve({
          type: "phone_line.active_call.response",
          requestId,
          action,
          ok: false,
          reason: result.reason ?? "Control socket is not connected.",
        });
      },
      (error: unknown) => {
        const entry = settle(requestId);
        entry?.resolve({
          type: "phone_line.active_call.response",
          requestId,
          action,
          ok: false,
          reason: error instanceof Error ? error.message : "Could not send phone-line command.",
        });
      },
    );

    return responsePromise;
  };

  return {
    async getActiveCall(): Promise<ActivePhoneCallSnapshot> {
      const event = await request("get", (requestId) => ({
        type: "phone_line.active_call.get",
        requestId,
      }));
      if (!event.ok || !event.snapshot) {
        throw new Error(event.reason ?? "Could not fetch active phone call snapshot.");
      }
      return event.snapshot;
    },

    async whisper(input): Promise<PhoneLineWhisperResponse> {
      const trimmed = input.instruction.trim();
      if (!trimmed) {
        return { ok: false, delivered: false, reason: "Whisper instruction cannot be empty." };
      }
      const event = await request("whisper", (requestId) => ({
        type: "phone_line.active_call.whisper",
        requestId,
        instruction: trimmed,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      }));
      if (event.whisper) return event.whisper;
      return {
        ok: event.ok,
        delivered: event.ok,
        ...(event.reason ? { reason: event.reason } : {}),
      };
    },

    async hangup(input): Promise<PhoneLineHangupResponse> {
      const event = await request("hangup", (requestId) => ({
        type: "phone_line.active_call.hangup",
        requestId,
        ...(input?.reason ? { reason: input.reason } : {}),
        ...(input?.sessionId ? { sessionId: input.sessionId } : {}),
      }));
      if (event.hangup) return event.hangup;
      return {
        ok: event.ok,
        ended: event.ok,
        ...(event.reason ? { reason: event.reason } : {}),
      };
    },

    async takeOver(input): Promise<PhoneLineTakeOverResponse> {
      if (transport.localTakeOver) {
        return transport.localTakeOver(input);
      }
      const event = await request("take_over", (requestId) => ({
        type: "phone_line.active_call.take_over",
        requestId,
        ...(input?.reason ? { reason: input.reason } : {}),
        ...(input?.sessionId ? { sessionId: input.sessionId } : {}),
      }));
      if (event.takeOver) return event.takeOver;
      return {
        ok: event.ok,
        takenOver: event.ok,
        ...(event.reason ? { reason: event.reason } : {}),
      };
    },

    handleMessage(message): boolean {
      if (typeof message !== "object" || message === null) return false;
      if ((message as { type?: unknown }).type !== "phone_line.active_call.response") return false;
      const parsed = phoneLineLiveWsResponseEventSchema.safeParse(message);
      if (!parsed.success) return true;
      const candidate = pending.get(parsed.data.requestId);
      if (!candidate || candidate.action !== parsed.data.action) return true;
      const entry = settle(parsed.data.requestId);
      entry?.resolve(parsed.data);
      return true;
    },

    rejectPending(reason): void {
      for (const [requestId, entry] of pending) {
        pending.delete(requestId);
        clearTimeout(entry.timer);
        entry.resolve({
          type: "phone_line.active_call.response",
          requestId,
          action: entry.action,
          ok: false,
          reason,
        });
      }
    },

    pendingCount(): number {
      return pending.size;
    },
  };
}

/** One idle snapshot is enough on a connection that reports the start of every call. */
export function watchPhoneCalls(
  client: Pick<PhoneCallPanelApi, "getActiveCall">,
  show: (snapshot: ActivePhoneCallSnapshot) => void,
) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let generation = 0;

  function stop() {
    generation++;
    clearInterval(timer);
    timer = undefined;
  }

  return (session: { phoneCallAlerts?: 1 } | undefined) => {
    stop();
    if (!session) return;
    const started = generation;
    let busy = false;
    async function read() {
      if (busy || started !== generation) return;
      busy = true;
      try {
        const snapshot = await client.getActiveCall();
        if (started !== generation) return;
        show(snapshot);
        if (session?.phoneCallAlerts && !snapshot.active && snapshot.phase === "idle") stop();
      } catch {
        // Keep the last snapshot visible and retry at the next tick.
      } finally {
        busy = false;
      }
    }
    timer = setInterval(read, 2_000);
    void read();
  };
}
