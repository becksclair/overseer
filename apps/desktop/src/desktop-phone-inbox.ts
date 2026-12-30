import {
  recordingResultSchema,
  type RecordingApi,
  type RecordingRequest,
  inboxForDisplay,
  inboxRefSchema,
  PhoneDecisionReplyRequestSchema,
  PhoneDecisionReplyResponseSchema,
  PhoneInboxSnapshotSchema,
  type PhoneDecisionReplyRequest,
  type PhoneDecisionReplyResponse,
  type PhoneInboxSnapshot,
} from "@overseer/protocol";

type ControlResult =
  | { available: true; body: unknown }
  | { available: false; reason: string; code?: string; body?: unknown };

export type DesktopPhoneInboxBridge = {
  getSnapshot(): Promise<ControlResult>;
  reply(body: PhoneDecisionReplyRequest): Promise<ControlResult>;
  review(itemId: string): Promise<ControlResult>;
  remove(itemId: string): Promise<ControlResult>;
  recording?(request: RecordingRequest): Promise<ControlResult>;
  audio(itemId: string): Promise<ControlResult>;
};

export type DesktopPhoneInboxApi = {
  getSnapshot(): Promise<PhoneInboxSnapshot>;
  reply(request: PhoneDecisionReplyRequest): Promise<PhoneDecisionReplyResponse>;
  review(itemId: string): Promise<void>;
  remove(itemId: string): Promise<void>;
  recording?: RecordingApi;
  audio(itemId: string): Promise<Uint8Array<ArrayBuffer>>;
};

const phoneInboxItemIdSchema = PhoneInboxSnapshotSchema.shape.items.element.shape.itemId;

function isOkResponse(body: unknown): body is { ok: true } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  return keys.length === 1 && keys[0] === "ok" && (body as { ok?: unknown }).ok === true;
}

export function createDesktopPhoneInboxApi(bridge: DesktopPhoneInboxBridge): DesktopPhoneInboxApi {
  return {
    async getSnapshot(): Promise<PhoneInboxSnapshot> {
      const response = await bridge.getSnapshot();
      if (!response.available) {
        throw new Error(response.reason || "Could not reach phone inbox endpoint.");
      }
      const parsed = PhoneInboxSnapshotSchema.safeParse(response.body);
      if (!parsed.success) throw new Error("Invalid phone inbox snapshot from daemon.");
      return inboxForDisplay(parsed.data);
    },

    async reply(request): Promise<PhoneDecisionReplyResponse> {
      const parsedRequest = PhoneDecisionReplyRequestSchema.safeParse(request);
      if (!parsedRequest.success) throw new Error("Invalid phone decision reply request.");
      if (!parsedRequest.data.singleUseNonce) {
        throw new Error("Phone decision replies require a single-use nonce.");
      }
      const response = await bridge.reply(parsedRequest.data);
      if (!response.available) {
        if ("body" in response && response.body !== undefined) {
          const structured = PhoneDecisionReplyResponseSchema.safeParse(response.body);
          if (structured.success) return structured.data;
        }
        throw new Error(response.reason || "Could not reach phone decision reply endpoint.");
      }
      const parsed = PhoneDecisionReplyResponseSchema.safeParse(response.body);
      if (!parsed.success) throw new Error("Invalid phone decision reply response from daemon.");
      return parsed.data;
    },

    async review(itemId): Promise<void> {
      const parsedId = inboxRefSchema.safeParse(itemId);
      if (!parsedId.success) throw new Error("Invalid phone inbox item id.");
      const response = await bridge.review(parsedId.data);
      if (!response.available) {
        if ("body" in response && isOkResponse(response.body)) return;
        throw new Error(response.reason || "Could not reach phone inbox review endpoint.");
      }
      if (!isOkResponse(response.body))
        throw new Error("Invalid phone inbox response from daemon.");
    },

    async remove(itemId): Promise<void> {
      const parsedId = inboxRefSchema.safeParse(itemId);
      if (!parsedId.success) throw new Error("Invalid phone inbox item id.");
      const response = await bridge.remove(parsedId.data);
      if (!response.available) {
        if ("body" in response && isOkResponse(response.body)) return;
        throw new Error(response.reason || "Could not reach phone inbox remove endpoint.");
      }
      if (!isOkResponse(response.body))
        throw new Error("Invalid phone inbox response from daemon.");
    },

    recording: bridge.recording && {
      async request(command) {
        const result = await bridge.recording!(command);
        if (!result.available) throw new Error(result.reason);
        return recordingResultSchema.parse(result.body);
      },
    },
    async audio(itemId) {
      const parsedId = phoneInboxItemIdSchema.safeParse(itemId);
      if (!parsedId.success) throw new Error("Invalid phone inbox item id.");
      const response = await bridge.audio(parsedId.data);
      if (!response.available) throw new Error(response.reason || "Could not load the audio.");
      const { data } = (response.body ?? {}) as { data?: unknown };
      if (typeof data !== "string") throw new Error("Invalid audio response from daemon.");
      return Uint8Array.fromBase64(data);
    },
  };
}
