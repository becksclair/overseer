import type { PhoneLineCallStateEvent } from "@overseer/protocol";

export function callState(
  overrides: Partial<PhoneLineCallStateEvent> = {},
): PhoneLineCallStateEvent {
  return {
    callId: "call-1",
    state: "active",
    direction: "inbound",
    callerNumber: "+34669910242",
    audioRoute: "usb_headset",
    hasDialerRole: true,
    usbHeadsetConnected: true,
    timestamp: "2026-12-18T10:00:00.000Z",
    ...overrides,
  };
}
