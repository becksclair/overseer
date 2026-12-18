import {
  btwErrorEventSchema,
  btwResultEventSchema,
  type BtwAskCommand,
  type BtwCancelCommand,
} from "@overseer/protocol";

export type BtwAskOutcome =
  | { ok: true; answer: string; durationMs: number }
  | { ok: false; reason: string; cancelled?: boolean };

export type BtwControlTransport = {
  send(message: BtwAskCommand | BtwCancelCommand): Promise<{ sent: boolean; reason?: string }>;
  sessionId(): string | undefined;
  timeoutMs?: number;
  createId?: () => string;
};

export type BtwControlClient = {
  ask(question: string): Promise<BtwAskOutcome>;
  cancel(): Promise<void>;
  handleMessage(message: unknown): boolean;
  rejectPending(reason: string): void;
  pendingCount(): number;
};

type PendingAsk = {
  sessionId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (outcome: BtwAskOutcome) => void;
};

const DEFAULT_BTW_CLIENT_TIMEOUT_MS = 45_000;

/**
 * Client for the control socket's `btw.ask` / `btw.cancel` commands. Shared by Desktop and
 * Android so both intercept `/btw` identically without touching the main chat command pipeline.
 */
export function createBtwControlClient(transport: BtwControlTransport): BtwControlClient {
  const pending = new Map<string, PendingAsk>();
  const timeoutMs = transport.timeoutMs ?? DEFAULT_BTW_CLIENT_TIMEOUT_MS;
  const createId = transport.createId ?? (() => crypto.randomUUID());
  let currentRequestId: string | undefined;

  const settle = (requestId: string) => {
    const entry = pending.get(requestId);
    if (!entry) return undefined;
    pending.delete(requestId);
    clearTimeout(entry.timer);
    if (currentRequestId === requestId) currentRequestId = undefined;
    return entry;
  };

  const failAll = (reason: string, cancelled?: boolean) => {
    for (const [requestId, entry] of pending) {
      pending.delete(requestId);
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, reason, ...(cancelled !== undefined ? { cancelled } : {}) });
    }
    currentRequestId = undefined;
  };

  return {
    ask(question) {
      const sessionId = transport.sessionId();
      if (!sessionId)
        return Promise.resolve({
          ok: false,
          reason: "Open a conversation before asking a side question.",
        });
      const trimmed = question.trim();
      if (!trimmed) return Promise.resolve({ ok: false, reason: "Side question cannot be empty." });
      const requestId = createId();

      const outcome = new Promise<BtwAskOutcome>((resolve) => {
        const timer = setTimeout(() => {
          const entry = settle(requestId);
          if (!entry) return;
          entry.resolve({ ok: false, reason: "Side question timed out." });
          const cancel: BtwCancelCommand = {
            type: "btw.cancel",
            sessionId,
            requestId,
          };
          void Promise.resolve(transport.send(cancel)).catch(() => undefined);
        }, timeoutMs);
        pending.set(requestId, { sessionId, timer, resolve });
        currentRequestId = requestId;
      });

      const command: BtwAskCommand = {
        type: "btw.ask",
        sessionId,
        requestId,
        question: trimmed,
      };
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
            ok: false,
            reason: result.reason ?? "Side question was not sent.",
          });
        },
        (error: unknown) => {
          const entry = settle(requestId);
          entry?.resolve({
            ok: false,
            reason: error instanceof Error ? error.message : "Side question was not sent.",
          });
        },
      );
      return outcome;
    },

    async cancel() {
      const sessionId = transport.sessionId();
      if (!sessionId) return;
      const requestId =
        currentRequestId && pending.has(currentRequestId) ? currentRequestId : undefined;
      const command: BtwCancelCommand = {
        type: "btw.cancel",
        sessionId,
        ...(requestId !== undefined ? { requestId } : {}),
      };
      try {
        await transport.send(command);
      } catch {
        // The pending ask still resolves on timeout or a control disconnect.
      }
    },

    handleMessage(message) {
      if (typeof message !== "object" || message === null) return false;
      const type = (message as { type?: unknown }).type;
      if (type !== "btw.result" && type !== "btw.error") return false;
      const parsed =
        type === "btw.result"
          ? btwResultEventSchema.safeParse(message)
          : btwErrorEventSchema.safeParse(message);
      if (!parsed.success) return true;
      const event = parsed.data;
      const existing = pending.get(event.requestId);
      if (!existing || existing.sessionId !== event.sessionId) return true;
      const entry = settle(event.requestId);
      if (!entry) return true;
      if (event.type === "btw.result") {
        entry.resolve({
          ok: true,
          answer: event.answer,
          durationMs: event.durationMs,
        });
      } else {
        entry.resolve({
          ok: false,
          reason: event.reason,
          ...(event.cancelled !== undefined ? { cancelled: event.cancelled } : {}),
        });
      }
      return true;
    },

    rejectPending(reason) {
      failAll(reason);
    },

    pendingCount() {
      return pending.size;
    },
  };
}
