import { expect, spyOn, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { createSignOut, requestRevocation } from "./sign-out.ts";

ownClock();

function setUp({ unenroll = async () => {} }: { unenroll?: () => Promise<void> } = {}) {
  const stored = new Map<string, string>();
  const steps: string[] = [];
  const phone = { isFull: false, forgetsBadly: false, isStuck: false };
  const start = () =>
    createSignOut({
      storage: {
        getItem: (key) => stored.get(key) ?? null,
        setItem(key, value) {
          if (phone.isFull) throw new DOMException("Full", "QuotaExceededError");
          stored.set(key, value);
        },
      },
      forget: [
        () => {
          steps.push("forget");
          if (phone.forgetsBadly) throw new DOMException("Full", "QuotaExceededError");
        },
        () => {
          steps.push("make room");
          phone.isFull = false;
          return phone.isStuck ? new Promise(() => {}) : undefined;
        },
      ],
      async endCall() {
        steps.push("end call");
        throw new Error("The call is stuck");
      },
      async unenroll() {
        steps.push("unenroll");
        await unenroll();
      },
      show: async () => void steps.push("show"),
    });
  return { start, steps, phone };
}
const ALL = ["forget", "make room", "end call", "unenroll", "show"];
const quietly = async (work: () => Promise<void>) => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    await work();
  } finally {
    errors.mockRestore();
  }
};

test("a device that is signed out forgets everything once and asks for a new enrolment", () =>
  quietly(async () => {
    const { start, steps } = setUp();
    const signOut = start();
    expect(signOut.hasLeft("phone-1")).toBe(false);

    // The connection and a request find out at the same time.
    await Promise.all([signOut.leave("phone-1"), signOut.leave("phone-1")]);
    expect(steps).toEqual(ALL);
  }));

test("a credential that could not be removed never brings the device back", () =>
  quietly(async () => {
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
  }));

test("a full storage and steps that fail or never end keep nobody signed in", () =>
  quietly(async () => {
    const { start, steps, phone } = setUp();
    Object.assign(phone, { isFull: true, forgetsBadly: true, isStuck: true });
    const signOut = start();
    const leaving = signOut.leave("phone-1");
    // Nothing of it shows any more, whatever else takes long.
    expect(steps).toEqual(["forget", "make room"]);
    expect(signOut.hasLeft("phone-1")).toBe(true);
    await leaving;
    expect(steps).toEqual(ALL);
    expect(start().hasLeft("phone-1")).toBe(true);
  }));

test("local removal requires an unreachable computer and a separate confirmation", async () => {
  const error = { code: "COMPUTER_UNREACHABLE" };
  const offline = () => Promise.reject(error);
  expect(await requestRevocation(offline, () => false)).toBe(false);
  expect(await requestRevocation(offline, () => true)).toBe(true);
  await expect(requestRevocation(offline)).rejects.toMatchObject({ code: "COMPUTER_UNREACHABLE" });
});

test("successful revoke, refusals and local errors never offer the offline choice", async () => {
  let prompts = 0;
  const confirm = () => {
    prompts++;
    return true;
  };
  expect(await requestRevocation(async () => ({ revoked: true }), confirm)).toBe(true);
  for (const code of ["HTTP_403", "HTTP_503", "TRANSPORT_ERROR"]) {
    await expect(requestRevocation(() => Promise.reject({ code }), confirm)).rejects.toMatchObject({
      code,
    });
  }
  expect(prompts).toBe(0);
});
