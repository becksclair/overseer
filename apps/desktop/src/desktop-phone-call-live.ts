import {
  activePhoneCallSnapshotSchema,
  isSignOfLife,
  phoneLineHangupResponseSchema,
  phoneLineTakeOverResponseSchema,
  phoneLineWhisperResponseSchema,
  type ActivePhoneCallSnapshot,
  type PhoneLineHangupResponse,
  type PhoneLineTakeOverResponse,
  type PhoneLineWhisperResponse,
} from "@overseer/protocol";
import type { PhoneCallPanelApi } from "@overseer/ui";

type ControlResult =
  | { available: true; body: unknown }
  | { available: false; reason: string; code?: string; body?: unknown };

export type DesktopPhoneLineLiveBridge = {
  getActiveCall(): Promise<ControlResult>;
  whisper(body: { instruction: string; sessionId?: string }): Promise<ControlResult>;
  hangup(body?: { reason?: string; sessionId?: string }): Promise<ControlResult>;
  takeOver?(body?: { reason?: string; sessionId?: string }): Promise<ControlResult>;
};

export function createDesktopPhoneCallLiveApi(
  bridge: DesktopPhoneLineLiveBridge,
): PhoneCallPanelApi {
  return {
    async getActiveCall(): Promise<ActivePhoneCallSnapshot> {
      const response = await bridge.getActiveCall();
      if (!response.available) {
        throw new Error(response.reason || "Could not reach live phone-call endpoint.");
      }
      const parsed = activePhoneCallSnapshotSchema.safeParse(response.body);
      if (!parsed.success) {
        throw new Error("Invalid active phone-call snapshot from daemon.");
      }
      return parsed.data;
    },

    async whisper(input): Promise<PhoneLineWhisperResponse> {
      const response = await bridge.whisper(input);
      if (!response.available) {
        if ("body" in response && response.body !== undefined) {
          const structured = phoneLineWhisperResponseSchema.safeParse(response.body);
          if (structured.success) return structured.data;
        }
        return { ok: false, delivered: false, reason: response.reason };
      }
      const parsed = phoneLineWhisperResponseSchema.safeParse(response.body);
      if (parsed.success) return parsed.data;
      return { ok: false, delivered: false, reason: "Invalid whisper response from daemon." };
    },

    async hangup(input): Promise<PhoneLineHangupResponse> {
      const response = await bridge.hangup(input);
      if (!response.available) {
        if ("body" in response && response.body !== undefined) {
          const structured = phoneLineHangupResponseSchema.safeParse(response.body);
          if (structured.success) return structured.data;
        }
        return { ok: false, ended: false, reason: response.reason };
      }
      const parsed = phoneLineHangupResponseSchema.safeParse(response.body);
      if (parsed.success) return parsed.data;
      return { ok: false, ended: false, reason: "Invalid hangup response from daemon." };
    },

    ...(bridge.takeOver
      ? {
          async takeOver(input): Promise<PhoneLineTakeOverResponse> {
            const response = await bridge.takeOver!(input);
            if (!response.available) {
              if ("body" in response && response.body !== undefined) {
                const structured = phoneLineTakeOverResponseSchema.safeParse(response.body);
                if (structured.success) return structured.data;
              }
              return { ok: false, takenOver: false, reason: response.reason };
            }
            const parsed = phoneLineTakeOverResponseSchema.safeParse(response.body);
            if (parsed.success) return parsed.data;
            return {
              ok: false,
              takenOver: false,
              reason: "Invalid take over response from daemon.",
            };
          },
        }
      : {}),
  };
}

/**
 * Whether a phone call holds this app's update up. The daemon can miss the end of a call and goes
 * on showing it, so one in which nobody has spoken for an hour no longer does.
 */
export function holdsUpdate(snapshot: ActivePhoneCallSnapshot, now = Date.now()): boolean {
  const signs = [snapshot.startedAt, snapshot.transcript.at(-1)?.createdAt];
  return snapshot.active && signs.some((at) => isSignOfLife(at, now));
}

export function startPhoneCallLivePolling(options: {
  refresh: () => Promise<void>;
  isEnabled: () => boolean;
  intervalMs?: number;
}): () => void {
  const intervalMs = options.intervalMs ?? 2_000;
  let stopped = false;
  let inFlight = false;

  const tick = () => {
    if (stopped || inFlight || !options.isEnabled()) return;
    inFlight = true;
    void options.refresh().finally(() => {
      inFlight = false;
    });
  };

  tick();
  const timer = setInterval(tick, intervalMs);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
