import { expect, spyOn, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { createSignOut, requestRevocation } from "./sign-out.ts";

ownClock();

function setUp({
  unenroll = async () => {},
  waitForRemoval = false,
}: { unenroll?: () => Promise<void>; waitForRemoval?: boolean } = {}) {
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
      waitForRemoval,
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

test("Android cannot pair while native removal is stuck behind old requests", () =>
  quietly(async () => {
    const started = Promise.withResolvers<void>();
    const removed = Promise.withResolvers<void>();
    const { start, steps } = setUp({
      waitForRemoval: true,
      async unenroll() {
        started.resolve();
        await removed.promise;
      },
    });
    const leaving = start().leave("phone-1");
    await started.promise;
    await new Promise((resolve) => setTimeout(resolve, 90_000));
    expect(steps).not.toContain("show");
    removed.resolve();
    await leaving;
    expect(steps).toEqual(ALL);
  }));

test("Android keeps pairing unavailable until local removal succeeds, even after a retry", () =>
  quietly(async () => {
    let attempts = 0;
    const { start, steps } = setUp({
      waitForRemoval: true,
      async unenroll() {
        if (++attempts === 1) throw new Error("Removal failed");
      },
    });
    const signOut = start();
    await expect(signOut.leave("phone-1")).rejects.toThrow("Removal failed");
    expect(signOut.hasLeft("phone-1")).toBe(true);
    expect(steps).not.toContain("show");
    await signOut.leave("phone-1");
    expect(steps.at(-1)).toBe("show");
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
