import type { CallActions } from "@overseer/provider-openai";
import type { PhoneLineCallEnd } from "@overseer/protocol";

/** What became of a dial that nobody picked up, as far as the phone can tell. */
export type NoPickup =
  /** It rang there. */
  | "no_answer"
  | "busy"
  /** They turned the call down. */
  | "rejected"
  /** No call can reach this number. */
  | "bad_number"
  /** The owner hung up on the phone. */
  | "by_owner"
  /** The phone hung up, as the assistant had no sound. Somebody may just have picked up. */
  | "no_sound"
  /** It was hung up on this side before anybody picked up. */
  | "hung_up"
  /** The network ended it without it ever ringing, often with an announcement. */
  | "network_ended"
  /** The phone or its SIM could not start it. */
  | "not_sent";

// `android.telephony.DisconnectCause`, as in the Android SDK.
const BUSY = 4;
const LOCAL = new Set([3, 44]);
const REMOTE = 2;
const BAD_NUMBER = new Set([7, 8, 25]);
/** Not valid, not disconnected, and ended normally for no given reason. */
const UNSPECIFIED = new Set([-1, 0, 65]);
/** From no service to a SIM that may not call. */
const NOT_SENT = new Set([11, 17, 18, 19, 20, 21, 22, 23, 24, 38, 43, 74]);
// What the network said (3GPP TS 24.008, 10.5.4.11).
const NETWORK_BUSY = 17;
const NETWORK_REJECTED = 21;
const NETWORK_NO_ANSWER = new Set([18, 19]);
const NETWORK_BAD_NUMBER = new Set([1, 22, 28]);

const has = (set: ReadonlySet<number>, code: number | undefined) =>
  code !== undefined && set.has(code);

/** A phone can be about to hang up when the call ends elsewhere, and then its cause decides. */
const hungUpHere = ({ cause, hungUpBy }: PhoneLineCallEnd) =>
  cause === undefined || cause === "local" || cause === "canceled" || cause === "unknown"
    ? hungUpBy
    : undefined;

/** Undefined where the phone did not say enough. An older app says nothing. */
export function noPickup(end: PhoneLineCallEnd | undefined): NoPickup | undefined {
  if (!end) return undefined;
  const { cause, disconnectCause, networkCause, rang } = end;
  const hungUpBy = hungUpHere(end);
  if (hungUpBy === "app") return "no_sound";
  if (hungUpBy === "owner") return "by_owner";
  if (cause === "busy" || disconnectCause === BUSY || networkCause === NETWORK_BUSY) return "busy";
  if (cause === "rejected" || networkCause === NETWORK_REJECTED) return "rejected";
  if (has(BAD_NUMBER, disconnectCause) || has(NETWORK_BAD_NUMBER, networkCause))
    return "bad_number";
  if (cause === "local" || cause === "canceled" || has(LOCAL, disconnectCause)) return "hung_up";
  if (rang || has(NETWORK_NO_ANSWER, networkCause)) return "no_answer";
  if (cause === "restricted" || has(NOT_SENT, disconnectCause)) return "not_sent";
  if (rang === false) return "network_ended";
  return undefined;
}

/** No call from this phone gets out, whatever the number. */
export const isPhoneStuck = (why: NoPickup | undefined) =>
  why === "network_ended" || why === "not_sent" || why === "no_sound";

/** Who ended a call that had been picked up. */
export type EndedBy =
  | "assistant"
  | "owner"
  /** A command from here that was not hers, as when a call is left without a voice. */
  | "overseer"
  | "other_side"
  | "network"
  | "this_phone"
  | "voice"
  | "unknown";

/** What is on record of the end of a call, next to its outcome. */
export type CallEnding = {
  by: EndedBy;
  /** Which side of the voice went first. `provider` is the voice service itself. */
  voiceClosedBy: "assistant" | "provider" | "phone" | "never_started";
  /** Turns that she finished speaking. */
  spokenTurns: number;
  keysPressed: number;
  keypad?: CallActions["keypad"];
  hangup?: CallActions["hangup"];
  /** From the pickup until the phone first played her voice into the call. Null if it never did. */
  firstSoundMs?: number | null | undefined;
  /** How long the line stayed up after the voice service had closed the voice. */
  silentMs?: number | undefined;
  phoneSaid?: PhoneLineCallEnd | undefined;
};

export const actionsOf = ({ by, keypad, keysPressed, hangup }: CallEnding): CallActions => ({
  endedBy: by,
  hangup,
  keypad,
  ...(!keypad && keysPressed > 0 && { keysPressed }),
});

export function endedBy(end: PhoneLineCallEnd | undefined): EndedBy {
  if (!end) return "unknown";
  const { cause, disconnectCause } = end;
  const hungUpBy = hungUpHere(end);
  if (hungUpBy) return ({ owner: "owner", service: "overseer", app: "voice" } as const)[hungUpBy];
  if (cause === "remote" || disconnectCause === REMOTE) return "other_side";
  if (cause === "local" || cause === "canceled" || has(LOCAL, disconnectCause)) return "this_phone";
  if (cause === "error") return "network";
  return disconnectCause === undefined || UNSPECIFIED.has(disconnectCause) ? "unknown" : "network";
}
