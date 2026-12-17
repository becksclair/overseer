import { expect, test } from "bun:test";
import type { ComputerUseState } from "@overseer/protocol";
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
  const states: ComputerUseState[] = [];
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
    (state) => states.push(state),
  );
  return {
    access,
    states,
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
    access.set(owner, true);
    const first = access.begin(owner, "first", "on")!;
    const receipt = { operation: "move" as const, root: "root", folder: "folder", file: "file" };
    first.fileScope!.reopen = () => {
      throw new Error("old Finder pin reused");
    };
    first.fileScope!.verified = [receipt];
    first.finish({ verified: which !== "unverified" });
    if (which === "revoke") {
      access.set(owner, false);
      access.set(owner, true);
    }
    if (which === "cancel") access.speech(owner, "cancel");
    access.speech(owner, "start");
    access.speech(owner, "replace", "second");
    const count = { moves: which === "wrong counts" ? 2 : 1, renames: 0 };
    const next =
      which === "ordinary"
        ? access.begin(owner, "next", "on")
        : access.begin(owner, "next", "on", which === "wrong turn" ? "another" : "second", count);
    if (which === "ordinary") expect(next?.fileScope).toEqual({});
    else if (which === "correct") expect(next?.fileScope).toEqual({ correcting: [receipt] });
    else expect(next).toBeUndefined();
    next?.finish();
    expect(access.begin(owner, "third", "on", "second", { moves: 1, renames: 0 })).toBeUndefined();
  },
);

test.each(["resume", "standby", "replace", "cancel", "uncertain", "revoke", "unverified"] as const)(
  "a checked change can outlast delayed delivery without passing on a Finder grant (%s)",
  (event) => {
    const { access } = fixture();
    access.set(owner, true);
    const first = access.begin(owner, "first", "on")!;
    const receipt = { operation: "rename" as const, root: "root", folder: "folder", file: "file" };
    first.fileScope!.verified = [receipt];
    if (event === "uncertain") first.fileScope!.unconfirmed = true;
    if (event !== "standby") access.speech(owner, "start", "speech");
    first.finish({ verified: event !== "unverified", pending: true });
    if (event === "revoke") {
      access.set(owner, false);
      access.set(owner, true);
    } else if (event !== "standby" && event !== "replace") {
      access.speech(owner, event === "cancel" ? "cancel" : "resume", "speech");
    }
    if (event !== "replace") access.speech(owner, "start", "next");
    access.speech(owner, "replace", "next");
    const next = access.begin(owner, "correction", "on", "next", { moves: 0, renames: 1 });
    if (event === "resume" || event === "standby") {
      expect(next?.fileScope).toEqual({ correcting: [receipt] });
      expect(next?.fileScope).not.toBe(first.fileScope);
    } else expect(next).toBeUndefined();
    next?.finish();
  },
);

test("a fresh socket starts off and cannot inherit an old grant or a read", () => {
  const { access, states, active, interrupted } = fixture();
  expect(access.mode(owner)).toBe("read");
  expect(access.begin(owner, "action", "on")).toBeUndefined();
  const read = access.begin(owner, "once", "read")!;
  expect(read.current()).toBe(true);
  expect(active()).toBe(false);
  access.set(owner, true);
  expect(read.current()).toBe(false);
  expect(interrupted).toEqual(["once"]);
  expect(active()).toBe(true);
  expect(states.map((state) => state.enabled)).toEqual([false, true]);
  const run = access.begin(owner, "drive", "on")!;
  const resumed = { ...owner, connectionEpoch: 2 };
  access.attach(
    resumed,
    () => true,
    () => {},
  );
  expect(access.set(owner, true)).toBe(false);
  expect(access.mode(resumed)).toBe("read");
  expect(active()).toBe(false);
  expect(run.signal.aborted).toBe(true);
  access.close(owner.sessionId, owner.connectionEpoch);
  expect(access.mode(resumed)).toBe("read");
});

test("the first local speech edge holds the next proposal, unrelated speech releases it", async () => {
  const { access } = fixture();
  access.set(owner, true);
  const run = access.begin(owner, "act", "on")!;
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
    access.set(owner, true);
    const first = access.begin(owner, "initial", "on")!;
    first.fileScope!.unconfirmed = true;
    if (event !== "late speech") access.speech(owner, "start", "speech");
    first.finish({ pending: event !== "delivered" });
    expect(first.current()).toBe(false);
    if (event === "resume" || event === "cancel") access.speech(owner, event, "speech");
    if (event === "revoke") {
      access.set(owner, false);
      access.set(owner, true);
    }
    access.speech(owner, "start", "speech");
    access.speech(owner, "replace", "speech");
    const dependent = event === "new" ? undefined : event === "wrong turn" ? "other" : "speech";
    const next = access.begin(owner, "next", "on", dependent)!;
    expect(next.fileScope === first.fileScope).toBe(event === "correct");
    expect(!!next.fileScope?.unconfirmed).toBe(event === "correct" || event === "late speech");
    if (event === "late speech") expect(next.fileScope?.reopen).toBeNull();
    next.finish();
    expect(access.begin(owner, "third", "on", "speech")!.fileScope).not.toBe(first.fileScope);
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
  access.set(owner, true);
  const first = access.begin(owner, "first", "on")!;
  first.fileScope!.reopen = () => undefined;
  first.fileScope!.unconfirmed = true;
  first.finish({ pending: event !== "delivered" });
  if (event === "hangup") access.endCall(owner.sessionId, owner.connectionEpoch);
  if (event === "revoke") {
    access.set(owner, false);
    access.set(owner, true);
  }
  if (event === "independent") {
    const idle = access.begin(owner, "other", "on")!;
    expect(idle.fileScope).toEqual({});
    idle.finish();
  }
  if (event === "resume" || event === "cancel") {
    access.speech(owner, "start");
    access.speech(owner, event);
  }
  access.speech(owner, "start");
  access.speech(owner, "replace", "reply");
  const next = access.begin(owner, "next", "on", event === "wrong turn" ? "other" : "reply")!;
  expect(next.fileScope).toEqual({ reopen: null });
});

test("standby alone never carries the Finder pin, even when a correction wakes the call", () => {
  const { access } = fixture();
  access.set(owner, true);
  const first = access.begin(owner, "first", "on")!;
  first.fileScope!.reopen = () => undefined;
  first.finish({ pending: true });
  access.speech(owner, "start");
  access.speech(owner, "replace", "reply");
  const next = access.begin(owner, "next", "on", "reply")!;
  expect(next.fileScope).toEqual({ reopen: null });
});

for (const event of ["cancel", "replace", "off", "disconnect", "reset", "hangup"] as const) {
  test(event + " revokes a held action and discards a late result", async () => {
    const { access, interrupted } = fixture();
    access.set(owner, true);
    const run = access.begin(owner, "act", "on")!;
    access.speech(owner, "start");
    const proposal = run.ready();
    if (event === "cancel" || event === "replace") access.speech(owner, event);
    if (event === "off") access.set(owner, false);
    if (event === "reset")
      access.attach(
        { ...owner, threadGeneration: 2 },
        () => true,
        () => {},
      );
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
    expect(access.set({ ...owner, ...delta }, true)).toBe(false);
    expect(access.mode({ ...owner, ...delta })).toBeUndefined();
  }
  access.set(owner, true);
  const run = access.begin(owner, "one", "on")!;
  expect(access.begin(owner, "two", "on")).toBeUndefined();
  disconnect();
  expect(active()).toBe(false);
  expect(run.current()).toBe(false);
  expect(run.dispatchable()).toBe(false);
});

test("closing an enabled Computer Use connection notifies onState", () => {
  const notified: string[] = [];
  const access = new DesktopAccess({
    preview: { start() {}, stop() {}, latest: () => undefined },
    available: () => true,
    invalidate() {},
    interrupt() {},
    onState: (sessionId) => notified.push(sessionId),
  });
  access.attach(
    owner,
    () => true,
    () => {},
  );
  access.set(owner, true);
  expect(notified).toEqual([owner.sessionId]);
  access.close(owner.sessionId, owner.connectionEpoch);
  expect(notified).toEqual([owner.sessionId, owner.sessionId]);
});
