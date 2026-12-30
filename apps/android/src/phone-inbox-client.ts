import {
  inboxForDisplay,
  inboxRefSchema,
  PhoneDecisionReplyRequestSchema,
  phoneInboxSnapshotSchema,
  phoneInboxWsRequestSchema,
  phoneInboxWsResponseSchema,
  type PhoneDecisionReplyRequest,
  type PhoneDecisionReplyResponse,
  type PhoneInboxSnapshot,
  type PhoneInboxWsRequest,
  type PhoneInboxWsResponse,
} from "@overseer/protocol";
import type { PhoneInboxApi } from "@overseer/ui";

export type AndroidPhoneInboxTransport = {
  saveRecording?: (blob: Blob) => Promise<void>;
  send(message: PhoneInboxWsRequest): Promise<{ sent: boolean; reason?: string }>;
  timeoutMs?: number;
  createId?: () => string;
  /** Called when the daemon rejects a pending request with `ok: false`. */
  onRejected?: (reason: string) => void;
  onUnlockOffer?: (approve: (() => Promise<void>) | undefined) => void;
};

export type AndroidPhoneInboxClient = PhoneInboxApi & {
  handleMessage(message: unknown): boolean;
  rejectPending(reason: string): void;
  pendingCount(): number;
};

type PendingRequest = {
  action: PhoneInboxWsRequest["action"];
  timer: ReturnType<typeof setTimeout>;
  /** Items from earlier parts of a snapshot. */
  items: PhoneInboxSnapshot["items"];
  resolve: (response: PhoneInboxWsResponse) => void;
};

export class PhoneInboxRequestRejectedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "PhoneInboxRequestRejectedError";
  }
}

const DEFAULT_TIMEOUT_MS = 10_000;
/** The daemon may first have to download the audio from WhatsApp. */
const AUDIO_TIMEOUT_MS = 60_000;
const phoneInboxItemIdSchema = phoneInboxSnapshotSchema.shape.items.element.shape.itemId;

const rejection = (requestId: string, reason: string): PhoneInboxWsResponse => ({
  type: "phone_inbox.response",
  requestId,
  ok: false,
  reason,
});

/**
 * Control-WebSocket RPC client for the private Phone inbox on Android. Uses the existing
 * authenticated control socket (`Native.sendControl` + `controlMessage`) plus validated
 * `phone_inbox.request` / `phone_inbox.response` frames so no Java changes are required.
 */
export function createAndroidPhoneInboxClient(
  transport: AndroidPhoneInboxTransport,
): AndroidPhoneInboxClient {
  const pending = new Map<string, PendingRequest>();
  let offerGeneration = 0;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  function clearOffer() {
    offerGeneration++;
    clearTimeout(expiry);
    transport.onUnlockOffer?.(undefined);
  }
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
    action: PendingRequest["action"],
    buildCommand: (requestId: string) => PhoneInboxWsRequest,
    waitMs = timeoutMs,
  ): Promise<PhoneInboxWsResponse> => {
    const requestId = createId();
    let command: PhoneInboxWsRequest;
    try {
      command = phoneInboxWsRequestSchema.parse(buildCommand(requestId));
    } catch {
      return Promise.reject(new Error("Invalid phone inbox request."));
    }

    const existing = settle(requestId);
    existing?.resolve(rejection(requestId, "Superseded by a duplicate phone-inbox request ID."));

    const responsePromise = new Promise<PhoneInboxWsResponse>((resolve) => {
      const timer = setTimeout(() => {
        const entry = settle(requestId);
        entry?.resolve(rejection(requestId, "Phone inbox request timed out."));
      }, waitMs);
      pending.set(requestId, { action, timer, items: [], resolve });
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
        entry?.resolve(rejection(requestId, result.reason ?? "Control socket is not connected."));
      },
      (error: unknown) => {
        const entry = settle(requestId);
        entry?.resolve(
          rejection(
            requestId,
            error instanceof Error ? error.message : "Could not send phone inbox command.",
          ),
        );
      },
    );

    return responsePromise;
  };

  return {
    async getSnapshot(): Promise<PhoneInboxSnapshot> {
      clearOffer();
      const generation = offerGeneration;
      const response = await request("get", (requestId) => ({
        type: "phone_inbox.request",
        requestId,
        action: "get",
      }));
      if (!response.ok) throw new PhoneInboxRequestRejectedError(response.reason);
      if (response.action !== "get") throw new Error("Invalid phone inbox snapshot response.");
      const unlock = response.unlock;
      if (
        unlock &&
        generation === offerGeneration &&
        Date.parse(unlock.expiresAt) > Date.now() &&
        transport.onUnlockOffer
      ) {
        expiry = setTimeout(clearOffer, Date.parse(unlock.expiresAt) - Date.now());
        transport.onUnlockOffer(async () => {
          if (generation !== offerGeneration || Date.parse(unlock.expiresAt) <= Date.now())
            throw new Error("Call approval expired.");
          clearOffer();
          const result = await request("unlock", (requestId) => ({
            type: "phone_inbox.request",
            requestId,
            action: "unlock",
            nonce: unlock.nonce,
          }));
          if (!result.ok) throw new PhoneInboxRequestRejectedError(result.reason);
        });
      }
      return inboxForDisplay(response.snapshot);
    },

    async reply(input: PhoneDecisionReplyRequest): Promise<PhoneDecisionReplyResponse> {
      const parsed = PhoneDecisionReplyRequestSchema.safeParse(input);
      if (!parsed.success) throw new Error("Invalid phone decision reply request.");
      if (!parsed.data.singleUseNonce) {
        throw new Error("Phone decision replies require a single-use nonce.");
      }
      const response = await request("reply", (requestId) => ({
        type: "phone_inbox.request",
        requestId,
        action: "reply",
        reply: parsed.data,
      }));
      if (!response.ok) throw new PhoneInboxRequestRejectedError(response.reason);
      if (response.action !== "reply") throw new Error("Invalid phone inbox reply response.");
      return response.result;
    },

    async review(itemId: string): Promise<void> {
      const parsedId = inboxRefSchema.safeParse(itemId);
      if (!parsedId.success) throw new Error("Invalid phone inbox item id.");
      const response = await request("review", (requestId) => ({
        type: "phone_inbox.request",
        requestId,
        action: "review",
        itemId: parsedId.data,
      }));
      if (!response.ok) throw new PhoneInboxRequestRejectedError(response.reason);
      if (response.action !== "review") throw new Error("Invalid phone inbox review response.");
    },

    async remove(itemId: string): Promise<void> {
      const parsedId = inboxRefSchema.safeParse(itemId);
      if (!parsedId.success) throw new Error("Invalid phone inbox item id.");
      const response = await request("remove", (requestId) => ({
        type: "phone_inbox.request",
        requestId,
        action: "remove",
        itemId: parsedId.data,
      }));
      if (!response.ok) throw new PhoneInboxRequestRejectedError(response.reason);
      if (response.action !== "remove") throw new Error("Invalid phone inbox remove response.");
    },

    recording: {
      save: transport.saveRecording,
      request: async (command) => {
        const response = await request("recording", (requestId) => ({
          type: "phone_inbox.request",
          requestId,
          action: "recording",
          request: command,
        }));
        if (!response.ok || response.action !== "recording")
          throw new Error("Recording unavailable.");
        return response.result;
      },
    },
    async audio(itemId) {
      const parsedId = phoneInboxItemIdSchema.safeParse(itemId);
      if (!parsedId.success) throw new Error("Invalid phone inbox item id.");
      const parts: Uint8Array<ArrayBuffer>[] = [];
      let offset: number | undefined = 0;
      while (offset !== undefined) {
        const from: number = offset;
        const response = await request(
          "audio",
          (requestId) => ({
            type: "phone_inbox.request",
            requestId,
            action: "audio",
            itemId: parsedId.data,
            offset: from,
          }),
          AUDIO_TIMEOUT_MS,
        );
        if (!response.ok) throw new PhoneInboxRequestRejectedError(response.reason);
        if (response.action !== "audio") throw new Error("Invalid phone inbox audio response.");
        if ("reason" in response.audio) throw new Error(response.audio.reason);
        parts.push(Uint8Array.from(atob(response.audio.data), (char) => char.charCodeAt(0)));
        offset = response.audio.nextOffset;
        if (offset !== undefined && offset <= from) throw new Error("Invalid audio response.");
      }
      return new Uint8Array(await new Blob(parts).arrayBuffer());
    },

    handleMessage(message): boolean {
      if (typeof message !== "object" || message === null) return false;
      if ((message as { type?: unknown }).type === "phone_inbox.invalidated") {
        clearOffer();
        transport.onRejected?.("Companion access ended.");
        return true;
      }
      if ((message as { type?: unknown }).type !== "phone_inbox.response") return false;
      const parsed = phoneInboxWsResponseSchema.safeParse(message);
      if (!parsed.success) return true;
      const response = parsed.data;
      const entry = pending.get(response.requestId);
      if (!entry) return true;
      if (response.ok && response.action !== entry.action) return true;
      if (response.ok && response.action === "get") {
        entry.items.push(...response.snapshot.items);
        if (response.more) return true;
        response.snapshot.items = entry.items;
      }
      settle(response.requestId)?.resolve(response);
      if (!response.ok) {
        try {
          transport.onRejected?.(response.reason);
        } catch {
          // A host teardown failure must not break control-message routing.
        }
      }
      return true;
    },

    rejectPending(reason): void {
      clearOffer();
      for (const [requestId, entry] of pending) {
        pending.delete(requestId);
        clearTimeout(entry.timer);
        entry.resolve(rejection(requestId, reason));
      }
    },

    pendingCount(): number {
      return pending.size;
    },
  };
}
