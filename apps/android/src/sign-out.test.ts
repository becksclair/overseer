import { expect, test } from "bun:test";
import { createSignOut } from "./sign-out.ts";

function setUp({ unenroll = async () => {} }: { unenroll?: () => Promise<void> } = {}) {
  const stored = new Map<string, string>();
  const steps: string[] = [];
  const step = (name: string, work?: () => Promise<void>) => async () => {
    steps.push(name);
    await work?.();
  };
  const start = () =>
    createSignOut({
      storage: {
        getItem: (key) => stored.get(key) ?? null,
        setItem: (key, value) => void stored.set(key, value),
      },
      forget: step("forget"),
      endCall: step("end call", async () => {
        throw new Error("The call is stuck");
      }),
      unenroll: step("unenroll", unenroll),
      show: step("show"),
    });
  return { start, steps };
}

test("a device that is signed out forgets everything once and asks for a new enrolment", async () => {
  const { start, steps } = setUp();
  const signOut = start();
  expect(signOut.hasLeft("phone-1")).toBe(false);

  // The connection and a request find out at the same time.
  await Promise.all([signOut.leave("phone-1"), signOut.leave("phone-1")]);
  expect(steps).toEqual(["forget", "end call", "unenroll", "show"]);
});

test("a credential that could not be removed never brings the device back", async () => {
  const { start, steps } = setUp({
    unenroll: async () => {
      throw new Error("Keystore unavailable");
    },
  });
  await start().leave("phone-1");
  expect(steps.at(-1)).toBe("show");

  const restarted = start();
  expect(restarted.hasLeft("phone-1")).toBe(true);
  expect(restarted.hasLeft("phone-2")).toBe(false);
  expect(restarted.hasLeft(undefined)).toBe(false);
});
