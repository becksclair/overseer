import { expect, test } from "bun:test";
import { DesktopAccess } from "./desktop-access.ts";

const owner = {
  sessionId: "mac",
  ownerId: "local",
  connectionEpoch: 1,
  threadGeneration: 1,
  contextEpoch: 2,
};

function fixture() {
  let current = true;
  let active: (() => boolean) | undefined;
  const interrupted: string[] = [];
  const uses: boolean[] = [];
  const access = new DesktopAccess({
    preview: {
      start(check) {
        active = check;
      },
      stop() {
        active = undefined;
      },
      latest: () => undefined,
    },
    available: () => true,
    invalidate: () => {},
    interrupt: (_, id) => interrupted.push(id),
  });
  access.attach(
    owner,
    () => current,
    (inUse) => uses.push(inUse),
  );
  return {
    access,
    uses,
    interrupted,
    active: () => active?.() === true,
    disconnect: () => {
      current = false;
    },
  };
}
test.each([
  "correct",
  "ordinary",
  "cancel",
  "wrong turn",
  "revoke",
  "wrong counts",
  "unverified",
] as const)(
  "a delivered file correction needs the adjacent receipt and a new Finder lookup (%s)",
  (which) => {
    const { access } = fixture();
    access.engage(owner);
    const first = access.begin(owner, "first")!;
    const receipt = { operation: "move" as const, root: "root", folder: "folder", file: "file" };
    first.fileScope!.reopen = () => {
      throw new Error("old Finder pin reused");
    };
    first.fileScope!.verified = [receipt];
    first.finish({ verified: which !== "unverified" });
    if (which === "revoke") {
      access.attach(owner, () => true);
      access.engage(owner);
    }
    if (which === "cancel") access.speech(owner, "cancel");
    access.speech(owner, "start");
    access.speech(owner, "replace", "second");
    const count = { moves: which === "wrong counts" ? 2 : 1, renames: 0 };
    const next =
      which === "ordinary"
        ? access.begin(owner, "next")
        : access.begin(owner, "next", which === "wrong turn" ? "another" : "second", count);
    if (which === "ordinary") expect(next?.fileScope).toEqual({});
    else if (which === "correct") expect(next?.fileScope).toEqual({ correcting: [receipt] });
    else expect(next).toBeUndefined();
    next?.finish();
    expect(access.begin(owner, "third", "second", { moves: 1, renames: 0 })).toBeUndefined();
  },
);

test.each(["resume", "standby", "replace", "cancel", "uncertain", "revoke", "unverified"] as const)(
  "a checked change can outlast delayed delivery without passing on a Finder grant (%s)",
  (event) => {
    const { access } = fixture();
    access.engage(owner);
    const first = access.begin(owner, "first")!;
    const receipt = { operation: "rename" as const, root: "root", folder: "folder", file: "file" };
    first.fileScope!.verified = [receipt];
    if (event === "uncertain") first.fileScope!.unconfirmed = true;
    if (event !== "standby") access.speech(owner, "start", "speech");
    first.finish({ verified: event !== "unverified", pending: true });
    if (event === "revoke") {
      access.attach(owner, () => true);
      access.engage(owner);
    } else if (event !== "standby" && event !== "replace") {
      access.speech(owner, event === "cancel" ? "cancel" : "resume", "speech");
    }
    if (event !== "replace") access.speech(owner, "start", "next");
    access.speech(owner, "replace", "next");
    const next = access.begin(owner, "correction", "next", { moves: 0, renames: 1 });
    if (event === "resume" || event === "standby") {
      expect(next?.fileScope).toEqual({ correcting: [receipt] });
      expect(next?.fileScope).not.toBe(first.fileScope);
    } else expect(next).toBeUndefined();
    next?.finish();
  },
);

test("a request engages the computer, and only for the connection it was said on", () => {
  const { access, uses, active, interrupted } = fixture();
  expect(access.mode(owner)).toBe("read");
  expect(access.isEngaged(owner.sessionId)).toBe(false);
  expect(access.begin(owner, "too early")).toBeUndefined();
  expect(active()).toBe(false);

  expect(access.engage(owner)).toBe(true);
  expect(access.mode(owner)).toBe("on");
  expect(access.isEngaged(owner.sessionId)).toBe(true);
  expect(access.isEngaged("another")).toBe(false);
  expect(active()).toBe(true);
  const run = access.begin(owner, "drive")!;
  expect(access.engage(owner)).toBe(true);
  expect(run.current()).toBe(true);

  const resumed = { ...owner, connectionEpoch: 2 };
  access.attach(resumed, () => true);
  expect(access.engage(owner)).toBe(false);
  expect(access.mode(resumed)).toBe("read");
  expect(active()).toBe(false);
  expect(run.signal.aborted).toBe(true);
  expect(interrupted).toEqual(["drive"]);
  expect(uses).toEqual([true, false]);
  access.close(owner.sessionId, owner.connectionEpoch);
  expect(access.mode(resumed)).toBe("read");
});

test("the computer is released once nothing is done there, and never under a request", () => {
  const { access, uses, active } = fixture();
  access.release(owner);
  access.engage(owner);
  const run = access.begin(owner, "drive")!;
  access.release(owner);
  expect(run.current()).toBe(true);
  run.finish();

  access.speech(owner, "start");
  access.release(owner);
  expect(access.mode(owner)).toBe("on");
  access.speech(owner, "resume");
  access.release({ ...owner, contextEpoch: 3 });
  expect(uses).toEqual([true]);

  access.release(owner);
  expect(access.mode(owner)).toBe("read");
  expect(active()).toBe(false);
  expect(uses).toEqual([true, false]);
  // The next request has it again.
  expect(access.engage(owner)).toBe(true);
  expect(access.begin(owner, "again")).toBeDefined();
});

test("the first local speech edge holds the next proposal, unrelated speech releases it", async () => {
  const { access } = fixture();
  access.engage(owner);
  const run = access.begin(owner, "act")!;
  const before = run.speechEpoch();
  access.speech(owner, "start");
  let sent = false;
  const proposal = run.ready().then((ok) => (sent = ok));
  expect(run.current()).toBe(true);
  expect(run.dispatchable()).toBe(false);
  await Promise.resolve();
  expect(sent).toBe(false);
  access.speech({ ...owner, contextEpoch: 3 }, "resume");
  expect(run.dispatchable()).toBe(false);
  access.speech(owner, "resume");
  expect(await proposal).toBe(true);
  expect(run.dispatchable()).toBe(true);
  expect(run.speechEpoch()).toBeGreaterThan(before);
  run.finish();
});
test.each([
  "correct",
  "resume",
  "cancel",
  "revoke",
  "new",
  "wrong turn",
  "late speech",
  "delivered",
] as const)(
  "a pending final preserves uncertain file state only for the correction on that hold (%s)",
  (event) => {
    const { access } = fixture();
    access.engage(owner);
    const first = access.begin(owner, "initial")!;
    first.fileScope!.unconfirmed = true;
    if (event !== "late speech") access.speech(owner, "start", "speech");
    first.finish({ pending: event !== "delivered" });
    expect(first.current()).toBe(false);
    if (event === "resume" || event === "cancel") access.speech(owner, event, "speech");
    if (event === "revoke") {
      access.attach(owner, () => true);
      access.engage(owner);
    }
    access.speech(owner, "start", "speech");
    access.speech(owner, "replace", "speech");
    const dependent = event === "new" ? undefined : event === "wrong turn" ? "other" : "speech";
    const next = access.begin(owner, "next", dependent)!;
    expect(next.fileScope === first.fileScope).toBe(event === "correct");
    expect(!!next.fileScope?.unconfirmed).toBe(event === "correct" || event === "late speech");
    if (event === "late speech") expect(next.fileScope?.reopen).toBeNull();
    next.finish();
    expect(access.begin(owner, "third", "speech")!.fileScope).not.toBe(first.fileScope);
  },
);

test.each([
  "resume",
  "cancel",
  "independent",
  "revoke",
  "hangup",
  "wrong turn",
  "delivered",
] as const)("a standby warning never supplies a folder and expires on %s", (event) => {
  const { access } = fixture();
  access.engage(owner);
  const first = access.begin(owner, "first")!;
  first.fileScope!.reopen = () => undefined;
  first.fileScope!.unconfirmed = true;
  first.finish({ pending: event !== "delivered" });
  if (event === "hangup") access.endCall(owner.sessionId, owner.connectionEpoch);
  if (event === "revoke") {
    access.attach(owner, () => true);
    access.engage(owner);
  }
  if (event === "independent") {
    const idle = access.begin(owner, "other")!;
    expect(idle.fileScope).toEqual({});
    idle.finish();
  }
  if (event === "resume" || event === "cancel") {
    access.speech(owner, "start");
    access.speech(owner, event);
  }
  access.engage(owner);
  access.speech(owner, "start");
  access.speech(owner, "replace", "reply");
  const next = access.begin(owner, "next", event === "wrong turn" ? "other" : "reply")!;
  expect(next.fileScope).toEqual({ reopen: null });
});

test("standby alone never carries the Finder pin, even when a correction wakes the call", () => {
  const { access } = fixture();
  access.engage(owner);
  const first = access.begin(owner, "first")!;
  first.fileScope!.reopen = () => undefined;
  first.finish({ pending: true });
  access.speech(owner, "start");
  access.speech(owner, "replace", "reply");
  const next = access.begin(owner, "next", "reply")!;
  expect(next.fileScope).toEqual({ reopen: null });
});

for (const event of ["cancel", "replace", "disconnect", "reset", "hangup"] as const) {
  test(event + " revokes a held action and discards a late result", async () => {
    const { access, interrupted } = fixture();
    access.engage(owner);
    const run = access.begin(owner, "act")!;
    access.speech(owner, "start");
    const proposal = run.ready();
    if (event === "cancel" || event === "replace") access.speech(owner, event);
    if (event === "reset") access.attach({ ...owner, threadGeneration: 2 }, () => true);
    if (event === "disconnect") access.close();
    if (event === "hangup") access.endCall(owner.sessionId, owner.connectionEpoch);
    expect(await proposal).toBe(false);
    expect(run.current()).toBe(false);
    expect(run.signal.aborted).toBe(true);
    run.cancel();
    expect(interrupted).toEqual(["act"]);
  });
}
test("the grant checks the exact owner and both generation counters through delivery", () => {
  const { access, disconnect, active } = fixture();
  for (const delta of [
    { sessionId: "other" },
    { ownerId: "other" },
    { threadGeneration: 2 },
    { contextEpoch: 3 },
    { connectionEpoch: 2 },
  ]) {
    expect(access.engage({ ...owner, ...delta })).toBe(false);
    expect(access.mode({ ...owner, ...delta })).toBeUndefined();
  }
  access.engage(owner);
  const run = access.begin(owner, "one")!;
  expect(access.begin(owner, "two")).toBeUndefined();
  disconnect();
  expect(active()).toBe(false);
  expect(run.current()).toBe(false);
  expect(run.dispatchable()).toBe(false);
});
