import type { AppointmentReader } from "./booking-reader.ts";
import type { CallBackReader } from "./callback-reader.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { DEFAULT_PHONE_LINE_SETTINGS } from "@overseer/protocol";
import type { PhoneLineControlBridge } from "./phone-line-control.ts";
import type { PhoneLineSettingsRecord } from "./phone-line-settings.ts";

export type Realtime = NonNullable<OperatorRuntimeOptions["openAiRealtime"]>;

export class FakeRealtime implements Realtime {
  readonly created: Array<Parameters<Realtime["createCall"]>[0]> = [];
  readonly #active = new Set<string>();

  async createCall(input: Parameters<Realtime["createCall"]>[0]) {
    this.created.push(input);
    this.#active.add(input.voiceSessionId);
    return { answerSdp: "v=0\r\nanswer", providerSessionId: `rtc_${input.voiceSessionId}` };
  }

  async waitUntilConnected(_input: Parameters<Realtime["waitUntilConnected"]>[0]): Promise<void> {}

  isCallActive(input: Parameters<NonNullable<Realtime["isCallActive"]>>[0]): boolean {
    return (
      this.#active.has(input.voiceSessionId) &&
      input.providerSessionId === `rtc_${input.voiceSessionId}`
    );
  }

  async sendFunctionOutput(_input: Parameters<Realtime["sendFunctionOutput"]>[0]): Promise<void> {}

  closeCall(voiceSessionId: string): void {
    this.#active.delete(voiceSessionId);
  }

  closeAll(): void {
    this.#active.clear();
  }
}

export const OWNER_SYNTHETIC_NUMBER = "+34600000111";

export function makeSettings(
  overrides: Partial<PhoneLineSettingsRecord> = {},
): PhoneLineSettingsRecord {
  return {
    revision: 1,
    inboundPersonaId: DEFAULT_PHONE_LINE_SETTINGS.inboundPersonaId,
    inboundVoice: DEFAULT_PHONE_LINE_SETTINGS.inboundVoice,
    outboundPersonaId: DEFAULT_PHONE_LINE_SETTINGS.outboundPersonaId,
    outboundVoice: DEFAULT_PHONE_LINE_SETTINGS.outboundVoice,
    martaSurname: DEFAULT_PHONE_LINE_SETTINGS.martaSurname,
    kateSurname: DEFAULT_PHONE_LINE_SETTINGS.kateSurname,
    ownerPhoneNumbers: [OWNER_SYNTHETIC_NUMBER],
    ownerNumberTestBypass: false,
    askOwnerPassphrase: false,
    paCalendarName: DEFAULT_PHONE_LINE_SETTINGS.paCalendarName,
    paCalendarId: null,
    answerRingDelay: DEFAULT_PHONE_LINE_SETTINGS.answerRingDelay,
    audioBackend: DEFAULT_PHONE_LINE_SETTINGS.audioBackend,
    fullLineDeviceId: null,
    outboundCompanionDeviceId: null,
    defaultOutboundDeviceRole: DEFAULT_PHONE_LINE_SETTINGS.defaultOutboundDeviceRole,
    allowBluetoothListenIn: false,
    ...overrides,
  };
}

const line: Partial<PhoneLineControlBridge> = {
  placeCall: async () => ({ ok: true, commandId: "dial", timestamp: new Date().toISOString() }),
  snapshot: () => ({ connected: true, deviceId: "line", callState: null, updatedAt: null }),
  isCellularCallInProgress: () => false,
  onCallStateChange: () => () => {},
  fullLineDeviceId: () => "line",
  bindSessionDevice() {},
  unbindSessionDevice() {},
};
/** A line that takes every call she places, for a daemon whose calls are opened by hand. */
export const phoneLine = line as PhoneLineControlBridge;

/** Stands in for the model that tells which appointment a call settled, by the caller's last word. */
export const settlesOn =
  (slot: { start: string; end: string }, isEndEstimated = false): AppointmentReader =>
  async ({ turns }) => ({
    appointment: "settled",
    settled: [
      {
        ...slot,
        isEndEstimated,
        callerTurn: turns.findLast(({ speaker }) => speaker === "caller")!.turn,
      },
    ],
  });

/**
 * Stands in for the model that tells which errand a caller rings back about. It is the one whose
 * venue or goal holds `what`, as soon as the caller has said `said`.
 */
export const ringsAbout =
  (what = "", said = ""): CallBackReader =>
  async ({ errands, turns }) =>
    turns.some(({ speaker, text }) => speaker === "venue" && text.includes(said))
      ? (errands.find(({ venueName, goal }) => `${venueName}\n${goal}`.includes(what))?.errand ??
        null)
      : null;
