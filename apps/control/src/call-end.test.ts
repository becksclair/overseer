import { expect, test } from "bun:test";
import type { PhoneLineCallEnd } from "@overseer/protocol";
import {
  actionsOf,
  type EndedBy,
  endedBy,
  isPhoneStuck,
  type NoPickup,
  noPickup,
} from "./call-end.ts";

test.each<[string, PhoneLineCallEnd | undefined, NoPickup | undefined]>([
  ["nothing is known of it", undefined, undefined],
  ["the phone knows nothing", {}, undefined],
  ["the phone could not tell whether it rang", { rang: null, cause: "error" }, undefined],
  ["it rang out", { rang: true, disconnectCause: 2 }, "no_answer"],
  ["the network says that nobody answered", { networkCause: 19 }, "no_answer"],
  ["they were on the phone", { rang: false, disconnectCause: 4 }, "busy"],
  ["the network says busy", { networkCause: 17 }, "busy"],
  ["they turned it down while it rang", { rang: true, networkCause: 21 }, "rejected"],
  ["the number does not exist", { rang: false, networkCause: 1 }, "bad_number"],
  ["it was hung up here while it rang", { rang: true, cause: "local" }, "hung_up"],
  ["the owner hung up", { rang: true, cause: "local", hungUpBy: "owner" }, "by_owner"],
  ["she hung up", { rang: true, cause: "local", hungUpBy: "service" }, "hung_up"],
  ["the phone hung up without sound", { rang: false, hungUpBy: "app" }, "no_sound"],
  [
    "it was busy before the phone could hang up",
    { rang: false, cause: "busy", hungUpBy: "app" },
    "busy",
  ],
  ["they turned it down first", { rang: true, cause: "rejected", hungUpBy: "owner" }, "rejected"],
  // A SIM without credit: an announcement, no ringing, then a normal and unspecified end.
  [
    "the network ended it first",
    { rang: false, disconnectCause: 65, networkCause: 31 },
    "network_ended",
  ],
  ["there was no service", { rang: false, disconnectCause: 18 }, "not_sent"],
  ["the SIM may not call", { rang: false, cause: "restricted" }, "not_sent"],
])("a call that nobody picked up: %s", (_, end, why) => {
  expect(noPickup(end)).toBe(why);
});

test("only a phone that gets no call out makes another try pointless", () => {
  expect(isPhoneStuck("network_ended")).toBe(true);
  expect(isPhoneStuck("no_sound")).toBe(true);
  expect(isPhoneStuck("no_answer")).toBe(false);
  expect(isPhoneStuck(undefined)).toBe(false);
});

test.each<[PhoneLineCallEnd | undefined, EndedBy]>([
  [undefined, "unknown"],
  [{ rang: true }, "unknown"],
  [{ cause: "remote" }, "other_side"],
  [{ disconnectCause: 2 }, "other_side"],
  [{ disconnectCause: 3 }, "this_phone"],
  [{ disconnectCause: 14 }, "network"],
  [{ cause: "local", hungUpBy: "owner" }, "owner"],
  [{ cause: "local", hungUpBy: "service" }, "overseer"],
  [{ cause: "local", hungUpBy: "app" }, "voice"],
  // They were quicker than whoever was about to hang up here.
  [{ cause: "remote", hungUpBy: "service" }, "other_side"],
  [{ cause: "remote", hungUpBy: "app" }, "other_side"],
  [{ cause: "error", disconnectCause: 65 }, "network"],
  // These name no reason.
  [{ disconnectCause: -1 }, "unknown"],
  [{ disconnectCause: 0 }, "unknown"],
  [{ disconnectCause: 65 }, "unknown"],
])("a call that was picked up and ended with %p", (end, by) => {
  expect(endedBy(end)).toBe(by);
});

test("an older ending has a count without a known keypad method or purpose", () => {
  const actions = actionsOf({
    by: "other_side",
    voiceClosedBy: "phone",
    spokenTurns: 0,
    keysPressed: 3,
  });
  expect(actions.keysPressed).toBe(3);
  expect(actions.keypad).toBeUndefined();
});
